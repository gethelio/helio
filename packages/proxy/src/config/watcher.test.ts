import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { chmodSync } from 'node:fs'
import { chmod, mkdtemp, rename, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { watch } from 'chokidar'
import { ConfigWatcher, PolicyReloadRejectedError } from './watcher.js'
import type {
  AppliedPolicyReloadFacts,
  ConfigWatcherOptions,
  PolicyReloadFacts,
} from './watcher.js'
import { ConfigError, loadConfigWithMeta } from './loader.js'
import type { CompiledPolicy, PolicyParseWarning } from '../policy/types.js'
import { GovernedForwarder } from '../policy/governed-forwarder.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { compilePolicies } from '../policy/parser.js'
import { BudgetEngine } from '../budget/engine.js'
import { compileBudgets } from '../budget/parser.js'
import { mintGatedCharges } from '../__tests__/helpers/session-gate-mints.js'
import type { McpForwarder, McpRequest, ForwardResult, McpResponse } from '../mcp/types.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal valid helio.yaml content. */
function validConfig(overrides: { rules?: string; flagDestructive?: string } = {}): string {
  return `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
${overrides.flagDestructive ? `  flag_destructive: ${overrides.flagDestructive}` : ''}
  rules:
${overrides.rules ?? '    []'}
`
}

/** A config with one deny rule. */
function configWithDenyRule(): string {
  return validConfig({
    rules: `
    - name: block-delete
      match:
        tool: "delete_*"
      action: deny`,
  })
}

/** Wait for a specified number of milliseconds. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** What the watcher reported, in order: the applied and refused facts and the onReady count. */
interface Trail {
  readonly applied: AppliedPolicyReloadFacts[]
  readonly refused: PolicyReloadFacts[]
  readyCount: number
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

describe('ConfigWatcher', () => {
  let tmpDir: string
  let configPath: string
  let watcher: ConfigWatcher | null
  let trail: Trail

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'helio-watcher-'))
    configPath = join(tmpDir, 'helio.yaml')
    watcher = null
    trail = { applied: [], refused: [], readyCount: 0 }
  })

  afterEach(() => {
    if (watcher) watcher.close()
  })

  // -------------------------------------------------------------------------
  // Lost-watch harness (issue #352): real chokidar on a real temp file. A
  // rename-over with a mode-0000 inode is, as the same user, the face the
  // separate-user deployment shows when root replaces the file: chokidar's
  // re-watch of the new inode fails EACCES on macOS and Linux alike.
  // -------------------------------------------------------------------------

  /** The callbacks every lost-watch test wires: they append to `trail`. */
  function recording(): Pick<ConfigWatcherOptions, 'onReload' | 'onError' | 'onReady'> {
    return {
      onReload: (_policy, _warnings, _paths, _budgets, facts) => trail.applied.push(facts),
      onError: (_error, facts) => trail.refused.push(facts),
      onReady: () => {
        trail.readyCount += 1
      },
    }
  }

  function counts(): string {
    return `applied=${String(trail.applied.length)} refused=${String(trail.refused.length)} readyCount=${String(trail.readyCount)}`
  }

  /** Poll every 20 ms until `pred` holds; on timeout, throw with the trail's counts. */
  async function waitUntil(pred: () => boolean, ms: number): Promise<void> {
    const started = Date.now()
    while (Date.now() - started < ms) {
      if (pred()) return
      await wait(20)
    }
    throw new Error(`waitUntil timed out after ${String(ms)} ms (${counts()})`)
  }

  /** Wait for the n-th onReady, then the platform arming grace (see the last test in this file). */
  async function armed(n: number): Promise<void> {
    await waitUntil(() => trail.readyCount >= n, 3_000)
    await wait(100)
  }

  /** Replace the config by a new inode this process cannot read: write, chmod 0000, rename over. */
  async function replaceUnreadable(text: string): Promise<void> {
    const tmp = `${configPath}.tmp`
    await writeFile(tmp, text)
    await chmod(tmp, 0o000)
    await rename(tmp, configPath)
  }

  /** The operator's repair: the file is readable by this process again. */
  async function repair(): Promise<void> {
    await chmod(configPath, 0o644)
  }

  /**
   * Replace the file unreadably and wait for the loss to be recorded. The
   * loss exists only when the repair loses the race with chokidar's
   * re-watch, so every repair in these tests follows this wait.
   */
  async function loseWatch(text: string): Promise<void> {
    const before = trail.refused.length
    await replaceUnreadable(text)
    await waitUntil(() => trail.refused.length > before, 3_000)
    expect(trail.refused[before]?.outcome).toBe('watch_failed')
  }

  // -------------------------------------------------------------------------
  // Successful reload
  // -------------------------------------------------------------------------

  it('calls onReload when config file changes', async () => {
    // Start with a basic config
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)

    const reloads: Array<{ policy: CompiledPolicy; warnings: readonly PolicyParseWarning[] }> = []
    const restartRequiredPaths: string[][] = []

    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: (policy, warnings, paths) => {
        reloads.push({ policy, warnings })
        restartRequiredPaths.push([...paths])
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()

    // Wait for watcher to settle
    await wait(100)

    // Modify the config — add a rule
    await writeFile(configPath, configWithDenyRule())

    // Wait for debounce + reload
    await wait(500)

    expect(reloads).toHaveLength(1)
    expect(reloads[0]?.policy.rules).toHaveLength(1)
    expect(reloads[0]?.policy.rules[0]?.name).toBe('block-delete')
    expect(reloads[0]?.policy.rules[0]?.action).toBe('deny')
    expect(restartRequiredPaths).toEqual([[]])
  })

  it('reports the reload facts against the last applied config (issue #341)', async () => {
    await writeFile(configPath, configWithDenyRule())
    const initial = await loadConfigWithMeta(configPath)
    const applied: AppliedPolicyReloadFacts[] = []
    const refused: PolicyReloadFacts[] = []
    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: (_policy, _warnings, _paths, _budgets, facts) => applied.push(facts),
      onError: (_error, facts) => refused.push(facts),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    const next = validConfig()
    await writeFile(configPath, next)
    await wait(500)
    expect(refused).toHaveLength(0)
    expect(applied).toHaveLength(1)
    expect(applied[0]?.outcome).toBe('applied')
    expect(applied[0]?.sha256Before).toBe(initial.sha256)
    expect(applied[0]?.sha256After).toBe(createHash('sha256').update(next, 'utf-8').digest('hex'))
    expect(applied[0]?.ruleCountBefore).toBe(1)
    expect(applied[0]?.ruleCountAfter).toBe(0)
    expect(applied[0]?.rulesRemoved).toEqual(['block-delete'])
    expect(applied[0]?.restartRequiredPaths).toEqual([])
    expect(applied[0]?.error).toBeNull()

    // The second attempt is diffed against the FIRST reload, not the startup config.
    await writeFile(configPath, configWithDenyRule())
    await wait(500)
    expect(applied).toHaveLength(2)
    expect(applied[1]?.sha256Before).toBe(applied[0]?.sha256After)
    expect(applied[1]?.ruleCountBefore).toBe(0)
    expect(applied[1]?.rulesRemoved).toEqual([])
  })

  it('reports rejected_invalid with the hash of the unparseable bytes and no after counts', async () => {
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)
    const refused: PolicyReloadFacts[] = []
    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: () => {},
      onError: (_error, facts) => refused.push(facts),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)
    const broken = 'version: "1"\nupstream:\n  url: [unclosed\n'
    await writeFile(configPath, broken)
    await wait(500)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.outcome).toBe('rejected_invalid')
    expect(refused[0]?.sha256Before).toBe(initial.sha256)
    expect(refused[0]?.sha256After).toBe(createHash('sha256').update(broken, 'utf-8').digest('hex'))
    expect(refused[0]?.ruleCountAfter).toBeNull()
    expect(refused[0]?.rulesRemoved).toEqual([])
    expect(refused[0]?.error).toContain('YAML parse error')
  })

  it('maps a typed rejection thrown by onReload to its outcome and does not move the baseline', async () => {
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)
    const applied: AppliedPolicyReloadFacts[] = []
    const refused: PolicyReloadFacts[] = []
    let fail = true
    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: (_policy, _warnings, _paths, _budgets, facts) => {
        if (fail) {
          throw new PolicyReloadRejectedError(
            'rejected_budget_flush',
            'budget epoch flush failed: disk full',
          )
        }
        applied.push(facts)
      },
      onError: (_error, facts) => refused.push(facts),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)
    await writeFile(configPath, configWithDenyRule())
    await wait(500)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.outcome).toBe('rejected_budget_flush')
    expect(refused[0]?.ruleCountAfter).toBe(1)
    expect(refused[0]?.error).toBe('budget epoch flush failed: disk full')

    fail = false
    await writeFile(configPath, validConfig())
    await wait(500)
    expect(applied).toHaveLength(1)
    expect(applied[0]?.sha256Before).toBe(initial.sha256)
    expect(applied[0]?.ruleCountBefore).toBe(0)
  })

  it('refuses a reload whose bytes do not hash to the pin, before parsing, and keeps the policy', async () => {
    await writeFile(configPath, configWithDenyRule())
    const initial = await loadConfigWithMeta(configPath)
    const applied: AppliedPolicyReloadFacts[] = []
    const refused: PolicyReloadFacts[] = []
    watcher = new ConfigWatcher({
      configPath,
      initial,
      pinnedSha256: initial.sha256,
      onReload: (_policy, _warnings, _paths, _budgets, facts) => applied.push(facts),
      onError: (_error, facts) => refused.push(facts),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // A tampered file that does not even parse is still rejected_pinned.
    const broken = 'version: "1"\nupstream:\n  url: [unclosed\n'
    await writeFile(configPath, broken)
    await wait(500)
    expect(applied).toHaveLength(0)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.outcome).toBe('rejected_pinned')
    expect(refused[0]?.sha256After).toBe(createHash('sha256').update(broken, 'utf-8').digest('hex'))
    expect(refused[0]?.ruleCountAfter).toBeNull()
    expect(refused[0]?.error).toContain('does not match the pinned')

    // A valid weakening edit is refused the same way.
    await writeFile(configPath, validConfig())
    await wait(500)
    expect(applied).toHaveLength(0)
    expect(refused).toHaveLength(2)
    expect(refused[1]?.outcome).toBe('rejected_pinned')
    expect(refused[1]?.sha256Before).toBe(initial.sha256)
  })

  it('applies a write whose bytes are identical under the pin', async () => {
    const text = configWithDenyRule()
    await writeFile(configPath, text)
    const initial = await loadConfigWithMeta(configPath)
    const applied: AppliedPolicyReloadFacts[] = []
    const refused: PolicyReloadFacts[] = []
    watcher = new ConfigWatcher({
      configPath,
      initial,
      pinnedSha256: initial.sha256,
      onReload: (_policy, _warnings, _paths, _budgets, facts) => applied.push(facts),
      onError: (_error, facts) => refused.push(facts),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)
    await writeFile(configPath, text)
    await wait(500)
    expect(refused).toHaveLength(0)
    expect(applied).toHaveLength(1)
    expect(applied[0]?.sha256After).toBe(initial.sha256)
  })

  it('applies a readable rename-over with no loss (issue #352)', async () => {
    // A replacement whose new inode this process can read: chokidar
    // re-watches the new inode and the change reloads, as today.
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)
    watcher = new ConfigWatcher({ configPath, initial, ...recording(), debounceMs: 50 })
    watcher.start()
    await armed(1)

    const next = configWithDenyRule()
    await writeFile(`${configPath}.tmp`, next)
    await rename(`${configPath}.tmp`, configPath)
    await waitUntil(() => trail.applied.length === 1, 3_000)
    expect(trail.refused).toHaveLength(0)
    expect(trail.applied[0]?.sha256Before).toBe(initial.sha256)
    expect(trail.applied[0]?.sha256After).toBe(sha256Of(next))
    expect(trail.readyCount).toBe(1)
  })

  // uid 0 reads a mode-0000 file, so the loss cannot be provoked as root.
  describe.skipIf(process.getuid?.() === 0)('lost watch (issue #352; skipped as root)', () => {
    const lostOptions = { debounceMs: 50, rearmIntervalMs: 50 }

    it('records one watch_failed for a replacement it cannot read and suppresses the deferred change', async () => {
      await writeFile(configPath, configWithDenyRule())
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      // The replacement's bytes are never read: the watch fails first.
      await loseWatch(validConfig())
      expect(trail.applied).toHaveLength(0)
      expect(trail.refused).toHaveLength(1)
      expect(trail.refused[0]?.outcome).toBe('watch_failed')
      expect(trail.refused[0]?.sha256Before).toBe(initial.sha256)
      expect(trail.refused[0]?.sha256After).toBeNull()
      expect(trail.refused[0]?.ruleCountBefore).toBe(1)
      expect(trail.refused[0]?.ruleCountAfter).toBeNull()
      expect(trail.refused[0]?.error).toContain('EACCES')

      // chokidar emits the deferred change for the same replacement about
      // 50 ms after the error, and a second error on the dying watch is
      // not a second record: still one refused, nothing applied, and the
      // retry loop records nothing while the file stays unreadable.
      await wait(300)
      expect(trail.applied).toHaveLength(0)
      expect(trail.refused).toHaveLength(1)

      // The live sequence: the file stayed unreadable across several failed
      // retries, and the repair still resumes (the loop survived its own
      // failed checks). Every other test here repairs before the first
      // retry fires, so this is the one pin on the retry-after-failure path.
      await repair()
      await waitUntil(() => trail.readyCount === 2, 3_000)
      await waitUntil(() => trail.applied.length === 1, 3_000)
      expect(trail.applied[0]?.sha256After).toBe(sha256Of(validConfig()))
      expect(trail.refused).toHaveLength(1)
    })

    it('re-arms after the repair and reloads a later in-place edit', async () => {
      const text = validConfig()
      await writeFile(configPath, text)
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      await loseWatch(text)
      await repair()
      await armed(2)

      const edited = configWithDenyRule()
      await writeFile(configPath, edited)
      // The resume reload's own record (equal hashes, the bytes were the
      // same) is pinned by the next test; this one pins the edit.
      await waitUntil(
        () => trail.applied.some((facts) => facts.sha256After === sha256Of(edited)),
        3_000,
      )
      const record = trail.applied.find((facts) => facts.sha256After === sha256Of(edited))
      expect(record?.rulesRemoved).toEqual([])
      expect(record?.ruleCountAfter).toBe(1)
      expect(trail.readyCount).toBe(2)
    })

    it('reloads the replaced file on resume without waiting for an edit', async () => {
      await writeFile(configPath, validConfig())
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      const replacement = configWithDenyRule()
      await loseWatch(replacement)
      await repair()
      await waitUntil(() => trail.applied.length === 1, 3_000)
      expect(trail.applied[0]?.sha256Before).toBe(initial.sha256)
      expect(trail.applied[0]?.sha256After).toBe(sha256Of(replacement))
      expect(trail.applied[0]?.ruleCountAfter).toBe(1)
      expect(trail.refused).toHaveLength(1)
      expect(trail.refused[0]?.outcome).toBe('watch_failed')
      expect(trail.readyCount).toBe(2)

      // The resume reload runs once.
      await wait(300)
      expect(trail.applied).toHaveLength(1)
    })

    it('refuses the replaced file on resume under the pin and applies the pinned bytes written back', async () => {
      const pinnedText = configWithDenyRule()
      await writeFile(configPath, pinnedText)
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({
        configPath,
        initial,
        pinnedSha256: initial.sha256,
        ...recording(),
        ...lostOptions,
      })
      watcher.start()
      await armed(1)

      await loseWatch(validConfig())
      await repair()
      await waitUntil(() => trail.refused.length === 2, 3_000)
      expect(trail.refused[1]?.outcome).toBe('rejected_pinned')
      expect(trail.refused[1]?.sha256After).toBe(sha256Of(validConfig()))
      expect(trail.applied).toHaveLength(0)

      await armed(2)
      await writeFile(configPath, pinnedText)
      await waitUntil(() => trail.applied.length === 1, 3_000)
      expect(trail.applied[0]?.sha256After).toBe(initial.sha256)
      expect(trail.refused).toHaveLength(2)
    })

    it('records and recovers from a second loss in the same life', async () => {
      await writeFile(configPath, validConfig())
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      await loseWatch(configWithDenyRule())
      await repair()
      await waitUntil(() => trail.applied.length === 1, 3_000)
      await armed(2)

      await loseWatch(validConfig())
      expect(trail.refused).toHaveLength(2)
      expect(trail.refused[1]?.outcome).toBe('watch_failed')
      expect(trail.refused[1]?.sha256Before).toBe(trail.applied[0]?.sha256After)
      await repair()
      await waitUntil(() => trail.applied.length === 2, 3_000)
      expect(trail.applied[1]?.sha256After).toBe(sha256Of(validConfig()))
      expect(trail.readyCount).toBe(3)
    })

    it('observes a readable rename-over through the re-armed watch', async () => {
      const text = validConfig()
      await writeFile(configPath, text)
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      // The resume, then an in-place edit (the previous test's steps).
      await loseWatch(text)
      await repair()
      await armed(2)
      const edited = configWithDenyRule()
      await writeFile(configPath, edited)
      await waitUntil(
        () => trail.applied.some((facts) => facts.sha256After === sha256Of(edited)),
        3_000,
      )
      const seen = trail.applied.length

      // Then a readable rename-over: the fresh watch re-watches the new inode.
      const renamed = `${edited}# renamed over\n`
      await writeFile(`${configPath}.tmp`, renamed)
      await rename(`${configPath}.tmp`, configPath)
      await waitUntil(() => trail.applied.length === seen + 1, 3_000)
      expect(trail.applied[seen]?.sha256After).toBe(sha256Of(renamed))
      expect(trail.refused).toHaveLength(1)
    })

    it('never resumes after close() during the loss', async () => {
      await writeFile(configPath, validConfig())
      const initial = await loadConfigWithMeta(configPath)
      watcher = new ConfigWatcher({ configPath, initial, ...recording(), ...lostOptions })
      watcher.start()
      await armed(1)

      await loseWatch(configWithDenyRule())
      watcher.close()
      await repair()
      await wait(400)
      expect(trail.readyCount).toBe(1)
      expect(trail.applied).toHaveLength(0)
      expect(trail.refused).toHaveLength(1)
    })

    it('records a fresh arm that fails as a second loss and keeps retrying', async () => {
      await writeFile(configPath, validConfig())
      const initial = await loadConfigWithMeta(configPath)
      // The second arm finds the file unreadable again between the access
      // check and chokidar's own watch: it must be a new loss, not a resume.
      let arms = 0
      const watchFactory: typeof watch = (paths, options) => {
        arms += 1
        if (arms === 2) chmodSync(configPath, 0o000)
        return watch(paths, options)
      }
      watcher = new ConfigWatcher({
        configPath,
        initial,
        ...recording(),
        ...lostOptions,
        watchFactory,
      })
      watcher.start()
      await armed(1)

      await loseWatch(configWithDenyRule())
      await repair()
      await waitUntil(() => trail.refused.length === 2, 3_000)
      expect(trail.refused[1]?.outcome).toBe('watch_failed')
      expect(trail.readyCount).toBe(1)
      expect(trail.applied).toHaveLength(0)

      // The loop survived the failed arm: the next repair resumes.
      await repair()
      await waitUntil(() => trail.readyCount === 2, 3_000)
      await waitUntil(() => trail.applied.length === 1, 3_000)
      expect(trail.applied[0]?.sha256After).toBe(sha256Of(configWithDenyRule()))
      expect(arms).toBe(3)
    })
  })

  it('passes compiled budgets to the reload callback', async () => {
    await writeFile(configPath, validConfig())

    const budgetReloads: unknown[][] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (_policy, _warnings, _paths, budgets) => {
        budgetReloads.push([...budgets])
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    await writeFile(
      configPath,
      `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules: []
budgets:
  - name: daily-cap
    limit: 50
    currency: USD
    window: 24h
    contributors:
      - match:
          tool: "stripe_*"
        field: "$.amount"
`,
    )
    await wait(500)

    expect(budgetReloads).toHaveLength(1)
    const budget = budgetReloads[0]?.[0] as { name: string; limit: number } | undefined
    expect(budget?.name).toBe('daily-cap')
    expect(budget?.limit).toBe(50)
  })

  it('reconciles the budget engine across hot-reloads by name identity', async () => {
    const budgetYaml = (limit: number, extraContributor = '') => `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules: []
budgets:
  - name: daily-cap
    limit: ${String(limit)}
    currency: USD
    window: 24h
    contributors:
      - match:
          tool: "stripe_*"
        field: "$.amount"
${extraContributor}
`
    await writeFile(configPath, budgetYaml(100))

    const engine = new BudgetEngine({
      budgets: compileBudgets([
        {
          name: 'daily-cap',
          limit: 100,
          currency: 'USD',
          window: '24h',
          key: 'global',
          on_exceed: 'deny',
          contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
        },
      ]),
      cleanupIntervalMs: 0,
    })

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (_policy, _warnings, _paths, budgets) => {
        engine.reconcile(budgets)
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Accrue 60 of the 100 pot.
    const { charges } = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 60 },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    engine.recordAll(mintGatedCharges(charges), {
      kind: 'spend',
      auditRecordId: 'a1',
      origin: 'mcp',
      toolName: 'stripe_charge',
      timestampIso: new Date().toISOString(),
    })

    // Contributor-only edit — accrued spend must survive.
    await writeFile(
      configPath,
      budgetYaml(100, '      - match:\n          tool: "paypal_*"\n        field: "$.total"'),
    )
    await wait(500)
    expect(engine.listStates()[0]?.buckets[0]?.spent).toBe(60)

    // Limit change — a different pool; the pot resets.
    await writeFile(configPath, budgetYaml(500))
    await wait(500)
    expect(engine.listStates().flatMap((s) => s.buckets)).toEqual([])

    engine.close()
  })

  it('preserves accrued spend when only a contributor input condition changes (issue #177)', async () => {
    const budgetYaml = (category: string) => `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules: []
budgets:
  - name: daily-cap
    limit: 100
    currency: USD
    window: 24h
    contributors:
      - match:
          tool: "stripe_*"
          input:
            "$.category":
              eq: "${category}"
        field: "$.amount"
`
    await writeFile(configPath, budgetYaml('ads'))

    const engine = new BudgetEngine({
      budgets: compileBudgets([
        {
          name: 'daily-cap',
          limit: 100,
          currency: 'USD',
          window: '24h',
          key: 'global',
          on_exceed: 'deny',
          contributors: [
            {
              match: { tool: 'stripe_*', input: { '$.category': { eq: 'ads' } } },
              field: '$.amount',
            },
          ],
        },
      ]),
      cleanupIntervalMs: 0,
    })

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (_policy, _warnings, _paths, budgets) => {
        engine.reconcile(budgets)
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Accrue 60 of the 100 pot through the conditioned contributor.
    const { charges } = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 60, category: 'ads' },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    engine.recordAll(mintGatedCharges(charges), {
      kind: 'spend',
      auditRecordId: 'a1',
      origin: 'mcp',
      toolName: 'stripe_charge',
      timestampIso: new Date().toISOString(),
    })
    expect(engine.listStates()[0]?.buckets[0]?.spent).toBe(60)

    // Re-scope the contributor to a different category. `input` is not part of
    // the reset tuple, so this edit must not touch what was already spent.
    await writeFile(configPath, budgetYaml('content_distribution'))
    await wait(500)
    expect(engine.listStates()[0]?.buckets[0]?.spent).toBe(60)

    // ...and the NEW condition is the one now in force — a call carrying the
    // old category no longer participates. Without this the test would pass
    // against a watcher that never reloaded at all.
    const stale = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 5, category: 'ads' },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    expect(stale.charges).toEqual([])
    expect(stale.failures).toEqual([])

    engine.close()
  })

  it('keeps budgets and accrued state when a reload fails budget validation', async () => {
    const validYaml = `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules: []
budgets:
  - name: daily-cap
    limit: 100
    currency: USD
    window: 24h
    contributors:
      - match:
          tool: "stripe_*"
        field: "$.amount"
`
    // Duplicate budget names fail the schema refinement at load time.
    const invalidYaml = validYaml.replace(
      'budgets:',
      `budgets:
  - name: daily-cap
    limit: 999
    currency: USD
    window: 1h
    contributors:
      - match:
          tool: "other_*"
        field: "$.x"`,
    )
    await writeFile(configPath, validYaml)

    const engine = new BudgetEngine({
      budgets: compileBudgets([
        {
          name: 'daily-cap',
          limit: 100,
          currency: 'USD',
          window: '24h',
          key: 'global',
          on_exceed: 'deny',
          contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
        },
      ]),
      cleanupIntervalMs: 0,
    })
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (_policy, _warnings, _paths, budgets) => {
        engine.reconcile(budgets)
      },
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    const { charges } = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 60 },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    engine.recordAll(mintGatedCharges(charges), {
      kind: 'spend',
      auditRecordId: 'a1',
      origin: 'mcp',
      toolName: 'stripe_charge',
      timestampIso: new Date().toISOString(),
    })

    await writeFile(configPath, invalidYaml)
    await wait(500)

    // The bad config was refused wholesale; accrued spend is untouched and
    // in-flight charges from before the failed reload are still current.
    expect(errors).toHaveLength(1)
    expect(engine.listStates()[0]?.buckets[0]?.spent).toBe(60)
    const post = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 50 },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    expect(engine.peekAll(mintGatedCharges(post.charges)).allowed).toBe(false)

    engine.close()
  })

  it('reloads with updated flag_destructive setting', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Change config to enable flag_destructive
    await writeFile(configPath, validConfig({ flagDestructive: 'log' }))
    await wait(500)

    expect(reloads).toHaveLength(1)
    expect(reloads[0]?.flagDestructive).toBe('log')
  })

  // -------------------------------------------------------------------------
  // Invalid config keeps old policy
  // -------------------------------------------------------------------------

  it('calls onError and keeps old policy when config is invalid YAML', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Overwrite with invalid content (missing required fields)
    await writeFile(configPath, 'this: is not a valid helio config')
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toBeTruthy()
  })

  it('calls onError and keeps old policy when a reload introduces an unknown top-level key', async () => {
    await writeFile(configPath, configWithDenyRule())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // The reload is rejected as a whole: the typo'd budget: key must not be
    // dropped while the rest of the file applies.
    await writeFile(configPath, configWithDenyRule() + 'budget:\n  - name: openai-daily\n')
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ConfigError)
    expect((errors[0] as ConfigError).details).toEqual([
      { path: '(top level)', message: 'Unrecognized key: "budget"' },
    ])
  })

  it('calls onError and keeps old policy when a reload sets a timeout too long for a timer', async () => {
    await writeFile(configPath, configWithDenyRule())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    await writeFile(configPath, configWithDenyRule() + "approval:\n  timeout: '30d'\n")
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect((errors[0] as ConfigError).details).toEqual([
      { path: 'approval.timeout', message: 'Duration must be at most 596h (about 24.8 days)' },
    ])
  })

  it('calls onError and keeps old policy when a reload introduces an unknown key inside a section', async () => {
    await writeFile(configPath, configWithDenyRule())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // The reload is rejected as a whole: the typo'd retention key inside
    // audit: must not be dropped while the rest of the file applies.
    await writeFile(configPath, configWithDenyRule() + 'audit:\n  retentoin: "90d"\n')
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(ConfigError)
    expect((errors[0] as ConfigError).details).toEqual([
      { path: 'audit', message: 'Unrecognized key: "retentoin"' },
    ])
  })

  it('calls onError when policy has invalid regex', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Write a config with an invalid regex in a rule
    await writeFile(
      configPath,
      `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules:
    - match:
        input:
          "$.name":
            regex: "[invalid("
      action: deny
`,
    )
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // Debouncing
  // -------------------------------------------------------------------------

  it('debounces rapid file changes', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: () => {},
      debounceMs: 200,
    })
    watcher.start()
    await wait(100)

    // Write multiple times in rapid succession
    await writeFile(configPath, validConfig())
    await wait(20)
    await writeFile(configPath, validConfig())
    await wait(20)
    await writeFile(configPath, configWithDenyRule())

    // Wait for debounce to settle
    await wait(600)

    // Should only have reloaded once (with the final config)
    expect(reloads).toHaveLength(1)
    expect(reloads[0]?.rules).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // close() stops watching
  // -------------------------------------------------------------------------

  it('stops watching after close()', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Close the watcher
    watcher.close()
    watcher = null

    // Modify the file after closing
    await writeFile(configPath, configWithDenyRule())
    await wait(500)

    // No reload should have occurred
    expect(reloads).toHaveLength(0)
  })

  it('start() is idempotent — calling twice does not create duplicate watchers', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    watcher.start() // Second call should be a no-op
    await wait(100)

    await writeFile(configPath, configWithDenyRule())
    await wait(500)

    // Should only reload once (not twice from two watchers)
    expect(reloads).toHaveLength(1)
  })

  it('close() is idempotent — calling twice does not throw', async () => {
    await writeFile(configPath, validConfig())
    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: () => {},
      onError: () => {},
    })
    watcher.start()
    watcher.close()
    const w = watcher
    expect(() => {
      w.close()
    }).not.toThrow()
    watcher = null
  })

  // -------------------------------------------------------------------------
  // Recovery after error
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // api_secret enforcement on hot-reload
  // -------------------------------------------------------------------------

  it('calls onError when hot-reload drops api_secret while require_approval is in use', async () => {
    // Initial: valid config with require_approval rule + api_secret
    const initialYaml = `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  api_secret: "initial-secret"
policies:
  default: allow
  rules:
    - name: approve-writes
      match:
        tool: "write_*"
      action: require_approval
      approval:
        channel: dashboard
`
    await writeFile(configPath, initialYaml)

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Hot-reload: drop the api_secret while keeping require_approval
    const brokenYaml = `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules:
    - name: approve-writes
      match:
        tool: "write_*"
      action: require_approval
      approval:
        channel: dashboard
`
    await writeFile(configPath, brokenYaml)
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    const err = errors[0]
    expect(err).toBeInstanceOf(ConfigError)
    const details = (err as ConfigError).details ?? []
    expect(details.map((d) => d.path)).toContain('dashboard.api_secret')
  })

  it('calls onError when hot-reload adds match.environment without top-level environment', async () => {
    const initialYaml = `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
environment: "production"
policies:
  default: allow
  rules:
    - name: deny-prod-payments
      match:
        tool: "create_payment"
        environment: "production"
      action: deny
`
    await writeFile(configPath, initialYaml)

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    const brokenYaml = `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules:
    - name: deny-prod-payments
      match:
        tool: "create_payment"
        environment: "production"
      action: deny
`
    await writeFile(configPath, brokenYaml)
    await wait(500)

    expect(reloads).toHaveLength(0)
    expect(errors).toHaveLength(1)
    const err = errors[0]
    expect(err).toBeInstanceOf(ConfigError)
    const details = (err as ConfigError).details ?? []
    expect(details.map((d) => d.path)).toContain('policies.rules.0.match.environment')
  })

  it('reports restart-required paths when non-reloadable fields change', async () => {
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)

    const reloads: CompiledPolicy[] = []
    const restartRequiredPaths: string[][] = []

    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: (policy, _warnings, paths) => {
        reloads.push(policy)
        restartRequiredPaths.push([...paths])
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    await writeFile(
      configPath,
      `
version: "1"
upstream:
  url: "http://localhost:8080/mcp"
dashboard:
  enabled: false
listen:
  port: 3010
  host: "127.0.0.1"
policies:
  default: allow
  rules:
    - name: block-delete
      match:
        tool: "delete_*"
      action: deny
`,
    )
    await wait(500)

    expect(reloads).toHaveLength(1)
    expect(restartRequiredPaths).toHaveLength(1)
    expect(restartRequiredPaths[0]).toContain('listen')
  })

  // -------------------------------------------------------------------------
  // hot-reload reconciles limit buckets instead of wiping them
  // -------------------------------------------------------------------------

  /**
   * Minimal in-memory forwarder used by the hot-reload + limit reconciliation
   * tests below. Returns a fixed JSON-RPC success body for every call so the
   * rate limiter sees a real forwarded request each time.
   */
  function makeInnerForwarder(): McpForwarder {
    return {
      forward(request: McpRequest): Promise<ForwardResult> {
        const body = {
          jsonrpc: '2.0' as const,
          id: request.id ?? null,
          result: { content: [{ type: 'text', text: 'ok' }] },
        }
        const response: McpResponse = {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body,
        }
        return Promise.resolve({ response, durationMs: 0 })
      },
    }
  }

  function toolsCall(name: string, id: number): McpRequest {
    return {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: {} },
    }
  }

  function rateLimitYaml(maxCalls: number): string {
    return `
version: "1"
upstream:
  url: "http://127.0.0.1:1/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules:
    - name: throttle-send-email
      match:
        tool: "send_email"
      action: rate_limit
      limits:
        max_calls: ${String(maxCalls)}
        window: 1m
        key: tool
`
  }

  it('preserves rate limit state when a benign hot-reload keeps the rule config unchanged', async () => {
    await writeFile(configPath, rateLimitYaml(2))

    // Build a governed forwarder wired through the same reconcile path
    // the CLI uses — this exercises the full ConfigWatcher → updatePolicy →
    // RateLimiter.reconcile chain.
    const { policy: initialPolicy } = compilePolicies({
      dry_run: false,
      default: 'allow',
      rules: [
        {
          name: 'throttle-send-email',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: 2, window: '1m', key: 'tool' },
        },
      ],
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const governed = new GovernedForwarder(makeInnerForwarder(), initialPolicy, { rateLimiter })

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (newPolicy) => {
        governed.updatePolicy(newPolicy)
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Exhaust the limit (max 2 calls / 60s)
    await governed.forward(toolsCall('send_email', 1))
    await governed.forward(toolsCall('send_email', 2))
    const blocked = await governed.forward(toolsCall('send_email', 3))
    const blockedError = (blocked.response.body as Record<string, unknown>)['error'] as {
      data: Record<string, unknown>
    }
    expect(blockedError.data['reason']).toBe('rate_limited')
    expect(rateLimiter.getKeyState('tool:send_email:rule:0')?.current).toBe(2)

    // Simulate `vim :w` no-op — rewrite the same config byte-for-byte. The
    // watcher fires; reconcile sees the same (maxCalls=2, window=60s) tuple
    // at the same rule index and leaves the bucket intact.
    await writeFile(configPath, rateLimitYaml(2))
    await wait(500)

    expect(rateLimiter.getKeyState('tool:send_email:rule:0')?.current).toBe(2)
    const stillBlocked = await governed.forward(toolsCall('send_email', 4))
    const stillBlockedError = (stillBlocked.response.body as Record<string, unknown>)['error'] as {
      data: Record<string, unknown>
    }
    expect(stillBlockedError.data['reason']).toBe('rate_limited')

    rateLimiter.close()
  })

  it('evicts the rate limit bucket when a hot-reload changes the rule config', async () => {
    await writeFile(configPath, rateLimitYaml(1))

    const { policy: initialPolicy } = compilePolicies({
      dry_run: false,
      default: 'allow',
      rules: [
        {
          name: 'throttle-send-email',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: 1, window: '1m', key: 'tool' },
        },
      ],
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const governed = new GovernedForwarder(makeInnerForwarder(), initialPolicy, { rateLimiter })

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (newPolicy) => {
        governed.updatePolicy(newPolicy)
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Exhaust the limit
    await governed.forward(toolsCall('send_email', 1))
    const blocked = await governed.forward(toolsCall('send_email', 2))
    const blockedError = (blocked.response.body as Record<string, unknown>)['error'] as {
      data: Record<string, unknown>
    }
    expect(blockedError.data['reason']).toBe('rate_limited')

    // Operator raises the limit — reconcile evicts the stale bucket and the
    // next request is allowed again.
    await writeFile(configPath, rateLimitYaml(5))
    await wait(500)

    expect(rateLimiter.getKeyState('tool:send_email:rule:0')).toBeUndefined()
    const result = await governed.forward(toolsCall('send_email', 3))
    expect(result.response.status).toBe(200)

    rateLimiter.close()
  })

  it('preserves spend limit state across a benign hot-reload', async () => {
    const spendYaml = (limit: number) => `
version: "1"
upstream:
  url: "http://127.0.0.1:1/mcp"
dashboard:
  enabled: false
policies:
  default: allow
  rules:
    - name: cap-payments
      match:
        tool: "send_email"
      action: rate_limit
      limits:
        max_calls: 100
        window: 1h
        key: tool
    - name: budget-payments
      match:
        tool: "create_payment"
      action: spend_limit
      limits:
        max_spend:
          field: "$.amount"
          limit: ${String(limit)}
          currency: USD
          window: 1h
`

    await writeFile(configPath, spendYaml(1000))

    const { policy: initialPolicy } = compilePolicies({
      dry_run: false,
      default: 'allow',
      rules: [
        {
          name: 'cap-payments',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: 100, window: '1h', key: 'tool' },
        },
        {
          name: 'budget-payments',
          match: { tool: 'create_payment' },
          action: 'spend_limit',
          limits: {
            max_spend: { field: '$.amount', limit: 1000, currency: 'USD', window: '1h' },
          },
        },
      ],
    })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const governed = new GovernedForwarder(makeInnerForwarder(), initialPolicy, {
      rateLimiter,
      spendLimiter,
    })

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (newPolicy) => {
        governed.updatePolicy(newPolicy)
      },
      onError: () => {},
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Spend 600 of the 1000 USD budget
    await governed.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_payment', arguments: { amount: 600 } },
    })
    expect(spendLimiter.getKeyState('tool:create_payment:rule:1')?.current_spend).toBe(600)

    // Benign rewrite — same limit. Spend state preserved.
    await writeFile(configPath, spendYaml(1000))
    await wait(500)

    expect(spendLimiter.getKeyState('tool:create_payment:rule:1')?.current_spend).toBe(600)

    // A $500 follow-up would push us over 1000 → must be denied because we
    // remember the 600 we already spent.
    const result = await governed.forward({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'create_payment', arguments: { amount: 500 } },
    })
    const err = (result.response.body as Record<string, unknown>)['error'] as {
      data: Record<string, unknown>
    }
    expect(err.data['reason']).toBe('spend_limited')

    spendLimiter.close()
    rateLimiter.close()
  })

  it('recovers after invalid config is fixed', async () => {
    await writeFile(configPath, validConfig())

    const reloads: CompiledPolicy[] = []
    const errors: Error[] = []

    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => reloads.push(policy),
      onError: (err) => errors.push(err),
      debounceMs: 50,
    })
    watcher.start()
    await wait(100)

    // Break the config
    await writeFile(configPath, 'not: valid')
    await wait(500)
    expect(errors).toHaveLength(1)
    expect(reloads).toHaveLength(0)

    // Fix the config
    await writeFile(configPath, configWithDenyRule())
    await wait(500)
    expect(reloads).toHaveLength(1)
    expect(reloads[0]?.rules).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // Ready hook
  // -------------------------------------------------------------------------

  it('calls onReady exactly once, across repeated start() calls', async () => {
    await writeFile(configPath, validConfig())
    let readyCount = 0
    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: () => {},
      onError: () => {},
      onReady: () => {
        readyCount += 1
      },
      debounceMs: 50,
    })
    watcher.start()
    watcher.start() // Second call is a no-op — must not re-arm or re-fire
    await wait(300)
    expect(readyCount).toBe(1)
  })

  it('does not call onReady after close()', async () => {
    await writeFile(configPath, validConfig())
    let readyCount = 0
    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: () => {},
      onError: () => {},
      onReady: () => {
        readyCount += 1
      },
      debounceMs: 50,
    })
    watcher.start()
    watcher.close()
    await wait(300)
    expect(readyCount).toBe(0)
  })

  it('does not re-arm on start() after close() (issue #352)', async () => {
    await writeFile(configPath, validConfig())
    let readyCount = 0
    // The arm count is what a leaked arm after close() would move: its
    // listeners are inert, so the ready count alone could not see it.
    let arms = 0
    const watchFactory: typeof watch = (paths, options) => {
      arms += 1
      return watch(paths, options)
    }
    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: () => {},
      onError: () => {},
      onReady: () => {
        readyCount += 1
      },
      debounceMs: 50,
      watchFactory,
    })
    watcher.start()
    await wait(100)
    expect(readyCount).toBe(1)
    expect(arms).toBe(1)
    watcher.close()
    watcher.start() // A closed watcher stays closed: no second arm, no second ready
    await wait(300)
    expect(readyCount).toBe(1)
    expect(arms).toBe(1)
  })

  it('calls onReady even when the watched file is missing', async () => {
    // No write: the path does not exist. Ready means "initial scan done",
    // not "file exists" — a caller waiting on the hook must not hang when
    // the config vanished between load and watch.
    await writeFile(configPath, validConfig())
    const initial = await loadConfigWithMeta(configPath)
    await rm(configPath)
    let readyCount = 0
    watcher = new ConfigWatcher({
      configPath,
      initial,
      onReload: () => {},
      onError: () => {},
      onReady: () => {
        readyCount += 1
      },
      debounceMs: 50,
    })
    watcher.start()
    await wait(300)
    expect(readyCount).toBe(1)
  })

  it('reports a change written after onReady', async () => {
    await writeFile(configPath, validConfig())
    const reloads: CompiledPolicy[] = []
    let ready = false
    watcher = new ConfigWatcher({
      configPath,
      initial: await loadConfigWithMeta(configPath),
      onReload: (policy) => {
        reloads.push(policy)
      },
      onError: () => {},
      onReady: () => {
        ready = true
      },
      debounceMs: 50,
    })
    watcher.start()
    // 100ms after start: onReady must already have fired (ready lands in
    // ~1-2ms), and the wait doubles as the platform arming grace — on
    // macOS the kernel FSEvents stream goes live a few milliseconds
    // AFTER ready, and a write inside that window is dropped by the OS.
    await wait(100)
    expect(ready).toBe(true)
    await writeFile(configPath, configWithDenyRule())
    await wait(500)
    expect(reloads).toHaveLength(1)
    expect(reloads[0]?.rules[0]?.name).toBe('block-delete')
  })
})
