import { describe, it, expect } from 'vitest'
import { EvidenceStore } from './store.js'
import type { EvidenceStoreOptions } from './types.js'
import { checkDependencies, checkEvidence } from './grounding.js'
import { createSidebandApp } from './api.js'
import { GovernedForwarder } from '../policy/governed-forwarder.js'
import { GovernanceService } from '../sideband/governance-service.js'
import { compilePolicies } from '../policy/parser.js'
import type { CompiledPolicy } from '../policy/types.js'
import type { McpRequest } from '../mcp/types.js'

const KIB = 1_024

function create(options: EvidenceStoreOptions = {}): {
  store: EvidenceStore
  advance: (ms: number) => void
} {
  let now = 1_000_000
  const store = new EvidenceStore({ cleanupIntervalMs: 0, now: () => now, ...options })
  return {
    store,
    advance: (ms) => {
      now += ms
    },
  }
}

const put = (
  store: EvidenceStore,
  session: string,
  key: string,
  bytes: number,
  ttl?: number,
): boolean =>
  store.putEvidence(session, {
    evidence_key: key,
    data: 'a'.repeat(bytes),
    tool_name: 't',
    ...(ttl !== undefined && { ttl_seconds: ttl }),
  }).stored

describe('EvidenceStore limits, one session', () => {
  it('refuses a write over 2 MiB and keeps what is there', () => {
    const { store } = create()
    for (let i = 0; i < 20; i++) expect(put(store, 's', `k${String(i)}`, 100 * KIB)).toBe(true)
    expect(
      store.putEvidence('s', { evidence_key: 'x', data: 'a'.repeat(100 * KIB), tool_name: 't' }),
    ).toEqual({
      stored: false,
      reason: 'session_full',
    })
    expect(store.putContext('s', 'x', 'a'.repeat(100 * KIB))).toEqual({
      stored: false,
      reason: 'session_full',
    })
    expect(store.hasEvidence('s', 'k0')).toBe(true)
    expect(store.putContext('s', 'small', 1).stored).toBe(true)
  })

  it('takes 1,000 rewrites of one key, as evidence and as context', () => {
    const { store } = create()
    for (let i = 0; i < 1_000; i++) {
      expect(put(store, 's', 'k', 100 * KIB)).toBe(true)
      expect(store.putContext('s', 'c', 'a'.repeat(100 * KIB)).stored).toBe(true)
    }
  })

  it('takes 1,000 rewrites of a key that has expired each time', () => {
    const { store, advance } = create()
    for (let i = 0; i < 1_000; i++) {
      expect(put(store, 's', 'k', 100 * KIB, 1)).toBe(true)
      advance(2_000)
      expect(store.hasEvidence('s', 'k')).toBe(false)
    }
  })

  it('clears expired values before it refuses a write, and still knows their keys', () => {
    const { store, advance } = create()
    for (let i = 0; i < 100; i++) {
      expect(put(store, 's', `k${String(i)}`, 100 * KIB, 1)).toBe(true)
      advance(2_000)
    }
    expect(store.putContext('s', 'c', 'a'.repeat(1_900 * KIB)).stored).toBe(true)
    expect(checkEvidence(store, 's', ['k0', 'k99', 'never'])).toMatchObject({
      expired: ['k0', 'k99'],
      missing: ['never'],
    })
  })

  it('keeps the old value when its replacement does not fit', () => {
    const { store } = create()
    expect(put(store, 's', 'k', 10)).toBe(true)
    expect(put(store, 's', 'k', 3_000 * KIB)).toBe(false)
    expect(store.getEvidence('s', 'k')?.data).toBe('a'.repeat(10))
    expect(store.putContext('s', 'c', 'old').stored).toBe(true)
    expect(store.putContext('s', 'c', 'a'.repeat(3_000 * KIB)).stored).toBe(false)
    expect(store.getContext('s', 'c')).toBe('old')
  })

  it('refuses a value whose parsed form is what costs', () => {
    const { store } = create()
    const deep: unknown = JSON.parse('['.repeat(200_000) + ']'.repeat(200_000))
    expect(store.putContext('s', 'deep', deep)).toEqual({ stored: false, reason: 'session_full' })
  })

  it('records at most 1,000 tool names, and every required one', () => {
    const { store } = create()
    store.setRequiredTools(['lookup', 'other'])
    for (let i = 0; i < 1_500; i++) store.recordToolCall('s', `tool_${String(i)}`, true)
    expect(store.getSessionState('s').completed_tools).toHaveLength(1_000)
    store.recordToolCall('s', 'lookup', false)
    store.recordToolCall('s', 'lookup', true)
    expect(checkDependencies(store, 's', ['lookup']).satisfied).toBe(true)
    expect(checkDependencies(store, 's', ['tool_0']).satisfied).toBe(true)
    expect(checkDependencies(store, 's', ['tool_1200']).satisfied).toBe(false)
    // A name already there is still updated.
    store.recordToolCall('s', 'tool_0', false)
    expect(store.hasSuccessfulTool('s', 'tool_0')).toBe(true)
  })
})

describe('EvidenceStore limits, all sessions', () => {
  it('drops the session unused for longest, and a dropped prerequisite denies', () => {
    const { store } = create()
    for (const id of ['a', 'b', 'c', 'd']) {
      store.recordToolCall(id, 'lookup', true)
      store.putContext(id, 'c', 'a'.repeat(1_900 * KIB))
    }
    // Reading counts as use.
    expect(checkDependencies(store, 'a', ['lookup']).satisfied).toBe(true)
    store.putContext('e', 'c', 'a'.repeat(1_900 * KIB))
    expect(checkDependencies(store, 'b', ['lookup']).satisfied).toBe(false)
    for (const id of ['a', 'c', 'd']) {
      expect(checkDependencies(store, id, ['lookup']).satisfied).toBe(true)
    }
  })

  it('clears expired values before it drops a session', () => {
    const { store, advance } = create()
    store.recordToolCall('live', 'lookup', true)
    for (const id of ['a', 'b', 'c', 'd']) put(store, id, 'k', 1_900 * KIB, 1)
    advance(2_000)
    for (const id of ['e', 'f', 'g']) put(store, id, 'k', 1_900 * KIB, 60)
    expect(store.hasSuccessfulTool('live', 'lookup')).toBe(true)
    expect(store.sessionCount).toBe(8)
  })

  it('stays within its size over many sessions, and returns to nothing', () => {
    const { store, advance } = create()
    for (let i = 0; i < 20_000; i++) store.recordToolCall(`session-${String(i)}`, 'ping', true)
    expect(store.stateBytes).toBeLessThanOrEqual(8 * KIB * KIB)
    expect(store.sessionCount).toBeGreaterThan(3_000)
    advance(3_600_000)
    store.cleanup()
    expect(store.sessionCount).toBe(0)
    expect(store.stateBytes).toBe(0)
  })

  it('credits everything a session held, however it was released', () => {
    const { store, advance } = create()
    put(store, 's', 'k', 10 * KIB, 1)
    put(store, 's', 'k', 20 * KIB, 1)
    store.putContext('s', 'c', 'x')
    store.putContext('s', 'c', 'longer than before')
    store.recordToolCall('s', 't', true)
    store.recordToolCall('s', 't', false)
    advance(2_000)
    store.getEvidence('s', 'k')
    advance(3_600_000)
    store.cleanup()
    expect(store.stateBytes).toBe(0)
  })
})

describe('sideband answers for a full session', () => {
  it.each([
    ['/evidence', { evidence_key: 'k', evidence_data: 'x', tool_name: 't' }, 'evidence_data'],
    ['/context', { key: 'k', value: 'x' }, 'value'],
  ])('%s answers 507', async (path, body, field) => {
    const { store } = create({ maxSessionBytes: 10 * KIB })
    const app = createSidebandApp(store)
    const post = (value: string): Promise<Response> =>
      Promise.resolve(
        app.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: 's', ...body, [field]: value }),
        }),
      )
    expect((await post('small')).status).toBe(201)
    const res = await post('a'.repeat(20 * KIB))
    expect(res.status).toBe(507)
    expect(await res.json()).toEqual({ error: 'session_state_full' })
  })
})

describe('prerequisites a rule requires, in a session that used many tools', () => {
  const policyRequiring = (...requires: string[]): CompiledPolicy =>
    compilePolicies({
      default: 'allow',
      dry_run: false,
      rules: requires.length > 0 ? [{ match: { tool: 'act' }, action: 'allow', requires }] : [],
    }).policy

  it.each(['at start', 'after a reload'])('are recorded on the MCP door, %s', async (when) => {
    const { store } = create()
    const governed = new GovernedForwarder(
      {
        forward: (request: McpRequest) =>
          Promise.resolve({
            response: {
              status: 200,
              headers: {},
              body: { jsonrpc: '2.0', id: request.id, result: {} },
            },
            durationMs: 0,
          }),
      },
      when === 'at start' ? policyRequiring('lookup') : policyRequiring(),
      { evidenceStore: store },
    )
    if (when !== 'at start') governed.updatePolicy(policyRequiring('lookup'))
    const call = (name: string) =>
      governed.forward({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name },
        session: { id: 's', source: 'header' },
      })
    for (let i = 0; i < 1_100; i++) await call(`other_${String(i)}`)
    await call('lookup')
    const { response } = await call('act')
    expect(response.body).toHaveProperty('result')
  })

  it.each(['at start', 'after a reload'])('are recorded on the sideband, %s', (when) => {
    const { store } = create()
    const service = new GovernanceService({
      policy: when === 'at start' ? policyRequiring('lookup') : policyRequiring(),
      evidenceStore: store,
      sweepIntervalMs: 0,
    })
    if (when !== 'at start') service.updatePolicy(policyRequiring('lookup'))
    const evaluate = (name: string): { evaluation_id: string; decision: string } =>
      service.evaluate({
        origin: 'adapter',
        agent_id: null,
        session_id: 's',
        tool: { name },
        arguments: undefined,
        metadata: null,
      }).body as { evaluation_id: string; decision: string }
    const run = (name: string): void => {
      service.audit({ evaluation_id: evaluate(name).evaluation_id, status: 'success' }, 'h')
    }
    for (let i = 0; i < 1_100; i++) run(`other_${String(i)}`)
    run('lookup')
    expect(evaluate('act').decision).toBe('allow')
  })
})
