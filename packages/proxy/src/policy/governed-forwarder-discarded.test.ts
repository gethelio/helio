/**
 * Answers the tool gave and Helio discarded: what the agent is told, what the
 * trail records, and that nothing already spent is handed back.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { GovernedForwarder } from './governed-forwarder.js'
import type { GovernedForwarderOptions } from './governed-forwarder.js'
import { compilePolicies } from './parser.js'
import { RateLimiter } from './rate-limiter.js'
import { AuditStore } from '../audit/store.js'
import { AuditWriter } from '../audit/writer.js'
import { BudgetEngine } from '../budget/engine.js'
import { BudgetLedger } from '../budget/ledger.js'
import { compileBudgets } from '../budget/parser.js'
import { EvidenceStore } from '../evidence/store.js'
import { ResponseDiscardedError } from '../upstream/discarded-response.js'
import type { PoliciesConfig } from '../config/schema.js'
import type { ForwardResult, McpForwarder, McpRequest } from '../mcp/types.js'

const LIMIT = 8_388_608
const SUGGESTION =
  'The call reached the tool and may have taken effect. Ask for less data; do not repeat it blindly.'

const closing: Array<() => void> = []

afterEach(() => {
  for (const close of closing.splice(0)) close()
})

function answer(body: unknown): ForwardResult {
  return {
    response: { status: 200, headers: { 'content-type': 'application/json' }, body },
    durationMs: 3,
  }
}

/** An object nested deeper than JSON.stringify can follow. JSON.parse has no such limit. */
function nested(depth = 20_000): unknown {
  return JSON.parse('['.repeat(depth) + ']'.repeat(depth))
}

function tooLarge(): Promise<ForwardResult> {
  return Promise.reject(ResponseDiscardedError.tooLarge(LIMIT))
}

function tooDeep(request: McpRequest): Promise<ForwardResult> {
  return Promise.resolve(answer({ jsonrpc: '2.0', id: request.id, result: { x: nested() } }))
}

function setup(
  forward: McpForwarder['forward'],
  rules: PoliciesConfig['rules'] = [],
  options: (store: AuditStore) => GovernedForwarderOptions = () => ({}),
): { governed: GovernedForwarder; store: AuditStore; writer: AuditWriter } {
  const store = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const writer = new AuditWriter({ store, flushIntervalMs: 0 })
  closing.push(() => {
    writer.close()
  })
  const { policy } = compilePolicies({ default: 'allow', dry_run: false, rules })
  const governed = new GovernedForwarder({ forward }, policy, {
    auditWriter: writer,
    ...options(store),
  })
  return { governed, store, writer }
}

const callOf = (name: string, args: Record<string, unknown> = {}): McpRequest => ({
  jsonrpc: '2.0',
  id: 9,
  method: 'tools/call',
  params: { name, arguments: args },
  session: { id: 'run-a', source: 'header' },
})

describe('an answer Helio discarded', () => {
  it('says exactly what happened when it was over the size limit', async () => {
    const { governed, store, writer } = setup(tooLarge)
    const { response } = await governed.forward(callOf('export'))
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: {
        code: -32603,
        message: 'upstream response discarded',
        data: {
          failure_class: 'upstream_response_too_large',
          failure_reason:
            'upstream response discarded: larger than the 8388608-byte limit (upstream.max_response)',
          forwarded: true,
          retry_allowed: false,
          limit_bytes: LIMIT,
          suggestion: SUGGESTION,
        },
      },
    })
    writer.flush()
    const { records } = store.list()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      tool_name: 'export',
      policy_decision: 'allow',
      block_reason: null,
      upstream_response: null,
      upstream_error:
        'upstream response discarded: larger than the 8388608-byte limit (upstream.max_response)',
    })
  })

  it('says exactly what happened, and leaves a row, when it was nested too deeply', async () => {
    const { governed, store, writer } = setup(tooDeep)
    const { response } = await governed.forward(callOf('tree'))
    expect(response.body).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: {
        code: -32603,
        message: 'upstream response discarded',
        data: {
          failure_class: 'upstream_response_unserializable',
          failure_reason: 'upstream response discarded: nested too deeply to relay',
          forwarded: true,
          retry_allowed: false,
          suggestion: SUGGESTION,
        },
      },
    })
    writer.flush()
    const { records } = store.list()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      tool_name: 'tree',
      policy_decision: 'allow',
      block_reason: null,
      upstream_response: null,
      upstream_error: 'upstream response discarded: nested too deeply to relay',
    })
  })

  it('keeps the budget charge and the rate slot of a call the tool answered', async () => {
    let engine: BudgetEngine | undefined
    const limiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const { governed, store } = setup(
      tooLarge,
      [
        {
          name: 'pay-rate',
          match: { tool: 'pay' },
          action: 'rate_limit',
          limits: { max_calls: 1, window: '1h', key: 'tool' },
        },
      ],
      (auditStore) => {
        engine = new BudgetEngine({
          budgets: compileBudgets([
            {
              name: 'pot',
              limit: 100,
              currency: 'USD',
              window: '24h',
              key: 'global',
              on_exceed: 'deny',
              contributors: [{ match: { tool: 'pay' }, field: '$.amount' }],
            },
          ]),
          cleanupIntervalMs: 0,
          ledger: new BudgetLedger({ database: auditStore.database }),
        })
        engine.hydrate()
        return { budgetEngine: engine, rateLimiter: limiter }
      },
    )
    await governed.forward(callOf('pay', { amount: 40 }))
    const spent = store.database.prepare('SELECT amount FROM budget_events').all()
    expect(spent).toEqual([{ amount: 40 }])
    const second = await governed.forward(callOf('pay', { amount: 1 }))
    expect(second.response.body).toMatchObject({ error: { data: { reason: 'rate_limited' } } })
  })

  it.each([
    [true, 'dependency_missing'],
    [false, undefined],
  ])('with requires_success: %s, leaves a dependent call %s', async (requiresSuccess, reason) => {
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const { governed } = setup(
      (request) =>
        (request.params as { name: string }).name === 'lookup'
          ? tooLarge()
          : Promise.resolve(answer({ jsonrpc: '2.0', id: request.id, result: {} })),
      [
        {
          name: 'after-lookup',
          match: { tool: 'act' },
          action: 'allow',
          requires: ['lookup'],
          requires_success: requiresSuccess,
        },
      ],
      () => ({ evidenceStore }),
    )
    await governed.forward(callOf('lookup'))
    const { response } = await governed.forward(callOf('act'))
    const body = response.body as { error?: { data: { reason: string } } }
    expect(body.error?.data.reason).toBe(reason)
  })

  it('refuses a tools/list nested too deeply as a discarded answer, not as a crash', async () => {
    const { governed } = setup((request) =>
      Promise.resolve(
        answer({
          jsonrpc: '2.0',
          id: request.id,
          result: { tools: [{ name: 'deep', inputSchema: nested() }] },
        }),
      ),
    )
    await expect(
      governed.forward({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    ).rejects.toMatchObject({ failureClass: 'upstream_response_unserializable' })
  })

  it('carries the bytes it serialized, once, for the route and the trail', async () => {
    const body = { jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'é' }] } }
    const { governed, store, writer } = setup(() => Promise.resolve(answer(body)))
    const result = await governed.forward(callOf('read'))
    expect(result.serialized?.toString()).toBe(JSON.stringify(body))
    writer.flush()
    expect(store.list().records[0]).toMatchObject({ upstream_response: body })
  })
})
