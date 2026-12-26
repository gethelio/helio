import { describe, it, expect } from 'vitest'
import { limiterKeyCapacity } from './key-capacity.js'
import { windowedLog } from './windowed-log.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { BudgetEngine } from '../budget/engine.js'
import { BudgetLedger } from '../budget/ledger.js'
import { compileBudgets } from '../budget/parser.js'
import { auditBackedDb } from '../__tests__/helpers/audit-backed-db.js'
import { mintGatedCharges, mintGatedSession } from '../__tests__/helpers/session-gate-mints.js'
import type { BudgetPeekEntry } from '../budget/engine.js'

const MIB = 1_024 * 1_024
const HOUR = 3_600_000

describe('limiterKeyCapacity', () => {
  it.each([
    [512, 10_000],
    [640, 12_500],
    [2_048, 40_000],
    [256, 5_000],
  ])('at %i MiB of heap is %i keys', (heapMib, keys) => {
    expect(limiterKeyCapacity(heapMib * MIB)).toBe(keys)
  })

  it('reads this process when it is given no heap', () => {
    expect(limiterKeyCapacity()).toBeGreaterThan(1_000)
  })
})

describe('windowedLog', () => {
  it('writes one line per 10 seconds, with the count so far', () => {
    let now = 0
    const lines: string[] = []
    const log = windowedLog(
      (line) => lines.push(line),
      () => now,
    )
    for (let i = 0; i < 50; i++) log((count) => `n=${String(count)}`)
    now = 10_000
    log((count) => `n=${String(count)}`)
    expect(lines).toEqual(['n=1', 'n=51'])
  })
})

/** A clock, and the log lines the table under test wrote. */
function setup(): {
  now: () => number
  advance: (ms: number) => void
  lines: string[]
  options: { now: () => number; cleanupIntervalMs: 0; maxKeys: 3; log: (line: string) => void }
} {
  let time = 1_000_000
  const lines: string[] = []
  const now = (): number => time
  return {
    now,
    advance: (ms) => {
      time += ms
    },
    lines,
    options: { now, cleanupIntervalMs: 0, maxKeys: 3, log: (line) => lines.push(line) },
  }
}

describe('a full rate limiter', () => {
  const params = (key: string, maxCalls = 2) => ({ key, maxCalls, windowMs: HOUR })

  it('refuses a new key, keeps every existing one, and gives no spent limit back', () => {
    const { options, lines } = setup()
    const limiter = new RateLimiter(options)
    for (const key of ['a', 'b', 'c']) limiter.record(params(key))
    limiter.record(params('a'))

    expect(limiter.peek(params('d'))).toEqual({
      allowed: false,
      current: 0,
      limit: 2,
      windowMs: HOUR,
      resetAtMs: options.now() + HOUR,
      reason: 'capacity',
    })
    expect(limiter.check(params('d'))).toMatchObject({ allowed: false, reason: 'capacity' })
    expect(limiter.listKeyStates().map((state) => state.key)).toEqual(['a', 'b', 'c'])
    expect(limiter.peek(params('b')).allowed).toBe(true)
    const spent = limiter.peek(params('a'))
    expect(spent.allowed).toBe(false)
    expect(spent.reason).toBeUndefined()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('rate limits already track 3 keys')
  })

  it('takes new keys again once old ones have expired, looking at most once a second', () => {
    const { options, advance } = setup()
    const limiter = new RateLimiter(options)
    for (const key of ['a', 'b', 'c']) limiter.record(params(key))
    advance(HOUR - 500)
    expect(limiter.peek(params('d')).allowed).toBe(false)
    advance(500)
    expect(limiter.peek(params('d')).allowed).toBe(false)
    advance(500)
    expect(limiter.peek(params('d')).allowed).toBe(true)
  })

  it('still records a call that ran, because it was allowed before', () => {
    const { options } = setup()
    const limiter = new RateLimiter(options)
    for (const key of ['a', 'b', 'c', 'd']) limiter.record(params(key, 1))
    expect(limiter.peek(params('d', 1)).allowed).toBe(false)
    expect(limiter.peek(params('d', 1)).reason).toBeUndefined()
  })
})

describe('a full spend limiter', () => {
  const params = (key: string, amount = 1) => ({ key, amount, limit: 10, windowMs: HOUR })

  it('refuses a new key, keeps every existing one, and gives no spent limit back', () => {
    const { options, advance } = setup()
    const limiter = new SpendLimiter(options)
    limiter.record(params('a', 10))
    for (const key of ['b', 'c']) limiter.record(params(key))
    const refused = {
      allowed: false,
      currentSpend: 0,
      limit: 10,
      windowMs: HOUR,
      resetAtMs: options.now() + HOUR,
      reason: 'capacity',
    }
    expect(limiter.peek(params('d'))).toEqual(refused)
    expect(limiter.check(params('d'))).toEqual(refused)
    expect(limiter.peek(params('b')).allowed).toBe(true)
    expect(limiter.peek(params('a'))).toMatchObject({ allowed: false, currentSpend: 10 })
    expect(limiter.peek(params('d', -1)).reason).toBe('invalid_amount')
    advance(HOUR)
    expect(limiter.peek(params('d')).allowed).toBe(true)
  })
})

describe('a full budget engine', () => {
  const [perSession, daily] = compileBudgets([
    {
      name: 'per-session',
      limit: 10,
      currency: 'USD',
      window: 'session',
      key: 'session',
      idle_ttl: '1h',
      on_exceed: 'require_approval',
      approval: { channel: 'dashboard' },
      contributors: [{ match: { tool: 'pay' }, field: '$.amount' }],
    },
    {
      name: 'daily',
      limit: 10,
      currency: 'USD',
      window: '24h',
      key: 'global',
      on_exceed: 'deny',
      contributors: [{ match: { tool: 'buy' }, field: '$.amount' }],
    },
  ])
  if (!perSession || !daily) throw new Error('budgets did not compile')

  const charge = (engine: BudgetEngine, session: string, amount: number, toolName = 'pay') =>
    mintGatedCharges(
      engine.resolveCharges({
        toolName,
        toolArguments: { amount },
        sessionId: mintGatedSession(session),
        senderId: null,
        upstream: null,
      }).charges,
    )
  const peek = (engine: BudgetEngine, session: string, amount = 1): BudgetPeekEntry | undefined =>
    engine.peekAll(charge(engine, session, amount)).entries[0]
  const spend = (engine: BudgetEngine, session: string, amount: number, tool = 'pay'): void => {
    engine.recordAll(charge(engine, session, amount, tool), {
      kind: 'spend',
      auditRecordId: `${session}-${String(amount)}`,
      origin: 'mcp',
      toolName: tool,
      timestampIso: new Date(0).toISOString(),
    })
  }

  it('counts the pots of every budget together, and refuses only a new one', () => {
    const { options, lines } = setup()
    const engine = new BudgetEngine({ ...options, budgets: [perSession, daily] })
    spend(engine, 'a', 10)
    spend(engine, 'b', 1)
    spend(engine, 'x', 1, 'buy')
    expect(peek(engine, 'c')).toMatchObject({ allowed: false, reason: 'capacity', spent: 0 })
    expect(peek(engine, 'b')).toMatchObject({ allowed: true, spent: 1 })
    expect(peek(engine, 'a')).toMatchObject({ allowed: false, spent: 10 })
    expect(peek(engine, 'a')?.reason).toBeUndefined()
    expect(lines).toHaveLength(1)
  })

  it('takes a new pot once an idle one is collected', () => {
    const { options, advance } = setup()
    const engine = new BudgetEngine({ ...options, budgets: [perSession] })
    for (const session of ['a', 'b', 'c']) spend(engine, session, 1)
    expect(peek(engine, 'd')?.allowed).toBe(false)
    advance(HOUR + 1)
    expect(peek(engine, 'd')?.allowed).toBe(true)
  })

  it('loads every pot from the ledger after a restart, however many there are', () => {
    const { options } = setup()
    const database = auditBackedDb()
    const ledger = new BudgetLedger({ database, now: options.now })
    const before = new BudgetEngine({ ...options, maxKeys: 100, budgets: [perSession], ledger })
    before.hydrate()
    for (const session of ['a', 'b', 'c', 'd', 'e']) spend(before, session, 10)

    const after = new BudgetEngine({ ...options, budgets: [perSession], ledger })
    after.hydrate()
    for (const session of ['a', 'b', 'c', 'd', 'e']) {
      expect(peek(after, session)).toMatchObject({ allowed: false, spent: 10 })
      expect(peek(after, session)?.reason).toBeUndefined()
    }
    expect(peek(after, 'new')).toMatchObject({ allowed: false, reason: 'capacity' })
  })
})
