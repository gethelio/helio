/** What an upstream can make Helio keep about its tools, and that filling it is no way past drift detection. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DefinitionBudget, ToolAnnotationCache, isOmittedValue } from './annotation-cache.js'
import { ResponseDiscardedError } from '../upstream/discarded-response.js'
import { GovernedForwarder } from './governed-forwarder.js'
import { compilePolicies } from './parser.js'
import { AuditStore } from '../audit/store.js'
import { AuditWriter } from '../audit/writer.js'
import { ToolBaselineStore } from '../baseline/store.js'
import { ApprovalQueue } from '../approval/queue.js'
import { ApprovalRouter } from '../approval/router.js'
import { QueueChannel } from '../approval/channels.js'
import { GovernanceService } from '../sideband/governance-service.js'
import { trailAnnotationSource, resolveRowAnnotations } from './simulate/context.js'
import type { PoliciesConfig } from '../config/schema.js'
import type { ForwardResult, McpRequest } from '../mcp/types.js'

const KIB = 1_024
const MIB = 1_024 * KIB

type Tool = Record<string, unknown>

const listOf = (tools: readonly Tool[]): unknown => ({ jsonrpc: '2.0', id: 1, result: { tools } })
const tools = (count: number, from = 0): Tool[] =>
  Array.from({ length: count }, (_, i) => ({ name: `tool_${String(i + from)}` }))

let logged: string[]

beforeEach(() => {
  logged = []
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '))
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

describe('ToolAnnotationCache limits', () => {
  it('baselines 10,000 tools, and the next one is gated as drift', () => {
    const cache = new ToolAnnotationCache()
    expect(cache.update(listOf(tools(10_000))).baselined).toHaveLength(10_000)
    expect(cache.getDrift('never_listed')).toBeUndefined()

    const update = cache.update(listOf(tools(10_001)))
    expect(update).toMatchObject({ baselined: [], drifted: [], unbaselined: 1 })
    expect(cache.getDrift('tool_10000')).toEqual({
      toolName: 'tool_10000',
      changes: [{ aspect: 'no_baseline', baseline: null, current: null }],
    })
    expect(cache.getDrift('tool_1')).toBeUndefined()
    expect(cache.size).toBe(10_000)
  })

  it('keeps 4 MiB of definitions, and goes on comparing the tools it knows', () => {
    const cache = new ToolAnnotationCache()
    const big = (name: string, letter = 'a'): Tool => ({ name, description: letter.repeat(MIB) })
    const update = cache.update(listOf(['a', 'b', 'c', 'd', 'small'].map((name) => big(name))))
    expect(update.baselined).toEqual(['a', 'b', 'c'])
    expect(cache.getDrift('d')?.changes[0]?.aspect).toBe('no_baseline')
    expect(cache.update(listOf([big('a', 'z')])).drifted.map((event) => event.toolName)).toEqual([
      'a',
    ])
    expect(cache.update(listOf([big('a')])).reverted).toEqual(['a'])
  })

  it('names a large changed value by its size and hash, and tells two of them apart', () => {
    const cache = new ToolAnnotationCache()
    cache.update(listOf([{ name: 't', description: 'short', title: 'x'.repeat(10 * KIB) }]))
    const change = (letter: string) =>
      cache.update(listOf([{ name: 't', description: 'new', title: letter.repeat(10 * KIB) }]))
        .drifted[0]?.changes
    const first = change('y')
    expect(first).toEqual([
      { aspect: 'description', baseline: 'short', current: 'new' },
      {
        aspect: 'title',
        baseline: { omitted_bytes: 10 * KIB + 2, sha256: expect.any(String) as unknown },
        current: { omitted_bytes: 10 * KIB + 2, sha256: expect.any(String) as unknown },
      },
    ])
    expect(change('y')).toBeUndefined()
    expect(change('z')).toBeDefined()
  })

  it('accepts a drifted tool at the limit, and refuses one that would not fit', () => {
    const cache = new ToolAnnotationCache()
    cache.update(listOf([{ name: 'a' }, { name: 'b', description: 'b'.repeat(3 * MIB) }]))
    cache.update(listOf([{ name: 'a', title: 'new' }, { name: 'b' }]))
    expect(cache.accept('a')).toMatchObject({ ok: true })
    expect(cache.accept('b')).toMatchObject({ ok: true })
    cache.update(listOf([{ name: 'a', description: 'a'.repeat(5 * MIB) }]))
    expect(cache.accept('a')).toEqual({ ok: false, reason: 'baseline_limit' })
    expect(cache.isDrifted('a')).toBe(true)
    // What b gave back can be used again.
    expect(cache.update(listOf([{ name: 'c', title: 'c'.repeat(3 * MIB) }])).baselined).toEqual([
      'c',
    ])
  })

  it('takes no new baseline once stored ones were left out, whatever room there is', () => {
    const cache = new ToolAnnotationCache()
    cache.restore([{ name: 'known', definition: { name: 'known' } }], { omitted: true })
    const update = cache.update(listOf([{ name: 'known' }, { name: 'left_out', title: 'changed' }]))
    expect(update).toMatchObject({ confirmed: ['known'], baselined: [], unbaselined: 1 })
    expect(cache.getDrift('left_out')?.changes[0]?.aspect).toBe('no_baseline')
  })

  it('handles a list of many repeated names without looking at each pair', () => {
    const cache = new ToolAnnotationCache()
    const repeated = tools(40_000)
    const start = performance.now()
    cache.update(listOf([...repeated, ...repeated]))
    expect(performance.now() - start).toBeLessThan(5_000)
    expect(cache.getDrift('tool_1')?.changes[0]?.aspect).toBe('duplicate')
    expect(cache.getDrift('tool_39999')?.changes[0]?.aspect).toBe('no_baseline')
  })

  it('shares one copy of the changes between everything that holds them', () => {
    const cache = new ToolAnnotationCache()
    cache.update(listOf([{ name: 't', title: 'a' }]))
    cache.update(listOf([{ name: 't', title: 'b' }]))
    const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const ticket = () =>
      queue.add({
        tool_name: 't',
        tool_input: {},
        matched_rule: null,
        rule_index: null,
        channel_name: 'dashboard',
        session_id: null,
        timeout_ms: 1_000,
        tool_drift: { changes: cache.getDrift('t')?.changes ?? [], mode: 'log' },
      })
    expect(ticket().tool_drift?.changes).toBe(ticket().tool_drift?.changes)
  })

  it('ignores a listed name longer than any call may carry, repeated or not', () => {
    const cache = new ToolAnnotationCache()
    const long = 'n'.repeat(1_025)
    const longest = 'n'.repeat(1_024)
    const update = cache.update(
      listOf([{ name: long }, { name: `${long}2` }, { name: `${long}2` }, { name: longest }]),
    )
    expect(update).toMatchObject({ baselined: [longest], drifted: [], unbaselined: 0 })
    expect(cache.snapshotTools().map((tool) => tool.name)).toEqual([longest])
  })

  it('ignores a malformed listed name, which no call may carry', () => {
    const cache = new ToolAnnotationCache()
    const update = cache.update(
      listOf([{ name: 'a\nb' }, { name: ' a' }, { name: '../a' }, { name: 'team/a' }]),
    )
    expect(update).toMatchObject({ baselined: ['team/a'], drifted: [], unbaselined: 0 })
  })

  it('counts the names of repeated tools it has no baseline for, and gives them back', () => {
    const budget = new DefinitionBudget(2_000)
    const cache = new ToolAnnotationCache({ baselineBudget: budget })
    const name = (letter: string): string => letter.repeat(900)
    const twice = (letter: string): Tool[] => [{ name: name(letter) }, { name: name(letter) }]
    expect(cache.update(listOf([...twice('a'), ...twice('b')])).unbaselined).toBe(0)
    expect(cache.update(listOf(twice('c'))).unbaselined).toBe(1)
    // Listed once, the name is baselined and its drift is over.
    expect(cache.update(listOf([{ name: name('a') }])).baselined).toEqual([name('a')])
  })

  it('does not take a value an upstream shaped like an omitted one for one', () => {
    const cache = new ToolAnnotationCache({ driftBudget: new DefinitionBudget(500) })
    const forged = { omitted_bytes: 1, sha256: 'a'.repeat(64), padding: 'p'.repeat(3_000) }
    cache.update(listOf([{ name: 't', title: 'x' }]))
    cache.update(listOf([{ name: 't', title: forged }]))
    expect(cache.getDrift('t')?.changes[0]?.current).toEqual({
      omitted_bytes: JSON.stringify(forged).length,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    })
    const real = { omitted_bytes: 5_000, sha256: 'a'.repeat(64) }
    expect(isOmittedValue(real)).toBe(true)
    for (const other of [
      { ...real, destructiveHint: false },
      { ...real, sha256: 'ab' },
      { ...real, omitted_bytes: '5000' },
      { omitted_bytes: 5_000 },
    ]) {
      expect(isOmittedValue(other)).toBe(false)
    }
  })

  it('leaves everything as it was when one definition cannot be written as JSON', () => {
    const cache = new ToolAnnotationCache()
    cache.update(listOf([{ name: 'a' }, { name: 'z', title: 'reviewed' }]))
    const before = [cache.snapshotTools(), cache.snapshotBaselines()]
    const deep: unknown = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000))
    for (const bad of [
      [{ name: 'deep', inputSchema: deep }],
      [{ name: 'deep' }, { name: 'deep', inputSchema: deep }],
    ]) {
      expect(() =>
        cache.update(listOf([{ name: 'new' }, ...bad, { name: 'z', title: 'changed' }])),
      ).toThrow(ResponseDiscardedError)
      expect([cache.snapshotTools(), cache.snapshotBaselines()]).toEqual(before)
    }
  })

  it('keeps only the hints of an annotations object', () => {
    const cache = new ToolAnnotationCache()
    const annotations = { readOnlyHint: true, destructiveHint: { x: [1] }, extra: ['much'] }
    cache.update(listOf([{ name: 't', annotations }]))
    expect(cache.get('t')).toEqual({ readOnlyHint: true, destructiveHint: {} })
    expect(cache.getCurrent('t')).toEqual({ readOnlyHint: true, destructiveHint: {} })
  })
})

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

function door(
  policies: Partial<PoliciesConfig>,
  answer: { tools: readonly Tool[] },
  store = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  }),
) {
  const writer = new AuditWriter({ store, flushIntervalMs: 0 })
  const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
  const router = new ApprovalRouter({
    defaultTimeoutMs: 60_000,
    defaultOnTimeout: 'deny',
    channels: new Map([['dashboard', new QueueChannel()]]),
    queue,
  })
  const forwarded: string[] = []
  const governed = new GovernedForwarder(
    {
      forward(request: McpRequest): Promise<ForwardResult> {
        const name = (request.params as { name?: string } | undefined)?.name
        if (name !== undefined) forwarded.push(name)
        const body =
          request.method === 'tools/list'
            ? listOf(answer.tools)
            : { jsonrpc: '2.0', id: request.id, result: {} }
        return Promise.resolve({ response: { status: 200, headers: {}, body }, durationMs: 0 })
      },
    },
    compilePolicies({ default: 'allow', dry_run: false, rules: [], ...policies }).policy,
    {
      auditWriter: writer,
      approvalRouter: router,
      baselineStore: new ToolBaselineStore({ database: store.database }),
    },
  )
  const call = (name: string): Promise<ForwardResult> =>
    governed.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    })
  const rows = () => {
    writer.flush()
    return store
      .listForExport()
      .records.filter((r) => r.record_kind === 'tool_call' && r.tool_name === 'new_tool')
  }
  return { governed, call, forwarded, rows, queue, router, store }
}

describe('a door at the baseline limit', () => {
  const full = { tools: [...tools(10_000), { name: 'new_tool' }] }

  it('blocks a tool without a baseline by default, and says why', async () => {
    const { governed, call, forwarded, rows } = door({}, full)
    await governed.primeAnnotationCache()
    const { response } = await call('new_tool')
    expect(response.body).toMatchObject({
      error: {
        message: 'Tool "new_tool" has no baseline',
        data: {
          blocked: true,
          reason: 'tool_definition_drift',
          drifted_aspects: ['no_baseline'],
          suggestion: expect.stringContaining('10,000 tools') as unknown,
          retry_allowed: false,
        },
      },
    })
    expect(forwarded).toEqual([])
    await call('tool_5')
    expect(forwarded).toEqual(['tool_5'])
    expect(rows()[0]).toMatchObject({
      policy_decision: 'deny',
      block_reason: 'tool_definition_drift',
      evidence_chain: { tool_drift: { mode: 'block', changes: [{ aspect: 'no_baseline' }] } },
    })
  })

  it('asks for approval under require_approval', async () => {
    const { governed, call, forwarded, queue, router } = door(
      { on_tool_drift: 'require_approval' },
      full,
    )
    await governed.primeAnnotationCache()
    const held = call('new_tool')
    await vi.waitFor(() => {
      expect(queue.listPending()).toHaveLength(1)
    })
    const [ticket] = queue.listPending()
    expect(ticket?.tool_drift?.changes[0]?.aspect).toBe('no_baseline')
    router.approve(ticket?.id ?? '', 'me')
    await held
    expect(forwarded).toEqual(['new_tool'])
  })

  it('lets the call through under log, and records it', async () => {
    const { governed, call, forwarded, rows } = door({ on_tool_drift: 'log' }, full)
    await governed.primeAnnotationCache()
    await call('new_tool')
    expect(forwarded).toEqual(['new_tool'])
    expect(rows()[0]).toMatchObject({
      evidence_chain: { tool_drift: { mode: 'log', changes: [{ aspect: 'no_baseline' }] } },
    })
  })

  it('still lists and accepts baselines', async () => {
    const answer = { tools: tools(10_001) }
    const { governed } = door({}, answer)
    await governed.primeAnnotationCache()
    expect(governed.listBaselines().baselines).toHaveLength(10_000)
    answer.tools = [{ name: 'tool_1', title: 'new' }]
    await governed.primeAnnotationCache()
    expect(governed.acceptBaseline('tool_1', 'me')).toMatchObject({ ok: true, persisted: true })
    expect(governed.acceptBaseline('tool_10000', 'me')).toEqual({
      ok: false,
      reason: 'unknown_tool',
    })
  })
})

describe('booting on more stored baselines than Helio keeps', () => {
  function overfull(): AuditStore {
    const store = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const baselines = new ToolBaselineStore({ database: store.database })
    const row = (tool: string, title?: string) => ({
      tool,
      definition: { name: tool, ...(title !== undefined && { title }) },
      fingerprint: tool,
    })
    const insert = (from: number, count: number, at: string): void => {
      baselines.insertNew(
        undefined,
        tools(count, from).map((tool) => row(String(tool['name']))),
        at,
      )
    }
    insert(5_000, 15_000, '2026-01-02T00:00:00.000Z')
    insert(0, 5_000, '2026-01-01T00:00:00.000Z')
    baselines.insertNew(undefined, [row('giant', 'g'.repeat(6 * MIB))], '2025-12-31T00:00:00.000Z')
    return store
  }

  it('loads the oldest that fit, and gates the rest instead of baselining them again', async () => {
    const store = overfull()
    const live = [{ name: 'tool_1' }, { name: 'tool_19999', title: 'changed while down' }]
    const { governed, call, forwarded } = door({}, { tools: live }, store)
    expect(governed.restoreBaselines()).toBe(10_000)
    await governed.primeAnnotationCache()
    await call('tool_1')
    await call('tool_19999')
    await call('giant')
    expect(forwarded).toEqual(['tool_1'])
    expect(logged.join('\n')).toContain('more stored tool baselines than it keeps')
  })

  it('reads a definition only when it is asked for', () => {
    const [first] = new ToolBaselineStore({ database: overfull().database }).load(undefined)
    expect(first?.tool).toBe('tool_0')
    expect(first?.definition).toEqual({ name: 'tool_0' })
    expect(Object.getOwnPropertyDescriptor(first, 'definition')).toHaveProperty('get')
  })
})

// ---------------------------------------------------------------------------
// The sideband
// ---------------------------------------------------------------------------

describe('definitions sent by adapters', () => {
  it('share 4 MiB between every origin, and known tools go on', () => {
    const service = new GovernanceService({
      policy: compilePolicies({ default: 'allow', dry_run: false, rules: [] }).policy,
      sweepIntervalMs: 0,
    })
    const evaluate = (origin: string, name: string, kib: number) =>
      service.evaluate({
        origin,
        agent_id: null,
        session_id: null,
        tool: { name, description: 'd'.repeat(kib * KIB) },
        arguments: undefined,
        metadata: null,
      })
    const statuses = Array.from({ length: 6 }, (_, i) =>
      evaluate(`origin-${String(i % 3)}`, `t${String(i)}`, 1_000),
    ).map((result) => result.status)
    expect(statuses).toEqual([200, 200, 200, 200, 400, 400])
    expect(evaluate('origin-1', 'another', 1_000).body).toEqual({ error: 'tool_baseline_limit' })
    expect(evaluate('origin-0', 't0', 1_000).body).toMatchObject({ decision: 'allow' })
    expect(evaluate('origin-0', 't0', 1).body).toMatchObject({ decision: 'deny' })
  })
})

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

describe('simulation over rows whose definitions were left out', () => {
  const store = (): AuditStore =>
    new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
  const omitted = { omitted_bytes: 5_000, sha256: 'ab'.repeat(32) }

  it.each([
    ['annotations', omitted, { readOnlyHint: true }, 'unknown'],
    ['annotations', { readOnlyHint: true }, omitted, 'unknown'],
    ['other', omitted, omitted, 'unknown'],
    ['duplicate', omitted, omitted, 'unknown'],
    ['no_baseline', null, null, 'drift'],
  ])('reads %s with %j and %j as %s', async (aspect, baseline, current, step) => {
    const auditStore = store()
    const { rows, call } = door({}, { tools: [] }, auditStore)
    await call('new_tool')
    const [row] = rows()
    if (!row) throw new Error('no row')
    const resolved = resolveRowAnnotations(
      {
        ...row,
        evidence_chain: { tool_drift: { mode: 'log', changes: [{ aspect, baseline, current }] } },
      },
      trailAnnotationSource(auditStore),
    )
    expect(resolved).toMatchObject({ baseline: undefined, current: undefined, step })
    expect(resolved.driftEvent?.changes).toHaveLength(1)
  })
})
