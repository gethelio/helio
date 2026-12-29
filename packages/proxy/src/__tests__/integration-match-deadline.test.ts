/**
 * The match deadline over a real socket: one call with a value that a config
 * pattern is slow on must be refused and audited, and must not hold up others.
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createApp, startServer } from '../server.js'
import { AuditStore, AuditWriter } from '../audit/index.js'
import { BudgetEngine } from '../budget/engine.js'
import { compileBudgets } from '../budget/parser.js'
import { GovernedForwarder } from '../policy/governed-forwarder.js'
import { compilePolicies } from '../policy/index.js'
import type { PoliciesConfig } from '../config/schema.js'
import type { McpForwarder, McpRequest } from '../mcp/types.js'
import { makeConfig } from './helpers/test-utils.js'

const SLOW_VALUE = `${'1'.repeat(60)}!`
const SLOW_REGEX = '^(\\w|\\d)+$'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

async function start(rules: PoliciesConfig['rules'], budgetRegex?: string) {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const forwarded: McpRequest[] = []
  const inner: McpForwarder = {
    forward(request) {
      forwarded.push(request)
      return Promise.resolve({
        response: {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { jsonrpc: '2.0', id: request.id ?? null, result: { content: [] } },
        },
        durationMs: 0,
      })
    },
  }
  const store = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const auditWriter = new AuditWriter({ store, flushIntervalMs: 0 })
  const budgetEngine =
    budgetRegex === undefined
      ? undefined
      : new BudgetEngine({
          cleanupIntervalMs: 0,
          budgets: compileBudgets([
            {
              name: 'pot',
              limit: 100,
              currency: 'USD',
              window: '24h',
              key: 'global',
              on_exceed: 'deny',
              contributors: [
                {
                  match: { tool: 'send', input: { '$.memo': { regex: budgetRegex } } },
                  field: '$.amount',
                },
              ],
            },
          ]),
        })
  const { policy } = compilePolicies({ default: 'allow', dry_run: false, rules })
  const governed = new GovernedForwarder(inner, policy, {
    auditWriter,
    ...(budgetEngine && { budgetEngine }),
  })
  const config = makeConfig()
  const handle = await startServer(createApp(config, governed), config)
  cleanups.push(async () => {
    await handle.close()
    auditWriter.close()
  })
  const { port } = handle.server.address() as AddressInfo

  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${String(port)}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    return (await response.json()) as {
      error?: { message: string; data: Record<string, unknown> }
      result?: unknown
    }
  }
  const audited = () => {
    auditWriter.flush()
    return store.list().records
  }
  return { call, forwarded, audited }
}

describe('match deadline on the MCP door', () => {
  it.each([
    ['a regex', { input: { '$.memo': { regex: SLOW_REGEX } } }, 'send'],
    ['a tool glob', { tool: '+([0-9]|[a-z0-9])' }, SLOW_VALUE],
  ])('refuses and audits a call that %s is too slow on', async (_label, match, name) => {
    const { call, forwarded, audited } = await start([{ name: 'slow', match, action: 'allow' }])
    const startedAt = performance.now()
    const [refused, health] = await Promise.all([
      call(name, { memo: SLOW_VALUE }),
      call('read', { memo: 'short' }),
    ])
    expect(performance.now() - startedAt).toBeLessThan(5_000)
    expect(refused.error?.data['reason']).toBe('policy_denied')
    expect(refused.error?.message).toContain('did not finish within 100 ms')
    expect(health.result).toBeDefined()
    expect(forwarded).toHaveLength(1)
    const row = audited().find((record) => record.tool_name === name)
    expect(row).toMatchObject({
      policy_decision: 'deny',
      block_reason: 'policy_denied',
      evidence_chain: { match_stopped: { cause: 'timeout', rule: 'slow', rule_index: 0 } },
    })
  })

  // This regex overflows V8's backtrack stack on a value this long, and throws.
  // On a slow machine it passes the deadline first, which is refused the same way.
  it('refuses and audits a call whose match throws', async () => {
    const { call, forwarded, audited } = await start([
      {
        name: 'throws',
        match: { input: { '$.memo': { regex: '^(?:(a)|(b)|(c)|(d)|(e))*x' } } },
        action: 'deny',
      },
    ])
    const refused = await call('send', { memo: 'ab'.repeat(2_050_000) })
    expect(refused.error?.data['reason']).toBe('policy_denied')
    expect(forwarded).toHaveLength(0)
    expect(audited()[0]).toMatchObject({
      policy_decision: 'deny',
      evidence_chain: {
        match_stopped: {
          cause: expect.stringMatching(/^(error|timeout)$/) as unknown,
          rule: 'throws',
          rule_index: 0,
        },
      },
    })
  })

  it('refuses a call whose budget match is too slow', async () => {
    const { call, forwarded, audited } = await start([], SLOW_REGEX)
    const refused = await call('send', { memo: SLOW_VALUE, amount: 1 })
    expect(refused.error?.message).toBe('Budget denied: matching could not be completed for "pot"')
    expect(refused.error?.data).toMatchObject({
      reason: 'budget_exceeded',
      budgets: [{ name: 'pot', reason: 'match_stopped', attempted_amount: null }],
    })
    expect(forwarded).toHaveLength(0)
    expect(audited()[0]?.block_reason).toBe('budget_exceeded')
  })
})
