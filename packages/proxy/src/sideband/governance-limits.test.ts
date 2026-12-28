/** What an adapter can make the governance service hold, and what it is told at each bound. */

import { describe, it, expect } from 'vitest'
import { GovernanceService } from './governance-service.js'
import type { EvaluateInput, GovernanceServiceOptions } from './governance-service.js'
import { compilePolicies } from '../policy/parser.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { BudgetEngine } from '../budget/engine.js'
import { compileBudgets } from '../budget/parser.js'
import { ApprovalQueue } from '../approval/queue.js'
import { ApprovalRouter } from '../approval/router.js'
import { AuditStore } from '../audit/store.js'
import { AuditWriter } from '../audit/writer.js'
import type { PoliciesConfig } from '../config/schema.js'

const quiet = { cleanupIntervalMs: 0, log: () => undefined } as const

function create(
  rules: PoliciesConfig['rules'],
  options: Partial<GovernanceServiceOptions> = {},
): { service: GovernanceService; store: AuditStore; writer: AuditWriter; queue: ApprovalQueue } {
  const store = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const writer = new AuditWriter({ store, flushIntervalMs: 0 })
  const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
  const service = new GovernanceService({
    policy: compilePolicies({ default: 'allow', dry_run: false, rules }).policy,
    auditWriter: writer,
    approvalRouter: new ApprovalRouter({
      defaultTimeoutMs: 60_000,
      defaultOnTimeout: 'deny',
      channels: new Map(),
      queue,
    }),
    sweepIntervalMs: 0,
    ...options,
  })
  return { service, store, writer, queue }
}

const evaluation = (overrides: Partial<EvaluateInput> = {}): EvaluateInput => ({
  origin: 'adapter',
  agent_id: null,
  session_id: 's',
  tool: { name: 'pay' },
  arguments: {},
  metadata: null,
  ...overrides,
})

const limitRule = (
  action: 'rate_limit' | 'spend_limit',
  key: 'session' | 'sender_id',
): PoliciesConfig['rules'][number] => ({
  name: 'limit',
  match: { tool: 'pay', metadata: { channel_id: { eq: 'C1' } } },
  action,
  feedback: { message: 'Over the limit.', suggestion: 'Come back tomorrow.' },
  limits:
    action === 'rate_limit'
      ? { max_calls: 5, window: '1h', key }
      : { max_spend: { field: '$.amount', limit: 50, currency: 'USD', window: '1h', key } },
})

describe('a limiter table that is full', () => {
  const full = { ...quiet, maxKeys: 1 }
  const metadata = (sender: string): Record<string, unknown> => ({
    channel_id: 'C1',
    sender_id: sender,
  })

  it.each([
    ['rate_limit', 'rate_limited', 'rate', 'rate limits'],
    ['spend_limit', 'spend_limited', 'spend', 'spend limits'],
  ] as const)('refuses a new session under %s, naming the cause', (action, wire, block, label) => {
    const { service, store, writer } = create([limitRule(action, 'session')], {
      rateLimiter: new RateLimiter(full),
      spendLimiter: new SpendLimiter(full),
    })
    const call = (session: string) =>
      service.evaluate(
        evaluation({ session_id: session, arguments: { amount: 1 }, metadata: metadata('U1') }),
      )
    const first = call('one').body as { evaluation_id: string }
    service.audit({ evaluation_id: first.evaluation_id, status: 'success' }, 'hash')

    const refused = call('two')
    expect(refused.status).toBe(200)
    expect(refused.body).toMatchObject({
      decision: wire,
      limits: { [block]: { reason: 'capacity' } },
      feedback: { suggestion: expect.stringContaining(`most keys it can for ${label}`) as unknown },
    })
    expect(call('one').body).toMatchObject({ decision: 'allow' })
    writer.flush()
    const row = store.list().records.find((record) => record.block_reason !== null)
    expect(row).toMatchObject({
      block_reason: wire,
      evidence_chain: { [block]: { reason: 'capacity' } },
    })
  })

  it.each(['rate_limit', 'spend_limit'] as const)(
    'answers 503 for a new sender under %s',
    (action) => {
      const { service } = create([limitRule(action, 'sender_id')], {
        rateLimiter: new RateLimiter(full),
        spendLimiter: new SpendLimiter(full),
      })
      const call = (sender: string) =>
        service.evaluate(evaluation({ arguments: { amount: 1 }, metadata: metadata(sender) }))
      const first = call('U1').body as { evaluation_id: string }
      service.audit({ evaluation_id: first.evaluation_id, status: 'success' }, 'hash')
      expect(call('U2')).toEqual({ status: 503, body: { error: 'limit_capacity_exhausted' } })
      expect(call('U1').status).toBe(200)
    },
  )

  it.each([
    ['session', 200, { decision: 'budget_exceeded' }],
    ['sender_id', 503, { error: 'limit_capacity_exhausted' }],
  ] as const)('refuses a new pot keyed by %s and raises no ticket', (key, status, body) => {
    const breaches: unknown[] = []
    const { service, queue } = create([], {
      budgetEngine: new BudgetEngine({
        ...full,
        onBreach: (event) => breaches.push(event),
        budgets: compileBudgets([
          {
            name: 'pot',
            limit: 50,
            currency: 'USD',
            window: '24h',
            key,
            on_exceed: 'require_approval',
            approval: { channel: 'dashboard' },
            contributors: [{ match: { tool: 'pay' }, field: '$.amount' }],
          },
        ]),
      }),
    })
    const call = (id: string) =>
      service.evaluate(
        evaluation({ session_id: id, arguments: { amount: 1 }, metadata: metadata(id) }),
      )
    const first = call('one').body as { evaluation_id: string }
    service.audit({ evaluation_id: first.evaluation_id, status: 'success' }, 'hash')
    const refused = call('two')
    expect(refused.status).toBe(status)
    expect(refused.body).toMatchObject(body)
    if (status === 200) {
      expect(refused.body).toMatchObject({
        limits: { budgets: [{ allowed: false, reason: 'capacity' }] },
        feedback: {
          suggestion: expect.stringContaining('most keys it can for budgets') as unknown,
        },
      })
    }
    expect(queue.listPending()).toEqual([])
    expect(breaches).toEqual([])
  })

  it('caps senders at the number of keys the limiters hold', () => {
    const { service } = create([limitRule('rate_limit', 'sender_id')], {
      rateLimiter: new RateLimiter(quiet),
      maxSenderKeys: 2,
    })
    const call = (sender: string) => service.evaluate(evaluation({ metadata: metadata(sender) }))
    expect([call('a').status, call('b').status, call('c').status]).toEqual([200, 200, 503])
  })
})

describe('pending evaluations', () => {
  const args = (kib: number): Record<string, unknown> => ({ c: 'a'.repeat(kib * 1_024) })

  it('hold at most 8 MiB of arguments, and make room as they finish', () => {
    const { service } = create([])
    const ids: string[] = []
    let refused: unknown
    for (let i = 0; i < 200 && refused === undefined; i++) {
      const result = service.evaluate(evaluation({ arguments: args(60) }))
      if (result.status === 503) refused = result.body
      else ids.push((result.body as { evaluation_id: string }).evaluation_id)
    }
    expect(refused).toEqual({ error: 'evaluation_backlog_full' })
    expect(ids.length).toBeGreaterThan(130)
    expect(ids.length).toBeLessThan(137)
    service.audit({ evaluation_id: ids[0] ?? '', status: 'not_executed' }, 'hash')
    expect(service.evaluate(evaluation({ arguments: args(60) })).status).toBe(200)
  })

  it('give back exactly what was evaluated, to the approver and to the trail', () => {
    const { service, store, writer, queue } = create([
      { match: { tool: 'pay' }, action: 'require_approval', approval: { channel: 'dashboard' } },
    ])
    const input = { amount: 5, list: [1, { a: null }] }
    const { body } = service.evaluate(
      evaluation({ arguments: input, metadata: { sender_id: 'U1' } }),
    )
    input.list.push(2)
    const [ticket] = queue.listPending()
    expect(ticket?.tool_input).toEqual({ amount: 5, list: [1, { a: null }] })
    expect(JSON.parse(JSON.stringify(ticket))).toMatchObject({
      tool_input: { amount: 5, list: [1, { a: null }] },
    })
    const { evaluation_id: id, approval } = body as {
      evaluation_id: string
      approval: { id: string }
    }
    service.resolveApproval(approval.id, { resolution: 'approved', resolved_by: 'me' })
    service.audit({ evaluation_id: id, status: 'success' }, 'hash')
    writer.flush()
    expect(store.list().records[0]).toMatchObject({
      tool_input: { amount: 5, list: [1, { a: null }] },
      metadata: { sender_id: 'U1' },
    })
  })
})

describe('finished evaluations', () => {
  it('are remembered up to a bound, the oldest forgotten first', () => {
    const { service } = create([{ match: { tool: 'pay' }, action: 'deny' }], { maxTombstones: 2 })
    const ids = [1, 2, 3].map(
      () => (service.evaluate(evaluation()).body as { evaluation_id: string }).evaluation_id,
    )
    const replay = (id = ''): unknown =>
      service.audit({ evaluation_id: id, status: 'not_executed' }, 'hash').body
    expect(replay(ids[0])).toEqual({ error: 'evaluation_unknown' })
    expect(replay(ids[1])).toMatchObject({ already_finalized: true })
    expect(replay(ids[2])).toMatchObject({ already_finalized: true })
  })
})
