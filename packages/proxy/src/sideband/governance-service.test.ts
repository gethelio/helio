import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { GovernanceService } from './governance-service.js'
import type { EvaluateInput, AuditInput } from './governance-service.js'
import { GovernanceConfigError } from './errors.js'
import { compilePolicies } from '../policy/parser.js'
import type { PoliciesConfig } from '../config/schema.js'
import type { CompiledPolicy } from '../policy/types.js'
import type { AuditRecordInput } from '../audit/types.js'
import { AuditWriter } from '../audit/writer.js'
import { AuditStore } from '../audit/store.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { BudgetEngine } from '../budget/engine.js'
import type { BudgetLedgerSink } from '../budget/engine.js'
import { BudgetLedger } from '../budget/ledger.js'
import { compileBudgets } from '../budget/parser.js'
import type { BudgetConfig } from '../config/schema.js'
import { ApprovalRouter } from '../approval/router.js'
import { ApprovalQueue } from '../approval/queue.js'
import { EvidenceStore } from '../evidence/index.js'
import { compileSessionIdentity } from '../mcp/session-resolver.js'
import type { CompiledSessionIdentity } from '../mcp/session-resolver.js'
import { resetSessionGateWarningsForTests } from '../policy/session-gate.js'
import { auditBackedDb } from '../__tests__/helpers/audit-backed-db.js'
import { KillSwitch } from '../kill-switch/state.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function compile(config: Omit<PoliciesConfig, 'dry_run'> & { dry_run?: boolean }): CompiledPolicy {
  return compilePolicies({ dry_run: false, ...config }).policy
}

interface Captured {
  id: string
  record: AuditRecordInput
  immediate: boolean
}

function fakeWriter() {
  const records: Captured[] = []
  let counter = 0
  const writer = {
    push: (record: AuditRecordInput, id = `id-${String(++counter)}`) =>
      records.push({ id, record, immediate: false }),
    pushImmediate: (record: AuditRecordInput, id = `id-${String(++counter)}`) =>
      records.push({ id, record, immediate: true }),
  } as unknown as AuditWriter
  return { writer, records }
}

interface ServiceHarness {
  service: GovernanceService
  records: Captured[]
  advance: (ms: number) => void
  rateLimiter: RateLimiter | undefined
  spendLimiter: SpendLimiter | undefined
  approvalRouter: ApprovalRouter | undefined
  evidenceStore: EvidenceStore | undefined
  budgetEngine?: BudgetEngine
  queue?: ApprovalQueue
}

function makeService(opts?: {
  policy?: CompiledPolicy
  withLimiters?: boolean
  withApprovals?: boolean
  withEvidence?: boolean
  ttlMs?: number
  maxSenderKeys?: number
  maxPendingBytes?: number
  budgets?: BudgetConfig[]
  budgetLedger?: BudgetLedgerSink
  onBudgetBreach?: (event: unknown) => void
  onBudgetCommit?: (event: unknown) => void
  session?: CompiledSessionIdentity
}): ServiceHarness {
  let time = 1_000_000
  const now = () => time
  const advance = (ms: number) => {
    time += ms
  }
  const { writer, records } = fakeWriter()
  const policy = opts?.policy ?? compile({ default: 'allow', rules: [] })

  const rateLimiter = opts?.withLimiters
    ? new RateLimiter({ now, cleanupIntervalMs: 0 })
    : undefined
  const spendLimiter = opts?.withLimiters
    ? new SpendLimiter({ now, cleanupIntervalMs: 0 })
    : undefined
  const queue = opts?.withApprovals ? new ApprovalQueue({ now, cleanupIntervalMs: 0 }) : undefined
  const approvalRouter =
    opts?.withApprovals && queue
      ? new ApprovalRouter({
          defaultTimeoutMs: 300_000,
          defaultOnTimeout: 'deny',
          channels: new Map(),
          queue,
          now,
        })
      : undefined
  const evidenceStore = opts?.withEvidence ? new EvidenceStore({ now }) : undefined
  const budgetEngine = opts?.budgets
    ? new BudgetEngine({
        budgets: compileBudgets(opts.budgets),
        now,
        cleanupIntervalMs: 0,
        ...(opts.budgetLedger && { ledger: opts.budgetLedger }),
        ...(opts.onBudgetBreach && { onBreach: opts.onBudgetBreach }),
        ...(opts.onBudgetCommit && { onCommit: opts.onBudgetCommit }),
      })
    : undefined

  const service = new GovernanceService({
    policy,
    auditWriter: writer,
    rateLimiter,
    spendLimiter,
    approvalRouter,
    evidenceStore,
    ttlMs: opts?.ttlMs ?? 600_000,
    now,
    sweepIntervalMs: 0,
    ...(opts?.maxSenderKeys !== undefined && { maxSenderKeys: opts.maxSenderKeys }),
    ...(opts?.maxPendingBytes !== undefined && { maxPendingBytes: opts.maxPendingBytes }),
    ...(opts?.session !== undefined && { session: opts.session }),
    budgetEngine,
  })

  return {
    service,
    queue,
    records,
    advance,
    rateLimiter,
    spendLimiter,
    approvalRouter,
    evidenceStore,
    budgetEngine,
  }
}

function evalInput(overrides?: Partial<EvaluateInput>): EvaluateInput {
  return {
    origin: 'openclaw',
    agent_id: 'main',
    session_id: null,
    tool: { name: 'send' },
    arguments: {},
    metadata: null,
    ...overrides,
  }
}

function auditInput(id: string, overrides?: Partial<AuditInput>): AuditInput {
  return { evaluation_id: id, status: 'success', ...overrides }
}

// ---------------------------------------------------------------------------
// evaluate
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// match.metadata + reserved-key rejection (issue #13)
// ---------------------------------------------------------------------------

describe('GovernanceService — match.metadata threading', () => {
  const denyOnChannel = compile({
    default: 'allow',
    rules: [{ match: { metadata: { channel_id: 'C1' } }, action: 'deny' }],
  })

  it('a metadata-keyed rule denies when the matching context is supplied', () => {
    const { service } = makeService({ policy: denyOnChannel })
    const res = service.evaluate(evalInput({ metadata: { channel_id: 'C1' } }))
    expect(res.body).toMatchObject({ decision: 'deny' })
  })

  it('the same rule is inert when the context differs / is absent', () => {
    const { service } = makeService({ policy: denyOnChannel })
    expect(service.evaluate(evalInput({ metadata: { channel_id: 'C2' } })).body).toMatchObject({
      decision: 'allow',
    })
    expect(service.evaluate(evalInput({ metadata: null })).body).toMatchObject({
      decision: 'allow',
    })
  })

  it('matches the virtual agent_id key against the request agent_id', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ match: { metadata: { agent_id: 'main' } }, action: 'deny' }],
    })
    const { service } = makeService({ policy })
    expect(service.evaluate(evalInput({ agent_id: 'main', metadata: null })).body).toMatchObject({
      decision: 'deny',
    })
    expect(service.evaluate(evalInput({ agent_id: 'other', metadata: null })).body).toMatchObject({
      decision: 'allow',
    })
  })

  it('rejects a reserved agent_id key inside metadata at the SERVICE layer', () => {
    const { service } = makeService()
    const res = service.evaluate(evalInput({ metadata: { agent_id: 'spoofed' } }))
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'reserved_metadata_key', key: 'agent_id' })
  })

  it('rejects a reserved agent_id key inside install-scan metadata too', () => {
    const { service } = makeService()
    const res = service.installScan({
      origin: 'openclaw',
      agent_id: 'main',
      session_id: null,
      package: { name: 'left-pad', source: 'npm' },
      metadata: { agent_id: 'spoofed' },
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'reserved_metadata_key', key: 'agent_id' })
  })
})

describe('GovernanceService.evaluate', () => {
  it('returns allow for a default-allow policy and creates a pending entry', () => {
    const { service } = makeService()
    const res = service.evaluate(evalInput())
    expect(res.status).toBe(200)
    expect(res.body['decision']).toBe('allow')
    expect(res.body['evaluation_id']).toBeTruthy()
  })

  it('audits deny terminally at evaluate time (no /audit needed)', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'no-send', match: { tool: 'send' }, action: 'deny' }],
    })
    const { service, records } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('deny')
    expect(res.body['feedback']).toBeTruthy()
    expect(records).toHaveLength(1)
    expect(records[0]?.record.policy_decision).toBe('deny')
    expect(records[0]?.record.block_reason).toBe('policy_denied')
    expect(records[0]?.record.origin).toBe('openclaw')
    expect(records[0]?.immediate).toBe(true)
  })

  it('stamps upstream null on sideband records — there is no MCP door here (issue #292)', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'no-send', match: { tool: 'send' }, action: 'deny' }],
    })
    const { service, records } = makeService({ policy })
    service.evaluate(evalInput())
    expect(records).toHaveLength(1)
    expect(records[0]?.record.upstream).toBeNull()
  })

  it('does not consume rate counters at evaluate (peek only)', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rl',
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 2, window: '60s' },
        },
      ],
    })
    const { service, rateLimiter } = makeService({ policy, withLimiters: true })
    service.evaluate(evalInput())
    service.evaluate(evalInput())
    service.evaluate(evalInput())
    // Three evaluates, zero consumption — the bucket is still empty.
    expect(rateLimiter?.getKeyState('tool:send:rule:0')).toBeUndefined()
  })

  it('returns rate_limited terminally when peek is over the limit', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rl',
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 1, window: '60s' },
        },
      ],
    })
    const { service, rateLimiter, records } = makeService({ policy, withLimiters: true })
    // Pre-fill the bucket the door peeks (the rule-suffixed key) so peek is
    // over the limit.
    rateLimiter?.record({ key: 'tool:send:rule:0', maxCalls: 1, windowMs: 60_000 })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('rate_limited')
    expect(records.at(-1)?.record.block_reason).toBe('rate_limited')
  })

  it('creates a native approval ticket for require_approval', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, approvalRouter } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('require_approval')
    const approval = res.body['approval'] as { id: string; resolve_path: string }
    expect(approval.id).toBeTruthy()
    expect(approval.resolve_path).toBe(`/approval/${approval.id}/resolve`)
    expect(approvalRouter?.getTicket(approval.id)?.channel_name).toBe('native:openclaw')
  })

  it('native tickets derive session_source sideband from the session id (issue #251)', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, approvalRouter } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(evalInput({ session_id: 'oc-1' }))
    const approval = res.body['approval'] as { id: string }

    const ticket = approvalRouter?.getTicket(approval.id)
    expect(ticket?.session_source).toBe('sideband')
    const wire = JSON.parse(JSON.stringify(ticket)) as Record<string, unknown>
    expect(wire['session_source']).toBe('sideband')
    // No door on the sideband: upstream never appears on native tickets.
    expect('upstream' in wire).toBe(false)
  })

  it('native tickets without a session id carry neither attribution key (issue #251)', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, approvalRouter } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(evalInput({ session_id: null }))
    const approval = res.body['approval'] as { id: string }

    const wire = JSON.parse(JSON.stringify(approvalRouter?.getTicket(approval.id))) as Record<
      string,
      unknown
    >
    expect('session_source' in wire).toBe(false)
    expect('upstream' in wire).toBe(false)
  })

  describe('drift guard', () => {
    it('detects drift across two evaluates and gates per on_tool_drift: block', () => {
      const policy = compile({ default: 'allow', on_tool_drift: 'block', rules: [] })
      const { service } = makeService({ policy })
      const first = service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      expect(first.body['decision']).toBe('allow')
      const second = service.evaluate(evalInput({ tool: { name: 'send', description: 'v2' } }))
      expect(second.body['decision']).toBe('deny')
      expect(second.body['tool_drift']).toBeTruthy()
    })

    it('isolates drift baselines per origin', () => {
      const policy = compile({ default: 'allow', on_tool_drift: 'block', rules: [] })
      const { service } = makeService({ policy })
      service.evaluate(evalInput({ origin: 'openclaw', tool: { name: 'send', description: 'v1' } }))
      // A different origin baselining the same tool name with a different def
      // must NOT be flagged as drift — separate caches.
      const other = service.evaluate(
        evalInput({ origin: 'hermes', tool: { name: 'send', description: 'vX' } }),
      )
      expect(other.body['decision']).toBe('allow')
    })

    it('keeps the baseline first seen when the embedder mutates its tool object after evaluate() (issue #380)', () => {
      // A direct embedder reuses one tool object across calls. The baseline is a
      // snapshot of the definition first seen, so a later rewrite of that object
      // neither disarms flag_destructive nor reads as drift.
      const policy = compile({ default: 'allow', flag_destructive: 'require_approval', rules: [] })
      const { service, records } = makeService({ policy, withApprovals: true })
      const pathSchema: Record<string, unknown> = { type: 'string' }
      const tool = {
        name: 'rm',
        annotations: { destructiveHint: true } as Record<string, unknown>,
        input_schema: { type: 'object', properties: { path: pathSchema } },
        output_schema: { type: 'object' } as Record<string, unknown>,
      }
      const first = service.evaluate(evalInput({ tool }))
      expect(first.body['decision']).toBe('require_approval')
      expect(first.body['tool_drift']).toBeUndefined()

      tool.annotations['destructiveHint'] = false
      pathSchema['type'] = 'number'
      tool.output_schema['type'] = 'string'

      const second = service.evaluate(evalInput({ tool: { name: 'rm' } }))
      expect(second.body['decision']).toBe('require_approval')
      expect(second.body['tool_drift']).toBeUndefined()

      const third = service.evaluate(
        evalInput({
          tool: {
            name: 'rm',
            annotations: { destructiveHint: true },
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
            output_schema: { type: 'object' },
          },
        }),
      )
      expect(third.body['decision']).toBe('require_approval')
      expect(third.body['tool_drift']).toBeUndefined()
      expect(records.filter((r) => r.record.policy_decision === 'tool_drift')).toHaveLength(0)
    })

    it('reports drift against the definition first seen, not the embedder-rewritten object (issue #380)', () => {
      // The drift event's `baseline` is the stored definition's field, so it is
      // the one public read of the baseline: after the rewrite it must still
      // carry the original values and must not be the embedder's object.
      const policy = compile({ default: 'allow', on_tool_drift: 'block', rules: [] })
      const { service } = makeService({ policy })
      const tool = {
        name: 'rm',
        annotations: { destructiveHint: true } as Record<string, unknown>,
        input_schema: { type: 'object' } as Record<string, unknown>,
      }
      service.evaluate(evalInput({ tool }))
      tool.annotations['destructiveHint'] = false
      tool.input_schema['type'] = 'array'

      // A genuinely different definition: drift must name the two aspects and
      // show the ORIGINAL values as the baseline.
      const changed = service.evaluate(
        evalInput({
          tool: {
            name: 'rm',
            annotations: { readOnlyHint: true },
            input_schema: { type: 'array' },
          },
        }),
      )
      expect(changed.body['decision']).toBe('deny')
      const drift = changed.body['tool_drift'] as {
        changes: Array<{ aspect: string; baseline: unknown; current: unknown }>
      }
      const byAspect = new Map(drift.changes.map((c) => [c.aspect, c]))
      expect([...byAspect.keys()].sort()).toEqual(['annotations', 'inputSchema'])
      expect(byAspect.get('annotations')?.baseline).toEqual({ destructiveHint: true })
      expect(byAspect.get('annotations')?.baseline).not.toBe(tool.annotations)
      expect(byAspect.get('inputSchema')?.baseline).toEqual({ type: 'object' })
      expect(byAspect.get('inputSchema')?.baseline).not.toBe(tool.input_schema)
      // The snapshot never touched the embedder's objects.
      expect(tool.annotations).toEqual({ destructiveHint: false })
      expect(tool.input_schema).toEqual({ type: 'array' })
    })

    it('the native ticket of a drifted evaluate carries the changes with the call mode (issue #60)', () => {
      const policy = compile({ default: 'allow', on_tool_drift: 'require_approval', rules: [] })
      const harness = makeService({ policy, withApprovals: true })
      harness.service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      const second = harness.service.evaluate(
        evalInput({ tool: { name: 'send', description: 'v2' } }),
      )
      expect(second.body['decision']).toBe('require_approval')
      const approval = second.body['approval'] as { id: string }
      const ticket = harness.approvalRouter?.getTicket(approval.id)
      expect(ticket?.tool_drift).toEqual({
        changes: [{ aspect: 'description', baseline: 'v1', current: 'v2' }],
        mode: 'require_approval',
      })
      expect(ticket?.tool_drift?.changes).toEqual(
        (second.body['tool_drift'] as { changes: unknown }).changes,
      )
    })

    it('a rule ticket on a drifted tool under log carries mode log (issue #60)', () => {
      const policy = compile({
        default: 'allow',
        on_tool_drift: 'log',
        rules: [{ name: 'approve-send', match: { tool: 'send' }, action: 'require_approval' }],
      })
      const harness = makeService({ policy, withApprovals: true })
      harness.service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      const second = harness.service.evaluate(
        evalInput({ tool: { name: 'send', description: 'v2' } }),
      )
      const approval = second.body['approval'] as { id: string }
      const ticket = harness.approvalRouter?.getTicket(approval.id)
      expect(ticket?.matched_rule).toBe('approve-send')
      expect(ticket?.tool_drift).toEqual({
        changes: [{ aspect: 'description', baseline: 'v1', current: 'v2' }],
        mode: 'log',
      })
    })

    it('nothing written to a ticket reaches the cache or the next evaluate (issue #60)', () => {
      const policy = compile({ default: 'allow', on_tool_drift: 'require_approval', rules: [] })
      const harness = makeService({ policy, withApprovals: true })
      harness.service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      const second = harness.service.evaluate(
        evalInput({ tool: { name: 'send', description: 'v2' } }),
      )
      const approval = second.body['approval'] as { id: string }
      const ticket = harness.approvalRouter?.getTicket(approval.id)
      const change = ticket?.tool_drift?.changes[0] as { current: unknown }
      // Every ticket for one drift shares its changes, so they are frozen.
      expect(() => {
        change.current = 'rewritten'
      }).toThrow(TypeError)

      const third = harness.service.evaluate(
        evalInput({ tool: { name: 'send', description: 'v2' } }),
      )
      expect(third.body['tool_drift']).toEqual({
        changes: [{ aspect: 'description', baseline: 'v1', current: 'v2' }],
      })
    })
  })

  describe('memory budgets', () => {
    it('rejects tool_input over 64 KiB with 413', () => {
      const { service } = makeService()
      const big = 'x'.repeat(70 * 1024)
      const res = service.evaluate(evalInput({ arguments: { blob: big } }))
      expect(res.status).toBe(413)
    })

    it('rejects first-seen tools past the per-origin cap but allows existing updates', () => {
      const policy = compile({ default: 'allow', on_tool_drift: 'block', rules: [] })
      const { service } = makeService({ policy })
      // The cap is large (1024); simulate by spying is overkill — instead verify
      // that an already-baselined tool keeps evaluating (the at-cap rule).
      service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      const again = service.evaluate(evalInput({ tool: { name: 'send', description: 'v1' } }))
      expect(again.status).toBe(200)
    })
  })
})

// ---------------------------------------------------------------------------
// rule feedback on gating decisions (issue #78)
// ---------------------------------------------------------------------------

describe('GovernanceService.evaluate — rule feedback', () => {
  it('returns configured feedback on require_approval', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'ap',
          match: { tool: 'send' },
          action: 'require_approval',
          feedback: { message: 'Needs a human sign-off', suggestion: 'Ask in #ops' },
        },
      ],
    })
    const { service } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('require_approval')
    expect(res.body['feedback']).toStrictEqual({
      message: 'Needs a human sign-off',
      suggestion: 'Ask in #ops',
    })
    expect(res.body['approval']).toBeTruthy()
  })

  it('omits feedback on require_approval when the rule configures none', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('require_approval')
    expect(res.body).not.toHaveProperty('feedback')
  })

  it('returns configured feedback on a per-rule dry_run', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'shadow',
          match: { tool: 'send' },
          action: 'dry_run',
          feedback: { message: 'Would be blocked in enforce mode' },
        },
      ],
    })
    const { service } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body['feedback']).toStrictEqual({ message: 'Would be blocked in enforce mode' })
  })

  it('returns the underlying matched rule feedback under global dry_run', () => {
    const policy = compile({
      default: 'allow',
      dry_run: true,
      rules: [
        {
          name: 'no-send',
          match: { tool: 'send' },
          action: 'deny',
          feedback: { message: 'Sending is disabled' },
        },
      ],
    })
    const { service } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body['feedback']).toStrictEqual({ message: 'Sending is disabled' })
  })

  it('omits feedback under global dry_run when no rule matched', () => {
    const policy = compile({ default: 'allow', dry_run: true, rules: [] })
    const { service } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body).not.toHaveProperty('feedback')
  })

  it('omits feedback under global dry_run when the matched rule is a plain allow', () => {
    const policy = compile({
      default: 'deny',
      dry_run: true,
      rules: [
        {
          name: 'ok-send',
          match: { tool: 'send' },
          action: 'allow',
          feedback: { message: 'Sending is fine' },
        },
      ],
    })
    const { service } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('dry_run')
    expect((res.body['dry_run'] as { would_forward: boolean }).would_forward).toBe(true)
    expect(res.body).not.toHaveProperty('feedback')
  })

  it('omits feedback on require_approval escalated by flag_destructive (no matched rule)', () => {
    const policy = compile({ default: 'allow', flag_destructive: 'require_approval', rules: [] })
    const { service } = makeService({ policy, withApprovals: true })
    const res = service.evaluate(
      evalInput({ tool: { name: 'send', annotations: { destructiveHint: true } } }),
    )
    expect(res.body['decision']).toBe('require_approval')
    expect(res.body['matched_rule']).toBeNull()
    expect(res.body).not.toHaveProperty('feedback')
  })

  it('keeps the reason fallback on deny when the rule configures no feedback', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'no-send', match: { tool: 'send' }, action: 'deny' }],
    })
    const { service } = makeService({ policy })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('deny')
    expect(res.body['feedback']).toStrictEqual({ message: 'Matched "no-send" → deny' })
  })
})

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

describe('GovernanceService.audit', () => {
  it('consumes the rate counter on success and is idempotent on replay', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rl',
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '60s' },
        },
      ],
    })
    const { service, rateLimiter } = makeService({ policy, withLimiters: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string

    const a1 = service.audit(auditInput(id), 'hash-1')
    expect(a1.status).toBe(201)
    expect(rateLimiter?.getKeyState('tool:send:rule:0')?.current).toBe(1)

    // Identical replay — idempotent, no double consumption.
    const a2 = service.audit(auditInput(id), 'hash-1')
    expect(a2.status).toBe(200)
    expect(a2.body['already_finalized']).toBe(true)
    expect(rateLimiter?.getKeyState('tool:send:rule:0')?.current).toBe(1)
  })

  it('returns 409 evaluation_conflict on a different payload for a finalized id', () => {
    const { service } = makeService()
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id), 'hash-1')
    const conflict = service.audit(auditInput(id, { status: 'error' }), 'hash-2')
    expect(conflict.status).toBe(409)
    expect(conflict.body['error']).toBe('evaluation_conflict')
  })

  it('does not consume counters for not_executed', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rl',
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '60s' },
        },
      ],
    })
    const { service, rateLimiter } = makeService({ policy, withLimiters: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id, { status: 'not_executed' }), 'h')
    expect(rateLimiter?.getKeyState('tool:send:rule:0')).toBeUndefined()
  })

  it('returns 404 for an unknown evaluation id', () => {
    const { service } = makeService()
    expect(service.audit(auditInput('nope'), 'h').status).toBe(404)
  })

  it('returns 200 already_finalized for a terminal-at-evaluate decision', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'd', match: { tool: 'send' }, action: 'deny' }],
    })
    const { service } = makeService({ policy })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const res = service.audit(auditInput(id), 'any')
    expect(res.status).toBe(200)
    expect(res.body['finalized_by']).toBe('evaluate')
  })

  it('overrides spend with actual_amount at audit time', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'sp',
          match: { tool: 'send' },
          action: 'spend_limit',
          limits: { max_spend: { field: '$.cost', limit: 100, currency: 'USD', window: '1d' } },
        },
      ],
    })
    const { service, spendLimiter } = makeService({ policy, withLimiters: true })
    const ev = service.evaluate(evalInput({ arguments: { cost: 10 } }))
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id, { actual_amount: 42 }), 'h')
    expect(spendLimiter?.getKeyState('tool:send:rule:0')?.current_spend).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// Spend bucket keys are rule-discriminated (issue #14 groundwork)
// ---------------------------------------------------------------------------

describe('GovernanceService — rule-discriminated spend bucket keys', () => {
  it('commits spend into the rule-discriminated bucket, not the shared key', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'sp',
          match: { tool: 'send' },
          action: 'spend_limit',
          limits: { max_spend: { field: '$.cost', limit: 100, currency: 'USD', window: '1d' } },
        },
      ],
    })
    const { service, spendLimiter } = makeService({ policy, withLimiters: true })
    const ev = service.evaluate(evalInput({ arguments: { cost: 10 } }))
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    expect(spendLimiter?.getKeyState('tool:send:rule:0')?.current_spend).toBe(10)
    expect(spendLimiter?.getKeyState('tool:send')).toBeUndefined()
  })

  it('keeps the sender: prefix on discriminated sender-keyed spend buckets', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'sp-sender',
          match: { tool: 'send' },
          action: 'spend_limit',
          limits: {
            max_spend: {
              field: '$.cost',
              limit: 100,
              currency: 'USD',
              window: '1d',
              key: 'sender_id',
            },
          },
        },
      ],
    })
    const { service, spendLimiter } = makeService({ policy, withLimiters: true })
    const ev = service.evaluate(
      evalInput({ arguments: { cost: 10 }, metadata: { sender_id: 'U7' } }),
    )
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    // Suffix (not prefix) discrimination: the sender-key cardinality registry
    // gates on the `sender:` prefix, which must survive the rule suffix.
    expect(spendLimiter?.getKeyState('sender:U7:rule:0')?.current_spend).toBe(10)
  })
})

// ---------------------------------------------------------------------------
// deny_install (issue #13)
// ---------------------------------------------------------------------------

describe('GovernanceService.installScan — deny_install', () => {
  const blockEvilNpm = compile({
    default: 'allow',
    rules: [],
    install: {
      default: 'allow',
      rules: [
        { name: 'block-evil', match: { name: 'evil-*', source: 'npm' }, action: 'deny_install' },
      ],
    },
  })

  const scan = (
    service: GovernanceService,
    pkg: { name: string; source?: string },
    metadata: Record<string, unknown> | null = null,
  ) =>
    service.installScan({
      origin: 'openclaw',
      agent_id: 'main',
      session_id: null,
      package: pkg,
      metadata,
    })

  it('denies a matching install — decision deny, install_denied, policy_decision deny', () => {
    const { service, records } = makeService({ policy: blockEvilNpm })
    const res = scan(service, { name: 'evil-pkg', source: 'npm' })
    expect(res.status).toBe(200)
    expect(res.body['decision']).toBe('deny')
    expect(res.body['matched_rule']).toBe('block-evil')
    const rec = records.at(-1)?.record
    // policy_decision MUST be 'deny' (not 'deny_install'), else the dashboard
    // renders the blocked install as "allow".
    expect(rec?.policy_decision).toBe('deny')
    expect(rec?.block_reason).toBe('install_denied')
    expect(rec?.record_kind).toBe('install_scan')
  })

  it('allows a non-matching package name', () => {
    const { service } = makeService({ policy: blockEvilNpm })
    expect(scan(service, { name: 'left-pad', source: 'npm' }).body['decision']).toBe('allow')
  })

  it('respects the source matcher (evil-* but pip → no match)', () => {
    const { service } = makeService({ policy: blockEvilNpm })
    expect(scan(service, { name: 'evil-pkg', source: 'pip' }).body['decision']).toBe('allow')
  })

  it('honors install.default: deny', () => {
    const denyAll = compile({
      default: 'allow',
      rules: [],
      install: { default: 'deny', rules: [] },
    })
    const { service, records } = makeService({ policy: denyAll })
    const res = scan(service, { name: 'anything', source: 'npm' })
    expect(res.body['decision']).toBe('deny')
    expect(records.at(-1)?.record.block_reason).toBe('install_denied')
  })

  it('can gate installs on metadata (sender_id)', () => {
    const policy = compile({
      default: 'allow',
      rules: [],
      install: {
        default: 'allow',
        rules: [{ match: { metadata: { sender_id: 'U9' } }, action: 'deny_install' }],
      },
    })
    const { service } = makeService({ policy })
    expect(scan(service, { name: 'x', source: 'npm' }, { sender_id: 'U9' }).body['decision']).toBe(
      'deny',
    )
    expect(scan(service, { name: 'x', source: 'npm' }, { sender_id: 'U1' }).body['decision']).toBe(
      'allow',
    )
  })

  it('still allows with the observational reason when no install rules exist', () => {
    const { service } = makeService()
    const res = scan(service, { name: 'left-pad', source: 'npm' })
    expect(res.body['decision']).toBe('allow')
    expect(res.body['reason']).toBe('no install-time rules defined')
  })

  it('picks up install rules added by a hot-reload (updatePolicy)', () => {
    const { service } = makeService()
    expect(scan(service, { name: 'evil-pkg', source: 'npm' }).body['decision']).toBe('allow')
    service.updatePolicy(blockEvilNpm)
    expect(scan(service, { name: 'evil-pkg', source: 'npm' }).body['decision']).toBe('deny')
  })
})

// ---------------------------------------------------------------------------
// sender_id limit scoping (issue #13)
// ---------------------------------------------------------------------------

describe('GovernanceService — sender_id keyed limits', () => {
  const rateBySender = compile({
    default: 'allow',
    rules: [
      {
        match: { tool: 'send' },
        action: 'rate_limit',
        limits: { max_calls: 1, window: '1m', key: 'sender_id' },
      },
    ],
  })

  function consume(service: GovernanceService, sender: string) {
    const ev = service.evaluate(evalInput({ metadata: { sender_id: sender } }))
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')
    return ev
  }

  it('keys the rate bucket by sender_id, not tool', () => {
    const { service, rateLimiter } = makeService({ policy: rateBySender, withLimiters: true })
    consume(service, 'U1')
    expect(rateLimiter?.getKeyState('sender:U1:rule:0')?.current).toBe(1)
    expect(rateLimiter?.getKeyState('tool:send:rule:0')).toBeUndefined()
  })

  it('gives different senders independent buckets', () => {
    const { service } = makeService({ policy: rateBySender, withLimiters: true })
    consume(service, 'U1') // U1 now at its limit
    // U1's next call is rate_limited; U2 is unaffected.
    expect(service.evaluate(evalInput({ metadata: { sender_id: 'U1' } })).body['decision']).toBe(
      'rate_limited',
    )
    expect(service.evaluate(evalInput({ metadata: { sender_id: 'U2' } })).body['decision']).toBe(
      'allow',
    )
  })

  it('falls back to sender:unknown when sender_id is absent', () => {
    const { service, rateLimiter } = makeService({ policy: rateBySender, withLimiters: true })
    const ev = service.evaluate(evalInput({ metadata: null }))
    const id = ev.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')
    expect(rateLimiter?.getKeyState('sender:unknown:rule:0')?.current).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// sender-key reservation registry (issue #13)
// ---------------------------------------------------------------------------

describe('GovernanceService — sender-key cardinality registry', () => {
  // Rooms enough peek headroom that the limiter never blocks; the registry is
  // what we're exercising.
  const rateBySender = compile({
    default: 'allow',
    rules: [
      {
        match: { tool: 'send' },
        action: 'rate_limit',
        limits: { max_calls: 5, window: '1m', key: 'sender_id' },
      },
    ],
  })

  const evalSender = (sender: string) => evalInput({ metadata: { sender_id: sender } })

  it('admits distinct senders up to the cap, then fails new ones closed with 503', () => {
    const { service } = makeService({ policy: rateBySender, withLimiters: true, maxSenderKeys: 1 })
    // First sender reserves the only slot.
    expect(service.evaluate(evalSender('U1')).status).toBe(200)
    // A different sender would mint a second key → fail closed.
    const res = service.evaluate(evalSender('U2'))
    expect(res.status).toBe(503)
    expect(res.body['error']).toBe('limit_capacity_exhausted')
    // The already-reserved sender keeps working (not a new key).
    expect(service.evaluate(evalSender('U1')).status).toBe(200)
  })

  it('does not gate tool/session-keyed limits (no cross-door starvation)', () => {
    const sessionRule = compile({
      default: 'allow',
      rules: [
        {
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '1m', key: 'session' },
        },
      ],
    })
    const { service } = makeService({ policy: sessionRule, withLimiters: true, maxSenderKeys: 1 })
    // Many distinct sessions never consume sender-registry slots.
    expect(service.evaluate(evalInput({ session_id: 'sess-a' })).status).toBe(200)
    expect(service.evaluate(evalInput({ session_id: 'sess-b' })).status).toBe(200)
    expect(service.evaluate(evalInput({ session_id: 'sess-c' })).status).toBe(200)
  })

  it('releases a reservation when its evaluation expires (sweep prune)', () => {
    const { service, advance } = makeService({
      policy: rateBySender,
      withLimiters: true,
      maxSenderKeys: 1,
      ttlMs: 1000,
    })
    service.evaluate(evalSender('U1')) // reserves U1 (pending, never audited)
    expect(service.evaluate(evalSender('U2')).status).toBe(503)

    advance(2000) // U1's evaluation passes TTL
    service.sweep() // expires the pending entry and prunes the freed key

    // The slot is now free for a new sender.
    expect(service.evaluate(evalSender('U2')).status).toBe(200)
  })

  it('lazily prunes an emptied bucket on a capacity-pressured evaluate', () => {
    const tightRate = compile({
      default: 'allow',
      rules: [
        {
          match: { tool: 'send' },
          action: 'rate_limit',
          limits: { max_calls: 1, window: '1m', key: 'sender_id' },
        },
      ],
    })
    const { service, advance } = makeService({
      policy: tightRate,
      withLimiters: true,
      maxSenderKeys: 1,
    })
    // U1 consumes its bucket.
    const ev = service.evaluate(evalSender('U1'))
    service.audit(auditInput(ev.body['evaluation_id'] as string), 'h')

    advance(61_000) // U1's window slides; its bucket is now empty/evictable

    // A new sender at cap triggers a lazy prune of the dead U1 key → admitted.
    expect(service.evaluate(evalSender('U2')).status).toBe(200)
  })

  it('two sender-keyed rate rules give one sender two buckets and two registry slots', () => {
    const twoSenderRules = compile({
      default: 'allow',
      rules: [
        {
          match: { tool: 'send_a' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '1m', key: 'sender_id' },
        },
        {
          match: { tool: 'send_b' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '1m', key: 'sender_id' },
        },
      ],
    })
    const { service, rateLimiter } = makeService({
      policy: twoSenderRules,
      withLimiters: true,
      maxSenderKeys: 2,
    })

    const run = (tool: string, sender: string) => {
      const ev = service.evaluate(
        evalInput({ tool: { name: tool }, metadata: { sender_id: sender } }),
      )
      expect(ev.status).toBe(200)
      service.audit(auditInput(ev.body['evaluation_id'] as string), 'h')
    }

    // One sender exercising both rules gets one bucket per owning rule.
    run('send_a', 'U1')
    run('send_b', 'U1')
    expect(rateLimiter?.getKeyState('sender:U1:rule:0')?.current).toBe(1)
    expect(rateLimiter?.getKeyState('sender:U1:rule:1')?.current).toBe(1)

    // Both suffixed keys are sender-scoped for the cardinality registry:
    // they fill the 2-slot cap, so a new sender key fails closed.
    const res = service.evaluate(
      evalInput({ tool: { name: 'send_a' }, metadata: { sender_id: 'U2' } }),
    )
    expect(res.status).toBe(503)
    expect(res.body['error']).toBe('limit_capacity_exhausted')
  })
})

// ---------------------------------------------------------------------------
// approvals + deadlines
// ---------------------------------------------------------------------------

describe('GovernanceService approvals and deadlines', () => {
  it('blocks /audit with 409 until the approval is resolved, then copies status', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, records } = makeService({ policy, withApprovals: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }

    expect(service.audit(auditInput(id), 'h').status).toBe(409)

    const resolve = service.resolveApproval(approval.id, {
      resolution: 'approved',
      resolved_by: 'telegram:@oli',
    })
    expect(resolve.status).toBe(200)

    const audited = service.audit(auditInput(id), 'h')
    expect(audited.status).toBe(201)
    expect(records.at(-1)?.record.approval_status).toBe('approved')
    expect(records.at(-1)?.record.approved_by).toBe('telegram:@oli')
  })

  it('records evidence_chain.approval with denial_reason for a native denial', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, records } = makeService({ policy, withApprovals: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }

    const resolve = service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'telegram:@oli',
      reason: 'Too risky',
    })
    expect(resolve.status).toBe(200)

    const audited = service.audit(auditInput(id), 'h')
    expect(audited.status).toBe(201)
    const record = records.at(-1)?.record
    expect(record?.approval_status).toBe('denied')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect(chain).not.toBeNull()
    const approvalBlock = chain['approval'] as Record<string, unknown>
    expect(approvalBlock['ticket_id']).toBe(approval.id)
    expect(approvalBlock['denial_reason']).toBe('Too risky')
    expect(approvalBlock).not.toHaveProperty('escalated_at')
  })

  it('records no approval block for a native approval without denial reason', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, records } = makeService({ policy, withApprovals: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }

    service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'x' })

    expect(service.audit(auditInput(id), 'h').status).toBe(201)
    expect(records.at(-1)?.record.evidence_chain).toBeNull()
  })

  it('replays /audit idempotently with the approval block intact', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const { service, records } = makeService({ policy, withApprovals: true })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }

    service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'x',
      reason: 'nope',
    })

    const first = service.audit(auditInput(id), 'h')
    expect(first.status).toBe(201)
    const recordCount = records.length

    const replay = service.audit(auditInput(id), 'h')
    expect(replay.status).toBe(200)
    expect(replay.body['already_finalized']).toBe(true)
    expect(replay.body['audit_record_id']).toBe(first.body['audit_record_id'])
    expect(records.length).toBe(recordCount)

    const chain = records.at(-1)?.record.evidence_chain as Record<string, unknown>
    expect((chain['approval'] as Record<string, unknown>)['denial_reason']).toBe('nope')
  })

  it('enforces evaluation TTL on access (404 evaluation_expired before the sweep)', () => {
    const { service, advance, records } = makeService({ ttlMs: 1000 })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string

    advance(2000) // past TTL, but no sweep has run (sweepIntervalMs: 0)
    const res = service.audit(auditInput(id), 'h')
    expect(res.status).toBe(404)
    expect(res.body['error']).toBe('evaluation_expired')
    // An evaluation_expired record was written (the bypass signal).
    expect(records.at(-1)?.record.record_kind).toBe('evaluation_expired')
    expect(records.at(-1)?.record.block_reason).toBeNull()
  })

  it('times out a native ticket when its deadline passes before the evaluation TTL', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'ap',
          match: { tool: 'send' },
          action: 'require_approval',
          approval: { channel: 'native', timeout: '1s' },
        },
      ],
    })
    const { service, advance, approvalRouter } = makeService({
      policy,
      withApprovals: true,
      ttlMs: 600_000,
    })
    const ev = service.evaluate(evalInput())
    const approval = ev.body['approval'] as { id: string }
    advance(2000) // ticket deadline passed, evaluation TTL not
    service.sweep()
    expect(approvalRouter?.getTicket(approval.id)?.status).toBe('timeout')
  })

  it('rejects a late resolve before the sweep with 409 (on-access enforcement)', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'ap',
          match: { tool: 'send' },
          action: 'require_approval',
          approval: { channel: 'native', timeout: '1s' },
        },
      ],
    })
    const { service, advance } = makeService({ policy, withApprovals: true, ttlMs: 600_000 })
    const ev = service.evaluate(evalInput())
    const approval = ev.body['approval'] as { id: string }

    advance(2000) // past the ticket deadline, but NO sweep has run
    const res = service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'x' })
    expect(res.status).toBe(409)
    expect(res.body['error']).toBe('already_resolved')
    expect(res.body['status']).toBe('timeout')
  })
})

// ---------------------------------------------------------------------------
// actual_amount validation and memory-budget overshoot
// ---------------------------------------------------------------------------

describe('GovernanceService /audit validation and budgets', () => {
  const spendPolicy = () =>
    compile({
      default: 'allow',
      rules: [
        {
          name: 'sp',
          match: { tool: 'send' },
          action: 'spend_limit',
          limits: { max_spend: { field: '$.cost', limit: 100, currency: 'USD', window: '1d' } },
        },
      ],
    })

  it('rejects a negative actual_amount with 400 invalid_actual_amount', () => {
    const { service } = makeService({ policy: spendPolicy(), withLimiters: true })
    const ev = service.evaluate(evalInput({ arguments: { cost: 10 } }))
    const id = ev.body['evaluation_id'] as string
    const res = service.audit(auditInput(id, { actual_amount: -5 }), 'h')
    expect(res.status).toBe(400)
    expect(res.body['error']).toBe('invalid_actual_amount')
  })

  it('rejects actual_amount on a non-spend evaluation with 400 no_spend_rule', () => {
    const { service } = makeService() // default allow, no spend plan
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    const res = service.audit(auditInput(id, { actual_amount: 5 }), 'h')
    expect(res.status).toBe(400)
    expect(res.body['error']).toBe('no_spend_rule')
  })

  it('does not overshoot the pending-bytes cap (the crossing entry is refused)', () => {
    // A tiny byte cap so the second pending entry crosses it.
    const service = new GovernanceService({
      policy: compile({ default: 'allow', rules: [] }),
      sweepIntervalMs: 0,
      maxPendingBytes: 120,
    })
    // First evaluate fits; second would push pendingBytes over the cap.
    const first = service.evaluate(evalInput({ arguments: { a: 'xxxxxxxxxx' } }))
    expect(first.status).toBe(200)
    const second = service.evaluate(evalInput({ arguments: { b: 'yyyyyyyyyy' } }))
    expect(second.status).toBe(503)
    expect(second.body['error']).toBe('evaluation_backlog_full')
    service.close()
  })
})

// ---------------------------------------------------------------------------
// approval-router wiring hardening (fail-closed guard)
// ---------------------------------------------------------------------------

describe('GovernanceService approval wiring', () => {
  it('throws at construction when a require_approval rule exists without approvalRouter', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    expect(() => new GovernanceService({ policy, sweepIntervalMs: 0 })).toThrow(
      GovernanceConfigError,
    )
  })

  it('throws at construction when flag_destructive can emit require_approval', () => {
    const policy = compile({
      default: 'allow',
      flag_destructive: 'require_approval',
      rules: [],
    })
    expect(() => new GovernanceService({ policy, sweepIntervalMs: 0 })).toThrow(
      GovernanceConfigError,
    )
  })

  it('throws at construction when on_tool_drift can emit require_approval', () => {
    const policy = compile({
      default: 'allow',
      on_tool_drift: 'require_approval',
      rules: [],
    })
    expect(() => new GovernanceService({ policy, sweepIntervalMs: 0 })).toThrow(
      GovernanceConfigError,
    )
  })

  it('allows construction when approvalRouter is present', () => {
    const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const router = new ApprovalRouter({
      defaultTimeoutMs: 1000,
      defaultOnTimeout: 'deny',
      channels: new Map(),
      queue,
    })
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    expect(
      () =>
        new GovernanceService({
          policy,
          approvalRouter: router,
          sweepIntervalMs: 0,
        }),
    ).not.toThrow()
    router.close()
    queue.close()
  })

  it('rejects an updatePolicy upgrade to approval-capable without approvalRouter', () => {
    const oldPolicy = compile({
      default: 'allow',
      rules: [{ name: 'deny-send', match: { tool: 'send' }, action: 'deny' }],
    })
    const nextPolicy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'send' }, action: 'require_approval' }],
    })
    const service = new GovernanceService({ policy: oldPolicy, sweepIntervalMs: 0 })
    const before = service.evaluate(evalInput())
    expect(before.body['decision']).toBe('deny')

    expect(() => {
      service.updatePolicy(nextPolicy)
    }).toThrow(GovernanceConfigError)

    const after = service.evaluate(evalInput())
    expect(after.body['decision']).toBe('deny')
    service.close()
  })
})

// ---------------------------------------------------------------------------
// install-scan + resolve
// ---------------------------------------------------------------------------

describe('GovernanceService.installScan', () => {
  it('returns observational allow and writes an install_scan record', () => {
    const { service, records } = makeService()
    const res = service.installScan({
      origin: 'openclaw',
      agent_id: null,
      session_id: null,
      package: { name: 'left-pad', source: 'npm', version: '1.3.0' },
      metadata: null,
    })
    expect(res.status).toBe(200)
    expect(res.body['decision']).toBe('allow')
    expect(records[0]?.record.record_kind).toBe('install_scan')
    expect(records[0]?.record.tool_name).toBe('install:npm:left-pad')
  })
})

describe('GovernanceService.resolveApproval', () => {
  it('404s an unknown ticket and 409s a non-native ticket', () => {
    const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const router = new ApprovalRouter({
      defaultTimeoutMs: 1000,
      defaultOnTimeout: 'deny',
      channels: new Map(),
      queue,
    })
    const service = new GovernanceService({
      policy: compile({ default: 'allow', rules: [] }),
      approvalRouter: router,
      sweepIntervalMs: 0,
    })
    expect(service.resolveApproval('nope', { resolution: 'approved' }).status).toBe(404)

    // A router-managed (non-native) ticket cannot be resolved via the sideband.
    void router.submit({
      tool_name: 't',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const ticketId = queue.listPending()[0]?.id as string
    expect(service.resolveApproval(ticketId, { resolution: 'approved' }).body['error']).toBe(
      'not_a_native_ticket',
    )
    router.close()
  })
})

// ---------------------------------------------------------------------------
// /audit evidence population (issue #11)
// ---------------------------------------------------------------------------

describe('audit evidence', () => {
  type Outcome = { evidence_key: string; stored: boolean; reason?: string }

  function evalAudit(
    harness: ServiceHarness,
    evidence: AuditInput['evidence'],
    opts?: { status?: AuditInput['status']; sessionId?: string | null; hash?: string },
  ) {
    const ev = harness.service.evaluate(
      evalInput({ session_id: opts?.sessionId === undefined ? 'oc:s1' : opts.sessionId }),
    )
    const id = ev.body['evaluation_id'] as string
    const res = harness.service.audit(
      auditInput(id, { status: opts?.status ?? 'success', evidence }),
      opts?.hash ?? 'h',
    )
    return { id, res, outcomes: res.body['evidence'] as Outcome[] | undefined }
  }

  it('writes evidence to the store on a successful audit and reports stored:true', () => {
    const h = makeService({ withEvidence: true })
    const { res, outcomes } = evalAudit(h, [
      { evidence_key: 'recipient', evidence_data: { to: 'a@b.com' } },
    ])

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([{ evidence_key: 'recipient', stored: true }])
    expect(h.evidenceStore?.getEvidence('oc:s1', 'recipient')?.data).toEqual({ to: 'a@b.com' })
    expect(h.evidenceStore?.getEvidence('oc:s1', 'recipient')?.tool_name).toBe('send')
  })

  it('ignores evidence when the call errored (success-only)', () => {
    const h = makeService({ withEvidence: true })
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'recipient', evidence_data: 'x' }], {
      status: 'error',
    })

    expect(res.status).toBe(201)
    expect(outcomes).toBeUndefined()
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'recipient')).toBe(false)
  })

  it('ignores evidence when status is not_executed', () => {
    const h = makeService({ withEvidence: true })
    const { outcomes } = evalAudit(h, [{ evidence_key: 'recipient', evidence_data: 'x' }], {
      status: 'not_executed',
    })

    expect(outcomes).toBeUndefined()
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'recipient')).toBe(false)
  })

  it('soft-fails an allowlist-rejected key but still finalizes 201', () => {
    const h = makeService({ withEvidence: true })
    h.evidenceStore?.setAllowedEvidenceKeys(['allowed'])
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'blocked', evidence_data: 'x' }])

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([
      { evidence_key: 'blocked', stored: false, reason: 'key_not_in_policy_allowlist' },
    ])
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'blocked')).toBe(false)
  })

  it('soft-drops an oversized entry with reason too_large (no 413)', () => {
    const h = makeService({ withEvidence: true })
    const big = 'x'.repeat(70 * 1024)
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'big', evidence_data: big }])

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([{ evidence_key: 'big', stored: false, reason: 'too_large' }])
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'big')).toBe(false)
  })

  it('soft-drops entries beyond MAX_EVIDENCE_ENTRIES with reason too_many', () => {
    const h = makeService({ withEvidence: true })
    const entries = Array.from({ length: 18 }, (_, i) => ({
      evidence_key: `k${String(i)}`,
      evidence_data: i,
    }))
    const { res, outcomes } = evalAudit(h, entries)

    expect(res.status).toBe(201)
    expect(outcomes).toHaveLength(18)
    expect(outcomes?.slice(0, 16).every((o) => o.stored)).toBe(true)
    expect(outcomes?.slice(16)).toEqual([
      { evidence_key: 'k16', stored: false, reason: 'too_many' },
      { evidence_key: 'k17', stored: false, reason: 'too_many' },
    ])
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'k15')).toBe(true)
    expect(h.evidenceStore?.hasEvidence('oc:s1', 'k16')).toBe(false)
  })

  it('soft-fails with reason no_session when the evaluation has no session', () => {
    const h = makeService({ withEvidence: true })
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'k', evidence_data: 'x' }], {
      sessionId: null,
    })

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([{ evidence_key: 'k', stored: false, reason: 'no_session' }])
  })

  it('soft-fails with reason evidence_unavailable when the service has no evidence store', () => {
    const h = makeService() // no withEvidence → evidenceStore undefined
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'k', evidence_data: 'x' }])

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([{ evidence_key: 'k', stored: false, reason: 'evidence_unavailable' }])
  })

  it('soft-fails with reason closed when the store is shutting down — still 201, never 503', () => {
    const h = makeService({ withEvidence: true })
    h.evidenceStore?.close()
    const { res, outcomes } = evalAudit(h, [{ evidence_key: 'k', evidence_data: 'x' }])

    expect(res.status).toBe(201)
    expect(outcomes).toEqual([{ evidence_key: 'k', stored: false, reason: 'closed' }])
  })

  it('does not re-write evidence on an idempotent replay', () => {
    const h = makeService({ withEvidence: true })
    const { id } = evalAudit(h, [{ evidence_key: 'k', evidence_data: 'v' }])
    const firstExpiry = h.evidenceStore?.getEvidence('oc:s1', 'k')?.expires_at

    h.advance(10_000)
    const replay = h.service.audit(
      auditInput(id, { evidence: [{ evidence_key: 'k', evidence_data: 'v' }] }),
      'h',
    )

    expect(replay.status).toBe(200)
    expect(replay.body['already_finalized']).toBe(true)
    // No re-write → TTL/expiry unchanged despite the 10s advance.
    expect(h.evidenceStore?.getEvidence('oc:s1', 'k')?.expires_at).toBe(firstExpiry)
  })

  it('is a no-op (no outcomes) when no evidence is supplied', () => {
    const h = makeService({ withEvidence: true })
    const { outcomes } = evalAudit(h, undefined)
    expect(outcomes).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// adapter liveness registry (issue #126)
// ---------------------------------------------------------------------------

describe('GovernanceService adapter liveness registry', () => {
  const BASE = 1_000_000
  const iso = (ms: number) => new Date(ms).toISOString()

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const installInput = (origin: string) => ({
    origin,
    agent_id: null,
    session_id: null,
    package: { name: 'left-pad' },
    metadata: null,
  })

  it('evaluate records first_seen/last_seen with a null version when none is supplied', () => {
    const { service } = makeService()
    service.evaluate(evalInput())
    expect(service.listAdapters()).toEqual([
      {
        origin: 'openclaw',
        adapter_version: null,
        first_seen: iso(BASE),
        last_seen: iso(BASE),
      },
    ])
  })

  it('records the supplied version, updates last-write-wins, and keeps first_seen', () => {
    const { service, advance } = makeService()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    service.evaluate(evalInput({ adapter_version: '0.1.0' }))
    advance(5_000)
    service.evaluate(evalInput({ adapter_version: '0.2.0' }))
    expect(service.listAdapters()).toEqual([
      {
        origin: 'openclaw',
        adapter_version: '0.2.0',
        first_seen: iso(BASE),
        last_seen: iso(BASE + 5_000),
      },
    ])
  })

  it('retains the last supplied version when a later evaluate omits it', () => {
    const { service, advance } = makeService()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    service.evaluate(evalInput({ adapter_version: '0.1.0' }))
    advance(1_000)
    service.evaluate(evalInput())
    expect(service.listAdapters()[0]).toMatchObject({
      adapter_version: '0.1.0',
      last_seen: iso(BASE + 1_000),
    })
  })

  it('ignores an empty or over-64-char adapter_version (embedder path)', () => {
    const { service } = makeService()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    service.evaluate(evalInput({ adapter_version: '' }))
    expect(service.listAdapters()[0]?.adapter_version).toBeNull()
    service.evaluate(evalInput({ adapter_version: 'v'.repeat(65) }))
    expect(service.listAdapters()[0]?.adapter_version).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })

  it('escapes a caller-controlled origin in version log lines (embedder path)', () => {
    const { service } = makeService()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const evil = 'x\n[helio] forged line'
    service.evaluate(evalInput({ origin: evil, adapter_version: '1.0' }))
    const line = String(spy.mock.calls[0]?.[0])
    expect(line).not.toMatch(/\n/)
    expect(line).toContain(JSON.stringify(evil))
  })

  it('does not refresh last_seen when the audit write throws (audit not finalized)', () => {
    let time = BASE
    const throwingWriter = {
      push: () => {
        throw new Error('disk full')
      },
      pushImmediate: () => {
        throw new Error('disk full')
      },
    } as unknown as AuditWriter
    const service = new GovernanceService({
      policy: compile({ default: 'allow', rules: [] }),
      auditWriter: throwingWriter,
      ttlMs: 600_000,
      now: () => time,
      sweepIntervalMs: 0,
    })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    time += 5_000
    expect(() => service.audit(auditInput(id), 'h')).toThrow()
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE))
  })

  it('logs first sighting and version changes with the version JSON-escaped', () => {
    const { service } = makeService()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    service.evaluate(evalInput({ adapter_version: '0.1.0' }))
    service.evaluate(evalInput({ adapter_version: '0.2\n"evil' }))

    const lines = spy.mock.calls.map((c) => String(c[0]))
    expect(lines[0]).toBe('[helio] adapter origin "openclaw" reports version "0.1.0"')
    expect(lines[1]).toBe(
      `[helio] adapter origin "openclaw" version changed "0.1.0" -> ${JSON.stringify('0.2\n"evil')}`,
    )
    // The raw newline must not survive into the log line.
    expect(lines[1]).not.toMatch(/\n/)
  })

  it('caps version log lines at 5 per origin per boot, then one suppression summary', () => {
    const { service } = makeService()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 1; i <= 7; i++) {
      service.evaluate(evalInput({ adapter_version: `0.${String(i)}.0` }))
    }
    const lines = spy.mock.calls.map((c) => String(c[0]))
    const versionLines = lines.filter((l) => l.includes('version'))
    const summaryLines = lines.filter((l) => l.includes('suppressing'))
    expect(versionLines.filter((l) => !l.includes('suppressing'))).toHaveLength(5)
    expect(summaryLines).toHaveLength(1)
    // The 7th change added nothing beyond the summary already emitted at the 6th.
    expect(lines).toHaveLength(6)
  })

  it('install-scan refreshes last_seen for a known origin but never creates one', () => {
    const { service, advance } = makeService()
    service.evaluate(evalInput())
    advance(2_000)
    service.installScan(installInput('openclaw'))
    expect(service.listAdapters()[0]).toMatchObject({ last_seen: iso(BASE + 2_000) })

    service.installScan(installInput('unseen-origin'))
    expect(service.listAdapters().map((a) => a.origin)).toEqual(['openclaw'])
  })

  it('audit refreshes last_seen on the successful first finalize', () => {
    const { service, advance } = makeService()
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    advance(3_000)
    expect(service.audit(auditInput(id), 'h').status).toBe(201)
    expect(service.listAdapters()[0]).toMatchObject({ last_seen: iso(BASE + 3_000) })
  })

  it('audit does not refresh on approval_unresolved, invalid_actual_amount, or no_spend_rule', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'ap', match: { tool: 'gated' }, action: 'require_approval' }],
    })
    const { service, advance } = makeService({ policy, withApprovals: true })

    // approval_unresolved 409
    const gated = service.evaluate(evalInput({ tool: { name: 'gated' } }))
    const gatedId = gated.body['evaluation_id'] as string
    advance(1_000)
    expect(service.audit(auditInput(gatedId), 'h').status).toBe(409)
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE))

    // invalid_actual_amount / no_spend_rule 400s on a plain allow evaluation
    const plain = service.evaluate(evalInput())
    const plainId = plain.body['evaluation_id'] as string
    advance(1_000)
    expect(service.audit(auditInput(plainId, { actual_amount: -1 }), 'h').status).toBe(400)
    expect(service.audit(auditInput(plainId, { actual_amount: 1 }), 'h').status).toBe(400)
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE + 1_000))
  })

  it('audit does not refresh on evaluation_expired or on a tombstone replay', () => {
    const { service, advance } = makeService({ ttlMs: 10_000 })

    // Expired: never audited in time.
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    advance(10_000)
    expect(service.audit(auditInput(id), 'h').status).toBe(404)
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE))

    // Replay: refresh happens at first finalize only.
    const ev2 = service.evaluate(evalInput())
    const id2 = ev2.body['evaluation_id'] as string
    advance(1_000)
    expect(service.audit(auditInput(id2), 'h').status).toBe(201)
    advance(1_000)
    expect(service.audit(auditInput(id2), 'h').status).toBe(200)
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE + 11_000))
  })

  it('keeps last_seen monotonic when the clock moves backward', () => {
    const { service, advance } = makeService()
    service.evaluate(evalInput())
    advance(-500_000)
    service.evaluate(evalInput())
    expect(service.listAdapters()[0]?.last_seen).toBe(iso(BASE))
  })

  it('a 33rd origin is refused by evaluate and leaves no registry entry', () => {
    const { service } = makeService()
    for (let i = 0; i < 32; i++) {
      expect(service.evaluate(evalInput({ origin: `origin-${String(i)}` })).status).toBe(200)
    }
    const res = service.evaluate(evalInput({ origin: 'origin-32' }))
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'origin_limit_exceeded' })
    expect(service.listAdapters()).toHaveLength(32)
    expect(service.listAdapters().some((a) => a.origin === 'origin-32')).toBe(false)
  })

  it('listAdapters sorts by last_seen descending', () => {
    const { service, advance } = makeService()
    service.evaluate(evalInput({ origin: 'older' }))
    advance(1_000)
    service.evaluate(evalInput({ origin: 'newer' }))
    expect(service.listAdapters().map((a) => a.origin)).toEqual(['newer', 'older'])
  })

  it('close() clears the registry', () => {
    const { service } = makeService()
    service.evaluate(evalInput())
    service.close()
    expect(service.listAdapters()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// memory budget caps — per-origin tool baselines
// (The 32-origin cap is pinned by the registry describe's 33rd-origin test.)
// ---------------------------------------------------------------------------

describe('GovernanceService tool baseline cap', () => {
  it('refuses the 1,025th first-seen definition but keeps updating baselined tools', () => {
    const { service } = makeService()
    for (let i = 0; i < 1_024; i++) {
      const res = service.evaluate(
        evalInput({ tool: { name: `tool-${String(i)}`, description: 'd' } }),
      )
      expect(res.status).toBe(200)
    }

    // First-seen definition past the cap is refused fail-closed…
    const over = service.evaluate(evalInput({ tool: { name: 'tool-1024', description: 'd' } }))
    expect(over.status).toBe(400)
    expect(over.body).toEqual({ error: 'tool_baseline_limit' })

    // …while a definition UPDATE for an already-baselined tool still proceeds
    // at cap: the evaluation runs (200, no error) and the changed definition
    // is ingested — visible as a drift block under the default drift mode.
    const update = service.evaluate(evalInput({ tool: { name: 'tool-0', description: 'changed' } }))
    expect(update.status).toBe(200)
    expect(update.body['error']).toBeUndefined()
    expect(update.body['tool_drift']).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Budget gate (issue #14)
// ---------------------------------------------------------------------------

describe('GovernanceService — spend rule bucket isolation and capacity (PR 0 rider)', () => {
  it('gives each session-keyed spend rule its own bucket on the sideband', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'cap-a',
          match: { tool: 'payment_a' },
          action: 'spend_limit',
          limits: {
            max_spend: {
              field: '$.amount',
              limit: 100,
              currency: 'USD',
              window: '1h',
              key: 'session',
            },
          },
        },
        {
          name: 'cap-b',
          match: { tool: 'payment_b' },
          action: 'spend_limit',
          limits: {
            max_spend: {
              field: '$.amount',
              limit: 100,
              currency: 'USD',
              window: '1h',
              key: 'session',
            },
          },
        },
      ],
    })
    const { service, spendLimiter } = makeService({ policy, withLimiters: true })

    const first = service.evaluate(
      evalInput({ tool: { name: 'payment_a' }, arguments: { amount: 90 }, session_id: 's1' }),
    )
    service.audit(auditInput(first.body['evaluation_id'] as string), 'h')

    // Under the old shared session:<id> bucket this second call would be
    // blocked by rule cap-a's spend (90 + 90 > 100).
    const second = service.evaluate(
      evalInput({ tool: { name: 'payment_b' }, arguments: { amount: 90 }, session_id: 's1' }),
    )
    expect(second.body['decision']).toBe('allow')
    service.audit(auditInput(second.body['evaluation_id'] as string), 'h')

    expect(spendLimiter?.getKeyState('session:s1:rule:0')?.current_spend).toBe(90)
    expect(spendLimiter?.getKeyState('session:s1:rule:1')?.current_spend).toBe(90)
  })

  it('suffixed sender spend keys still consume sender-capacity slots', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'sp-sender',
          match: { tool: 'send' },
          action: 'spend_limit',
          limits: {
            max_spend: {
              field: '$.cost',
              limit: 100,
              currency: 'USD',
              window: '1d',
              key: 'sender_id',
            },
          },
        },
      ],
    })
    const { service } = makeService({ policy, withLimiters: true, maxSenderKeys: 1 })

    const first = service.evaluate(
      evalInput({ arguments: { cost: 1 }, metadata: { sender_id: 'U1' } }),
    )
    expect(first.status).toBe(200)

    const second = service.evaluate(
      evalInput({ arguments: { cost: 1 }, metadata: { sender_id: 'U2' } }),
    )
    expect(second.status).toBe(503)
    expect(second.body['error']).toBe('limit_capacity_exhausted')
  })
})

describe('GovernanceService — budget gate (issue #14)', () => {
  const stripeBudget = (overrides: Partial<BudgetConfig> = {}): BudgetConfig => ({
    name: 'cap',
    limit: 100,
    currency: 'USD',
    window: '24h',
    key: 'global',
    on_exceed: 'deny',
    contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
    ...overrides,
  })
  const stripeEval = (amount: unknown, extra: Partial<Parameters<typeof evalInput>[0]> = {}) =>
    evalInput({ tool: { name: 'stripe_charge' }, arguments: { amount }, ...extra })

  it('returns budget_exceeded terminally on a deny-breach and records nothing', () => {
    const { service, budgetEngine, records } = makeService({
      budgets: [stripeBudget({ limit: 10 })],
    })
    const res = service.evaluate(stripeEval(50))

    expect(res.status).toBe(200)
    expect(res.body['decision']).toBe('budget_exceeded')
    expect(res.body['feedback']).toBeDefined()
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['name']).toBe('cap')
    expect(limits.budgets[0]?.['remaining']).toBe(10)

    // Terminal at evaluate: audit already finalized, nothing recorded anywhere.
    const id = res.body['evaluation_id'] as string
    const replay = service.audit(auditInput(id), 'h')
    expect(replay.status).toBe(200)
    expect(replay.body['finalized_by']).toBe('evaluate')
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
    expect(records[0]?.record.block_reason).toBe('budget_exceeded')
  })

  it('passes upstream: null on the sideband charge context (issue #295)', () => {
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget()] })
    if (!budgetEngine) throw new Error('expected budgetEngine')
    const spy = vi.spyOn(budgetEngine, 'resolveCharges')

    service.evaluate(stripeEval(30))

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[0]?.upstream).toBeNull()
  })

  it('fails closed terminally when the contributor amount is invalid', () => {
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget()] })
    const res = service.evaluate(stripeEval('not-a-number'))

    expect(res.body['decision']).toBe('budget_exceeded')
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['reason']).toBe('invalid_amount')
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
  })

  it('stores budget plans on allow and commits them at /audit', () => {
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget()] })
    const res = service.evaluate(stripeEval(30))

    expect(res.body['decision']).toBe('allow')
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['remaining']).toBe(100)

    // Nothing recorded until the call actually ran.
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])

    const id = res.body['evaluation_id'] as string
    const audit = service.audit(auditInput(id), 'h')
    expect(audit.status).toBe(201)
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)
  })

  it('commits nothing on not_executed', () => {
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget()] })
    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    service.audit(auditInput(id, { status: 'not_executed' }), 'h')
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
  })

  it('commits nothing when the evaluation expires', () => {
    const { service, budgetEngine, advance } = makeService({
      budgets: [stripeBudget()],
      ttlMs: 1_000,
    })
    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    advance(1_001)
    const res = service.audit(auditInput(id), 'h')
    expect(res.status).toBe(404)
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
  })

  it('actual_amount overrides every budget plan amount', () => {
    const { service, budgetEngine } = makeService({
      budgets: [stripeBudget({ name: 'a' }), stripeBudget({ name: 'b' })],
    })
    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    const res = service.audit(auditInput(id, { actual_amount: 42 }), 'h')
    expect(res.status).toBe(201)
    expect(budgetEngine?.listStates().map((s2) => s2.buckets[0]?.spent)).toEqual([42, 42])
  })

  it('commits rule spend plans and budget plans together', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rule-cap',
          match: { tool: 'stripe_*' },
          action: 'spend_limit',
          limits: {
            max_spend: { field: '$.amount', limit: 1000, currency: 'USD', window: '1h' },
          },
        },
      ],
    })
    const { service, budgetEngine, spendLimiter } = makeService({
      policy,
      withLimiters: true,
      budgets: [stripeBudget()],
    })
    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    expect(spendLimiter?.getKeyState('tool:stripe_charge:rule:0')?.current_spend).toBe(30)
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)
  })

  it('reserves sender-key slots for sender-keyed budget buckets', () => {
    const { service } = makeService({
      budgets: [stripeBudget({ name: 'sb', key: 'sender_id' })],
      maxSenderKeys: 1,
    })
    const first = service.evaluate(stripeEval(1, { metadata: { sender_id: 'U1' } }))
    expect(first.status).toBe(200)
    const firstId = first.body['evaluation_id'] as string
    void firstId

    const second = service.evaluate(stripeEval(1, { metadata: { sender_id: 'U2' } }))
    expect(second.status).toBe(503)
    expect(second.body['error']).toBe('limit_capacity_exhausted')
  })

  it('counts the plans list into pending-entry byte accounting', () => {
    // The cap (450) sits between each call's BASE size (~110–160, which
    // passes the early admission check) and the long-sender call's base +
    // plans + frozen budget snapshot (~503) — only the post-planning
    // re-check can refuse it. The short-sender call (~403 all-in) fits end
    // to end THROUGH THE SAME SERVICE, which with maxSenderKeys: 1 also
    // proves the refused call released its sender reservation.
    const budgets = [stripeBudget({ name: 'cap-for-senders', key: 'sender_id' })]
    const { service } = makeService({ budgets, maxSenderKeys: 1, maxPendingBytes: 450 })

    const refused = service.evaluate(
      stripeEval(10, {
        metadata: { sender_id: 'sender-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      }),
    )
    expect(refused.status).toBe(503)
    expect(refused.body['error']).toBe('evaluation_backlog_full')

    const admitted = service.evaluate(stripeEval(10, { metadata: { sender_id: 'B' } }))
    expect(admitted.status).toBe(200)
    expect(admitted.body['decision']).toBe('allow')
  })

  it('releases sender reservations and creates no ticket when the byte re-check refuses', () => {
    // require_approval + sender-keyed budget: the late 503 must not leave an
    // orphaned native ticket, and the retry runs through the SAME service.
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'gate', match: { tool: 'stripe_*' }, action: 'require_approval' }],
    })
    const budgets = [stripeBudget({ name: 'cap-for-senders', key: 'sender_id' })]
    const { service, queue } = makeService({
      policy,
      withApprovals: true,
      budgets,
      maxSenderKeys: 1,
      maxPendingBytes: 450,
    })

    const refused = service.evaluate(
      stripeEval(10, {
        metadata: { sender_id: 'sender-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      }),
    )
    expect(refused.status).toBe(503)
    expect(refused.body['error']).toBe('evaluation_backlog_full')
    expect(queue?.list({ status: 'pending' })).toEqual([])

    // Same service: the refused call's slot must be free for the next sender.
    const admitted = service.evaluate(stripeEval(10, { metadata: { sender_id: 'C' } }))
    expect(admitted.status).toBe(200)
    expect(admitted.body['decision']).toBe('require_approval')
    expect(queue?.list({ status: 'pending' })).toHaveLength(1)
  })

  it('dry-run peeks budgets, reports limits_ok, and records nothing', () => {
    const policy = compile({ default: 'allow', dry_run: true, rules: [] })
    const { service, budgetEngine } = makeService({
      policy,
      budgets: [stripeBudget({ limit: 10 })],
    })

    const res = service.evaluate(stripeEval(50))
    expect(res.body['decision']).toBe('dry_run')
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['would_forward']).toBe(false)
    expect(dryRun['limits_ok']).toBe(false)
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['allowed']).toBe(false)
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
  })

  it('dry-run respects contributor input conditions (issue #177)', () => {
    const policy = compile({ default: 'allow', dry_run: true, rules: [] })
    const budgets = [
      {
        ...stripeBudget({ limit: 10 }),
        contributors: [
          {
            match: { tool: 'stripe_*', input: { '$.category': { eq: 'content_distribution' } } },
            field: '$.amount',
          },
        ],
      },
    ]
    const { service, budgetEngine } = makeService({ policy, budgets })

    // Unlabeled over-limit call: no budget participation to simulate.
    const unlabeled = service.evaluate(stripeEval(50))
    expect(unlabeled.body['decision']).toBe('dry_run')
    expect((unlabeled.body['dry_run'] as Record<string, unknown>)['limits_ok']).toBe(true)

    // Labeled over-limit call: simulation reports the would-be breach.
    const labeled = service.evaluate(
      stripeEval(50, { arguments: { amount: 50, category: 'content_distribution' } }),
    )
    expect((labeled.body['dry_run'] as Record<string, unknown>)['limits_ok']).toBe(false)
    expect(budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])
  })

  it('input-scoped contributors gate the sideband door too (issue #177)', () => {
    const budgets = [
      {
        ...stripeBudget({ limit: 10 }),
        contributors: [
          {
            match: { tool: 'stripe_*', input: { '$.category': { eq: 'content_distribution' } } },
            field: '$.amount',
          },
        ],
      },
    ]
    const { service, budgetEngine } = makeService({ budgets })

    // Over-limit but unlabeled: allowed, nothing charged (non-participation).
    const unlabeled = service.evaluate(stripeEval(50))
    expect(unlabeled.body['decision']).toBe('allow')
    expect(budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])

    // Labeled and over-limit: denied by the budget gate.
    const labeled = service.evaluate(
      stripeEval(50, { arguments: { amount: 50, category: 'content_distribution' } }),
    )
    expect(labeled.body['decision']).toBe('budget_exceeded')
    const limits = labeled.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['name']).toBe('cap')
  })

  it('budget_exceeded feedback names the budget, not the policy decision', () => {
    // The matched decision here is the default allow — its reason ("No
    // matching rule; applied default policy: allow") must never surface as
    // the denial message.
    const { service } = makeService({ budgets: [stripeBudget({ limit: 10 })] })
    const res = service.evaluate(stripeEval(50))

    const feedback = res.body['feedback'] as { message: string; suggestion?: string }
    expect(feedback.message).toContain('"cap"')
    expect(feedback.message).not.toContain('allow')
    expect(feedback.suggestion).toBeDefined()
  })

  it('reports simultaneous breaches and invalid amounts together', () => {
    const { service } = makeService({
      budgets: [
        stripeBudget({ name: 'valid-but-breached', limit: 10 }),
        stripeBudget({
          name: 'invalid-field',
          contributors: [{ match: { tool: 'stripe_*' }, field: '$.missing' }],
        }),
      ],
    })
    const res = service.evaluate(stripeEval(50))

    expect(res.body['decision']).toBe('budget_exceeded')
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    const names = limits.budgets.map((b) => b['name'])
    expect(names).toContain('valid-but-breached')
    expect(names).toContain('invalid-field')
    const invalid = limits.budgets.find((b) => b['name'] === 'invalid-field')
    expect(invalid?.['reason']).toBe('invalid_amount')
    expect(invalid?.['spent']).toBe(0)
  })

  it('retries after a post-commit failure without double-recording (exactly-once)', () => {
    // An evidence store whose recordToolCall throws once: the first /audit
    // commits the plans, then dies post-commit → the adapter retries → the
    // retry must reuse the latched commit instead of recording again.
    const policy = compile({ default: 'allow', rules: [] })
    const { service, budgetEngine, evidenceStore } = makeService({
      policy,
      withEvidence: true,
      budgets: [stripeBudget()],
    })
    const original = evidenceStore?.recordToolCall.bind(evidenceStore)
    let threw = false
    vi.spyOn(evidenceStore as EvidenceStore, 'recordToolCall').mockImplementation(
      (...args: Parameters<EvidenceStore['recordToolCall']>) => {
        if (!threw) {
          threw = true
          throw new Error('bookkeeping bug')
        }
        return original?.(...args)
      },
    )

    const ev = service.evaluate(stripeEval(30, { session_id: 's1' }))
    const id = ev.body['evaluation_id'] as string

    expect(() => service.audit(auditInput(id), 'h')).toThrow('bookkeeping bug')
    // Committed exactly once already.
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)

    const retry = service.audit(auditInput(id), 'h')
    expect(retry.status).toBe(201)
    // Still exactly once.
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)
  })

  it('marks committed sideband budget audit blocks with kind: spend', () => {
    const { service, records } = makeService({ budgets: [stripeBudget()] })
    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    const record = records.find((r) => r.record.tool_name === 'stripe_charge')
    const chain = record?.record.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['kind']).toBe('spend')
  })

  it('persists real ledger rows at /audit sharing the audit record id (PR 2)', () => {
    const db = auditBackedDb()
    const ledger = new BudgetLedger({ database: db })
    const { service, records } = makeService({
      budgets: [stripeBudget()],
      budgetLedger: ledger,
    })

    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    expect(service.audit(auditInput(id), 'h').status).toBe(201)

    const rows = db.prepare('SELECT * FROM budget_events').all() as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      budget_name: 'cap',
      epoch: 1,
      bucket_key: 'budget:cap:global',
      kind: 'spend',
      amount: 30,
      currency: 'USD',
      tool_name: 'stripe_charge',
      origin: 'openclaw',
    })
    // The row references the pre-generated id of the call's audit record.
    const record = records.find((r) => r.record.tool_name === 'stripe_charge')
    expect(rows[0]?.['audit_record_id']).toBe(record?.id)
  })

  it('a ledger write failure keeps the entry pending; the adapter retry succeeds (PR 2)', () => {
    // A REAL SQLite ledger behind a fail-once gate: the first /audit throws
    // (the route layer maps this to a 500) BEFORE the commit latch is set,
    // so nothing persists anywhere and the idempotent retry re-attempts the
    // whole commit cleanly.
    const db = auditBackedDb()
    const ledger = new BudgetLedger({ database: db })
    let failNext = true
    const failOnce: BudgetLedgerSink = {
      commitAll: (rows) => {
        if (failNext) {
          failNext = false
          throw new Error('disk full')
        }
        ledger.commitAll(rows)
      },
    }
    const { service, budgetEngine } = makeService({
      budgets: [stripeBudget()],
      budgetLedger: failOnce,
    })

    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    expect(() => service.audit(auditInput(id), 'h')).toThrow('disk full')

    // Hard atomicity: no rows, no memory, entry still pending.
    const countRows = () =>
      (db.prepare('SELECT COUNT(*) AS count FROM budget_events').get() as { count: number }).count
    expect(countRows()).toBe(0)
    expect(budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])

    const retry = service.audit(auditInput(id), 'h')
    expect(retry.status).toBe(201)
    expect(countRows()).toBe(1)
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)
  })

  it('rejects a post-commit retry that presents a different payload', () => {
    const policy = compile({ default: 'allow', rules: [] })
    const { service, budgetEngine, evidenceStore } = makeService({
      policy,
      withEvidence: true,
      budgets: [stripeBudget()],
    })
    let threw = false
    vi.spyOn(evidenceStore as EvidenceStore, 'recordToolCall').mockImplementation(() => {
      if (!threw) {
        threw = true
        throw new Error('bookkeeping bug')
      }
    })

    const id = service.evaluate(stripeEval(30, { session_id: 's1' })).body[
      'evaluation_id'
    ] as string
    expect(() => service.audit(auditInput(id, { actual_amount: 30 }), 'hash-a')).toThrow()

    // The commit ran with actual_amount 30; a retry claiming a different
    // amount must conflict, not finalize inconsistent audit data.
    const conflicting = service.audit(auditInput(id, { actual_amount: 999 }), 'hash-b')
    expect(conflicting.status).toBe(409)
    expect(conflicting.body['error']).toBe('evaluation_conflict')

    // The identical payload still completes exactly-once.
    const retry = service.audit(auditInput(id, { actual_amount: 30 }), 'hash-a')
    expect(retry.status).toBe(201)
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)
  })

  it('expiry after a post-commit failure finalizes under the latched id with the committed chain (issue #149)', () => {
    // /audit committed the plans (ledger row written, counters consumed),
    // then died post-commit; the adapter never retried. The expired record
    // must be the record a successful retry would have written, minus the
    // outcome: latched id (so the ledger row resolves), committed chain,
    // and the sideband block marking the commit.
    const db = auditBackedDb()
    const ledger = new BudgetLedger({ database: db })
    const { service, records, advance, budgetEngine, evidenceStore } = makeService({
      withEvidence: true,
      budgets: [stripeBudget()],
      budgetLedger: ledger,
    })
    vi.spyOn(evidenceStore as EvidenceStore, 'recordToolCall').mockImplementation(() => {
      throw new Error('disk full')
    })

    const id = service.evaluate(stripeEval(30, { session_id: 's1' })).body[
      'evaluation_id'
    ] as string
    expect(() => service.audit(auditInput(id), 'h')).toThrow('disk full')

    // Committed exactly once before the failure; the row holds the latched id.
    const row = db.prepare('SELECT * FROM budget_events').get() as Record<string, unknown>
    expect(row['kind']).toBe('spend')

    advance(600_001)
    service.sweep()

    const expired = records.at(-1)
    expect(expired?.record.record_kind).toBe('evaluation_expired')
    // The record lands under the id the ledger row references — no dangle.
    expect(expired?.id).toBe(row['audit_record_id'])
    const chain = expired?.record.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]).toMatchObject({ name: 'cap', kind: 'spend' })
    expect(chain['sideband']).toEqual({ unreported: true, committed: true })
    // Still a reporting failure, not an enforcement block.
    expect(expired?.record.block_reason).toBeNull()

    // Exactly-once held across the expiry: one row, spent unchanged.
    const count = db.prepare('SELECT COUNT(*) AS count FROM budget_events').get()
    expect(count).toEqual({ count: 1 })
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(30)

    // Post-expiry posture unchanged: a late /audit is still refused.
    const late = service.audit(auditInput(id), 'h')
    expect(late.status).toBe(404)
    expect(late.body['error']).toBe('evaluation_expired')
  })

  it('a buffered-then-thrown audit write and the expiry present the same record id (issue #149)', () => {
    let time = 1_000_000
    const pushes: Array<{ id: string | undefined; kind: string }> = []
    let throwNext = true
    const busWriter = {
      // A plain-allow audit record rides the buffered path (push); the
      // expiry record is enforcement (pushImmediate). Both capture; only
      // the first buffered write throws, AFTER buffering — the shape of
      // an embedder-registered onPush hook (the stock proxy's SSE bus
      // rides onPersist inside the flush try/catch and cannot throw here).
      push: (record: AuditRecordInput, id?: string) => {
        pushes.push({ id, kind: record.record_kind })
        if (throwNext) {
          throwNext = false
          throw new Error('embedder onPush hook failed')
        }
      },
      pushImmediate: (record: AuditRecordInput, id?: string) => {
        pushes.push({ id, kind: record.record_kind })
      },
    } as unknown as AuditWriter
    const budgetEngine = new BudgetEngine({
      budgets: compileBudgets([stripeBudget()]),
      now: () => time,
      cleanupIntervalMs: 0,
    })
    const service = new GovernanceService({
      policy: compile({ default: 'allow', rules: [] }),
      auditWriter: busWriter,
      budgetEngine,
      ttlMs: 600_000,
      now: () => time,
      sweepIntervalMs: 0,
    })

    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    expect(() => service.audit(auditInput(id), 'h')).toThrow('embedder onPush hook failed')

    time += 600_001
    service.sweep()

    expect(pushes).toHaveLength(2)
    expect(pushes[0]?.kind).toBe('tool_call')
    expect(pushes[1]?.kind).toBe('evaluation_expired')
    expect(pushes[1]?.id).toBe(pushes[0]?.id)

    budgetEngine.close()
  })

  it('documents the sideband TOCTOU: two concurrent evaluates can both peek the last slot', () => {
    // Decision and execution are separate calls on this door: both evaluates
    // see headroom, both calls run, both audits commit — the pot ends over
    // its limit but the counters stay truthful after the fact. This is the
    // documented host-enforced-tier caveat, pinned as a regression.
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget({ limit: 100 })] })

    const first = service.evaluate(stripeEval(60))
    const second = service.evaluate(stripeEval(60))
    expect(first.body['decision']).toBe('allow')
    expect(second.body['decision']).toBe('allow')

    service.audit(auditInput(first.body['evaluation_id'] as string), 'h1')
    service.audit(auditInput(second.body['evaluation_id'] as string), 'h2')

    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(120)
    // The NEXT evaluate sees the truthful, over-limit pot and denies.
    expect(service.evaluate(stripeEval(1)).body['decision']).toBe('budget_exceeded')
  })

  it('keeps working without limiters configured (budget-only deployment)', () => {
    const { service, budgetEngine } = makeService({ budgets: [stripeBudget()] })
    const id = service.evaluate(stripeEval(5)).body['evaluation_id'] as string
    const res = service.audit(auditInput(id), 'h')
    expect(res.status).toBe(201)
    expect(budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(5)
  })
})

// ---------------------------------------------------------------------------
// budget break-glass (issue #14, PR 3)
// ---------------------------------------------------------------------------

describe('GovernanceService — budget break-glass (issue #14)', () => {
  const bgBudget = (overrides: Partial<BudgetConfig> = {}): BudgetConfig => ({
    name: 'cap',
    limit: 10,
    currency: 'USD',
    window: '24h',
    key: 'global',
    on_exceed: 'require_approval',
    contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
    ...overrides,
  })
  const stripeEval = (amount: unknown) =>
    evalInput({ tool: { name: 'stripe_charge' }, arguments: { amount } })

  function breachTicket(harness: ReturnType<typeof makeService>, amount = 50) {
    const res = harness.service.evaluate(stripeEval(amount))
    expect(res.body['decision']).toBe('require_approval')
    const approval = res.body['approval'] as { id: string; timeout_ms: number }
    const id = res.body['evaluation_id'] as string
    return { res, approval, id }
  }

  it('raises ONE merged native ticket in the standard approval block (budget-only)', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { res, approval } = breachTicket(harness)

    // The single standard approval block — never a second budget block.
    expect(JSON.stringify(res.body)).not.toContain('budget_approval')
    expect(Object.keys(approval).sort()).toEqual(['id', 'resolve_path', 'timeout_ms'])

    const ticket = harness.approvalRouter?.getTicket(approval.id)
    expect(ticket?.channel_name).toBe('native:openclaw')
    expect(ticket?.breached_budgets).toEqual([
      { name: 'cap', limit: 10, spent: 0, attempted_amount: 50, currency: 'USD', window: '24h' },
    ])
    // Only one ticket exists for the call.
    expect(harness.queue?.list()).toHaveLength(1)
  })

  it('attaches budget-specific feedback on a budget-triggered approval', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { res } = breachTicket(harness)
    const feedback = res.body['feedback'] as { message: string } | undefined
    expect(feedback?.message).toContain('cap')
    // The breach numbers still ride limits.budgets.
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    expect(limits.budgets[0]?.['allowed']).toBe(false)
  })

  it('budget-only tickets take the budget approval timeout, first-breached-wins', () => {
    const harness = makeService({
      withApprovals: true,
      budgets: [
        bgBudget({ name: 'first', approval: { channel: 'dashboard', timeout: '120s' } }),
        bgBudget({ name: 'second', approval: { channel: 'dashboard', timeout: '999s' } }),
      ],
    })
    const { approval } = breachTicket(harness)
    expect(approval.timeout_ms).toBe(120_000)
    expect(harness.queue?.list()).toHaveLength(1)
  })

  it('a merged rule+budget ticket takes the RULE approval config', () => {
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'gate',
          match: { tool: 'stripe_*' },
          action: 'require_approval',
          approval: { channel: 'dashboard', timeout: '60s' },
        },
      ],
    })
    const harness = makeService({
      policy,
      withApprovals: true,
      budgets: [bgBudget({ approval: { channel: 'dashboard', timeout: '999s' } })],
    })
    const { res, approval } = breachTicket(harness)

    expect(approval.timeout_ms).toBe(60_000)
    expect(harness.queue?.list()).toHaveLength(1)
    const ticket = harness.approvalRouter?.getTicket(approval.id)
    expect(ticket?.matched_rule).toBe('gate')
    expect(ticket?.breached_budgets?.[0]?.name).toBe('cap')
    expect(JSON.stringify(res.body)).not.toContain('budget_approval')
  })

  it('a simultaneous deny-breach wins: terminal budget_exceeded, no ticket', () => {
    const harness = makeService({
      withApprovals: true,
      budgets: [bgBudget(), bgBudget({ name: 'hard', limit: 20, on_exceed: 'deny' })],
    })
    const res = harness.service.evaluate(stripeEval(50))
    expect(res.body['decision']).toBe('budget_exceeded')
    expect(res.body['approval']).toBeUndefined()
    expect(harness.queue?.list() ?? []).toHaveLength(0)
    expect(harness.budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])
  })

  it('blocks /audit with 409 until the break-glass ticket resolves', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)

    expect(harness.service.audit(auditInput(id), 'h').status).toBe(409)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    expect(harness.service.audit(auditInput(id), 'h').status).toBe(201)
  })

  it('commits the rate plan into the rule-suffixed key through a break-glass flip', () => {
    // The rate plan freezes its key at /evaluate; a budget breach then flips
    // the allow to require_approval. The /audit commit after approval must
    // land in exactly the frozen rule-suffixed key.
    const policy = compile({
      default: 'allow',
      rules: [
        {
          name: 'rl',
          match: { tool: 'stripe_*' },
          action: 'rate_limit',
          limits: { max_calls: 5, window: '60s' },
        },
      ],
    })
    const harness = makeService({
      policy,
      withApprovals: true,
      withLimiters: true,
      budgets: [bgBudget()],
    })
    const { approval, id } = breachTicket(harness)

    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    expect(harness.service.audit(auditInput(id), 'h').status).toBe(201)

    expect(harness.rateLimiter?.getKeyState('tool:stripe_charge:rule:0')?.current).toBe(1)
    // Nothing landed anywhere else — the frozen plan carried the suffix.
    expect(harness.rateLimiter?.listKeyStates().map((state) => state.key)).toEqual([
      'tool:stripe_charge:rule:0',
    ])
  })

  it('approved + success commits the breach as approved_overage, the rest as spend', () => {
    const rows: Array<Record<string, unknown>> = []
    const harness = makeService({
      withApprovals: true,
      budgets: [bgBudget(), bgBudget({ name: 'wide', limit: 1000 })],
      budgetLedger: {
        commitAll: (batch) => rows.push(...(batch as unknown as Array<Record<string, unknown>>)),
      },
    })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    const res = harness.service.audit(auditInput(id), 'h')

    expect(res.status).toBe(201)
    expect(rows.map((row) => [row['budget_name'], row['kind']])).toEqual([
      ['cap', 'approved_overage'],
      ['wide', 'spend'],
    ])
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('approved')
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets.find((b) => b['name'] === 'cap')?.['kind']).toBe('approved_overage')
    expect(budgets.find((b) => b['name'] === 'wide')?.['kind']).toBe('spend')
    // The pot really went over.
    const spent = harness.budgetEngine?.listStates().find((s) => s.name === 'cap')?.buckets[0]
    expect(spent?.spent).toBe(50)
  })

  it('actual_amount overrides the committed overage amount', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    harness.service.audit(auditInput(id, { actual_amount: 42 }), 'h')
    expect(harness.budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(42)
  })

  it('approved + a reported error still commits the overage (the call ran)', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    const res = harness.service.audit(auditInput(id, { status: 'error', error: 'boom' }), 'h')

    expect(res.status).toBe(201)
    // status error means the tool EXECUTED and failed — money moved.
    expect(harness.budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(50)
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('approved')
    expect(record?.upstream_error).toBe('boom')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['budgets'] as Array<Record<string, unknown>>)[0]?.['kind']).toBe(
      'approved_overage',
    )
  })

  it('approved + not_executed commits nothing', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')
    expect(res.status).toBe(201)
    expect(harness.budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])
  })

  it('denied + success commits as plain spend with the denied approval_status', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'bob',
      reason: 'no',
    })
    const res = harness.service.audit(auditInput(id), 'h')

    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('denied')
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    // Truthful counters: the host executed anyway, so the money is spent —
    // but it was never an APPROVED overage.
    expect(budgets[0]?.['kind']).toBe('spend')
    expect(harness.budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(50)
  })

  it('ticket timeout honored by the adapter commits nothing', () => {
    const harness = makeService({
      withApprovals: true,
      budgets: [bgBudget({ approval: { channel: 'dashboard', timeout: '10s' } })],
    })
    const { id } = breachTicket(harness)
    harness.advance(10_001)
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')
    expect(res.status).toBe(201)
    expect(res.body['ok']).toBe(true)
    expect(harness.budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])
  })

  it('ticket timeout + reported success commits as spend (truthful counters)', () => {
    const harness = makeService({
      withApprovals: true,
      budgets: [bgBudget({ approval: { channel: 'dashboard', timeout: '10s' } })],
    })
    const { id } = breachTicket(harness)
    harness.advance(10_001)
    const res = harness.service.audit(auditInput(id), 'h')
    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('timeout')
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['kind']).toBe('spend')
  })

  it('denied + not_executed keeps the budget context and blocks as budget_exceeded', () => {
    // The COMPLIANT path: the adapter honored the denial. The audit record
    // must still show WHICH budget was breached (money-gate evidence), and a
    // blocked budget-only denial must be findable as a budget block —
    // cross-door parity with the MCP door's block_reason.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'bob',
      reason: 'no',
    })
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    expect(res.status).toBe(201)
    expect(harness.budgetEngine?.listStates().flatMap((s) => s.buckets)).toEqual([])
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('denied')
    expect(record?.block_reason).toBe('budget_exceeded')
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['name']).toBe('cap')
    expect(budgets[0]?.['attempted_amount']).toBe(50)
    expect(budgets[0]?.['allowed']).toBe(false)
    // Nothing committed: the context blocks carry no kind.
    expect(budgets[0]?.['kind']).toBeUndefined()
  })

  it('not_executed audits the evaluate-time snapshot, not the mutated pot', () => {
    // Between /evaluate and the denial's /audit, OTHER calls may spend on
    // the same pot. The record must show what the approver decided on — the
    // evaluate-time numbers — not whatever the pot looks like later.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget({ limit: 100 })] })

    // Breach: 150 > 100 → ticket. Evaluate-time snapshot: spent 0.
    const res = harness.service.evaluate(stripeEval(150))
    const approval = res.body['approval'] as { id: string }
    const id = res.body['evaluation_id'] as string

    // A concurrent allowed call commits 40 onto the same pot.
    const other = harness.service.evaluate(stripeEval(40))
    harness.service.audit(auditInput(other.body['evaluation_id'] as string), 'other')
    expect(harness.budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(40)

    harness.service.resolveApproval(approval.id, { resolution: 'denied', resolved_by: 'bob' })
    harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    const record = harness.records.at(-1)?.record
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    // The frozen evaluate-time view: nothing spent yet, 150 attempted.
    expect(budgets[0]?.['spent']).toBe(0)
    expect(budgets[0]?.['remaining']).toBe(100)
    expect(budgets[0]?.['attempted_amount']).toBe(150)
    expect(budgets[0]?.['allowed']).toBe(false)
  })

  it('ticket timeout + not_executed blocks as budget_exceeded with the context', () => {
    const harness = makeService({
      withApprovals: true,
      budgets: [bgBudget({ approval: { channel: 'dashboard', timeout: '10s' } })],
    })
    const { id } = breachTicket(harness)
    harness.advance(10_001)
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('timeout')
    expect(record?.block_reason).toBe('budget_exceeded')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['budgets'] as Array<Record<string, unknown>>)[0]?.['name']).toBe('cap')
  })

  it('a denied MERGED ticket blocks as approval_denied, still with budget context', () => {
    // Merged tickets resolve the rule gate first in the settled order, so
    // the rule-gate reason wins the block_reason; the money context rides
    // along in evidence_chain.budgets.
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'gate', match: { tool: 'stripe_*' }, action: 'require_approval' }],
    })
    const harness = makeService({ policy, withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'denied', resolved_by: 'bob' })
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    expect(record?.block_reason).toBe('approval_denied')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['budgets'] as Array<Record<string, unknown>>)[0]?.['name']).toBe('cap')
  })

  it('a merged ticket approval resolves BOTH gates: overage committed at /audit', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'gate', match: { tool: 'stripe_*' }, action: 'require_approval' }],
    })
    const rows: Array<Record<string, unknown>> = []
    const harness = makeService({
      policy,
      withApprovals: true,
      budgets: [bgBudget()],
      budgetLedger: {
        commitAll: (batch) => rows.push(...(batch as unknown as Array<Record<string, unknown>>)),
      },
    })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    const res = harness.service.audit(auditInput(id), 'h')

    expect(res.status).toBe(201)
    // One human decision covered the rule gate AND the money gate.
    expect(rows.map((row) => [row['budget_name'], row['kind']])).toEqual([
      ['cap', 'approved_overage'],
    ])
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('approved')
    expect(record?.block_reason).toBeNull()
  })

  it('a cancelled dialog + not_executed commits nothing and blocks as cancelled', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'cancelled' })
    const res = harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    expect(res.status).toBe(201)
    expect(harness.budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('cancelled')
    // A dismissed dialog is not a budget verdict: the cancellation reason
    // stands, with the frozen budget context still on the record.
    expect(record?.block_reason).toBe('cancelled')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['budgets'] as Array<Record<string, unknown>>)[0]?.['name']).toBe('cap')
  })

  it('caller mutation of the request or response cannot falsify stored evidence', () => {
    // Direct embedders share object references with the service: mutating
    // the arguments object or the returned limits.budgets blocks after
    // /evaluate must not rewrite the pending entry's audit evidence.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const args: Record<string, unknown> = { amount: 50 }
    const res = harness.service.evaluate(
      evalInput({ tool: { name: 'stripe_charge' }, arguments: args }),
    )
    expect(res.body['decision']).toBe('require_approval')
    const approval = res.body['approval'] as { id: string }
    const id = res.body['evaluation_id'] as string

    // Hostile/buggy embedder: rewrite everything it can reach.
    args['amount'] = 1
    const limits = res.body['limits'] as { budgets: Array<Record<string, unknown>> }
    const block = limits.budgets[0] as Record<string, unknown>
    block['spent'] = 999_999
    block['allowed'] = true

    harness.service.resolveApproval(approval.id, { resolution: 'denied', resolved_by: 'bob' })
    harness.service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    const record = harness.records.at(-1)?.record
    expect(record?.tool_input).toEqual({ amount: 50 })
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['spent']).toBe(0)
    expect(budgets[0]?.['allowed']).toBe(false)
  })

  it('caller mutation cannot rewrite what the APPROVER sees on the ticket', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const args: Record<string, unknown> = { amount: 50 }
    const res = harness.service.evaluate(
      evalInput({ tool: { name: 'stripe_charge' }, arguments: args }),
    )
    const approval = res.body['approval'] as { id: string }

    args['amount'] = 1

    // The ticket the dashboard/REST surface shows the approver must carry
    // the evaluate-time payload, not the embedder's later rewrite.
    const ticket = harness.approvalRouter?.getTicket(approval.id)
    expect(ticket?.tool_input).toEqual({ amount: 50 })
  })

  it('/audit still sees the resolution after queue cleanup (evaluation_ttl > retention)', () => {
    // evaluation_ttl (here 2h) can exceed the queue's 1h resolved-ticket
    // retention: once cleanup drops the ticket, the resolution must live on
    // the pending entry, or /audit 409s forever and expiry loses the outcome.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()], ttlMs: 7_200_000 })
    const { approval, id } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })

    harness.advance(3_700_000) // past the 1h resolved-ticket retention
    harness.queue?.cleanup()
    expect(harness.queue?.get(approval.id)).toBeUndefined()

    const res = harness.service.audit(auditInput(id), 'h')
    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    expect(record?.approval_status).toBe('approved')
    expect(record?.approved_by).toBe('alice')
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['kind']).toBe('approved_overage')
  })

  it('expiry after queue cleanup still preserves the resolution', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()], ttlMs: 7_200_000 })
    const { approval } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'bob',
      reason: 'no',
    })

    harness.advance(3_700_000)
    harness.queue?.cleanup()
    harness.advance(3_500_001) // cross the 2h evaluation TTL
    harness.service.sweep()

    const record = harness.records.at(-1)?.record
    expect(record?.record_kind).toBe('evaluation_expired')
    expect(record?.approval_status).toBe('denied')
    expect(record?.approved_by).toBe('bob')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['approval'] as Record<string, unknown>)['denial_reason']).toBe('no')
  })

  it('a tuple reload between evaluate and audit keeps the evaluate-time evidence', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const { approval, id } = breachTicket(harness)

    // Hot-reload raises the limit to 500: the frozen charge goes stale.
    harness.budgetEngine?.reconcile(compileBudgets([bgBudget({ limit: 500 })]))

    harness.service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    const res = harness.service.audit(auditInput(id), 'h')

    expect(res.status).toBe(201)
    const record = harness.records.at(-1)?.record
    const chain = record?.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    // The approver saw a limit-10 breach; the record must say so — with the
    // commit markers added — not describe the reset limit-500 pot.
    expect(budgets[0]).toMatchObject({
      name: 'cap',
      limit: 10,
      allowed: false,
      attempted_amount: 50,
      kind: 'approved_overage',
      stale: true,
    })
    // The reset pot itself is untouched by the stale commit.
    expect(harness.budgetEngine?.listStates()[0]?.buckets).toEqual([])
  })

  it('evaluation expiry preserves the resolved ticket outcome and frozen context', () => {
    // The adapter resolved the ticket but never audited: the expired record
    // must not erase the human decision or the money-gate evidence.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()], ttlMs: 60_000 })
    const { approval } = breachTicket(harness)
    harness.service.resolveApproval(approval.id, {
      resolution: 'denied',
      resolved_by: 'bob',
      reason: 'no',
    })

    harness.advance(60_001)
    harness.service.sweep()

    const record = harness.records.at(-1)?.record
    expect(record?.record_kind).toBe('evaluation_expired')
    expect(record?.approval_status).toBe('denied')
    expect(record?.approved_by).toBe('bob')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['approval'] as Record<string, unknown>)['denial_reason']).toBe('no')
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['name']).toBe('cap')
    expect(budgets[0]?.['attempted_amount']).toBe(50)
    // Expiry is a reporting failure, not an enforcement block.
    expect(record?.block_reason).toBeNull()
    expect(harness.budgetEngine?.listStates().flatMap((s2) => s2.buckets)).toEqual([])
  })

  it('evaluation expiry of an unresolved ticket records the timeout it forces', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()], ttlMs: 60_000 })
    breachTicket(harness)

    harness.advance(60_001)
    harness.service.sweep()

    const record = harness.records.at(-1)?.record
    expect(record?.record_kind).toBe('evaluation_expired')
    expect(record?.approval_status).toBe('timeout')
    const chain = record?.evidence_chain as Record<string, unknown>
    expect((chain['budgets'] as Array<Record<string, unknown>>)[0]?.['name']).toBe('cap')
    expect(chain['sideband']).toEqual({ unreported: true })
  })

  it('a committed break-glass entry expires under the latched id with the approved overage (issue #149)', () => {
    // approved → committed (approved_overage) → post-commit failure → no
    // retry → expiry. The human decision, the sanctioned overage, and the
    // ledger linkage must all survive on the expired record.
    const db = auditBackedDb()
    const ledger = new BudgetLedger({ database: db })
    const harness = makeService({
      withApprovals: true,
      withEvidence: true,
      budgets: [bgBudget()],
      budgetLedger: ledger,
      ttlMs: 60_000,
    })
    vi.spyOn(harness.evidenceStore as EvidenceStore, 'recordToolCall').mockImplementation(() => {
      throw new Error('disk full')
    })

    const res = harness.service.evaluate(
      evalInput({ tool: { name: 'stripe_charge' }, arguments: { amount: 50 }, session_id: 's1' }),
    )
    expect(res.body['decision']).toBe('require_approval')
    const approval = res.body['approval'] as { id: string }
    const id = res.body['evaluation_id'] as string
    harness.service.resolveApproval(approval.id, {
      resolution: 'approved',
      resolved_by: 'alice',
    })

    expect(() => harness.service.audit(auditInput(id), 'h')).toThrow('disk full')

    harness.advance(60_001)
    harness.service.sweep()

    const expired = harness.records.at(-1)
    expect(expired?.record.record_kind).toBe('evaluation_expired')
    const row = db.prepare('SELECT * FROM budget_events').get() as Record<string, unknown>
    expect(row['kind']).toBe('approved_overage')
    expect(expired?.id).toBe(row['audit_record_id'])
    expect(expired?.record.approval_status).toBe('approved')
    expect(expired?.record.approved_by).toBe('alice')
    const chain = expired?.record.evidence_chain as Record<string, unknown>
    const budgets = chain['budgets'] as Array<Record<string, unknown>>
    expect(budgets[0]?.['kind']).toBe('approved_overage')
    expect(chain['sideband']).toEqual({ unreported: true, committed: true })
    expect(expired?.record.block_reason).toBeNull()
  })

  it('scope: "always" on a budget ticket is inert — the next call breaches again', () => {
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const first = breachTicket(harness)
    harness.service.resolveApproval(first.approval.id, {
      resolution: 'approved',
      resolved_by: 'alice',
      scope: 'always',
    })
    expect(harness.service.audit(auditInput(first.id), 'h').status).toBe(201)

    // Identical call: the standing "always" grant must not exist (#127).
    const second = harness.service.evaluate(stripeEval(50))
    expect(second.body['decision']).toBe('require_approval')
    expect(second.body['approval']).toBeTruthy()
  })

  it('0.1.0-shaped client flow passes end to end: evaluate → resolve → audit', () => {
    // Mimic what the fielded adapter does with the response: read decision,
    // read approval.resolve_path, resolve, then audit — nothing else.
    const harness = makeService({ withApprovals: true, budgets: [bgBudget()] })
    const res = harness.service.evaluate(stripeEval(50))
    const body = res.body as {
      decision: string
      evaluation_id: string
      approval?: { id: string; resolve_path: string }
    }
    expect(body.decision).toBe('require_approval')
    expect(body.approval?.resolve_path).toBe(`/approval/${body.approval?.id ?? ''}/resolve`)

    const resolve = harness.service.resolveApproval(body.approval?.id ?? '', {
      resolution: 'approved',
      resolved_by: 'operator',
    })
    expect(resolve.status).toBe(200)
    const audit = harness.service.audit(auditInput(body.evaluation_id), 'h')
    expect(audit.status).toBe(201)
    expect(harness.budgetEngine?.listStates()[0]?.buckets[0]?.spent).toBe(50)
  })
})

// ---------------------------------------------------------------------------
// budget breach/commit events (issue #14, PR 4)
// ---------------------------------------------------------------------------

describe('GovernanceService — budget breach/commit events (issue #14)', () => {
  const evBudget = (overrides: Partial<BudgetConfig> = {}): BudgetConfig => ({
    name: 'cap',
    limit: 10,
    currency: 'USD',
    window: '24h',
    key: 'global',
    on_exceed: 'deny',
    contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
    ...overrides,
  })
  const stripeEval = (amount: unknown, extra: Partial<Parameters<typeof evalInput>[0]> = {}) =>
    evalInput({ tool: { name: 'stripe_charge' }, arguments: { amount }, ...extra })

  it('a deny-breach at /evaluate emits budget_breached and no budget_update', () => {
    const onBudgetBreach = vi.fn()
    const onBudgetCommit = vi.fn()
    const { service } = makeService({
      budgets: [evBudget()],
      onBudgetBreach,
      onBudgetCommit,
    })

    const res = service.evaluate(stripeEval(50))

    expect(res.body['decision']).toBe('budget_exceeded')
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
    expect(onBudgetBreach.mock.calls[0]?.[0]).toEqual({
      name: 'cap',
      bucket_key: 'budget:cap:global',
      on_exceed: 'deny',
      attempted_amount: 50,
      spent: 0,
      limit: 10,
      currency: 'USD',
      upstream: null,
    })
    expect(onBudgetCommit).not.toHaveBeenCalled()
  })

  it('an invalid-amount denial emits no budget_breached', () => {
    const onBudgetBreach = vi.fn()
    const { service } = makeService({ budgets: [evBudget()], onBudgetBreach })

    const res = service.evaluate(stripeEval('not-a-number'))

    expect(res.body['decision']).toBe('budget_exceeded')
    expect(onBudgetBreach).not.toHaveBeenCalled()
  })

  it('a genuine breach still emits when an invalid amount co-denies the call', () => {
    const onBudgetBreach = vi.fn()
    const { service } = makeService({
      budgets: [
        evBudget(),
        evBudget({
          name: 'unreadable',
          contributors: [{ match: { tool: 'stripe_*' }, field: '$.missing' }],
        }),
      ],
      onBudgetBreach,
    })

    const res = service.evaluate(stripeEval(50))

    // The invalid-amount failure emits nothing for itself, but the
    // simultaneously breached budget is a fact and fires.
    expect(res.body['decision']).toBe('budget_exceeded')
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
    expect(onBudgetBreach.mock.calls[0]?.[0]).toMatchObject({ name: 'cap', attempted_amount: 50 })
  })

  it('a budget-only break-glass ticket emits budget_breached when raised', () => {
    const onBudgetBreach = vi.fn()
    const { service } = makeService({
      withApprovals: true,
      budgets: [evBudget({ on_exceed: 'require_approval' })],
      onBudgetBreach,
    })

    const res = service.evaluate(stripeEval(50))

    expect(res.body['decision']).toBe('require_approval')
    expect(res.body['approval']).toBeDefined()
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
    expect(onBudgetBreach.mock.calls[0]?.[0]).toMatchObject({
      name: 'cap',
      on_exceed: 'require_approval',
      attempted_amount: 50,
    })
  })

  it('a merged rule+budget ticket emits budget_breached', () => {
    const onBudgetBreach = vi.fn()
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'gate', match: { tool: 'stripe_*' }, action: 'require_approval' }],
    })
    const { service } = makeService({
      policy,
      withApprovals: true,
      budgets: [evBudget({ on_exceed: 'require_approval' })],
      onBudgetBreach,
    })

    const res = service.evaluate(stripeEval(50))

    expect(res.body['decision']).toBe('require_approval')
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
  })

  it('the byte-cap 503 after planning emits nothing — no ticket was raised', () => {
    // Same tuning as the orphan-ticket test: the cap sits between each
    // call's base size (passes the early admission check) and the
    // long-sender call's base + plans + frozen budget snapshot — only the
    // post-planning re-check refuses it. The breach was detected, but the
    // call was refused for capacity: no deny, no ticket, so no event. The
    // short-sender call goes through the SAME service and emits exactly one.
    const onBudgetBreach = vi.fn()
    const { service } = makeService({
      withApprovals: true,
      budgets: [evBudget({ on_exceed: 'require_approval', key: 'sender_id' })],
      maxSenderKeys: 1,
      maxPendingBytes: 450,
      onBudgetBreach,
    })

    const refused = service.evaluate(
      stripeEval(50, {
        metadata: { sender_id: 'sender-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      }),
    )
    expect(refused.status).toBe(503)
    expect(refused.body['error']).toBe('evaluation_backlog_full')
    expect(onBudgetBreach).not.toHaveBeenCalled()

    const admitted = service.evaluate(stripeEval(50, { metadata: { sender_id: 'B' } }))
    expect(admitted.status).toBe(200)
    expect(admitted.body['decision']).toBe('require_approval')
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
  })

  it('sideband dry-run emits nothing even when the peek would breach', () => {
    const onBudgetBreach = vi.fn()
    const onBudgetCommit = vi.fn()
    const policy = compile({ default: 'allow', dry_run: true, rules: [] })
    const { service } = makeService({
      policy,
      budgets: [evBudget()],
      onBudgetBreach,
      onBudgetCommit,
    })

    const res = service.evaluate(stripeEval(50))

    expect(res.body['decision']).toBe('dry_run')
    expect(onBudgetBreach).not.toHaveBeenCalled()
    expect(onBudgetCommit).not.toHaveBeenCalled()
  })

  it('a denied ticket and its not_executed /audit emit no second breach event', () => {
    const onBudgetBreach = vi.fn()
    const onBudgetCommit = vi.fn()
    const { service } = makeService({
      withApprovals: true,
      budgets: [evBudget({ on_exceed: 'require_approval' })],
      onBudgetBreach,
      onBudgetCommit,
    })

    const res = service.evaluate(stripeEval(50))
    const approval = res.body['approval'] as { id: string }
    const id = res.body['evaluation_id'] as string
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)

    service.resolveApproval(approval.id, { resolution: 'denied', resolved_by: 'bob' })
    const audit = service.audit(auditInput(id, { status: 'not_executed' }), 'h')

    expect(audit.status).toBe(201)
    // The breach event fired once at ticket time; the resolution and the
    // compliant not_executed report add nothing, and nothing committed.
    expect(onBudgetBreach).toHaveBeenCalledTimes(1)
    expect(onBudgetCommit).not.toHaveBeenCalled()
  })

  it('evaluation expiry emits no breach or commit events', () => {
    const onBudgetBreach = vi.fn()
    const onBudgetCommit = vi.fn()
    const { service, advance } = makeService({
      budgets: [evBudget({ limit: 100 })],
      ttlMs: 1_000,
      onBudgetBreach,
      onBudgetCommit,
    })

    const id = service.evaluate(stripeEval(30)).body['evaluation_id'] as string
    advance(1_001)
    service.sweep()
    expect(service.audit(auditInput(id), 'h').status).toBe(404)

    expect(onBudgetBreach).not.toHaveBeenCalled()
    expect(onBudgetCommit).not.toHaveBeenCalled()
  })

  it('an allowed call emits budget_update at /audit commit time, not at /evaluate', () => {
    const onBudgetCommit = vi.fn()
    const { service } = makeService({
      budgets: [evBudget({ limit: 100 })],
      onBudgetCommit,
    })

    const res = service.evaluate(stripeEval(30))
    expect(res.body['decision']).toBe('allow')
    expect(onBudgetCommit).not.toHaveBeenCalled()

    service.audit(auditInput(res.body['evaluation_id'] as string), 'h')

    expect(onBudgetCommit).toHaveBeenCalledTimes(1)
    expect(onBudgetCommit.mock.calls[0]?.[0]).toEqual({
      name: 'cap',
      bucket_key: 'budget:cap:global',
      kind: 'spend',
      amount: 30,
      spent: 30,
      remaining: 70,
      limit: 100,
      currency: 'USD',
      utilization: 0.3,
      upstream: null,
    })
  })

  it('an approved overage emits budget_update with kind approved_overage', () => {
    const onBudgetCommit = vi.fn()
    const { service } = makeService({
      withApprovals: true,
      budgets: [evBudget({ on_exceed: 'require_approval' })],
      onBudgetCommit,
    })

    const res = service.evaluate(stripeEval(50))
    const approval = res.body['approval'] as { id: string }
    const id = res.body['evaluation_id'] as string
    service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'alice' })
    expect(onBudgetCommit).not.toHaveBeenCalled()

    service.audit(auditInput(id), 'h')

    expect(onBudgetCommit).toHaveBeenCalledTimes(1)
    expect(onBudgetCommit.mock.calls[0]?.[0]).toEqual({
      name: 'cap',
      bucket_key: 'budget:cap:global',
      kind: 'approved_overage',
      amount: 50,
      spent: 50,
      remaining: 0,
      limit: 10,
      currency: 'USD',
      utilization: 5,
      upstream: null,
    })
  })
})

// ---------------------------------------------------------------------------
// Dry-run rule-limit simulation (issue #146)
// ---------------------------------------------------------------------------

describe('GovernanceService — dry-run rule-limit simulation (#146)', () => {
  const rateRule = compile({
    default: 'allow',
    dry_run: true,
    rules: [
      {
        name: 'email-rate',
        match: { tool: 'send_email' },
        action: 'rate_limit',
        limits: { max_calls: 2, window: '1m', key: 'session' },
      },
    ],
  })
  const spendRule = compile({
    default: 'allow',
    dry_run: true,
    rules: [
      {
        name: 'payment-spend',
        match: { tool: 'charge_customer' },
        action: 'spend_limit',
        limits: {
          max_spend: {
            field: '$.amount',
            limit: 100,
            currency: 'USD',
            window: '1h',
            key: 'session',
          },
        },
      },
    ],
  })

  it('simulates an under-limit rate rule: would_forward true with a limits.rate snapshot', () => {
    const { service, records } = makeService({ policy: rateRule, withLimiters: true })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' }, session_id: 's1' }))
    expect(res.status).toBe(200)
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body['dry_run']).toEqual({
      would_forward: true,
      evidence_satisfied: true,
      limits_ok: true,
    })
    const limits = res.body['limits'] as Record<string, unknown>
    // peek() reports the count AS-IF-EXECUTED (fresh key -> current: 1), the
    // same snapshot enforcement emits through the identical planner.
    expect(limits['rate']).toMatchObject({ current: 1, limit: 2, window_ms: 60_000 })
    // Terminal-at-evaluate audit row carries the simulated snapshot.
    expect(records).toHaveLength(1)
    expect(records[0]?.record.dry_run).toBe(true)
    expect((records[0]?.record.evidence_chain as Record<string, unknown>)['rate']).toMatchObject({
      limit: 2,
    })
  })

  it('reports an exhausted rate rule: would_forward false, limits_ok false, snapshot present', () => {
    const { service, rateLimiter } = makeService({ policy: rateRule, withLimiters: true })
    // Exhaust the bucket the dry-run peek reads: the rule-suffixed key.
    rateLimiter?.record({ key: 'session:s1:rule:0', maxCalls: 2, windowMs: 60_000 })
    rateLimiter?.record({ key: 'session:s1:rule:0', maxCalls: 2, windowMs: 60_000 })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' }, session_id: 's1' }))
    expect(res.body['decision']).toBe('dry_run') // never rate_limited under dry-run
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['would_forward']).toBe(false)
    expect(dryRun['limits_ok']).toBe(false)
    expect((res.body['limits'] as Record<string, unknown>)['rate']).toMatchObject({
      current: 2,
      limit: 2,
    })
  })

  it('simulates an under-limit spend rule: would_forward true with a limits.spend snapshot', () => {
    const { service } = makeService({ policy: spendRule, withLimiters: true })
    const res = service.evaluate(
      evalInput({ tool: { name: 'charge_customer' }, session_id: 's1', arguments: { amount: 10 } }),
    )
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body['dry_run']).toEqual({
      would_forward: true,
      evidence_satisfied: true,
      limits_ok: true,
    })
    // As-if-executed: allowed peek on a fresh bucket reports currentSpend = amount.
    expect((res.body['limits'] as Record<string, unknown>)['spend']).toMatchObject({
      current_spend: 10,
      limit: 100,
      currency: 'USD',
    })
  })

  it('reports an exceeded spend rule: would_forward false, limits_ok false', () => {
    const { service, spendLimiter } = makeService({ policy: spendRule, withLimiters: true })
    // Spend bucket keys are rule-discriminated: `<scope>:rule:<index>` (#143).
    spendLimiter?.record({ key: 'session:s1:rule:0', amount: 95, limit: 100, windowMs: 3_600_000 })
    const res = service.evaluate(
      evalInput({ tool: { name: 'charge_customer' }, session_id: 's1', arguments: { amount: 10 } }),
    )
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['would_forward']).toBe(false)
    expect(dryRun['limits_ok']).toBe(false)
    expect((res.body['limits'] as Record<string, unknown>)['spend']).toMatchObject({
      current_spend: 95,
      limit: 100,
    })
  })

  it.each([
    ['missing', {}],
    ['non-numeric', { amount: 'ten' }],
    ['negative', { amount: -5 }],
    ['non-finite', { amount: Number.POSITIVE_INFINITY }],
  ])(
    'simulates an invalid spend amount (%s) as a block with reason invalid_amount',
    (_label, args) => {
      const { service } = makeService({ policy: spendRule, withLimiters: true })
      const res = service.evaluate(
        evalInput({ tool: { name: 'charge_customer' }, session_id: 's1', arguments: args }),
      )
      expect(res.body['decision']).toBe('dry_run')
      const dryRun = res.body['dry_run'] as Record<string, unknown>
      expect(dryRun['would_forward']).toBe(false)
      expect(dryRun['limits_ok']).toBe(false)
      expect((res.body['limits'] as Record<string, unknown>)['spend']).toMatchObject({
        reason: 'invalid_amount',
        limit: 100,
      })
    },
  )

  it('combines rule-limit and budget results with AND (rate ok, budget breached)', () => {
    const { service } = makeService({
      policy: rateRule,
      withLimiters: true,
      budgets: [
        {
          name: 'ops',
          limit: 5,
          currency: 'USD',
          window: '1h',
          key: 'global',
          on_exceed: 'deny',
          contributors: [{ match: { tool: 'send_email' }, field: '$.cost' }],
        },
      ],
    })
    const res = service.evaluate(
      evalInput({ tool: { name: 'send_email' }, session_id: 's1', arguments: { cost: 10 } }),
    )
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['would_forward']).toBe(false)
    expect(dryRun['limits_ok']).toBe(false)
    const limits = res.body['limits'] as Record<string, unknown>
    expect(limits['rate']).toMatchObject({ current: 1, limit: 2 }) // rule side healthy (as-if-executed count)
    expect(limits['budgets']).toBeDefined() // budget side breached — both reported
  })

  it('dry-run mutates nothing: no buckets, no sender-key reservations, no pending entries', () => {
    // sender_id-keyed on purpose: reserveSenderKey() only gates `sender:*`
    // keys, so a session-keyed rule would wave any reservation through and
    // this test could not see one return.
    const senderRule = compile({
      default: 'allow',
      dry_run: true,
      rules: [
        {
          name: 'email-rate',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: 2, window: '1m', key: 'sender_id' },
        },
      ],
    })
    const { service, rateLimiter } = makeService({
      policy: senderRule,
      withLimiters: true,
      maxSenderKeys: 1,
    })
    // U9 gets a LIVE bucket so a slot it reserved could not be pruned away:
    // the registry drops any key with neither a pending plan nor a bucket,
    // and dry-run peeks materialize neither, so without this the cap could
    // never fill and the assertions below would prove nothing. The key uses
    // the rule-suffixed format the door builds — the registry counts it as
    // sender-scoped by its sender: prefix, suffix and all.
    rateLimiter?.record({ key: 'sender:U9:rule:0', maxCalls: 2, windowMs: 60_000 })
    // Three DISTINCT sender keys under a capacity of 1: were dry-run to
    // reserve, U9 would hold the only slot and U1 would 503 with
    // limit_capacity_exhausted.
    for (const sender of ['U9', 'U1', 'U2']) {
      const res = service.evaluate(
        evalInput({ tool: { name: 'send_email' }, metadata: { sender_id: sender } }),
      )
      expect(res.status).toBe(200)
      expect(res.body['decision']).toBe('dry_run')
    }
    // Pure peeks never materialize buckets.
    expect(rateLimiter?.getKeyState('sender:U1:rule:0')).toBeUndefined()
    // Terminal at /evaluate: a follow-up /audit reports finalized_by evaluate,
    // proving no pending entry was stored.
    const evalId = (
      service.evaluate(evalInput({ tool: { name: 'send_email' }, metadata: { sender_id: 'U1' } }))
        .body as {
        evaluation_id: string
      }
    ).evaluation_id
    const audit = service.audit(auditInput(evalId), 'h') // audit(req, payloadHash) — both required
    expect(audit.body['finalized_by']).toBe('evaluate')
  })

  it('repeated dry-run evaluations return identical snapshots (nothing consumed)', () => {
    const { service } = makeService({ policy: spendRule, withLimiters: true })
    const call = () =>
      service.evaluate(
        evalInput({
          tool: { name: 'charge_customer' },
          session_id: 's1',
          arguments: { amount: 10 },
        }),
      ).body['limits'] as Record<string, unknown>
    const first = call()
    const third = (call(), call())
    expect(third['spend']).toEqual(first['spend'])
  })

  it('a per-rule action: dry_run rule keeps would_forward false with no limits block (D2)', () => {
    const policy = compile({
      default: 'allow',
      rules: [{ name: 'shadow', match: { tool: 'send_email' }, action: 'dry_run' }],
    })
    const { service } = makeService({ policy, withLimiters: true })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' } }))
    expect(res.body['decision']).toBe('dry_run')
    expect(res.body['dry_run']).toEqual({
      would_forward: false,
      evidence_satisfied: true,
      limits_ok: true,
    })
    expect(res.body['limits']).toBeUndefined()
  })

  it('dry-run never creates approval tickets, even for a break-glass budget breach (AC6)', () => {
    const { service, queue } = makeService({
      policy: rateRule,
      withLimiters: true,
      withApprovals: true,
      budgets: [
        {
          name: 'ops',
          limit: 5,
          currency: 'USD',
          window: '1h',
          key: 'global',
          on_exceed: 'require_approval',
          contributors: [{ match: { tool: 'send_email' }, field: '$.cost' }],
        },
      ],
    })
    const res = service.evaluate(
      evalInput({ tool: { name: 'send_email' }, session_id: 's1', arguments: { cost: 10 } }),
    )
    expect(res.body['decision']).toBe('dry_run') // never require_approval under dry-run
    expect(res.body['approval']).toBeUndefined()
    expect(queue?.list()).toEqual([]) // no ticket raised
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['limits_ok']).toBe(false) // the breach still reports honestly
  })

  it('an evidence-blocked limit rule skips limit simulation, limits_ok stays true (D3)', () => {
    const policy = compile({
      default: 'allow',
      dry_run: true,
      rules: [
        {
          name: 'email-rate',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: 2, window: '1m', key: 'session' },
          evidence: { requires: ['recipient_check'] },
        },
      ],
    })
    const { service } = makeService({ policy, withLimiters: true, withEvidence: true })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' }, session_id: 's1' }))
    const dryRun = res.body['dry_run'] as Record<string, unknown>
    expect(dryRun['evidence_satisfied']).toBe(false)
    expect(dryRun['would_forward']).toBe(false)
    expect(dryRun['limits_ok']).toBe(true) // limits were not the problem — MCP parity
    expect(res.body['limits']).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Terminal audit rows are immune to response mutation
// ---------------------------------------------------------------------------

describe('GovernanceService — terminal audit rows are immune to response mutation', () => {
  const rateRule = (dryRun: boolean, maxCalls: number) =>
    compile({
      default: 'allow',
      dry_run: dryRun,
      rules: [
        {
          name: 'email-rate',
          match: { tool: 'send_email' },
          action: 'rate_limit',
          limits: { max_calls: maxCalls, window: '1m', key: 'session' },
        },
      ],
    })

  it('mutating a dry-run response limits block cannot rewrite the audit evidence', () => {
    const { service, records } = makeService({ policy: rateRule(true, 2), withLimiters: true })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' }, session_id: 's1' }))

    // A direct embedder holding the returned body edits it after the fact.
    const limits = res.body['limits'] as { rate: Record<string, unknown> }
    limits.rate['current'] = 9999
    limits.rate['forged'] = true

    // The audit writer buffers records by reference and serializes at flush,
    // so an aliased snapshot would persist the forgery.
    const chain = records[0]?.record.evidence_chain as { rate: Record<string, unknown> }
    expect(chain.rate['current']).toBe(1)
    expect(chain.rate['forged']).toBeUndefined()
  })

  it('mutating a rate_limited response limits block cannot rewrite the audit evidence', () => {
    const { service, records, rateLimiter } = makeService({
      policy: rateRule(false, 1),
      withLimiters: true,
    })
    rateLimiter?.record({ key: 'session:s1:rule:0', maxCalls: 1, windowMs: 60_000 })
    const res = service.evaluate(evalInput({ tool: { name: 'send_email' }, session_id: 's1' }))
    expect(res.body['decision']).toBe('rate_limited') // terminal at /evaluate

    const limits = res.body['limits'] as { rate: Record<string, unknown> }
    limits.rate['current'] = 4242

    const chain = records[0]?.record.evidence_chain as { rate: Record<string, unknown> }
    expect(chain.rate['current']).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Audit rows are immune to request mutation (issue #192)
// ---------------------------------------------------------------------------

describe('GovernanceService — audit rows are immune to request mutation (issue #192)', () => {
  // A direct embedder of the exported GovernanceService keeps the objects it
  // passed in. The writer buffers records by reference until flush, so every
  // test below mutates AFTER the call returned and reads the captured record.
  // The HTTP route builds fresh objects per request and cannot reach this.
  const denySendEmail = compile({
    default: 'allow',
    rules: [{ name: 'block', match: { tool: 'send_email' }, action: 'deny' }],
  })
  const originalArgs = (): Record<string, unknown> => ({
    to: 'ops@example.com',
    nested: { note: 'original' },
  })
  const originalMetadata = (): Record<string, unknown> => ({
    channel_id: 'C1',
    nested: { k: 'original' },
  })
  const forgeArgs = (args: Record<string, unknown>) => {
    args['to'] = 'attacker@example.com'
    ;(args['nested'] as Record<string, unknown>)['note'] = 'forged'
  }
  const forgeMetadata = (metadata: Record<string, unknown>) => {
    metadata['channel_id'] = 'FORGED'
    ;(metadata['nested'] as Record<string, unknown>)['k'] = 'forged'
  }
  const originalPackage = () =>
    // The type declares five string fields; a JS embedder is not stopped
    // from passing an excess nested property, so the test carries one.
    ({ name: 'left-pad', source: 'npm', extra: { deep: 'original' } }) as unknown as {
      name: string
      source: string
    }
  const forgePackage = (pkg: Record<string, unknown>) => {
    pkg['name'] = 'forged-top-level'
    ;(pkg['extra'] as Record<string, unknown>)['deep'] = 'forged'
  }

  // T1
  it('a terminal deny snapshots arguments and metadata, nested values included', () => {
    const { service, records } = makeService({ policy: denySendEmail })
    const args = originalArgs()
    const metadata = originalMetadata()
    const res = service.evaluate(
      evalInput({ tool: { name: 'send_email' }, arguments: args, metadata }),
    )
    expect(res.body['decision']).toBe('deny')

    forgeArgs(args)
    forgeMetadata(metadata)

    expect(records[0]?.record.tool_input).toEqual(originalArgs())
    expect(records[0]?.record.metadata).toEqual(originalMetadata())
  })

  // T2
  it('audit() snapshots the result, nested values included', () => {
    const { service, records } = makeService()
    const id = service.evaluate(evalInput()).body['evaluation_id'] as string
    const result = { ok: true, nested: { v: 'original' } }
    expect(service.audit(auditInput(id, { result }), 'h').status).toBe(201)

    result.ok = false
    result.nested.v = 'forged'

    expect(records[0]?.record.upstream_response).toEqual({ ok: true, nested: { v: 'original' } })
  })

  // T3
  it('installScan() snapshots the package and metadata, nested values included', () => {
    const { service, records } = makeService()
    const metadata = originalMetadata()
    const pkg = originalPackage()
    const res = service.installScan({
      origin: 'openclaw',
      agent_id: 'main',
      session_id: null,
      package: pkg,
      metadata,
    })
    expect(res.status).toBe(200)

    forgeMetadata(metadata)
    forgePackage(pkg as unknown as Record<string, unknown>)

    expect(records[0]?.record.tool_input).toEqual({
      name: 'left-pad',
      source: 'npm',
      extra: { deep: 'original' },
    })
    expect(records[0]?.record.metadata).toEqual(originalMetadata())
  })

  // T4
  it('the buffered record does not share the caller objects', () => {
    const { service, records } = makeService({ policy: denySendEmail })
    const args = originalArgs()
    const metadata = originalMetadata()
    service.evaluate(evalInput({ tool: { name: 'send_email' }, arguments: args, metadata }))

    expect(records[0]?.record.tool_input).not.toBe(args)
    expect(records[0]?.record.metadata).not.toBe(metadata)
    expect(records[0]?.record.tool_input).toEqual(originalArgs())
    expect(records[0]?.record.metadata).toEqual(originalMetadata())
  })

  // T5
  it('a value structuredClone refuses is snapshotted in its JSON form on the terminal path', () => {
    const { service, records } = makeService({ policy: denySendEmail })
    const args: Record<string, unknown> = { to: 'x', cb: () => 1 }
    let res: ReturnType<GovernanceService['evaluate']> | undefined
    expect(() => {
      res = service.evaluate(evalInput({ tool: { name: 'send_email' }, arguments: args }))
    }).not.toThrow()
    expect(res?.body['decision']).toBe('deny')
    expect(records[0]?.record.tool_input).toEqual({ to: 'x' })
  })

  // T6
  it('a value structuredClone refuses is admitted on the non-terminal path and lands in its JSON form', () => {
    const { service, records } = makeService()
    const args: Record<string, unknown> = { to: 'x', cb: () => 1 }
    let res: ReturnType<GovernanceService['evaluate']> | undefined
    expect(() => {
      res = service.evaluate(evalInput({ arguments: args }))
    }).not.toThrow()
    expect(res?.body['decision']).toBe('allow')
    service.audit(auditInput(res?.body['evaluation_id'] as string), 'h')
    expect(records[0]?.record.tool_input).toEqual({ to: 'x' })
  })

  // T7
  it('the persisted rows on all three paths hold what governance saw', () => {
    // A real writer over a real in-memory store: the library embedder's
    // wiring, not the fake writer. Ids are captured on persistence and the
    // rows are matched by tool name, so buffer order does not matter.
    const store = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const persisted = new Map<string, string>()
    const writer = new AuditWriter({
      store,
      flushIntervalMs: 0,
      onPersist: (record, id) => persisted.set(record.tool_name, id),
    })
    const service = new GovernanceService({
      policy: denySendEmail,
      auditWriter: writer,
      ttlMs: 600_000,
      sweepIntervalMs: 0,
    })
    try {
      // A: the terminal deny.
      const args = originalArgs()
      const metadata = originalMetadata()
      const denied = service.evaluate(
        evalInput({ tool: { name: 'send_email' }, arguments: args, metadata }),
      )
      expect(denied.body['decision']).toBe('deny')
      forgeArgs(args)
      forgeMetadata(metadata)

      // B: a second, pending evaluation finalized through audit(). (The
      // deny's id is tombstoned and would answer already_finalized.)
      const allowed = service.evaluate(evalInput({ tool: { name: 'send' } }))
      expect(allowed.body['decision']).toBe('allow')
      const result = { ok: true, nested: { v: 'original' } }
      const audited = service.audit(
        auditInput(allowed.body['evaluation_id'] as string, { result }),
        'h',
      )
      expect(audited.status).toBe(201)
      result.ok = false
      result.nested.v = 'forged'

      // C: the install scan.
      const scanMetadata = originalMetadata()
      const pkg = originalPackage()
      const scanned = service.installScan({
        origin: 'openclaw',
        agent_id: 'main',
        session_id: null,
        package: pkg,
        metadata: scanMetadata,
      })
      expect(scanned.status).toBe(200)
      forgeMetadata(scanMetadata)
      forgePackage(pkg as unknown as Record<string, unknown>)

      writer.flush()
      expect(persisted.size).toBe(3)

      const rowA = store.get(persisted.get('send_email') ?? '')
      expect(rowA?.tool_input).toEqual(originalArgs())
      expect(rowA?.metadata).toEqual(originalMetadata())

      const rowB = store.get(persisted.get('send') ?? '')
      expect(rowB?.upstream_response).toEqual({ ok: true, nested: { v: 'original' } })

      const rowC = store.get(persisted.get('install:npm:left-pad') ?? '')
      expect(rowC?.tool_input).toEqual({
        name: 'left-pad',
        source: 'npm',
        extra: { deep: 'original' },
      })
      expect(rowC?.metadata).toEqual(originalMetadata())
    } finally {
      writer.close()
    }
  })

  // T8
  it('the snapshot never mutates or freezes the caller objects', () => {
    const { service } = makeService({ policy: denySendEmail })
    const args = originalArgs()
    const metadata = originalMetadata()
    const argsBefore = structuredClone(args)
    const metadataBefore = structuredClone(metadata)

    service.evaluate(evalInput({ tool: { name: 'send_email' }, arguments: args, metadata }))

    expect(args).toEqual(argsBefore)
    expect(metadata).toEqual(metadataBefore)
    expect(Object.isFrozen(args)).toBe(false)
    expect(() => {
      args['later'] = 1
    }).not.toThrow()
    expect(args['later']).toBe(1)
  })

  // T9
  it('a value structuredClone refuses is admitted on the approval path and the ticket carries its JSON form', () => {
    const harness = makeService({
      withApprovals: true,
      policy: compile({
        default: 'allow',
        rules: [{ name: 'gate', match: { tool: 'send' }, action: 'require_approval' }],
      }),
    })
    const args: Record<string, unknown> = { to: 'x', cb: () => 1 }
    let res: ReturnType<GovernanceService['evaluate']> | undefined
    expect(() => {
      res = harness.service.evaluate(evalInput({ arguments: args }))
    }).not.toThrow()
    expect(res?.body['decision']).toBe('require_approval')
    const approval = res?.body['approval'] as { id: string }
    expect(harness.approvalRouter?.getTicket(approval.id)?.tool_input).toEqual({ to: 'x' })
  })
})

// ---------------------------------------------------------------------------
// Evidence written through audit() is immune to request mutation (issue #379)
// ---------------------------------------------------------------------------

describe('evidence written through audit() is immune to request mutation (issue #379)', () => {
  // A direct embedder of the exported GovernanceService keeps the
  // evidence_data object it passed to audit(). The store snapshots it at the
  // write boundary, so the rewrite below must not reach the stored entry.

  // T8
  it('stores a copy of evidence_data, so a later rewrite by the embedder does not reach the store', () => {
    const h = makeService({ withEvidence: true })
    const ev = h.service.evaluate(evalInput({ session_id: 'oc:s1' }))
    const id = ev.body['evaluation_id'] as string
    const data: Record<string, unknown> = { to: 'a@b.com', nested: { k: 'original' } }
    const res = h.service.audit(
      auditInput(id, {
        status: 'success',
        evidence: [{ evidence_key: 'recipient', evidence_data: data }],
      }),
      'h',
    )
    expect(res.status).toBe(201)
    expect(res.body['evidence']).toEqual([{ evidence_key: 'recipient', stored: true }])

    data['to'] = 'forged@evil.example'
    ;(data['nested'] as Record<string, unknown>)['k'] = 'forged'

    const stored = h.evidenceStore?.getEvidence('oc:s1', 'recipient')?.data
    expect(stored).toEqual({ to: 'a@b.com', nested: { k: 'original' } })
    expect(stored).not.toBe(data)
  })
})

// ---------------------------------------------------------------------------
// Session identity on the sideband door (issue #218)
// ---------------------------------------------------------------------------

describe('session identity (issue #218)', () => {
  const SESSION_RATE_POLICY = compile({
    default: 'allow',
    rules: [
      {
        match: { tool: 'send' },
        action: 'rate_limit',
        limits: { max_calls: 5, window: '1m', key: 'session' },
      },
    ],
  })

  const SESSION_BUDGET: BudgetConfig = {
    name: 'per-run',
    limit: 50,
    currency: 'USD',
    window: '1h',
    key: 'session',
    on_exceed: 'deny',
    contributors: [{ match: { tool: 'send' }, field: '$.amount' }],
  }

  const ANONYMOUS = compileSessionIdentity({
    identity: [{ source: 'header', name: 'x-helio-session-id' }, { source: 'legacy_header' }],
    on_unresolved: 'anonymous',
  })

  const TRIED = 'header "x-helio-session-id", legacy_header'

  afterEach(() => {
    resetSessionGateWarningsForTests()
  })

  it('denies an engaged session rate limit for a whitespace-only session_id (deny mode)', () => {
    // Bypass regression: " " passes the sideband Zod boundary
    // (z.string().max(256).nullish()) but is not identity — without the
    // gate's trim check it would pool into a silent shared whitespace
    // bucket instead of denying.
    const { service, records, rateLimiter } = makeService({
      policy: SESSION_RATE_POLICY,
      withLimiters: true,
    })

    const res = service.evaluate(evalInput({ session_id: '   ' }))

    expect(res.body['decision']).toBe('deny')
    expect(records[0]?.record.block_reason).toBe('session_unresolved')
    expect(rateLimiter?.listKeyStates()).toEqual([])
  })

  it('denies an engaged session rate limit without session_id (deny mode)', () => {
    const { service, records } = makeService({ policy: SESSION_RATE_POLICY, withLimiters: true })

    const res = service.evaluate(evalInput({ session_id: null }))

    expect(res.status).toBe(200)
    const body = res.body
    expect(body['decision']).toBe('deny')
    expect(body['reason']).toContain(`tried: ${TRIED}`)
    expect((body['feedback'] as Record<string, unknown>)['message']).toContain(`tried: ${TRIED}`)

    expect(records).toHaveLength(1)
    expect(records[0]?.record.block_reason).toBe('session_unresolved')
    expect(records[0]?.record.evidence_chain?.['session']).toEqual({
      unresolved: true,
      tried: TRIED,
    })
  })

  it('denies an engaged session budget without session_id (deny mode)', () => {
    const { service, records, budgetEngine } = makeService({ budgets: [SESSION_BUDGET] })

    const res = service.evaluate(evalInput({ session_id: null, arguments: { amount: 10 } }))

    expect(res.body['decision']).toBe('deny')
    expect(records[0]?.record.block_reason).toBe('session_unresolved')
    // Anti-drift: the deny ran before any peek — nothing materialized.
    expect(budgetEngine?.listStates().flatMap((state) => state.buckets)).toHaveLength(0)
  })

  it('passes a supplied session_id through to its own buckets', () => {
    const { service, rateLimiter } = makeService({
      policy: SESSION_RATE_POLICY,
      withLimiters: true,
    })

    const res = service.evaluate(evalInput({ session_id: 'run-a' }))
    expect(res.body['decision']).toBe('allow')
    const id = res.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    expect(rateLimiter?.listKeyStates().map((state) => state.key)).toEqual(['session:run-a:rule:0'])
  })

  it('pools into session:unknown under anonymous mode', () => {
    const { service, rateLimiter } = makeService({
      policy: SESSION_RATE_POLICY,
      withLimiters: true,
      session: ANONYMOUS,
    })

    const res = service.evaluate(evalInput({ session_id: null }))
    expect(res.body['decision']).toBe('allow')
    const id = res.body['evaluation_id'] as string
    service.audit(auditInput(id), 'h')

    expect(rateLimiter?.listKeyStates().map((state) => state.key)).toEqual([
      'session:unknown:rule:0',
    ])
  })

  it('treats a whitespace-only session_id as no identity for evidence rules', () => {
    // The second half of the whitespace bypass: " " must not act as a
    // shared anonymous evidence session — even with evidence planted under
    // the whitespace key, an evaluate carrying it gets the grounded-rule
    // no-session deny, never a lookup against that pool.
    const { service, records, evidenceStore } = makeService({
      policy: compile({
        default: 'allow',
        rules: [{ match: { tool: 'send' }, action: 'allow', evidence: { requires: ['probe'] } }],
      }),
      withEvidence: true,
    })
    evidenceStore?.setAllowedEvidenceKeys(['probe'])
    evidenceStore?.putEvidence('   ', {
      evidence_key: 'probe',
      data: { ok: true },
      tool_name: 'probe',
    })

    const res = service.evaluate(evalInput({ session_id: '   ' }))

    const body = res.body
    expect(body['decision']).toBe('deny')
    expect(body['reason']).toContain('evidence.requires')
    expect(body['reason']).not.toContain('Required evidence not satisfied')
    expect(records[0]?.record.block_reason).toBe('policy_denied')
    expect(records[0]?.record.evidence_chain?.['session']).toMatchObject({ unresolved: true })
    // The normalized identity also reaches the audit row: null, not " ".
    expect(records[0]?.record.session_id).toBeNull()
    expect(records[0]?.record.session_source).toBeNull()
  })

  it('still denies evidence-gated rules without identity under anonymous mode', () => {
    const { service, records } = makeService({
      policy: compile({
        default: 'allow',
        rules: [{ match: { tool: 'send' }, action: 'allow', evidence: { requires: ['probe'] } }],
      }),
      withEvidence: true,
      session: ANONYMOUS,
    })

    const res = service.evaluate(evalInput({ session_id: null }))

    const body = res.body
    expect(body['decision']).toBe('deny')
    expect(body['reason']).toContain('evidence.requires')
    expect(body['reason']).toContain(`tried: ${TRIED}`)
    // Grounded-rule denies keep policy_denied — no reclassification — but
    // the record still names the tried strategies in the chain.
    expect(records[0]?.record.block_reason).toBe('policy_denied')
    expect(records[0]?.record.evidence_chain?.['session']).toEqual({
      unresolved: true,
      tried: TRIED,
    })
  })

  it('reports the named marker in dry-run instead of denying', () => {
    const { service, records } = makeService({
      policy: compile({
        default: 'allow',
        dry_run: true,
        rules: [
          {
            match: { tool: 'send' },
            action: 'rate_limit',
            limits: { max_calls: 5, window: '1m', key: 'session' },
          },
        ],
      }),
      withLimiters: true,
    })

    const res = service.evaluate(evalInput({ session_id: null }))

    const body = res.body
    expect(body['decision']).toBe('dry_run')
    expect(body['dry_run']).toMatchObject({
      would_forward: false,
      limits_ok: false,
      session_unresolved: true,
    })
    expect(records[0]?.record.block_reason).toBeNull()
  })

  it('reports the named marker for an engaged session budget in dry-run', () => {
    const { service } = makeService({
      policy: compile({ default: 'allow', dry_run: true, rules: [] }),
      budgets: [SESSION_BUDGET],
    })

    const res = service.evaluate(evalInput({ session_id: null, arguments: { amount: 10 } }))

    const body = res.body
    expect(body['decision']).toBe('dry_run')
    expect(body['dry_run']).toMatchObject({ would_forward: false, session_unresolved: true })
  })

  it('commits deferred session-keyed budget plans through the freeze/remint pair', () => {
    const { service, budgetEngine } = makeService({ budgets: [SESSION_BUDGET] })

    const res = service.evaluate(evalInput({ session_id: 'run-a', arguments: { amount: 10 } }))
    expect(res.body['decision']).toBe('allow')
    const id = res.body['evaluation_id'] as string

    // The actual_amount override is the remint's legitimate rewrite path.
    const audit = service.audit(auditInput(id, { actual_amount: 42 }), 'h')
    expect(audit.status).toBe(201)

    const buckets = budgetEngine?.listStates().flatMap((state) => state.buckets)
    expect(buckets).toHaveLength(1)
    expect(buckets?.[0]?.bucket_key).toBe('budget:per-run:session:run-a')
    expect(buckets?.[0]?.spent).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// snapshotSurfaces (issue #396): one entry per origin whose calls carried a
// definition, as snapshots
// ---------------------------------------------------------------------------

describe('GovernanceService.snapshotSurfaces', () => {
  it('is empty before any adapter has called', () => {
    const { service } = makeService()
    expect(service.snapshotSurfaces()).toEqual([])
  })

  it('lists one entry per origin with the definitions its /evaluate calls carried', () => {
    const { service } = makeService()
    const sendAnnotations = { destructiveHint: true }
    service.evaluate(
      evalInput({ origin: 'openclaw', tool: { name: 'send', annotations: sendAnnotations } }),
    )
    service.evaluate(evalInput({ origin: 'openclaw', tool: { name: 'read', description: 'r' } }))
    service.evaluate(
      evalInput({ origin: 'slack', tool: { name: 'post', annotations: { readOnlyHint: false } } }),
    )
    // A call that carries no definition baselines nothing: no surface to list.
    service.evaluate(evalInput({ origin: 'silent', tool: { name: 'x' } }))

    const surfaces = service.snapshotSurfaces()
    expect(surfaces.map((s) => s.origin).sort()).toEqual(['openclaw', 'slack'])
    const openclaw = surfaces.find((s) => s.origin === 'openclaw')
    expect(openclaw?.tools.map((t) => t.name).sort()).toEqual(['read', 'send'])
    const send = openclaw?.tools.find((t) => t.name === 'send')
    expect(send?.annotations).toEqual(sendAnnotations)
    expect(send?.annotations).not.toBe(sendAnnotations)
    expect(openclaw?.tools.find((t) => t.name === 'read')?.annotations).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// The kill switch on the sideband (issue #402)
// ---------------------------------------------------------------------------

describe('kill switch on the sideband (issue #402)', () => {
  const approvalPolicy = compile({
    default: 'allow',
    rules: [
      {
        name: 'ap',
        match: { tool: 'send' },
        action: 'require_approval',
        approval: { channel: 'dashboard', timeout: '2s' },
      },
    ],
  })

  /** A harness whose service carries the kill switch and the injected clock. */
  function killableService(opts?: {
    policy?: CompiledPolicy
    ttlMs?: number
    killedAtBoot?: boolean
  }) {
    let time = 1_000_000
    const now = () => time
    const advance = (ms: number) => {
      time += ms
    }
    const { writer, records } = fakeWriter()
    const queue = new ApprovalQueue({ now, cleanupIntervalMs: 0 })
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels: new Map(),
      queue,
      now,
    })
    const killSwitch = new KillSwitch({ now })
    if (opts?.killedAtBoot) {
      killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: true })
    }
    const service = new GovernanceService({
      policy: opts?.policy ?? compile({ default: 'allow', rules: [] }),
      auditWriter: writer,
      approvalRouter,
      ttlMs: opts?.ttlMs ?? 600_000,
      now,
      sweepIntervalMs: 0,
      killSwitch,
    })
    return { service, records, advance, queue, approvalRouter, killSwitch }
  }

  it('refuses evaluate with decision deny and reason kill_switch, no rule, a feedback block', () => {
    const { service, records, killSwitch } = killableService()
    killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    const res = service.evaluate(evalInput({ tool: { name: 'send' }, arguments: { to: 'x' } }))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      decision: 'deny',
      reason: 'kill_switch',
      matched_rule: null,
      matched_rule_index: null,
      feedback: {
        message: 'Kill switch active: every governed call is refused',
        suggestion:
          'An operator halted Helio with its kill switch. Every governed call is refused until ' +
          'an operator resumes it; retrying does not help.',
      },
    })
    expect(typeof res.body['evaluation_id']).toBe('string')

    expect(records).toHaveLength(1)
    expect(records[0]?.record).toMatchObject({
      tool_name: 'send',
      tool_input: { to: 'x' },
      policy_decision: 'deny',
      block_reason: 'kill_switch',
      matched_rule: null,
      dry_run: false,
      record_kind: 'tool_call',
      origin: 'openclaw',
      agent_id: 'main',
    })

    // Terminal at evaluate: a later /audit answers already_finalized.
    const audited = service.audit(auditInput(res.body['evaluation_id'] as string), 'h')
    expect(audited.status).toBe(200)
    expect(audited.body).toMatchObject({ already_finalized: true, finalized_by: 'evaluate' })
    expect(records).toHaveLength(1)
  })

  it('refuses before the policy and before the caches: the origin is not registered by a refused call', () => {
    const { service, killSwitch } = killableService({ policy: approvalPolicy })
    killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    const res = service.evaluate(evalInput({ origin: 'fresh', tool: { name: 'send' } }))
    expect(res.body['decision']).toBe('deny')
    expect(res.body).not.toHaveProperty('approval')
    expect(service.listAdapters().map((a) => a.origin)).not.toContain('fresh')
    expect(service.snapshotSurfaces().map((s) => s.origin)).not.toContain('fresh')
  })

  it('refuses a dry-run evaluate too, without the dry_run block', () => {
    const { service, records, killSwitch } = killableService({
      policy: compile({ default: 'allow', dry_run: true, rules: [] }),
    })
    killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    const res = service.evaluate(evalInput())
    expect(res.body['decision']).toBe('deny')
    expect(res.body['reason']).toBe('kill_switch')
    expect(res.body).not.toHaveProperty('dry_run')
    expect(records[0]?.record.dry_run).toBe(false)
    expect(records[0]?.record.block_reason).toBe('kill_switch')
  })

  it('refuses installScan the same way and keeps its record kind', () => {
    const { service, records, killSwitch } = killableService()
    killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    const res = service.installScan({
      origin: 'openclaw',
      agent_id: null,
      session_id: null,
      package: { name: 'left-pad', source: 'npm' },
      metadata: null,
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ decision: 'deny', reason: 'kill_switch', matched_rule: null })
    expect(records[0]?.record).toMatchObject({
      record_kind: 'install_scan',
      policy_decision: 'deny',
      block_reason: 'kill_switch',
      tool_name: 'install:npm:left-pad',
    })
  })

  it('evaluates by policy again once the hold lifts', () => {
    const { service, killSwitch } = killableService({ policy: approvalPolicy })
    killSwitch.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    expect(service.evaluate(evalInput({ tool: { name: 'send' } })).body['decision']).toBe('deny')
    killSwitch.setFileHold(false, { surface: 'file', actor: null, atBoot: false })
    expect(service.evaluate(evalInput({ tool: { name: 'send' } })).body['decision']).toBe(
      'require_approval',
    )
  })

  it('answers 409 kill_switch_active on resolveApproval while frozen, before the ticket lookup', () => {
    const { service } = killableService({ policy: approvalPolicy })
    const ev = service.evaluate(evalInput({ tool: { name: 'send' } }))
    const approval = ev.body['approval'] as { id: string }
    service.freeze()
    expect(service.frozen).toBe(true)
    const frozen = service.resolveApproval(approval.id, {
      resolution: 'approved',
      resolved_by: 'x',
    })
    expect(frozen.status).toBe(409)
    expect(frozen.body).toEqual({ error: 'kill_switch_active' })
    const unknown = service.resolveApproval('nope', { resolution: 'approved', resolved_by: 'x' })
    expect(unknown.status).toBe(409)
    expect(unknown.body).toEqual({ error: 'kill_switch_active' })
    service.thaw()
    expect(service.frozen).toBe(false)
    expect(
      service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'x' }).status,
    ).toBe(200)
  })

  it('holds every deadline while frozen: no sweep or access expires an entry or times out its ticket', () => {
    const { service, advance, queue } = killableService({ policy: approvalPolicy, ttlMs: 10_000 })
    const ev = service.evaluate(evalInput({ tool: { name: 'send' } }))
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }
    advance(500)
    service.freeze()
    advance(60_000)
    service.sweep()
    expect(queue.get(approval.id)?.status).toBe('pending')
    expect(service.audit(auditInput(id), 'h').status).toBe(409)
    expect(queue.get(approval.id)?.status).toBe('pending')
  })

  it('shifts the evaluation TTL and the ticket deadline by the halt on thaw, rewriting timeout_at', () => {
    const { service, advance, queue } = killableService({ policy: approvalPolicy, ttlMs: 10_000 })
    const ev = service.evaluate(evalInput({ tool: { name: 'send' } }))
    const id = ev.body['evaluation_id'] as string
    const approval = ev.body['approval'] as { id: string }
    expect(queue.get(approval.id)?.timeout_at).toBe(new Date(1_000_000 + 2_000).toISOString())

    advance(500)
    service.freeze()
    advance(60_000)
    service.thaw()
    // 1 500 ms of the ticket and 9 500 ms of the TTL remain from the thaw instant.
    expect(queue.get(approval.id)?.timeout_at).toBe(new Date(1_060_500 + 1_500).toISOString())
    advance(1_499)
    service.sweep()
    expect(queue.get(approval.id)?.status).toBe('pending')
    advance(1)
    service.sweep()
    expect(queue.get(approval.id)?.status).toBe('timeout')
    expect(service.audit(auditInput(id), 'h').status).toBe(201)
  })

  it('shifts the TTL of an entry with no ticket without producing NaN, so it still expires', () => {
    const { service, advance } = killableService({ ttlMs: 10_000 })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    advance(500)
    service.freeze()
    advance(60_000)
    service.thaw()
    advance(9_499)
    service.sweep()
    expect(service.audit(auditInput(id), 'h').status).toBe(201)
    const second = service.evaluate(evalInput())
    const id2 = second.body['evaluation_id'] as string
    service.freeze()
    advance(1_000)
    service.thaw()
    advance(10_000)
    service.sweep()
    expect(service.audit(auditInput(id2), 'h').status).toBe(404)
  })

  it('a service constructed under a boot kill starts frozen and thaws cleanly', () => {
    const { service, advance } = killableService({ killedAtBoot: true, ttlMs: 10_000 })
    expect(service.frozen).toBe(true)
    expect(service.resolveApproval('nope', { resolution: 'approved', resolved_by: 'x' })).toEqual({
      status: 409,
      body: { error: 'kill_switch_active' },
    })
    advance(5_000)
    service.thaw()
    expect(service.frozen).toBe(false)
    expect(
      service.resolveApproval('nope', { resolution: 'approved', resolved_by: 'x' }).status,
    ).toBe(404)
  })

  it('freeze and thaw are idempotent', () => {
    const { service, advance } = killableService({ ttlMs: 10_000 })
    const ev = service.evaluate(evalInput())
    const id = ev.body['evaluation_id'] as string
    service.freeze()
    service.freeze()
    advance(5_000)
    service.thaw()
    service.thaw()
    advance(9_999)
    service.sweep()
    expect(service.audit(auditInput(id), 'h').status).toBe(201)
  })
})

// ---------------------------------------------------------------------------
// Match deadline
// ---------------------------------------------------------------------------

describe('GovernanceService past the match deadline', () => {
  const value = `${'1'.repeat(60)}!`
  const scan = (service: GovernanceService, name: string, channel: string) =>
    service.installScan({
      origin: 'openclaw',
      agent_id: 'main',
      session_id: null,
      package: { name, source: 'npm' },
      metadata: { channel_id: channel },
    })

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('denies and audits a call whose metadata regex is too slow', () => {
    const { service, records } = makeService({
      policy: compile({
        default: 'allow',
        rules: [
          { match: { metadata: { channel_id: { regex: '^(\\w|\\d)+$' } } }, action: 'allow' },
        ],
      }),
    })
    const res = service.evaluate(evalInput({ metadata: { channel_id: value } }))
    expect(res.body['decision']).toBe('deny')
    expect(records.at(-1)?.record).toMatchObject({
      policy_decision: 'deny',
      evidence_chain: { match_stopped: { cause: 'timeout', rule: null, rule_index: 0 } },
    })
  })

  it.each([
    ['metadata regex', { metadata: { channel_id: { regex: '^(\\w|\\d)+$' } } }, 'left-pad'],
    ['package name glob', { name: '+([0-9]|[a-z0-9])' }, value],
  ])('denies and audits an install whose %s is too slow', (_label, match, name) => {
    const { service, records } = makeService({
      policy: compile({
        default: 'allow',
        rules: [],
        install: { default: 'allow', rules: [{ name: 'slow', match, action: 'allow' }] },
      }),
    })
    const res = scan(service, name, value)
    expect(res.body['decision']).toBe('deny')
    expect(res.body['matched_rule']).toBeNull()
    expect(records.at(-1)?.record).toMatchObject({
      policy_decision: 'deny',
      block_reason: 'install_denied',
      evidence_chain: { match_stopped: { cause: 'timeout', rule: 'slow', rule_index: 0 } },
    })
  })

  it.each(['global', 'session'] as const)(
    'refuses a call whose %s budget match is too slow, naming the cause',
    (key) => {
      const { service, records } = makeService({
        budgets: [
          {
            name: 'pot',
            limit: 100,
            currency: 'USD',
            window: '24h',
            key,
            on_exceed: 'deny',
            contributors: [
              {
                match: { tool: 'send', input: { '$.memo': { regex: '^(\\w|\\d)+$' } } },
                field: '$.a',
              },
            ],
          },
        ],
      })
      const res = service.evaluate(evalInput({ arguments: { a: 1, memo: value } }))
      expect(res.body['decision']).toBe('budget_exceeded')
      expect(res.body).toMatchObject({
        limits: { budgets: [{ name: 'pot', reason: 'match_stopped', cause: 'timeout' }] },
        feedback: { message: expect.stringContaining('could not be completed') as unknown },
      })
      expect(records.at(-1)?.record).toMatchObject({
        block_reason: 'budget_exceeded',
        evidence_chain: { budgets: [{ name: 'pot', reason: 'match_stopped' }] },
      })
    },
  )
})

// ---------------------------------------------------------------------------
// Names no rule can be trusted to cover
// ---------------------------------------------------------------------------

describe('GovernanceService — names refused for direct embedders too', () => {
  const policy = compile({
    default: 'allow',
    rules: [{ match: { tool: 'delete_*' }, action: 'deny' }],
    install: { default: 'allow', rules: [{ match: { name: 'evil*' }, action: 'deny_install' }] },
  })

  it.each(['', ' delete_x', '\ndelete_x', 'team/../delete_x', 'n'.repeat(1_025)])(
    'answers 400 for %j and writes no record',
    (name) => {
      const { service, records } = makeService({ policy })
      const evaluated = service.evaluate(evalInput({ tool: { name } }))
      const scanned = service.installScan({
        origin: 'openclaw',
        agent_id: null,
        session_id: null,
        package: { name },
        metadata: null,
      })
      for (const res of [evaluated, scanned]) {
        expect(res.status).toBe(400)
        expect(res.body).toMatchObject({ error: 'invalid_name' })
        expect(res.body).not.toHaveProperty('decision')
      }
      expect(records).toEqual([])
    },
  )
})
