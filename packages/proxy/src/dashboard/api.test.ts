import { describe, it, expect, afterEach, vi } from 'vitest'
import type { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { SSEStreamingApi } from 'hono/streaming'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHmac } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDashboardApp, createDashboardAppWithLifecycle } from './api.js'
import type { DashboardAppDeps, BaselineAcceptOutcome, BaselineListOutcome } from './api.js'
import { DashboardEventBus, dashboardEventCallbacks } from './event-bus.js'
import { recordsToCsv } from '../audit/csv.js'
import { AuditStore } from '../audit/store.js'
import type { AuditRecord, AuditRecordInput } from '../audit/types.js'
import { ApprovalQueue } from '../approval/queue.js'
import { ApprovalRouter } from '../approval/router.js'
import { QueueChannel } from '../approval/channels.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { EvidenceStore } from '../evidence/store.js'
import { BudgetEngine } from '../budget/engine.js'
import { BudgetLedger } from '../budget/ledger.js'
import { compileBudgets } from '../budget/parser.js'
import { mintGatedCharges } from '../__tests__/helpers/session-gate-mints.js'
import { secretDigest } from '../auth/bearer.js'
import { classifySurface } from '../policy/surface.js'
import { buildPolicyStatus, DEFAULT_STATUS_WINDOW } from '../policy/status.js'
import { compilePolicies } from '../policy/parser.js'
import { KillSwitch } from '../kill-switch/state.js'
import type { KillSwitchChange } from '../kill-switch/state.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Safely index an array, throwing if the element is undefined. */
function at<T>(arr: readonly T[], index: number): T {
  const val = arr[index]
  if (val === undefined) throw new Error(`Expected element at index ${String(index)}`)
  return val
}

// ---------------------------------------------------------------------------
// Setup helper
// ---------------------------------------------------------------------------

function setup(options?: {
  apiSecret?: string
  adapterLiveness?: DashboardAppDeps['adapterLiveness']
  budgets?: DashboardAppDeps['budgets']
  policyStatus?: DashboardAppDeps['policyStatus']
}) {
  const auditStore = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
  const channels = new Map([['dashboard', new QueueChannel()]])
  const approvalRouter = new ApprovalRouter({
    defaultTimeoutMs: 300_000,
    defaultOnTimeout: 'deny',
    channels,
    queue: approvalQueue,
  })
  const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
  const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
  const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
  const eventBus = new DashboardEventBus()

  const app = createDashboardApp(
    {
      auditStore,
      approvalRouter,
      approvalQueue,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
      adapterLiveness: options?.adapterLiveness,
      budgets: options?.budgets,
      policyStatus: options?.policyStatus,
    },
    { apiSecret: options?.apiSecret },
  )

  const get = (path: string, headers?: Record<string, string>) =>
    app.request(path, { headers: { ...headers } })
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  return {
    app,
    auditStore,
    approvalRouter,
    approvalQueue,
    rateLimiter,
    spendLimiter,
    evidenceStore,
    eventBus,
    get,
    post,
  }
}

/** Insert a test audit record and return the generated id. */
function insertAuditRecord(
  store: AuditStore,
  overrides: Partial<AuditRecordInput> = {},
  createdAt?: string,
): string {
  const defaults: AuditRecordInput = {
    timestamp: new Date().toISOString(),
    session_id: null,
    session_source: null,
    protocol_version: null,
    upstream: null,
    agent_id: null,
    environment: null,
    tool_name: 'test_tool',
    tool_input: {},
    policy_decision: 'allow',
    block_reason: null,
    matched_rule: null,
    matched_rule_index: null,
    evidence_chain: null,
    approval_status: null,
    approved_by: null,
    upstream_response: null,
    upstream_error: null,
    upstream_http_status: null,
    upstream_latency_ms: null,
    total_duration_ms: 1,
    approval_wait_ms: 0,
    proxy_compute_ms: 1,
    flagged_destructive: false,
    dry_run: false,
    record_kind: 'tool_call',
    origin: 'mcp',
    metadata: null,
  }

  return store.insert(
    {
      ...defaults,
      ...overrides,
      environment: overrides.environment ?? defaults.environment,
      matched_rule_index: overrides.matched_rule_index ?? defaults.matched_rule_index,
    },
    createdAt,
  )
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

let cleanup: Array<{ close: () => void }> = []

afterEach(() => {
  for (const c of cleanup) c.close()
  cleanup = []
})

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe('GET /api/health', () => {
  it('returns 200 with status, version, and uptime', async () => {
    const { get } = setup()
    const res = await get('/api/health')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.status).toBe('ok')
    expect(body.version).toBeDefined()
    expect(typeof body.uptime).toBe('number')
  })
})

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

describe('GET /api/feed', () => {
  it('returns empty list when no records', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    const res = await get('/api/feed')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.data).toEqual([])
    expect(body.total).toBe(0)
  })

  it('returns records in desc order by default', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'first' })
    insertAuditRecord(auditStore, { tool_name: 'second' })
    const res = await get('/api/feed')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(2)
    expect(at(body.data, 0).tool_name).toBe('second')
  })

  it('respects limit parameter', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore)
    insertAuditRecord(auditStore)
    insertAuditRecord(auditStore)
    const res = await get('/api/feed?limit=2')
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.data).toHaveLength(2)
    expect(body.total).toBe(3)
  })

  it('respects offset parameter', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'a' })
    insertAuditRecord(auditStore, { tool_name: 'b' })
    insertAuditRecord(auditStore, { tool_name: 'c' })
    const res = await get('/api/feed?limit=10&offset=1')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(2)
  })

  it('normalizes the envelope to { data, total, limit, offset }', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore)
    const res = await get('/api/feed')
    const body = (await res.json()) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['data', 'limit', 'offset', 'total'])
    expect('records' in body).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Audit search
// ---------------------------------------------------------------------------

describe('upstream filters (issue #292)', () => {
  it('filters /api/audit by upstream, exact match', async () => {
    const { get, auditStore } = setup()
    insertAuditRecord(auditStore, { upstream: 'github', tool_name: 'a' })
    insertAuditRecord(auditStore, { upstream: null, tool_name: 'b' })

    const res = await get('/api/audit?upstream=github')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.total).toBe(1)
    expect(body.data[0]?.upstream).toBe('github')
  })

  it('filters /api/audit/export by upstream', async () => {
    const { get, auditStore } = setup()
    insertAuditRecord(auditStore, { upstream: 'github', tool_name: 'a' })
    insertAuditRecord(auditStore, { upstream: null, tool_name: 'b' })

    const res = await get('/api/audit/export?upstream=github')
    expect(res.status).toBe(200)
    const records = (await res.json()) as AuditRecord[]
    expect(records).toHaveLength(1)
    expect(records[0]?.upstream).toBe('github')
  })

  it('filters /api/feed by upstream — the feed gains its first filter', async () => {
    const { get, auditStore } = setup()
    insertAuditRecord(auditStore, { upstream: 'github', tool_name: 'a' })
    insertAuditRecord(auditStore, { upstream: null, tool_name: 'b' })

    const res = await get('/api/feed?upstream=github')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.total).toBe(1)
    expect(body.data[0]?.upstream).toBe('github')
  })
})

describe('session_source filter (issue #250)', () => {
  it('filters /api/audit by session_source, exact match', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { session_id: 'run-a', session_source: 'header', tool_name: 'a' })
    insertAuditRecord(auditStore, { session_id: 'oc-1', session_source: 'meta', tool_name: 'b' })

    const res = await get('/api/audit?session_source=header')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.total).toBe(1)
    expect(body.data[0]?.session_source).toBe('header')
  })

  it('filters /api/audit/export by session_source', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { session_id: 'run-a', session_source: 'header', tool_name: 'a' })
    insertAuditRecord(auditStore, { session_id: 'oc-1', session_source: 'meta', tool_name: 'b' })

    const res = await get('/api/audit/export?session_source=header')
    expect(res.status).toBe(200)
    const records = (await res.json()) as AuditRecord[]
    expect(records).toHaveLength(1)
    expect(records[0]?.session_source).toBe('header')
  })

  it('filters /api/feed by session_source, exact match', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { session_id: 'run-a', session_source: 'header', tool_name: 'a' })
    insertAuditRecord(auditStore, { session_id: 'oc-1', session_source: 'meta', tool_name: 'b' })
    insertAuditRecord(auditStore, { session_source: null, tool_name: 'c' })

    const res = await get('/api/feed?session_source=header')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.total).toBe(1)
    expect(body.data[0]?.session_source).toBe('header')
  })

  it('composes with the upstream filter as independent arms', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { upstream: 'github', session_source: 'header', tool_name: 'a' })
    insertAuditRecord(auditStore, { upstream: 'github', session_source: 'meta', tool_name: 'b' })
    insertAuditRecord(auditStore, { upstream: null, session_source: 'header', tool_name: 'c' })

    const res = await get('/api/feed?upstream=github&session_source=header')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord[]; total: number }
    expect(body.total).toBe(1)
    expect(body.data[0]?.upstream).toBe('github')
    expect(body.data[0]?.session_source).toBe('header')
  })
})

describe('GET /api/audit', () => {
  it('returns all records with no filters', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore)
    insertAuditRecord(auditStore)
    const res = await get('/api/audit')
    const body = (await res.json()) as Record<string, unknown>
    expect(body.data).toHaveLength(2)
    expect(body.total).toBe(2)
    // `page` is deliberately NOT echoed in the response — clients compute it
    // from offset/limit on read. Guard against regressions.
    expect('page' in body).toBe(false)
  })

  it('filters by tool name', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'send_email' })
    insertAuditRecord(auditStore, { tool_name: 'read_data' })
    const res = await get('/api/audit?tool=send_email')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(1)
    expect(at(body.data, 0).tool_name).toBe('send_email')
  })

  it('filters by policy decision', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { policy_decision: 'allow' })
    insertAuditRecord(auditStore, { policy_decision: 'deny' })
    insertAuditRecord(auditStore, { policy_decision: 'deny' })
    const res = await get('/api/audit?decision=deny')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(2)
  })

  it('filters by block reason', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { policy_decision: 'deny', block_reason: 'evidence_missing' })
    insertAuditRecord(auditStore, { policy_decision: 'deny', block_reason: 'evidence_expired' })
    const res = await get('/api/audit?reason=evidence_missing')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(1)
    expect(at(body.data, 0).block_reason).toBe('evidence_missing')
  })

  it('filters blocked=true via non-null block_reason', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { policy_decision: 'allow', block_reason: null })
    insertAuditRecord(auditStore, { policy_decision: 'deny', block_reason: 'policy_denied' })
    const res = await get('/api/audit?blocked=true')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(1)
    expect(at(body.data, 0).block_reason).toBe('policy_denied')
  })

  it('filters by date range', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    // from/to filter on created_at, so pass createdAt explicitly
    insertAuditRecord(auditStore, {}, '2025-01-01T00:00:00Z')
    insertAuditRecord(auditStore, {}, '2026-04-02T12:00:00Z')
    const res = await get('/api/audit?from=2026-01-01T00:00:00Z')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(1)
  })

  it('filters by upstream_status_min', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'ok', upstream_http_status: 200 })
    insertAuditRecord(auditStore, { tool_name: 'not-found', upstream_http_status: 404 })
    insertAuditRecord(auditStore, { tool_name: 'failure', upstream_http_status: 500 })
    const res = await get('/api/audit?upstream_status_min=500')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(1)
    expect(at(body.data, 0).tool_name).toBe('failure')
  })

  it('filters by upstream_status_max', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'ok', upstream_http_status: 200 })
    insertAuditRecord(auditStore, { tool_name: 'not-found', upstream_http_status: 404 })
    insertAuditRecord(auditStore, { tool_name: 'failure', upstream_http_status: 500 })
    const res = await get('/api/audit?upstream_status_max=404')
    const body = (await res.json()) as { data: AuditRecord[] }
    expect(body.data).toHaveLength(2)
    const names = body.data.map((r) => r.tool_name)
    expect(names).toEqual(expect.arrayContaining(['ok', 'not-found']))
  })

  it('supports offset parameter for pagination', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    for (let i = 0; i < 5; i++) insertAuditRecord(auditStore, { tool_name: `tool_${String(i)}` })
    const res = await get('/api/audit?limit=2&offset=2')
    const body = (await res.json()) as Record<string, unknown>
    // `offset=2` + `limit=2` skips the first two records and returns the
    // next two of five. The response echoes `offset`, never `page`.
    expect(body.data).toHaveLength(2)
    expect(body.total).toBe(5)
    expect(body.offset).toBe(2)
    expect(body.limit).toBe(2)
    expect('page' in body).toBe(false)
  })

  it('returns total count regardless of pagination', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    for (let i = 0; i < 10; i++) insertAuditRecord(auditStore)
    const res = await get('/api/audit?limit=3')
    const body = (await res.json()) as { total: number; data: AuditRecord[] }
    expect(body.total).toBe(10)
    expect(body.data).toHaveLength(3)
  })

  it('treats empty ?limit= as fallback, not a 500', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore)
    // Browsers submit empty form fields as `?foo=`. The handler must fall
    // back to the default via clampInt's NaN guard — not pass NaN into
    // better-sqlite3, which would 500. Belt-and-suspenders with the direct
    // clampInt("" → fallback) unit test at util/clamp.test.ts.
    const res = await get('/api/audit?limit=')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { limit: number; data: AuditRecord[] }
    expect(body.limit).toBe(50)
    expect(body.data).toHaveLength(1)
  })

  it('filters by origin and record_kind (#16)', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, {
      tool_name: 'kept',
      origin: 'openclaw',
      record_kind: 'install_scan',
    })
    insertAuditRecord(auditStore, {
      tool_name: 'wrong_kind',
      origin: 'openclaw',
      record_kind: 'tool_call',
    })
    insertAuditRecord(auditStore, {
      tool_name: 'wrong_origin',
      origin: 'mcp',
      record_kind: 'install_scan',
    })

    const res = await get('/api/audit?origin=openclaw&record_kind=install_scan')
    const body = (await res.json()) as { total: number; data: AuditRecord[] }
    expect(res.status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.data.map((r) => r.tool_name)).toEqual(['kept'])
  })

  it('filters by channel_id and sender_id (#16)', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, {
      tool_name: 'kept',
      origin: 'openclaw',
      metadata: { channel_id: 'C123', sender_id: 'U1' },
    })
    insertAuditRecord(auditStore, {
      tool_name: 'other_sender',
      origin: 'openclaw',
      metadata: { channel_id: 'C123', sender_id: 'U2' },
    })
    insertAuditRecord(auditStore, { tool_name: 'mcp_no_meta', origin: 'mcp', metadata: null })

    const res = await get('/api/audit?channel_id=C123&sender_id=U1')
    const body = (await res.json()) as { total: number; data: AuditRecord[] }
    expect(res.status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.data.map((r) => r.tool_name)).toEqual(['kept'])
  })
})

// ---------------------------------------------------------------------------
// Audit detail
// ---------------------------------------------------------------------------

describe('GET /api/audit/:id', () => {
  it('returns a record by ID', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    const id = insertAuditRecord(auditStore, { tool_name: 'specific_tool' })
    const res = await get(`/api/audit/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: AuditRecord }
    expect(body.data.id).toBe(id)
    expect(body.data.tool_name).toBe('specific_tool')
  })

  it('returns 404 for unknown ID', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    const res = await get('/api/audit/nonexistent-id')
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Audit export
// ---------------------------------------------------------------------------

describe('records with oversized bodies', () => {
  function insertHuge(store: AuditStore, bytes: number): string {
    const id = insertAuditRecord(store, { tool_name: 'huge' })
    store.database
      .prepare(
        `UPDATE audit_records SET tool_input = '{"c":"' || hex(zeroblob(?)) || '"}' WHERE id = ?`,
      )
      .run(bytes / 2, id)
    return id
  }

  it.each(['/api/feed', '/api/audit'])('%s omits the body and says how much', async (path) => {
    const { auditStore, get } = setup()
    const id = insertHuge(auditStore, 2 * 1_024 * 1_024)

    const { data, total } = (await (await get(path)).json()) as {
      data: Array<Record<string, unknown>>
      total: number
    }

    expect(total).toBe(1)
    expect(data[0]).toMatchObject({ id, tool_name: 'huge' })
    expect(data[0]?.['body_omitted_bytes']).toBeGreaterThan(2 * 1_024 * 1_024)
    expect(data[0]).not.toHaveProperty('tool_input')

    const whole = (await (await get(`/api/audit/${id}`)).json()) as { data: object }
    expect(whole.data).toHaveProperty('tool_input')
  })

  it('/api/audit/:id omits a body over 8 MiB', async () => {
    const { auditStore, get } = setup()
    const id = insertHuge(auditStore, 9 * 1_024 * 1_024)

    const res = await get(`/api/audit/${id}`)

    expect(res.status).toBe(200)
    const { data } = (await res.json()) as { data: object }
    expect(data).toHaveProperty('body_omitted_bytes')
    expect(data).not.toHaveProperty('tool_input')
  })
})

describe('GET /api/audit/export', () => {
  it.each([0, 1, 60])('streams %i records exactly as they serialize together', async (count) => {
    const { auditStore, get } = setup()
    for (let i = 0; i < count; i += 1) {
      insertAuditRecord(auditStore, {
        tool_name: `tool_${String(i)}`,
        tool_input: { text: 'line one\nline "two", caf\u00e9', nested: { list: [1, [], {}] }, i },
        evidence_chain: i % 2 === 0 ? { budgets: [] } : null,
      })
    }
    const { records } = auditStore.listForExport()
    expect(records).toHaveLength(count)

    const json = await get('/api/audit/export')
    expect(await json.text()).toBe(JSON.stringify(records, null, 2))
    expect(json.headers.get('content-type')).toBe('application/json')
    expect(json.headers.get('content-disposition')).toContain('helio-audit-export.json')

    const csv = await get('/api/audit/export?format=csv')
    expect(await csv.text()).toBe(recordsToCsv(records))
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8')
  })

  it('leaves the store usable when the client cancels', async () => {
    const { auditStore, get } = setup()
    for (let i = 0; i < 200; i += 1) {
      insertAuditRecord(auditStore, { tool_input: { text: 'x'.repeat(4_000) } })
    }
    const res = await get('/api/audit/export')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    await reader.cancel()

    insertAuditRecord(auditStore)
    expect(auditStore.list().total).toBe(201)
  })

  it('exports as JSON by default', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'exported_tool' })
    const res = await get('/api/audit/export')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('content-disposition')).toContain('helio-audit-export.json')
    const body = (await res.json()) as AuditRecord[]
    expect(body).toHaveLength(1)
    expect(at(body, 0).tool_name).toBe('exported_tool')
  })

  it('exports as CSV when format=csv', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'csv_tool' })
    const res = await get('/api/audit/export?format=csv')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(res.headers.get('content-disposition')).toContain('helio-audit-export.csv')
    const text = await res.text()
    expect(text).toContain('id,timestamp,session_id')
    expect(text).toContain('csv_tool')
    const header = text.split('\n')[0] ?? ''
    expect(header).toContain('record_kind')
    expect(header).toContain('origin')
    expect(header).toContain('metadata')
  })

  it('respects filters in export', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'keep', policy_decision: 'deny' })
    insertAuditRecord(auditStore, { tool_name: 'skip', policy_decision: 'allow' })
    const res = await get('/api/audit/export?decision=deny')
    const body = (await res.json()) as AuditRecord[]
    expect(body).toHaveLength(1)
    expect(at(body, 0).tool_name).toBe('keep')
  })

  it('respects upstream status filters in export', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'ok', upstream_http_status: 200 })
    insertAuditRecord(auditStore, { tool_name: 'fail', upstream_http_status: 503 })
    const res = await get('/api/audit/export?upstream_status_min=500')
    const body = (await res.json()) as AuditRecord[]
    expect(body).toHaveLength(1)
    expect(at(body, 0).tool_name).toBe('fail')
  })

  it('export filters by origin (#16)', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'adapter_call', origin: 'openclaw' })
    insertAuditRecord(auditStore, { tool_name: 'mcp_call', origin: 'mcp' })

    const res = await get('/api/audit/export?format=json&origin=openclaw')
    expect(res.status).toBe(200)
    const rows = (await res.json()) as AuditRecord[]
    const names = rows.map((r) => r.tool_name)
    expect(names).toContain('adapter_call')
    expect(names).not.toContain('mcp_call')
  })

  it('exports more than 1000 records in one request (#131)', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    for (let i = 0; i < 1200; i++) {
      insertAuditRecord(auditStore)
    }

    const full = await get('/api/audit/export?limit=10000')
    expect(full.status).toBe(200)
    const fullBody = (await full.json()) as AuditRecord[]
    expect(fullBody).toHaveLength(1200)

    const partial = await get('/api/audit/export?limit=1100')
    const partialBody = (await partial.json()) as AuditRecord[]
    expect(partialBody).toHaveLength(1100)
  })
})

// ---------------------------------------------------------------------------
// Approvals list
// ---------------------------------------------------------------------------

describe('GET /api/approvals', () => {
  it('returns empty list when no tickets', async () => {
    const { get } = setup()
    const res = await get('/api/approvals')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toEqual([])
  })

  it('returns pending tickets', async () => {
    const { get, approvalQueue } = setup()
    approvalQueue.add({
      tool_name: 'send_payment',
      tool_input: {},
      matched_rule: null,
      rule_index: null,
      channel_name: 'dashboard',
      session_id: null,
      timeout_ms: 300_000,
    })
    const res = await get('/api/approvals')
    const body = (await res.json()) as { data: Array<{ tool_name: string }> }
    expect(body.data).toHaveLength(1)
    expect(at(body.data, 0).tool_name).toBe('send_payment')
  })

  it('filters by status', async () => {
    const { get, approvalQueue } = setup()
    approvalQueue.add({
      tool_name: 'a',
      tool_input: {},
      matched_rule: null,
      rule_index: null,
      channel_name: 'dashboard',
      session_id: null,
      timeout_ms: 300_000,
    })
    const ticket = approvalQueue.add({
      tool_name: 'b',
      tool_input: {},
      matched_rule: null,
      rule_index: null,
      channel_name: 'dashboard',
      session_id: null,
      timeout_ms: 300_000,
    })
    approvalQueue.resolve(ticket.id, 'approved', 'admin')
    const res = await get('/api/approvals?status=pending')
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Approve / Deny / Break-glass
// ---------------------------------------------------------------------------

describe('POST /api/approvals/:id/approve', () => {
  it('approves a pending ticket', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    // Submit via router to create a pending hold
    const submitPromise = approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    // Find the ticket
    const tickets = approvalQueue.listPending()
    expect(tickets).toHaveLength(1)

    const res = await post(`/api/approvals/${at(tickets, 0).id}/approve`, {
      approved_by: 'admin',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean }
    expect(body.ok).toBe(true)

    // The submit promise should resolve with approved
    const outcome = await submitPromise
    expect(outcome.status).toBe('approved')
  })

  it('returns 404 for unknown ticket', async () => {
    const { post } = setup()
    const res = await post('/api/approvals/unknown-id/approve', { approved_by: 'admin' })
    expect(res.status).toBe(404)
  })

  it('returns 409 for already resolved ticket', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()
    approvalRouter.approve(at(tickets, 0).id, 'someone')

    const res = await post(`/api/approvals/${at(tickets, 0).id}/approve`, {
      approved_by: 'admin',
    })
    expect(res.status).toBe(409)
  })

  it('returns 400 for missing body', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()
    const res = await post(`/api/approvals/${at(tickets, 0).id}/approve`, {})
    expect(res.status).toBe(400)
  })
})

describe('POST /api/approvals/:id/deny', () => {
  it('denies a pending ticket with reason', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    const submitPromise = approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()

    const res = await post(`/api/approvals/${at(tickets, 0).id}/deny`, {
      denied_by: 'admin',
      reason: 'Not authorized',
    })
    expect(res.status).toBe(200)

    const outcome = await submitPromise
    expect(outcome.status).toBe('denied')
  })

  it('returns 404 for unknown ticket', async () => {
    const { post } = setup()
    const res = await post('/api/approvals/unknown-id/deny', { denied_by: 'admin' })
    expect(res.status).toBe(404)
  })

  it('returns 409 for already resolved ticket', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()
    approvalRouter.deny(at(tickets, 0).id, 'someone')

    const res = await post(`/api/approvals/${at(tickets, 0).id}/deny`, { denied_by: 'admin' })
    expect(res.status).toBe(409)
  })
})

describe('POST /api/approvals/:id/break-glass', () => {
  it('overrides a pending ticket', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    const submitPromise = approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()

    const res = await post(`/api/approvals/${at(tickets, 0).id}/break-glass`, {
      approved_by: 'admin',
      reason: 'Emergency',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean }
    expect(body.ok).toBe(true)

    const outcome = await submitPromise
    expect(outcome.status).toBe('break_glass')
  })

  it('returns 404 for unknown ticket', async () => {
    const { post } = setup()
    const res = await post('/api/approvals/unknown-id/break-glass', {
      approved_by: 'admin',
      reason: 'Emergency',
    })
    expect(res.status).toBe(404)
  })

  it('returns 400 for missing reason', async () => {
    const { post, approvalQueue, approvalRouter } = setup()
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const tickets = approvalQueue.listPending()
    const res = await post(`/api/approvals/${at(tickets, 0).id}/break-glass`, {
      approved_by: 'admin',
    })
    expect(res.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

describe('GET /api/limits', () => {
  it('returns empty limits when none active', async () => {
    const { get } = setup()
    const res = await get('/api/limits')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rate_limits: unknown[]; spend_limits: unknown[] }
    expect(body.rate_limits).toEqual([])
    expect(body.spend_limits).toEqual([])
  })

  it('labels spend buckets with the rule-discriminated key', async () => {
    const { get, spendLimiter } = setup()
    spendLimiter.check({
      key: 'session:abc:rule:2',
      amount: 5,
      limit: 20,
      windowMs: 60_000,
    })
    const res = await get('/api/limits')
    const body = (await res.json()) as { spend_limits: Array<{ key: string }> }
    expect(body.spend_limits).toHaveLength(1)
    expect(body.spend_limits[0]?.key).toBe('session:abc:rule:2')
  })

  it('returns rate limit state after checks', async () => {
    const { get, rateLimiter } = setup()
    rateLimiter.check({ key: 'tool:send_email', maxCalls: 10, windowMs: 60_000 })
    const res = await get('/api/limits')
    const body = (await res.json()) as { rate_limits: Array<{ key: string; current: number }> }
    expect(body.rate_limits).toHaveLength(1)
    expect(at(body.rate_limits, 0).key).toBe('tool:send_email')
    expect(at(body.rate_limits, 0).current).toBe(1)
  })

  it('returns spend limit state after checks', async () => {
    const { get, spendLimiter } = setup()
    spendLimiter.check({ key: 'tool:payment', amount: 100, limit: 5000, windowMs: 86_400_000 })
    spendLimiter.setCurrency('tool:payment', 'GBP')
    const res = await get('/api/limits')
    const body = (await res.json()) as {
      spend_limits: Array<{ key: string; current_spend: number }>
    }
    expect(body.spend_limits).toHaveLength(1)
    expect(at(body.spend_limits, 0).current_spend).toBe(100)
  })
})

// ---------------------------------------------------------------------------
// Adapters (issue #126)
// ---------------------------------------------------------------------------

describe('GET /api/adapters', () => {
  it('returns an empty adapters list when the SDK sideband is not wired', async () => {
    const { get } = setup()
    const res = await get('/api/adapters')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ adapters: [] })
  })

  it('returns liveness entries from the registry in a raw envelope', async () => {
    const entries = [
      {
        origin: 'openclaw',
        adapter_version: '0.1.0',
        first_seen: '2026-07-04T12:00:00.000Z',
        last_seen: '2026-07-04T12:34:56.789Z',
      },
      {
        origin: 'sideband',
        adapter_version: null,
        first_seen: '2026-07-04T11:00:00.000Z',
        last_seen: '2026-07-04T11:00:00.000Z',
      },
    ]
    const { get } = setup({ adapterLiveness: { listAdapters: () => entries } })
    const res = await get('/api/adapters')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ adapters: entries })
  })

  it('requires auth like the other read endpoints when a secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/adapters')
    expect(res.status).toBe(401)
  })
})

// ---------------------------------------------------------------------------
// Budgets (issue #14, PR 4)
// ---------------------------------------------------------------------------

/** A real engine + real ledger co-located in a fresh :memory: audit db. */
function budgetFixture(configs: Parameters<typeof compileBudgets>[0]) {
  const auditStore = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const ledger = new BudgetLedger({ database: auditStore.database })
  const engine = new BudgetEngine({
    budgets: compileBudgets(configs),
    cleanupIntervalMs: 0,
    ledger,
  })
  const budgets = {
    listStates: () => engine.listStates(),
    listEvents: (name: string, page: { limit: number; offset: number }) =>
      ledger.listEvents(name, page),
    listEventsForExport: (name: string, limit: number) => ledger.listEventsForExport(name, limit),
  }
  cleanup.push(engine, auditStore)
  return { engine, ledger, budgets }
}

const stripeBudgetConfig = {
  name: 'daily-cap',
  limit: 100,
  currency: 'USD',
  window: '24h',
  key: 'global' as const,
  on_exceed: 'deny' as const,
  contributors: [{ match: { tool: 'stripe_*' }, field: '$.amount' }],
}

describe('GET /api/budgets', () => {
  it('returns configured budgets in a raw envelope, with buckets when live', async () => {
    const { engine, budgets } = budgetFixture([stripeBudgetConfig])
    const { charges } = engine.resolveCharges({
      toolName: 'stripe_charge',
      toolArguments: { amount: 30 },
      sessionId: null,
      senderId: null,
      upstream: null,
    })
    engine.recordAll(mintGatedCharges(charges), {
      kind: 'spend',
      auditRecordId: 'audit-1',
      origin: 'mcp',
      toolName: 'stripe_charge',
      timestampIso: new Date().toISOString(),
    })

    const { get } = setup({ budgets })
    const res = await get('/api/budgets')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { budgets: Array<Record<string, unknown>> }
    expect(body.budgets).toHaveLength(1)
    expect(body.budgets[0]).toMatchObject({
      name: 'daily-cap',
      limit: 100,
      currency: 'USD',
      window: '24h',
      key: 'global',
      on_exceed: 'deny',
    })
    const buckets = body.budgets[0]?.['buckets'] as Array<Record<string, unknown>>
    expect(buckets).toHaveLength(1)
    expect(buckets[0]).toMatchObject({
      bucket_key: 'budget:daily-cap:global',
      spent: 30,
      remaining: 70,
    })
    expect(typeof buckets[0]?.['reset_at_ms']).toBe('number')
  })

  it('lists a configured budget with zero live buckets at full headroom', async () => {
    const { budgets } = budgetFixture([stripeBudgetConfig])
    const { get } = setup({ budgets })
    const res = await get('/api/budgets')
    const body = (await res.json()) as { budgets: Array<Record<string, unknown>> }
    expect(body.budgets).toHaveLength(1)
    expect(body.budgets[0]?.['buckets']).toEqual([])
  })

  it('returns an empty list when zero budgets are configured', async () => {
    const { budgets } = budgetFixture([])
    const { get } = setup({ budgets })
    const res = await get('/api/budgets')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ budgets: [] })
  })

  it('returns an empty list when the budgets dep is absent', async () => {
    const { get } = setup()
    const res = await get('/api/budgets')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ budgets: [] })
  })

  it('requires auth like the other read endpoints when a secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/budgets')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/budgets/:name/events', () => {
  function seedEvents(
    ledger: BudgetLedger,
    count: number,
    overrides: Partial<Record<string, unknown>> = {},
  ) {
    ledger.commitAll(
      Array.from({ length: count }, (_, i) => ({
        budget_name: 'daily-cap',
        bucket_key: 'budget:daily-cap:global',
        kind: 'spend' as const,
        amount: 5,
        currency: 'USD',
        tool_name: `tool-${String(i)}`,
        origin: 'mcp',
        audit_record_id: `audit-${String(i)}`,
        timestamp: new Date(1_000_000 + i).toISOString(),
        timestamp_ms: 1_000_000 + i,
        generation: 1,
        ...overrides,
      })),
    )
  }

  it('lists events newest first in the standard list envelope', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedEvents(ledger, 3)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>
      total: number
      limit: number
      offset: number
    }
    expect(body.total).toBe(3)
    expect(body.limit).toBe(50)
    expect(body.offset).toBe(0)
    expect(body.data.map((e) => e['tool_name'])).toEqual(['tool-2', 'tool-1', 'tool-0'])
    // Wire rows carry no internal epoch/generation column.
    expect(body.data[0]).not.toHaveProperty('epoch')
    expect(body.data[0]).not.toHaveProperty('generation')
    expect(body.data[0]).toMatchObject({ kind: 'spend', amount: 5, currency: 'USD' })
  })

  it('paginates with limit and offset, echoing them in the envelope', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedEvents(ledger, 5)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events?limit=2&offset=2')
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>
      total: number
      limit: number
      offset: number
    }
    expect(body.total).toBe(5)
    expect(body.limit).toBe(2)
    expect(body.offset).toBe(2)
    expect(body.data.map((e) => e['tool_name'])).toEqual(['tool-2', 'tool-1'])
  })

  it('clamps limit to LIST_MAX_PAGE_SIZE', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedEvents(ledger, 1)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events?limit=5000')
    const body = (await res.json()) as { limit: number }
    expect(body.limit).toBe(1000)
  })

  it('lists rows from every epoch — history survives config resets', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedEvents(ledger, 1, { generation: 1, timestamp_ms: 1_000, tool_name: 'old-epoch' })
    seedEvents(ledger, 1, { generation: 2, timestamp_ms: 2_000, tool_name: 'new-epoch' })

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events')
    const body = (await res.json()) as { data: Array<Record<string, unknown>>; total: number }
    expect(body.total).toBe(2)
    expect(body.data.map((e) => e['tool_name'])).toEqual(['new-epoch', 'old-epoch'])
  })

  it('returns 200 with an empty page for an unknown budget name', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedEvents(ledger, 1)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/no-such-budget/events')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: [], total: 0, limit: 50, offset: 0 })
  })

  it('returns an empty page when the budgets dep is absent', async () => {
    const { get } = setup()
    const res = await get('/api/budgets/daily-cap/events')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: [], total: 0, limit: 50, offset: 0 })
  })

  it('requires auth like the other read endpoints when a secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/budgets/daily-cap/events')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/budgets/:name/events/export', () => {
  function seedExportEvents(ledger: BudgetLedger, count: number) {
    ledger.commitAll(
      Array.from({ length: count }, (_, i) => ({
        budget_name: 'daily-cap',
        bucket_key: 'budget:daily-cap:global',
        kind: 'spend' as const,
        amount: 5,
        currency: 'USD',
        tool_name: `tool-${String(i)}`,
        origin: 'mcp',
        audit_record_id: `audit-${String(i)}`,
        timestamp: new Date(1_000_000 + i).toISOString(),
        timestamp_ms: 1_000_000 + i,
        generation: 1,
      })),
    )
  }

  it('exports as JSON by default: a bare newest-first array as an attachment', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedExportEvents(ledger, 3)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events/export')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="helio-budget-daily-cap-events.json"',
    )
    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(Array.isArray(body)).toBe(true)
    expect(body.map((e) => e['tool_name'])).toEqual(['tool-2', 'tool-1', 'tool-0'])
    expect(body[0]).not.toHaveProperty('epoch')
  })

  it('exports as CSV when format=csv, with the wire header row', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedExportEvents(ledger, 2)

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events/export?format=csv')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/csv')
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="helio-budget-daily-cap-events.csv"',
    )
    const lines = (await res.text()).split('\n')
    expect(lines[0]).toBe(
      'id,budget_name,bucket_key,kind,amount,currency,tool_name,origin,' +
        'audit_record_id,timestamp,timestamp_ms,created_at,upstream',
    )
    // Newest first in the CSV rows too, not only in the JSON body.
    expect(lines[1]).toContain('tool-1')
    expect(lines[2]).toContain('tool-0')
    expect(lines).toHaveLength(3)
  })

  it('exports history across epochs, newest first', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    ledger.commitAll([
      {
        budget_name: 'daily-cap',
        bucket_key: 'budget:daily-cap:global',
        kind: 'spend' as const,
        amount: 5,
        currency: 'USD',
        tool_name: 'old-epoch',
        origin: 'mcp',
        audit_record_id: 'audit-old',
        timestamp: new Date(1_000).toISOString(),
        timestamp_ms: 1_000,
        generation: 1,
      },
      {
        budget_name: 'daily-cap',
        bucket_key: 'budget:daily-cap:global',
        kind: 'spend' as const,
        amount: 5,
        currency: 'USD',
        tool_name: 'new-epoch',
        origin: 'mcp',
        audit_record_id: 'audit-new',
        timestamp: new Date(2_000).toISOString(),
        timestamp_ms: 2_000,
        generation: 2,
      },
    ])

    const { get } = setup({ budgets })
    const res = await get('/api/budgets/daily-cap/events/export')
    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(body.map((e) => e['tool_name'])).toEqual(['new-epoch', 'old-epoch'])
  })

  it('exports above the listing page cap and keeps the newest rows under limit', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedExportEvents(ledger, 1_200)

    const { get } = setup({ budgets })
    const full = await get('/api/budgets/daily-cap/events/export')
    const fullBody = (await full.json()) as Array<Record<string, unknown>>
    expect(fullBody).toHaveLength(1_200)

    const partial = await get('/api/budgets/daily-cap/events/export?limit=1100')
    const partialBody = (await partial.json()) as Array<Record<string, unknown>>
    expect(partialBody).toHaveLength(1_100)
    expect(partialBody[0]?.['tool_name']).toBe('tool-1199')
    expect(partialBody[partialBody.length - 1]?.['tool_name']).toBe('tool-100')
  })

  it('exports an empty artifact for an unknown name, sanitizing the filename', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedExportEvents(ledger, 1)

    const { get } = setup({ budgets })
    const hostile = await get('/api/budgets/bad%22name%0D%0Aevil/events/export')
    expect(hostile.status).toBe(200)
    expect(hostile.headers.get('content-disposition')).toBe(
      'attachment; filename="helio-budget-badnameevil-events.json"',
    )
    expect(await hostile.json()).toEqual([])

    const empty = await get('/api/budgets/%2A%2A/events/export')
    expect(empty.headers.get('content-disposition')).toBe(
      'attachment; filename="helio-budget-events.json"',
    )
  })

  it('serves an empty export when the budgets dep is absent', async () => {
    const { get } = setup()
    const json = await get('/api/budgets/daily-cap/events/export')
    expect(json.status).toBe(200)
    expect(await json.json()).toEqual([])

    const csv = await get('/api/budgets/daily-cap/events/export?format=csv')
    expect(csv.status).toBe(200)
    expect(await csv.text()).toBe(
      'id,budget_name,bucket_key,kind,amount,currency,tool_name,origin,' +
        'audit_record_id,timestamp,timestamp_ms,created_at,upstream',
    )
  })

  it('requires auth when a secret is set, like the audit export', async () => {
    const { ledger, budgets } = budgetFixture([stripeBudgetConfig])
    seedExportEvents(ledger, 1)

    const { get } = setup({ budgets, apiSecret: 'test-secret' })
    const denied = await get('/api/budgets/daily-cap/events/export')
    expect(denied.status).toBe(401)

    const allowed = await get('/api/budgets/daily-cap/events/export', {
      authorization: 'Bearer test-secret',
    })
    expect(allowed.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

describe('GET /api/analytics', () => {
  it('returns aggregate stats', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { policy_decision: 'allow' })
    insertAuditRecord(auditStore, {
      policy_decision: 'rate_limit',
      block_reason: 'rate_limited',
    })
    insertAuditRecord(auditStore, {
      policy_decision: 'spend_limit',
      dry_run: true,
    })
    const res = await get('/api/analytics')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      total: number
      by_decision: unknown[]
      allowed_total: number
      blocked_total: number
      dry_run_total: number
      applied_total: number
      by_block_reason: ReadonlyArray<{ reason: string; count: number }>
    }
    expect(body.total).toBe(3)
    expect(body.by_decision).toBeDefined()
    expect(body.allowed_total).toBe(2)
    expect(body.blocked_total).toBe(1)
    expect(body.dry_run_total).toBe(1)
    expect(body.applied_total).toBe(2)
    expect(body.by_block_reason).toEqual([{ reason: 'rate_limited', count: 1 }])
  })

  it('respects from/to parameters', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, {}, '2025-01-01T00:00:00Z')
    insertAuditRecord(auditStore, {}, '2026-04-02T12:00:00Z')
    const res = await get('/api/analytics?from=2026-01-01T00:00:00Z')
    const body = (await res.json()) as { total: number }
    expect(body.total).toBe(1)
  })

  it('filters by upstream, scoping every aggregate to the one door (issue #297)', async () => {
    const { get, auditStore } = setup()
    cleanup.push(auditStore)
    insertAuditRecord(auditStore, { tool_name: 'search', upstream: 'alpha' })
    insertAuditRecord(auditStore, { tool_name: 'search', upstream: 'beta' })

    const res = await get('/api/analytics?upstream=alpha')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      total: number
      top_tools: ReadonlyArray<{ tool_name: string; upstream: string | null; count: number }>
    }
    expect(body.total).toBe(1)
    expect(body.top_tools).toEqual([{ tool_name: 'search', upstream: 'alpha', count: 1 }])
  })
})

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

describe('GET /api/evidence/:session_id', () => {
  it('returns session state with evidence', async () => {
    const { get, evidenceStore } = setup()
    evidenceStore.putEvidence('sess-1', {
      tool_name: 'lookup',
      evidence_key: 'order.data',
      data: { id: 123 },
    })
    const res = await get('/api/evidence/sess-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { session_id: string; evidence: Record<string, unknown> }
    }
    expect(body.data.session_id).toBe('sess-1')
    expect(body.data.evidence['order.data']).toBeDefined()
  })

  it('returns empty state for unknown session', async () => {
    const { get } = setup()
    const res = await get('/api/evidence/unknown-session')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { evidence: Record<string, unknown>; completed_tools: unknown[] }
    }
    expect(Object.keys(body.data.evidence)).toHaveLength(0)
    expect(body.data.completed_tools).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// SSE Events
// ---------------------------------------------------------------------------

describe('GET /api/events', () => {
  it('returns SSE content type', async () => {
    const { get } = setup()
    const res = await get('/api/events')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
  })

  it('streams events to connected clients', async () => {
    const { app, eventBus } = setup()

    const res = await app.request('/api/events')
    expect(res.status).toBe(200)
    expect(res.body).not.toBeNull()

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    // Read initial data (heartbeat)
    const readWithTimeout = async (ms: number): Promise<string> => {
      const result = await Promise.race([
        reader.read().then((chunk) => {
          if (!chunk.value) return ''
          return decoder.decode(chunk.value as Uint8Array)
        }),
        new Promise<string>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error('timeout'))
          }, ms)
        }),
      ])
      return result
    }

    const initial = await readWithTimeout(1000)
    expect(initial).toContain('event: heartbeat')

    // Drive the bus through the production mapper path (issue #292): the
    // factory's onPersist is what the composition roots wire, so the SSE
    // payload reflects the real persist -> map -> bus -> SSE projection,
    // never a hand-built event literal.
    dashboardEventCallbacks(eventBus).onPersist(
      {
        timestamp: '2026-04-02T12:00:00Z',
        session_id: null,
        session_source: null,
        protocol_version: null,
        upstream: null,
        agent_id: null,
        environment: null,
        tool_name: 'test_tool',
        tool_input: {},
        policy_decision: 'allow',
        block_reason: null,
        matched_rule: null,
        matched_rule_index: null,
        evidence_chain: null,
        approval_status: null,
        approved_by: null,
        upstream_response: null,
        upstream_error: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        total_duration_ms: 5,
        approval_wait_ms: 0,
        proxy_compute_ms: 5,
        flagged_destructive: false,
        dry_run: false,
        record_kind: 'tool_call',
        origin: 'mcp',
        metadata: null,
      },
      'evt-1',
    )

    const eventData = await readWithTimeout(1000)
    expect(eventData).toContain('event: action')
    // The frame is `event:` / `data:` / `id:` lines — parse the data payload.
    const dataLine = eventData.split('\n').find((line) => line.startsWith('data: '))
    expect(dataLine).toBeDefined()
    const payload = JSON.parse((dataLine ?? '').slice('data: '.length)) as Record<string, unknown>
    expect(payload['tool_name']).toBe('test_tool')
    // Darkness spelling for events: the upstream key is PRESENT, value null.
    expect('upstream' in payload).toBe(true)
    expect(payload['upstream']).toBeNull()
    expect(payload['protocol_version']).toBeNull()

    await reader.cancel()
  })

  it('streams budget_update and budget_breached to connected clients (#14)', async () => {
    const { app, eventBus } = setup()

    const res = await app.request('/api/events')
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- SSE body always streams
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const readWithTimeout = async (ms: number): Promise<string> => {
      return Promise.race([
        reader
          .read()
          .then((chunk) => (chunk.value ? decoder.decode(chunk.value as Uint8Array) : '')),
        new Promise<string>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error('timeout'))
          }, ms)
        }),
      ])
    }

    const initial = await readWithTimeout(1000)
    expect(initial).toContain('event: heartbeat')

    eventBus.emit('budget_update', {
      name: 'daily-cap',
      bucket_key: 'budget:daily-cap:global',
      kind: 'approved_overage',
      amount: 30,
      spent: 120,
      remaining: 0,
      limit: 100,
      currency: 'USD',
      utilization: 1.2,
      upstream: null,
    })
    const update = await readWithTimeout(1000)
    expect(update).toContain('event: budget_update')
    expect(update).toContain('approved_overage')

    eventBus.emit('budget_breached', {
      name: 'daily-cap',
      bucket_key: 'budget:daily-cap:global',
      on_exceed: 'deny',
      attempted_amount: 50,
      spent: 90,
      limit: 100,
      currency: 'USD',
      upstream: null,
    })
    const breach = await readWithTimeout(1000)
    expect(breach).toContain('event: budget_breached')
    expect(breach).toContain('attempted_amount')

    await reader.cancel()
  })

  it('accepts custom sseHeartbeatMs option', async () => {
    const { app } = (() => {
      const auditStore = new AuditStore({
        path: ':memory:',
        retention: '90d',
        includeResponses: true,
        cleanupIntervalMs: 0,
      })
      const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
      const channels = new Map([['dashboard', new QueueChannel()]])
      const approvalRouter = new ApprovalRouter({
        defaultTimeoutMs: 300_000,
        defaultOnTimeout: 'deny',
        channels,
        queue: approvalQueue,
      })
      const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
      const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
      const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
      const eventBus = new DashboardEventBus()

      const dashboardApp = createDashboardApp(
        {
          auditStore,
          approvalRouter,
          approvalQueue,
          rateLimiter,
          spendLimiter,
          evidenceStore,
          eventBus,
        },
        { sseHeartbeatMs: 5_000 },
      )
      return { app: dashboardApp }
    })()

    // Verify the app still serves SSE events correctly with custom heartbeat
    const res = await app.request('/api/events')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
  })

  it('lifecycle close drains active SSE clients and is idempotent', async () => {
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const channels = new Map([['dashboard', new QueueChannel()]])
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels,
      queue: approvalQueue,
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const eventBus = new DashboardEventBus()
    const lifecycle = createDashboardAppWithLifecycle(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
      },
      { sseHeartbeatMs: 5_000 },
    )
    cleanup.push(
      auditStore,
      approvalQueue,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
      lifecycle,
    )

    const res = await lifecycle.app.request('/api/events')
    expect(res.status).toBe(200)
    expect(res.body).not.toBeNull()

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    const reader = res.body!.getReader()

    lifecycle.close()
    lifecycle.close()

    const closeOutcome = await Promise.race([
      reader
        .read()
        .then(() => 'read')
        .catch(() => 'read'),
      new Promise<'timeout'>((resolve) => {
        setTimeout(() => {
          resolve('timeout')
        }, 1000)
      }),
    ])
    expect(closeOutcome).toBe('read')

    await reader.cancel()
  })
})

describe('GET /api/events — concurrent connection cap (issue #285)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function makeCappedApp(options: { maxSseConnections: number; apiSecret?: string }) {
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const channels = new Map([['dashboard', new QueueChannel()]])
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels,
      queue: approvalQueue,
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const eventBus = new DashboardEventBus()
    const lifecycle = createDashboardAppWithLifecycle(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
      },
      { maxSseConnections: options.maxSseConnections, apiSecret: options.apiSecret },
    )
    cleanup.push(
      auditStore,
      approvalQueue,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
      lifecycle,
    )
    return { app: lifecycle.app, eventBus }
  }

  const readFrame = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    ms: number,
  ): Promise<string> => {
    const decoder = new TextDecoder()
    return await Promise.race([
      reader.read().then((chunk) => {
        if (!chunk.value) return ''
        return decoder.decode(chunk.value)
      }),
      new Promise<string>((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error('timeout'))
        }, ms)
      }),
    ])
  }

  // Open one stream and read the initial heartbeat, so the handler has
  // resumed past its abort-cleanup registration before any later cancel.
  async function openEventStream(app: Hono): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const res = await app.request('/api/events')
    expect(res.status).toBe(200)
    expect(res.body).not.toBeNull()
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    const reader = res.body!.getReader()
    const initial = await readFrame(reader, 1000)
    expect(initial).toContain('event: heartbeat')
    return reader
  }

  // Drive one event through the production mapper path (issue #292): the
  // factory's onPersist is what the composition roots wire, never a
  // hand-built event literal.
  function emitActionEvent(eventBus: DashboardEventBus, id: string): void {
    dashboardEventCallbacks(eventBus).onPersist(
      {
        timestamp: '2026-04-02T12:00:00Z',
        session_id: null,
        session_source: null,
        protocol_version: null,
        upstream: null,
        agent_id: null,
        environment: null,
        tool_name: 'test_tool',
        tool_input: {},
        policy_decision: 'allow',
        block_reason: null,
        matched_rule: null,
        matched_rule_index: null,
        evidence_chain: null,
        approval_status: null,
        approved_by: null,
        upstream_response: null,
        upstream_error: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        total_duration_ms: 5,
        approval_wait_ms: 0,
        proxy_compute_ms: 5,
        flagged_destructive: false,
        dry_run: false,
        record_kind: 'tool_call',
        origin: 'mcp',
        metadata: null,
      },
      id,
    )
  }

  function capLogLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('at connection cap'))
  }

  it('admits connections up to the cap and refuses past it without minting', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app, eventBus } = makeCappedApp({ maxSseConnections: 3 })

    const readers = [
      await openEventStream(app),
      await openEventStream(app),
      await openEventStream(app),
    ]

    const refused = await app.request('/api/events')
    expect(refused.status).toBe(503)
    expect(refused.headers.get('content-type')).toContain('application/json')
    expect(refused.headers.get('content-type')).not.toContain('text/event-stream')
    expect(await refused.json()).toEqual({ error: 'connection capacity reached' })

    // The refused GET minted nothing and displaced nothing: all three
    // pre-cap streams still receive events.
    emitActionEvent(eventBus, 'evt-cap-1')
    for (const reader of readers) {
      const frame = await readFrame(reader, 1000)
      expect(frame).toContain('event: action')
    }

    for (const reader of readers) {
      await reader.cancel()
    }
    errorSpy.mockRestore()
  })

  it('never evicts a live connection under refusal pressure', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app, eventBus } = makeCappedApp({ maxSseConnections: 3 })

    const oldest = await openEventStream(app)
    const second = await openEventStream(app)
    const third = await openEventStream(app)

    for (let i = 0; i < 5; i++) {
      const refused = await app.request('/api/events')
      expect(refused.status).toBe(503)
    }

    // The OLDEST stream survived — refuse-new evicted nobody (LRU would
    // have dropped it).
    emitActionEvent(eventBus, 'evt-cap-2')
    const frame = await readFrame(oldest, 1000)
    expect(frame).toContain('event: action')

    for (const reader of [oldest, second, third]) {
      await reader.cancel()
    }
    errorSpy.mockRestore()
  })

  it('frees capacity when a client disconnects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = makeCappedApp({ maxSseConnections: 1 })

    // openEventStream reads the initial heartbeat BEFORE the cancel below —
    // load-bearing ordering: canceling before the handler resumes past that
    // write would abort before the handler subscribes its cleanup.
    const reader = await openEventStream(app)

    const refused = await app.request('/api/events')
    expect(refused.status).toBe(503)

    // Client disconnect: cancel reaches the response stream's cancel hook,
    // which aborts the SSE stream and runs cleanup synchronously, no timer.
    await reader.cancel()

    const readmitted = await app.request('/api/events')
    expect(readmitted.status).toBe(200)
    expect(readmitted.headers.get('content-type')).toContain('text/event-stream')
    expect(readmitted.body).not.toBeNull()
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    await readmitted.body!.cancel()
    errorSpy.mockRestore()
  })

  // The first two rows cancel before the handler is past its initial write,
  // which is where a cleanup registered late never runs (issue #542).
  it.each([
    { method: 'HEAD', apiSecret: undefined },
    { method: 'GET', apiSecret: undefined },
    { method: 'HEAD', apiSecret: 'test-secret' },
    { method: 'GET', apiSecret: 'test-secret' },
  ])(
    'a $method nobody reads gives its slot back (api_secret: $apiSecret)',
    async ({ method, apiSecret }) => {
      const { app } = makeCappedApp({ maxSseConnections: 1, apiSecret })
      const headers: Record<string, string> = apiSecret
        ? { authorization: `Bearer ${apiSecret}` }
        : {}

      const unread = await app.request('/api/events', { method, headers })
      expect(unread.status).toBe(200)
      await unread.body?.cancel()

      const next = await app.request('/api/events', { headers })
      expect(next.status).toBe(200)
      await next.body?.cancel()
    },
  )

  it('a stream canceled before its first write never subscribes to events (issue #542)', async () => {
    const { app, eventBus } = makeCappedApp({ maxSseConnections: 1 })
    const onAny = vi.spyOn(eventBus, 'onAny')

    const unread = await app.request('/api/events')
    await unread.body?.cancel()
    // Longer than the microtasks the handler needs to resume past the write.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(onAny).not.toHaveBeenCalled()

    const reader = await openEventStream(app)
    await vi.waitFor(() => {
      expect(onAny).toHaveBeenCalledTimes(1)
    })
    await reader.cancel()
  })

  it('bounds refusal logging to one line per window with a cumulative count', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Self-contained history: vi.spyOn returns the shared spy instance, and
    // a prior failing test never reaches its mockRestore.
    errorSpy.mockClear()
    const { app } = makeCappedApp({ maxSseConnections: 0 })

    // First refusal logs immediately.
    const first = await app.request('/api/events')
    expect(first.status).toBe(503)
    expect(capLogLines(errorSpy)).toHaveLength(1)

    // Further refusals inside the same window are suppressed regardless of
    // count — the bound is time-based, not per-N.
    for (let i = 0; i < 5; i++) {
      const refused = await app.request('/api/events')
      expect(refused.status).toBe(503)
    }
    expect(capLogLines(errorSpy)).toHaveLength(1)

    // One window later, the next refusal carries the one summary line for
    // the window, with the cumulative count (1 + 5 + 1 = 7).
    await vi.advanceTimersByTimeAsync(10_000)
    const afterWindow = await app.request('/api/events')
    expect(afterWindow.status).toBe(503)
    const lines = capLogLines(errorSpy)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('7 refusals')
    errorSpy.mockRestore()
  })

  it('emits the byte-exact cap-refusal line', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    errorSpy.mockClear()
    const { app } = makeCappedApp({ maxSseConnections: 0 })

    const refused = await app.request('/api/events')
    expect(refused.status).toBe(503)
    expect(capLogLines(errorSpy)).toEqual([
      '[helio] /api/events at connection cap (0); refusing new streams (1 refusals so far).',
    ])
    errorSpy.mockRestore()
  })

  it('auth precedes the cap: unauthenticated GET at cap gets 401', async () => {
    // GREEN placement pin, not a RED: the auth middleware registers before
    // the events route, so this discriminates against a future refactor
    // hoisting the cap check above auth (which would leak capacity state to
    // unauthenticated callers).
    const { app } = makeCappedApp({ maxSseConnections: 0, apiSecret: 'test-secret' })
    const res = await app.request('/api/events')
    expect(res.status).toBe(401)
  })
})

describe('GET /api/events — write liveness and sweep-time sever (issue #327)', () => {
  function makeLivenessApp(options: {
    sseHeartbeatMs: number
    maxSseConnections: number
    sweepIntervalMs?: number
  }) {
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const channels = new Map([['dashboard', new QueueChannel()]])
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels,
      queue: approvalQueue,
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const eventBus = new DashboardEventBus()
    const lifecycle = createDashboardAppWithLifecycle(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
      },
      options,
    )
    cleanup.push(
      auditStore,
      approvalQueue,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
      lifecycle,
    )
    return { app: lifecycle.app, eventBus }
  }

  // Fill the in-process stream slack so subsequent writes (bus events and
  // heartbeats alike) PEND and lastWrite stops refreshing. The exact slack
  // is a stream-internals detail (~2-3 chunks observed); a 12-event burst
  // clears it with margin without encoding the number.
  async function fillStreamSlack(eventBus: DashboardEventBus): Promise<void> {
    for (let i = 0; i < 12; i++) {
      eventBus.emit('budget_update', {
        name: `liveness-${String(i)}`,
        bucket_key: 'budget:liveness',
        kind: 'spend',
        amount: 1,
        spent: 1,
        remaining: 0,
        limit: 1,
        currency: 'USD',
        utilization: 1,
        upstream: null,
      })
      await sleep(10)
    }
  }

  // Open a stream, read the initial heartbeat (so the handler is past its
  // initial write), then hand the reader back — the caller
  // stops reading from there, which is the stalled-consumer premise.
  async function openStalledStream(app: Hono): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const res = await app.request('/api/events')
    expect(res.status).toBe(200)
    expect(res.body).not.toBeNull()
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    const reader: ReadableStreamDefaultReader<Uint8Array> = res.body!.getReader()
    const initial = await reader.read()
    expect(initial.done).toBe(false)
    expect(new TextDecoder().decode(initial.value)).toContain('event: heartbeat')
    return reader
  }

  // Poll the capped slot until a probe is admitted; cancels nothing on 503
  // (a refusal mints no stream) and returns the admitted response.
  async function pollForReadmission(app: Hono, deadlineMs: number): Promise<Response | null> {
    const deadline = Date.now() + deadlineMs
    while (Date.now() < deadline) {
      const probe = await app.request('/api/events')
      if (probe.status === 200) return probe
      await sleep(250)
    }
    return null
  }

  it('swallow canary: writeSSE on an aborted stream resolves, never rejects', async () => {
    // Dependency pin, not a behavior test: hono's StreamingApi.write wraps
    // the writer in a bare try/catch and resolves regardless, so a write to
    // a dead stream cannot reject. The handler's cleanup-on-reject belts,
    // the resolution-driven lastWrite refresh, and the documented sweeper
    // story all rest on that swallow.
    // A hono upgrade that surfaces writer failures fails this canary and
    // forces re-examining all three.
    const ts = new TransformStream<Uint8Array, Uint8Array>()
    const sse = new SSEStreamingApi(ts.writable, ts.readable)
    sse.abort()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const outcome = await Promise.race([
      sse.writeSSE({ data: 'probe', event: 'probe' }).then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve('pended')
        }, 2000)
      }),
    ])
    expect(outcome).toBe('resolved')
  })

  it('sweep severs the stream: a stalled reader that resumes sees end-of-stream, no backlog', async () => {
    const { app, eventBus } = makeLivenessApp({
      sseHeartbeatMs: 1000,
      maxSseConnections: 1,
      sweepIntervalMs: 250,
    })
    const reader = await openStalledStream(app)
    await fillStreamSlack(eventBus)

    // Slot-reclaim pin (green before and after the sever): once no write
    // has completed for three heartbeat intervals, a sweep tick frees the
    // slot. The ceiling is generous by design (staleness 3 s + tick
    // alignment + CI slack).
    const readmitted = await pollForReadmission(app, 13_000)
    expect(readmitted).not.toBeNull()
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    await readmitted!.body?.cancel()

    // The swept connection was SEVERED, not merely uncounted: abort
    // discarded the queued backlog, so the stalled reader resumes to a
    // prompt end of stream — not the stale buffered backlog. One caveat
    // observed live: hono's responseReadable is a pull wrapper with its
    // own one-chunk staging queue, and a single already-staged frame is
    // beyond abort's reach, so the reader may receive at most that
    // staging slack (one ~230-byte frame observed) before done. The
    // byte bound discriminates: the 12-event backlog is ~2.7 KB.
    let resumedBytes = 0
    for (;;) {
      const resumed = await Promise.race([
        reader.read(),
        sleep(2000).then(() => 'still-pending' as const),
      ])
      expect(resumed).not.toBe('still-pending')
      if (resumed === 'still-pending' || resumed.done) break
      resumedBytes += resumed.value.length
    }
    expect(resumedBytes).toBeLessThan(500)
  }, 20_000)

  it('keeps the sweep inside what a timer can hold when the heartbeat is very long', async () => {
    // The sweep runs at twice the heartbeat. Node replaces a longer delay
    // with 1 ms, and says so in a warning (issue #558).
    const overflows: string[] = []
    const onWarning = (warning: Error): void => {
      if (warning.name === 'TimeoutOverflowWarning') overflows.push(warning.message)
    }
    process.on('warning', onWarning)
    try {
      makeLivenessApp({ sseHeartbeatMs: 20 * 86_400_000, maxSseConnections: 1 })
      await sleep(20)
      expect(overflows).toEqual([])
    } finally {
      process.off('warning', onWarning)
    }
  })

  it('default sweep interval keeps the 10 s production floor and still reclaims', async () => {
    // Two-sided pin on the DEFAULT sweep cadence (no sweepIntervalMs
    // override): a floorless heartbeatMs * 2 default would sweep by ~4 s
    // (failing the first assert), a never-runs default would hold the
    // slot forever (failing the second). The ~13 s wall cost of pinning
    // the production floor is accepted once, here only.
    const t0 = Date.now()
    const { app, eventBus } = makeLivenessApp({
      sseHeartbeatMs: 1000,
      maxSseConnections: 1,
    })
    await openStalledStream(app)
    await fillStreamSlack(eventBus)

    // At ~5 s: past staleness (3 s), but the 10 s sweep floor must not
    // have ticked yet — the slot is still held.
    await sleep(Math.max(0, t0 + 5000 - Date.now()))
    const early = await app.request('/api/events')
    expect(early.status).toBe(503)

    // By ~13-14 s the floor tick has run and the slot frees.
    const readmitted = await pollForReadmission(app, Math.max(0, t0 + 14_000 - Date.now()))
    expect(readmitted).not.toBeNull()
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted above
    await readmitted!.body?.cancel()
  }, 20_000)
})

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

describe('Auth', () => {
  it('GET /api/auth/session reports auth-required but unauthenticated when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/auth/session')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.auth_required).toBe(true)
    expect(body.authenticated).toBe(false)
  })

  it('POST /api/auth/session issues a session cookie for valid secret', async () => {
    const { post } = setup({ apiSecret: 'test-secret' })
    const res = await post('/api/auth/session', { secret: 'test-secret' })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toContain('helio_session=')
    expect(setCookie).toContain('HttpOnly')
    const body = (await res.json()) as Record<string, unknown>
    expect(body.auth_required).toBe(true)
    expect(body.authenticated).toBe(true)
    expect(body.expires_at).toEqual(expect.any(String))
    expect(body.csrf_token).toEqual(expect.any(String))
  })

  it('cookie-authenticated GET /api/feed succeeds without bearer header', async () => {
    const { post, get } = setup({ apiSecret: 'test-secret' })
    const login = await post('/api/auth/session', { secret: 'test-secret' })
    const sessionCookie = login.headers.get('set-cookie')
    expect(sessionCookie).toBeTruthy()

    const res = await get('/api/feed', { cookie: sessionCookie ?? '' })
    expect(res.status).toBe(200)
  })

  it('treats malformed session cookie values as unauthorized', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    // Invalid percent-encoding can throw during decodeURIComponent(). The auth
    // layer should fail closed with 401 rather than bubbling a 500.
    const res = await get('/api/feed', { cookie: 'helio_session=%E0%A4%A' })
    expect(res.status).toBe(401)
  })

  it('POST /api/auth/session rejects invalid secret', async () => {
    const { post } = setup({ apiSecret: 'test-secret' })
    const res = await post('/api/auth/session', { secret: 'wrong-secret' })
    expect(res.status).toBe(401)
  })

  it('POST /api/auth/session returns 400 for malformed payloads', async () => {
    const { app } = setup({ apiSecret: 'test-secret' })
    const res = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('Validation error')
  })

  it('POST /api/auth/session returns 400 for invalid JSON body', async () => {
    const { app } = setup({ apiSecret: 'test-secret' })
    const res = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBe('Invalid JSON')
  })

  it('GET /api/auth/session reports authenticated when session cookie is valid', async () => {
    const { post, get } = setup({ apiSecret: 'test-secret' })
    const login = await post('/api/auth/session', { secret: 'test-secret' })
    const sessionCookie = login.headers.get('set-cookie')
    expect(sessionCookie).toBeTruthy()

    const status = await get('/api/auth/session', { cookie: sessionCookie ?? '' })
    expect(status.status).toBe(200)
    const body = (await status.json()) as Record<string, unknown>
    expect(body.auth_required).toBe(true)
    expect(body.authenticated).toBe(true)
    expect(body.expires_at).toEqual(expect.any(String))
    expect(body.csrf_token).toEqual(expect.any(String))
  })

  it('POST /api/auth/logout clears session cookie', async () => {
    const { post } = setup({ apiSecret: 'test-secret' })
    const login = await post('/api/auth/session', { secret: 'test-secret' })
    const sessionCookie = login.headers.get('set-cookie')
    expect(sessionCookie).toBeTruthy()

    const logout = await post('/api/auth/logout', {}, { cookie: sessionCookie ?? '' })
    expect(logout.status).toBe(200)
    const clearedCookie = logout.headers.get('set-cookie')
    expect(clearedCookie).toContain('helio_session=')
    expect(clearedCookie).toContain('Max-Age=0')
  })

  it('requires CSRF header for cookie-authenticated mutating requests', async () => {
    const { post, approvalQueue, approvalRouter } = setup({ apiSecret: 'test-secret' })
    const login = await post('/api/auth/session', { secret: 'test-secret' })
    const sessionCookie = login.headers.get('set-cookie')
    expect(sessionCookie).toBeTruthy()

    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    const ticketId = at(pending, 0).id

    const res = await post(
      `/api/approvals/${ticketId}/approve`,
      { approved_by: 'admin' },
      { cookie: sessionCookie ?? '' },
    )
    expect(res.status).toBe(403)
  })

  it('accepts cookie-authenticated mutating requests with valid CSRF header', async () => {
    const { post, approvalQueue, approvalRouter } = setup({ apiSecret: 'test-secret' })
    const login = await post('/api/auth/session', { secret: 'test-secret' })
    const sessionCookie = login.headers.get('set-cookie')
    const loginBody = (await login.json()) as Record<string, unknown>
    const csrfToken = typeof loginBody.csrf_token === 'string' ? loginBody.csrf_token : ''
    expect(sessionCookie).toBeTruthy()
    expect(csrfToken.length).toBeGreaterThan(0)

    const submitPromise = approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    const ticketId = at(pending, 0).id

    const res = await post(
      `/api/approvals/${ticketId}/approve`,
      { approved_by: 'admin' },
      { cookie: sessionCookie ?? '', 'x-helio-csrf': csrfToken },
    )
    expect(res.status).toBe(200)
    const outcome = await submitPromise
    expect(outcome.status).toBe('approved')
  })

  it('rejects POST without auth when secret is set', async () => {
    const { post, approvalQueue, approvalRouter } = setup({ apiSecret: 'test-secret' })
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    expect(pending).toHaveLength(1)
    const ticketId = at(pending, 0).id

    const res = await post(`/api/approvals/${ticketId}/approve`, {
      approved_by: 'admin',
    })
    expect(res.status).toBe(401)
  })

  it('accepts POST with correct Bearer token', async () => {
    const { post, approvalQueue, approvalRouter } = setup({ apiSecret: 'test-secret' })
    const submitPromise = approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    expect(pending).toHaveLength(1)
    const ticketId = at(pending, 0).id

    const res = await post(
      `/api/approvals/${ticketId}/approve`,
      { approved_by: 'admin' },
      { authorization: 'Bearer test-secret' },
    )
    expect(res.status).toBe(200)

    const outcome = await submitPromise
    expect(outcome.status).toBe('approved')
  })

  it('allows GET /api/health without auth even when secret is set', async () => {
    // Health endpoint stays open for container healthchecks and observability.
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/health')
    expect(res.status).toBe(200)
  })

  it('rejects GET /api/feed without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/feed')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/audit without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/audit')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/analytics without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/analytics')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/limits without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/limits')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/approvals without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/approvals')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/evidence/:id without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/evidence/s1')
    expect(res.status).toBe(401)
  })

  it('accepts GET /api/feed with correct Bearer token', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/feed', { authorization: 'Bearer test-secret' })
    expect(res.status).toBe(200)
  })

  it('rejects GET /api/events without auth when secret is set', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    // EventSource cannot set headers, so this path also accepts a ?token=
    // query parameter — but with no credentials at all it must still 401.
    const res = await get('/api/events')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/events with legacy ?token= query parameter', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    // Security hardening removed query-param auth to keep secrets out of URLs.
    const res = await get('/api/events?token=test-secret')
    expect(res.status).toBe(401)
  })

  it('rejects GET /api/events with wrong ?token= query parameter', async () => {
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/events?token=wrong-secret')
    expect(res.status).toBe(401)
  })

  it('does not honor ?token= on non-SSE paths', async () => {
    // Only /api/events accepts the query-param fallback. Letting every GET
    // accept ?token=... would leak the secret into server access logs for
    // routine navigation requests.
    const { get } = setup({ apiSecret: 'test-secret' })
    const res = await get('/api/feed?token=test-secret')
    expect(res.status).toBe(401)
  })

  // -------------------------------------------------------------------------
  // The consolidated /api/approvals mount is still auth-protected by
  // the dashboard's /api/* middleware even though the factory is created
  // with apiSecret: undefined. Regression against future drift.
  // -------------------------------------------------------------------------

  it('POST /api/approvals/:id/approve without auth returns 401', async () => {
    const { post, approvalRouter, approvalQueue } = setup({ apiSecret: 'test-secret' })
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    expect(pending).toHaveLength(1)
    const ticketId = at(pending, 0).id

    const res = await post(`/api/approvals/${ticketId}/approve`, { approved_by: 'admin' })
    expect(res.status).toBe(401)
  })

  it('POST /api/approvals/:id/deny without auth returns 401', async () => {
    const { post, approvalRouter, approvalQueue } = setup({ apiSecret: 'test-secret' })
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    const ticketId = at(pending, 0).id

    const res = await post(`/api/approvals/${ticketId}/deny`, { denied_by: 'admin' })
    expect(res.status).toBe(401)
  })

  it('POST /api/approvals/:id/break-glass without auth returns 401', async () => {
    const { post, approvalRouter, approvalQueue } = setup({ apiSecret: 'test-secret' })
    void approvalRouter.submit({
      tool_name: 'test',
      tool_input: {},
      matched_rule: undefined,
      session_id: null,
      session_source: null,
      upstream: null,
    })
    const pending = approvalQueue.listPending()
    const ticketId = at(pending, 0).id

    const res = await post(`/api/approvals/${ticketId}/break-glass`, {
      approved_by: 'admin',
      reason: 'emergency',
    })
    expect(res.status).toBe(401)
  })
})

// ---------------------------------------------------------------------------
// SPA serves index.html without embedding auth secret material.
// ---------------------------------------------------------------------------

describe('SPA static serving', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const dir of tmpDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tmpDirs.length = 0
  })

  function makeStaticDir(indexHtml: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'helio-spa-test-'))
    writeFileSync(join(dir, 'index.html'), indexHtml)
    tmpDirs.push(dir)
    return dir
  }

  function setupWithStatic(options: { apiSecret?: string; indexHtml: string }) {
    const staticDir = makeStaticDir(options.indexHtml)
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const channels = new Map([['dashboard', new QueueChannel()]])
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels,
      queue: approvalQueue,
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const eventBus = new DashboardEventBus()

    const app = createDashboardApp(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
      },
      { apiSecret: options.apiSecret, staticDir },
    )

    cleanup.push(
      auditStore,
      approvalQueue,
      approvalRouter,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
    )
    return app
  }

  it('does not embed window.__HELIO_TOKEN__ in HTML when apiSecret is set', async () => {
    const app = setupWithStatic({
      apiSecret: 'test-secret',
      indexHtml: '<!doctype html><html><head><title>t</title></head><body></body></html>',
    })

    const res = await app.request('/some-spa-route')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).not.toContain('window.__HELIO_TOKEN__')
  })

  it('serves plain index.html when the browser hits GET / directly', async () => {
    const app = setupWithStatic({
      apiSecret: 'test-secret',
      indexHtml: '<!doctype html><html><head><title>t</title></head><body></body></html>',
    })

    const res = await app.request('/')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).not.toContain('window.__HELIO_TOKEN__')
  })

  it('serves plain index.html when the browser hits GET /index.html directly', async () => {
    const app = setupWithStatic({
      apiSecret: 'test-secret',
      indexHtml: '<!doctype html><html><head><title>t</title></head><body></body></html>',
    })

    const res = await app.request('/index.html')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).not.toContain('window.__HELIO_TOKEN__')
  })

  it('still serves plain html when apiSecret is undefined', async () => {
    const app = setupWithStatic({
      apiSecret: undefined,
      indexHtml: '<!doctype html><html><head><title>t</title></head><body></body></html>',
    })

    const res = await app.request('/some-spa-route')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).not.toContain('window.__HELIO_TOKEN__')
  })

  it('serves HTML unchanged when index.html has no </head> tag', async () => {
    const app = setupWithStatic({
      apiSecret: 'test-secret',
      indexHtml: '<html><body>no head</body></html>',
    })

    const res = await app.request('/')
    const body = await res.text()
    expect(body).toContain('no head')
    expect(body).not.toContain('window.__HELIO_TOKEN__')
  })
})

// ---------------------------------------------------------------------------
// Unknown /api/* routes must return JSON 404, not fall through to the SPA
// catch-all. Without the /api/* guard, a GET to an unknown sideband endpoint
// would be served the dashboard HTML with status 200 — an API client probing
// the surface would then try to parse an HTML body as JSON and get a
// confusing error.
// ---------------------------------------------------------------------------

describe('unknown /api/* routes', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const dir of tmpDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tmpDirs.length = 0
  })

  function makeStaticDir(indexHtml: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'helio-api404-test-'))
    writeFileSync(join(dir, 'index.html'), indexHtml)
    tmpDirs.push(dir)
    return dir
  }

  function setupWithStatic(options: { apiSecret?: string; indexHtml: string }) {
    const staticDir = makeStaticDir(options.indexHtml)
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const channels = new Map([['dashboard', new QueueChannel()]])
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels,
      queue: approvalQueue,
    })
    const rateLimiter = new RateLimiter({ cleanupIntervalMs: 0 })
    const spendLimiter = new SpendLimiter({ cleanupIntervalMs: 0 })
    const evidenceStore = new EvidenceStore({ cleanupIntervalMs: 0 })
    const eventBus = new DashboardEventBus()

    const app = createDashboardApp(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
      },
      { apiSecret: options.apiSecret, staticDir },
    )

    cleanup.push(
      auditStore,
      approvalQueue,
      approvalRouter,
      rateLimiter,
      spendLimiter,
      evidenceStore,
      eventBus,
    )
    return app
  }

  const INDEX_HTML = '<!doctype html><html><head><title>t</title></head><body></body></html>'

  it('GET /api/does-not-exist returns 404 JSON, not the SPA HTML', async () => {
    const app = setupWithStatic({ apiSecret: undefined, indexHtml: INDEX_HTML })

    const res = await app.request('/api/does-not-exist')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    const body = (await res.json()) as Record<string, unknown>
    expect(body.error).toBeDefined()
  })

  it('POST /api/does-not-exist returns 404 JSON', async () => {
    const app = setupWithStatic({ apiSecret: undefined, indexHtml: INDEX_HTML })

    const res = await app.request('/api/does-not-exist', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
  })

  it('valid React Router route still falls through to the SPA HTML', async () => {
    // Regression: the /api/* 404 guard must not swallow non-api paths. React
    // Router routes like /audit/<id> still need to resolve to index.html.
    const app = setupWithStatic({ apiSecret: undefined, indexHtml: INDEX_HTML })

    const res = await app.request('/audit/abc123')

    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('<title>t</title>')
  })

  it('unknown /api/* path with bearer auth still returns 404 JSON', async () => {
    // Regression: the guard must sit after the /api/* bearer middleware, so
    // an unauthenticated unknown path still 401s; but an AUTHENTICATED
    // unknown path gets the JSON 404 rather than the SPA HTML.
    const app = setupWithStatic({ apiSecret: 'test-secret', indexHtml: INDEX_HTML })

    const res = await app.request('/api/does-not-exist', {
      headers: { authorization: 'Bearer test-secret' },
    })

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
  })
})

// ---------------------------------------------------------------------------
// Unhandled errors
// ---------------------------------------------------------------------------

describe('unhandled errors', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns the JSON error shape when a handler throws', async () => {
    const { auditStore, get } = setup()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(auditStore, 'list').mockImplementation(() => {
      throw new Error('sqlite exploded')
    })

    const res = await get('/api/feed')

    expect(res.status).toBe(500)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    expect(await res.json()).toEqual({ error: 'Internal server error' })
    expect(errSpy).toHaveBeenCalledWith('[helio] Unhandled dashboard API error:', expect.any(Error))
  })

  it('lets an HTTPException keep its intended response', async () => {
    const { auditStore, get } = setup()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(auditStore, 'list').mockImplementation(() => {
      throw new HTTPException(418, { message: 'teapot' })
    })

    const res = await get('/api/feed')

    expect(res.status).toBe(418)
    expect(errSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// CORS origin validation
// ---------------------------------------------------------------------------

describe('CORS origin validation', () => {
  // Origins that MUST be admitted: loopback plus genuine private-network IPv4
  // literals (Docker bridge, LAN).
  const allowed = [
    'http://localhost:5173',
    'http://127.0.0.1:3100',
    'http://192.168.1.20',
    'http://10.0.0.5',
    'http://172.16.0.1',
    'http://172.31.255.254',
  ]

  // Origins that MUST be rejected. The first four are the attack: public DNS
  // names whose hostname merely starts with a private-range prefix. The rest
  // are out-of-range or malformed addresses.
  const rejected = [
    'http://192.168.attacker.com',
    'http://10.evil.io',
    'http://172.16.pwn.example',
    'http://192.168.1.1.nip.io',
    'http://172.15.0.1',
    'http://172.32.0.1',
    'http://999.1.1.1',
    'https://evil.example.com',
  ]

  for (const origin of allowed) {
    it(`admits ${origin}`, async () => {
      const { get } = setup()
      const res = await get('/api/health', { origin })
      expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    })
  }

  for (const origin of rejected) {
    it(`rejects ${origin}`, async () => {
      const { get } = setup()
      const res = await get('/api/health', { origin })
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    })
  }
})

describe('CORS origin validation — secure mode', () => {
  const SECRET = 'secure-mode-cors-secret'

  it('admits a private origin via CORS but still 401s without a credential', async () => {
    const { get } = setup({ apiSecret: SECRET })
    const res = await get('/api/feed', { origin: 'http://192.168.1.20' })
    expect(res.status).toBe(401)
    // CORS admits the origin, but the auth layer is the real gate.
    expect(res.headers.get('access-control-allow-origin')).toBe('http://192.168.1.20')
    // No credentials header, so a browser fetch cannot attach cookies.
    expect(res.headers.get('access-control-allow-credentials')).toBeNull()
  })

  it('rejects a spoofed origin and still 401s without a credential', async () => {
    const { get } = setup({ apiSecret: SECRET })
    const res = await get('/api/feed', { origin: 'http://192.168.attacker.com' })
    expect(res.status).toBe(401)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('issues the session cookie with SameSite=Lax', async () => {
    const { post } = setup({ apiSecret: SECRET })
    const res = await post('/api/auth/session', { secret: SECRET })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie') ?? '').toMatch(/SameSite=Lax/i)
  })
})

describe('CORS origin validation — hostname normalization', () => {
  // The URL parser normalizes these numeric/octal forms to private IPv4
  // literals, so they are admitted. A browser only emits such an origin if the
  // page was actually served from that address (not an attacker-controlled DNS
  // name), so this is not a bypass — pinned here to keep the behavior stable.
  const admittedByNormalization = [
    'http://0x7f000001', // -> 127.0.0.1
    'http://3232235521', // -> 192.168.0.1
    'http://0300.0250.0.1', // -> 192.168.0.1
    'http://192.168.1.1.', // trailing dot -> 192.168.1.1
  ]

  const rejectedForms = [
    'http://192.168.1.1%2f@evil.com', // real host is evil.com
    'http://xn--bcher-kva.example', // punycode hostname, not an IP
    'http://[::1]', // IPv6 loopback is not in the allowlist
    'http://010.0.0.1', // octal -> 8.0.0.1, a public address
  ]

  for (const origin of admittedByNormalization) {
    it(`admits normalized private literal ${origin}`, async () => {
      const { get } = setup()
      const res = await get('/api/health', { origin })
      expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    })
  }

  for (const origin of rejectedForms) {
    it(`rejects ${origin}`, async () => {
      const { get } = setup()
      const res = await get('/api/health', { origin })
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
    })
  }
})

describe('stored digest secret', () => {
  const plaintext = 'correct-horse-battery-staple'
  const digest = secretDigest(plaintext)

  it('POST /api/auth/session accepts the plaintext when the config holds its digest', async () => {
    const { post } = setup({ apiSecret: digest })
    const res = await post('/api/auth/session', { secret: plaintext })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toContain('helio_session=')
  })

  it('accepts the plaintext as a Bearer and rejects the digest as a Bearer', async () => {
    const { get } = setup({ apiSecret: digest })
    expect((await get('/api/feed', { authorization: `Bearer ${plaintext}` })).status).toBe(200)
    expect((await get('/api/feed', { authorization: `Bearer ${digest}` })).status).toBe(401)
  })

  it('POST /api/auth/session rejects the digest presented as the secret', async () => {
    const { post } = setup({ apiSecret: digest })
    expect((await post('/api/auth/session', { secret: digest })).status).toBe(401)
  })

  it('signs the session cookie with a key that no reader of the config can derive', async () => {
    const { post } = setup({ apiSecret: digest })
    const login = await post('/api/auth/session', { secret: plaintext })
    const token = decodeURIComponent(
      /helio_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1] ?? '',
    )
    const [id, signature] = token.split('.')
    expect(id).toBeTruthy()
    expect(signature).toBeTruthy()
    const forgedFromDigest = createHmac('sha256', digest)
      .update(id ?? '')
      .digest('base64url')
    const forgedFromPlaintext = createHmac('sha256', plaintext)
      .update(id ?? '')
      .digest('base64url')
    expect(signature).not.toBe(forgedFromDigest)
    expect(signature).not.toBe(forgedFromPlaintext)
  })
})

// ---------------------------------------------------------------------------
// GET /api/policy/status (issue #396)
// ---------------------------------------------------------------------------

describe('GET /api/policy/status', () => {
  /** A real report over one primed door and an empty store, keyed by the window asked for. */
  function policyStatusDep(): NonNullable<DashboardAppDeps['policyStatus']> {
    const policy = compilePolicies({ default: 'allow', dry_run: false, rules: [] }).policy
    const surface = classifySurface({
      doors: [
        {
          kind: 'upstream',
          name: undefined,
          tools: [
            {
              name: 'get_weather',
              annotations: { readOnlyHint: true, destructiveHint: false },
              current_annotations: { readOnlyHint: true, destructiveHint: false },
              drifted: false,
            },
          ],
        },
      ],
      policy,
      environment: undefined,
    })
    return {
      report: (window) =>
        buildPolicyStatus({
          surface,
          policy,
          persisted: {
            since: '2026-09-21T08:00:00.000Z',
            calls: 0,
            sessions: 0,
            first_seen_in_window: null,
            last_seen_in_window: null,
            pairs: [],
            first_seen: null,
          },
          window,
          now: new Date('2026-09-21T12:00:00.000Z'),
        }),
    }
  }

  it('requires auth when a secret is set and serves the raw report with bearer', async () => {
    const { get } = setup({ apiSecret: 'top-secret', policyStatus: policyStatusDep() })
    const denied = await get('/api/policy/status')
    expect(denied.status).toBe(401)
    expect(await denied.json()).toEqual({ error: 'Unauthorized' })

    const res = await get('/api/policy/status', { authorization: 'Bearer top-secret' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body['schema_version']).toBe(1)
    expect(body['window']).toBe(DEFAULT_STATUS_WINDOW)
    expect(body).toHaveProperty('policy')
    expect(body).toHaveProperty('surface')
    expect(body).toHaveProperty('coverage')
    expect(body).toHaveProperty('persisted')
    expect(body).toHaveProperty('readiness')
  })

  it('echoes an accepted window as sent', async () => {
    const { get } = setup({ policyStatus: policyStatusDep() })
    const res = await get('/api/policy/status?window=7d')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { window: string; persisted: { window: string } }
    expect(body.window).toBe('7d')
    expect(body.persisted.window).toBe('7d')
    const minutes = await get('/api/policy/status?window=240m')
    expect(((await minutes.json()) as { window: string }).window).toBe('240m')
  })

  it('refuses a window that is not a duration or is outside 1m to 30d with 400', async () => {
    const { get } = setup({ policyStatus: policyStatusDep() })
    for (const bad of ['x', '31d', '30s', '']) {
      const res = await get(`/api/policy/status?window=${bad}`)
      expect(res.status, bad).toBe(400)
      expect(await res.json()).toEqual({
        error: 'window must be a duration between 1m and 30d (for example 4h, 240m or 7d)',
      })
    }
  })

  it('answers 503 with a sentence when the process has no policy status source', async () => {
    const { get } = setup()
    const res = await get('/api/policy/status')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'policy status is not available in this process' })
  })
})

// ---------------------------------------------------------------------------
// POST and DELETE /api/kill-switch (issue #402)
// ---------------------------------------------------------------------------

describe('POST and DELETE /api/kill-switch (issue #402)', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      chmodSync(dir, 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function killSetup(options?: { apiSecret?: string; mode?: number; withoutKillSwitch?: boolean }) {
    const dir = mkdtempSync(join(tmpdir(), 'helio-dashboard-kill-'))
    dirs.push(dir)
    const markerPath = join(dir, 'helio.yaml.kill')
    const state = new KillSwitch()
    const changes: KillSwitchChange[] = []
    state.onChange((change) => changes.push(change))
    if (options?.mode !== undefined) chmodSync(dir, options.mode)

    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels: new Map([['dashboard', new QueueChannel()]]),
      queue: approvalQueue,
    })
    const app = createDashboardApp(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter: new RateLimiter({ cleanupIntervalMs: 0 }),
        spendLimiter: new SpendLimiter({ cleanupIntervalMs: 0 }),
        evidenceStore: new EvidenceStore({ cleanupIntervalMs: 0 }),
        eventBus: new DashboardEventBus(),
        ...(options?.withoutKillSwitch ? {} : { killSwitch: { state, markerPath } }),
      },
      { apiSecret: options?.apiSecret },
    )
    const request = (method: 'POST' | 'DELETE', body?: unknown, headers?: Record<string, string>) =>
      app.request('/api/kill-switch', {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    return { app, dir, markerPath, state, changes, request }
  }

  const BEARER = { authorization: 'Bearer top-secret' }

  it('requires credentials on both verbs when a secret is set', async () => {
    const { request, state, markerPath } = killSetup({ apiSecret: 'top-secret' })
    expect((await request('POST')).status).toBe(401)
    expect((await request('DELETE')).status).toBe(401)
    expect(state.killed).toBe(false)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('requires the CSRF header on a cookie session', async () => {
    const { app, request, state } = killSetup({ apiSecret: 'top-secret' })
    const login = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'top-secret' }),
    })
    const cookie = login.headers.get('set-cookie') ?? ''
    const loginBody = (await login.json()) as { csrf_token: string }
    const refused = await request('POST', undefined, { cookie })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'Invalid CSRF token' })
    expect(state.killed).toBe(false)
    const accepted = await request('POST', undefined, {
      cookie,
      'x-helio-csrf': loginBody.csrf_token,
    })
    expect(accepted.status).toBe(200)
    expect(state.killed).toBe(true)
  })

  it('refuses both verbs 403 in open mode, naming the marker basename, before any write or unlink', async () => {
    const { request, state, markerPath, dir } = killSetup()
    const refusal = {
      error: 'kill_switch_requires_secret',
      marker: 'helio.yaml.kill',
      suggestion:
        'run helio kill -c <config> or helio resume -c <config>, or create and delete the marker file by hand',
    }
    const post = await request('POST', { actor: 'alice' })
    expect(post.status).toBe(403)
    expect(await post.json()).toEqual(refusal)
    expect(state.killed).toBe(false)
    expect(readdirSync(dir)).toEqual([])

    writeFileSync(markerPath, 'x\n')
    state.setFileHold(true, { surface: 'file', actor: null, atBoot: false })
    const del = await request('DELETE')
    expect(del.status).toBe(403)
    expect(await del.json()).toEqual(refusal)
    expect(state.killed).toBe(true)
    expect(existsSync(markerPath)).toBe(true)
  })

  it('a durable kill writes the marker and sets the FILE hold under the api trigger', async () => {
    const { request, state, changes, markerPath, dir } = killSetup({ apiSecret: 'top-secret' })
    const res = await request('POST', { actor: 'alice' }, BEARER)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ killed: true, changed: true, durable: true })
    expect(typeof body['since']).toBe('string')
    expect(Object.keys(body).sort()).toEqual(['changed', 'durable', 'killed', 'since'])
    expect(JSON.stringify(body)).not.toContain(dir)
    expect(readFileSync(markerPath, 'utf-8')).toMatch(
      /^killed at \d{4}-\d{2}-\d{2}T[0-9:.]+Z by alice\n$/,
    )
    expect(state.fileHold).toBe(true)
    expect(state.memoryHold).toBe(false)
    expect(state.snapshot()).toMatchObject({ killed: true, durable: true, surface: 'file' })
    expect(changes).toEqual([
      { killed: true, durable: true, trigger: { surface: 'api', actor: 'alice', at_boot: false } },
    ])
  })

  it('names the credential as the actor when the body gives none, and accepts an empty body', async () => {
    const { request, changes, markerPath } = killSetup({ apiSecret: 'top-secret' })
    const res = await request('POST', undefined, BEARER)
    expect(res.status).toBe(200)
    expect(changes[0]?.trigger.actor).toBe('bearer')
    expect(readFileSync(markerPath, 'utf-8')).toContain(' by bearer\n')
  })

  it('refuses a malformed actor with 400 and writes nothing', async () => {
    const { request, state, markerPath } = killSetup({ apiSecret: 'top-secret' })
    const empty = await request('POST', { actor: '' }, BEARER)
    expect(empty.status).toBe(400)
    const long = await request('POST', { actor: 'x'.repeat(201) }, BEARER)
    expect(long.status).toBe(400)
    const wrongType = await request('POST', { actor: 7 }, BEARER)
    expect(wrongType.status).toBe(400)
    expect(state.killed).toBe(false)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('a kill while killed changes nothing and says so', async () => {
    const { request, changes } = killSetup({ apiSecret: 'top-secret' })
    const first = (await (await request('POST', undefined, BEARER)).json()) as { since: string }
    const res = await request('POST', { actor: 'bob' }, BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      killed: true,
      changed: false,
      durable: true,
      since: first.since,
    })
    expect(changes).toHaveLength(1)
  })

  it('falls back to a memory-only halt when the marker cannot be written, and says so', async () => {
    const { request, state, changes, dir } = killSetup({ apiSecret: 'top-secret', mode: 0o555 })
    const res = await request('POST', { actor: 'alice' }, BEARER)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ killed: true, changed: true, durable: false })
    expect(body['note']).toBe(
      'this process cannot write the marker beside the config (EACCES), so this halt is ' +
        'memory-only and ends with the process; run helio kill -c <config> where the config ' +
        'directory is writable',
    )
    expect(JSON.stringify(body)).not.toContain(dir)
    expect(state.memoryHold).toBe(true)
    expect(state.fileHold).toBe(false)
    expect(state.snapshot()).toMatchObject({ killed: true, durable: false, surface: 'api' })
    expect(changes[0]?.trigger).toEqual({ surface: 'api', actor: 'alice', at_boot: false })
    chmodSync(dir, 0o755)
    expect(readdirSync(dir)).toEqual([])
  })

  it('a resume unlinks the marker and clears both holds at once', async () => {
    const { request, state, changes, markerPath } = killSetup({ apiSecret: 'top-secret' })
    await request('POST', { actor: 'alice' }, BEARER)
    state.setMemoryHold(true, 'env', { actor: null, atBoot: true })
    const res = await request('DELETE', undefined, BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ killed: false, changed: true })
    expect(existsSync(markerPath)).toBe(false)
    expect(state.killed).toBe(false)
    expect(state.snapshot()).toEqual({ killed: false, durable: false, surface: null, since: null })
    // The file hold cleared first, so the halt lifted by the last setter was
    // the env memory hold: memory-only at that instant.
    expect(changes.at(-1)).toEqual({
      killed: false,
      durable: false,
      trigger: { surface: 'api', actor: 'bearer', at_boot: false },
    })
  })

  it('a resume of a memory-only halt has no file to remove and is the whole resume', async () => {
    const { request, state, dir } = killSetup({ apiSecret: 'top-secret', mode: 0o555 })
    await request('POST', undefined, BEARER)
    expect(state.memoryHold).toBe(true)
    chmodSync(dir, 0o755)
    const res = await request('DELETE', undefined, BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ killed: false, changed: true })
    expect(state.killed).toBe(false)
  })

  it('a resume while not killed changes nothing', async () => {
    const { request, changes } = killSetup({ apiSecret: 'top-secret' })
    const res = await request('DELETE', undefined, BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ killed: false, changed: false })
    expect(changes).toEqual([])
  })

  it('a resume whose unlink fails answers 409 and the process stays killed', async () => {
    const { request, state, markerPath, dir } = killSetup({ apiSecret: 'top-secret' })
    await request('POST', undefined, BEARER)
    chmodSync(dir, 0o555)
    const res = await request('DELETE', undefined, BEARER)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'marker_unlink_failed',
      killed: true,
      code: 'EACCES',
      suggestion:
        'run helio resume -c <config> where the config directory is writable, or delete the marker by hand',
    })
    expect(state.killed).toBe(true)
    expect(state.fileHold).toBe(true)
    chmodSync(dir, 0o755)
    expect(existsSync(markerPath)).toBe(true)
  })

  it('answers 503 on both verbs when the process has no kill switch', async () => {
    const { request } = killSetup({ apiSecret: 'top-secret', withoutKillSwitch: true })
    const post = await request('POST', undefined, BEARER)
    expect(post.status).toBe(503)
    expect(await post.json()).toEqual({ error: 'kill switch is not available in this process' })
    expect((await request('DELETE', undefined, BEARER)).status).toBe(503)
  })
})

// ---------------------------------------------------------------------------
// POST /api/baselines/accept (issue #60)
// ---------------------------------------------------------------------------

describe('POST /api/baselines/accept (issue #60)', () => {
  const ACCEPTED: BaselineAcceptOutcome = {
    ok: true,
    tool: 'send_email',
    upstream: null,
    previous_fingerprint: 'aaaa',
    fingerprint: 'bbbb',
    persisted: true,
    audit_record_id: 'rec-1',
  }

  function acceptSetup(options?: {
    apiSecret?: string
    outcome?: BaselineAcceptOutcome
    withoutBaselines?: boolean
  }) {
    const calls: Array<{ tool: string; upstream?: string; actor: string }> = []
    const baselines = {
      accept: (input: { tool: string; upstream?: string; actor: string }) => {
        calls.push(input)
        return options?.outcome ?? ACCEPTED
      },
      list: () => ({ ok: true, persist_baselines: true, doors: [] }) as const,
    }
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels: new Map([['dashboard', new QueueChannel()]]),
      queue: approvalQueue,
    })
    const app = createDashboardApp(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter: new RateLimiter({ cleanupIntervalMs: 0 }),
        spendLimiter: new SpendLimiter({ cleanupIntervalMs: 0 }),
        evidenceStore: new EvidenceStore({ cleanupIntervalMs: 0 }),
        eventBus: new DashboardEventBus(),
        ...(options?.withoutBaselines ? {} : { baselines }),
      },
      { apiSecret: options?.apiSecret },
    )
    const request = (body?: unknown, headers?: Record<string, string>) =>
      app.request('/api/baselines/accept', {
        method: 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      })
    return { app, request, calls }
  }

  const BEARER = { authorization: 'Bearer top-secret' }

  it('answers 503 when the dependency is absent', async () => {
    const { request } = acceptSetup({ apiSecret: 'top-secret', withoutBaselines: true })
    const res = await request({ tool: 'send_email' }, BEARER)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'baselines are not available in this process' })
  })

  it('refuses 403 in open mode before anything else', async () => {
    const { request, calls } = acceptSetup()
    const res = await request({ tool: 'send_email' })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: 'baseline_accept_requires_secret',
      suggestion:
        'set dashboard.api_secret and restart, then run helio baseline accept <tool> -c <config>',
    })
    expect(calls).toEqual([])
  })

  it('requires credentials when a secret is set', async () => {
    const { request, calls } = acceptSetup({ apiSecret: 'top-secret' })
    expect((await request({ tool: 'send_email' })).status).toBe(401)
    expect(calls).toEqual([])
  })

  it('requires the CSRF header on a cookie session', async () => {
    const { app, request, calls } = acceptSetup({ apiSecret: 'top-secret' })
    const login = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'top-secret' }),
    })
    const cookie = login.headers.get('set-cookie') ?? ''
    const loginBody = (await login.json()) as { csrf_token: string }
    const refused = await request({ tool: 'send_email' }, { cookie })
    expect(refused.status).toBe(403)
    expect(calls).toEqual([])
    const accepted = await request(
      { tool: 'send_email' },
      { cookie, 'x-helio-csrf': loginBody.csrf_token },
    )
    expect(accepted.status).toBe(200)
    expect(calls).toEqual([{ tool: 'send_email', actor: 'session' }])
  })

  it('validates the body', async () => {
    const { request, calls } = acceptSetup({ apiSecret: 'top-secret' })
    expect((await request(undefined, BEARER)).status).toBe(400)
    expect((await request('{not json', BEARER)).status).toBe(400)
    expect((await request({}, BEARER)).status).toBe(400)
    expect((await request({ tool: '' }, BEARER)).status).toBe(400)
    expect((await request({ tool: 'send_email', upstream: '' }, BEARER)).status).toBe(400)
    expect((await request({ tool: 'send_email', extra: 1 }, BEARER)).status).toBe(400)
    expect(calls).toEqual([])
  })

  it('passes tool, upstream and the body actor through, else the credential mode', async () => {
    const { request, calls } = acceptSetup({ apiSecret: 'top-secret' })
    await request({ tool: 'send_email', upstream: 'mail', actor: 'oli' }, BEARER)
    await request({ tool: 'send_email' }, BEARER)
    expect(calls).toEqual([
      { tool: 'send_email', upstream: 'mail', actor: 'oli' },
      { tool: 'send_email', actor: 'bearer' },
    ])
  })

  it('answers 200 with the acceptance', async () => {
    const { request } = acceptSetup({ apiSecret: 'top-secret' })
    const res = await request({ tool: 'send_email' }, BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      accepted: true,
      tool: 'send_email',
      upstream: null,
      previous_fingerprint: 'aaaa',
      fingerprint: 'bbbb',
      persisted: true,
      audit_record_id: 'rec-1',
    })
  })

  it.each([
    [
      'unknown_upstream',
      404,
      'no upstream matches: pass --upstream <name> on a named-upstreams config, drop it on a single-upstream config',
    ],
    ['unknown_tool', 404, 'the tool is not in the current tools/list of that upstream'],
    [
      'door_not_primed',
      409,
      'the upstream has not primed yet; retry once "Annotation cache primed" has printed',
    ],
    ['not_drifted', 409, 'the tool is not drifted; nothing to accept'],
    [
      'ambiguous_definition',
      409,
      'the upstream lists the tool more than once; Helio cannot accept an ambiguous definition, fix the upstream',
    ],
  ] as const)('maps %s to %i', async (reason, status, suggestion) => {
    const { request } = acceptSetup({ apiSecret: 'top-secret', outcome: { ok: false, reason } })
    const res = await request({ tool: 'send_email' }, BEARER)
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: reason, suggestion })
  })
})

// ---------------------------------------------------------------------------
// GET /api/baselines (issue #60)
// ---------------------------------------------------------------------------

describe('GET /api/baselines (issue #60)', () => {
  const DOORS: BaselineListOutcome = {
    ok: true,
    persist_baselines: true,
    doors: [
      {
        upstream: 'mail',
        primed: true,
        baselines: [
          {
            tool: 'alpha',
            upstream: 'mail',
            fingerprint_sha256: '9f2c1a3b'.padEnd(64, '0'),
            first_seen: '2026-09-28T12:50:11.039Z',
            last_confirmed: '2026-09-28T12:50:11.041Z',
            accepted_at: null,
            accepted_by: null,
            restored: true,
            present: true,
            drifted: false,
          },
        ],
      },
    ],
  }

  function listSetup(options?: {
    apiSecret?: string
    outcome?: BaselineListOutcome
    withoutBaselines?: boolean
  }) {
    const calls: Array<{ upstream?: string }> = []
    const baselines = {
      accept: () => ({ ok: false, reason: 'unknown_upstream' }) as const,
      list: (input: { upstream?: string }) => {
        calls.push(input)
        return options?.outcome ?? DOORS
      },
    }
    const auditStore = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const approvalQueue = new ApprovalQueue({ cleanupIntervalMs: 0 })
    const approvalRouter = new ApprovalRouter({
      defaultTimeoutMs: 300_000,
      defaultOnTimeout: 'deny',
      channels: new Map([['dashboard', new QueueChannel()]]),
      queue: approvalQueue,
    })
    const app = createDashboardApp(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter: new RateLimiter({ cleanupIntervalMs: 0 }),
        spendLimiter: new SpendLimiter({ cleanupIntervalMs: 0 }),
        evidenceStore: new EvidenceStore({ cleanupIntervalMs: 0 }),
        eventBus: new DashboardEventBus(),
        ...(options?.withoutBaselines ? {} : { baselines }),
      },
      { apiSecret: options?.apiSecret },
    )
    const request = (query = '', headers?: Record<string, string>) =>
      app.request(`/api/baselines${query}`, { method: 'GET', headers: headers ?? {} })
    return { app, request, calls }
  }

  const BEARER = { authorization: 'Bearer top-secret' }

  it('answers 503 when the dependency is absent', async () => {
    const { request } = listSetup({ apiSecret: 'top-secret', withoutBaselines: true })
    const res = await request('', BEARER)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'baselines are not available in this process' })
  })

  it('serves in open mode: a read, like the policy status route', async () => {
    const { request, calls } = listSetup()
    const res = await request()
    expect(res.status).toBe(200)
    expect(calls).toEqual([{}])
  })

  it('answers 401 without the bearer under a secret', async () => {
    const { request } = listSetup({ apiSecret: 'top-secret' })
    expect((await request()).status).toBe(401)
  })

  it('serves a cookie-session GET with no CSRF header, unlike the accept route', async () => {
    const { app, request } = listSetup({ apiSecret: 'top-secret' })
    const login = await app.request('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'top-secret' }),
    })
    const cookie = login.headers.get('set-cookie') ?? ''
    expect(cookie).toBeTruthy()
    expect((await request('', { cookie })).status).toBe(200)
    const accept = await app.request('/api/baselines/accept', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'alpha' }),
    })
    expect(accept.status).toBe(403)
  })

  it('answers 400 on an empty upstream', async () => {
    const { request, calls } = listSetup({ apiSecret: 'top-secret' })
    const res = await request('?upstream=', BEARER)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('Validation error')
    expect(calls).toEqual([])
  })

  it('passes the upstream through and answers 404 unknown_upstream with the accept suggestion', async () => {
    const { request, calls } = listSetup({
      apiSecret: 'top-secret',
      outcome: { ok: false, reason: 'unknown_upstream' },
    })
    const res = await request('?upstream=nope', BEARER)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({
      error: 'unknown_upstream',
      suggestion:
        'no upstream matches: pass --upstream <name> on a named-upstreams config, drop it on a single-upstream config',
    })
    expect(calls).toEqual([{ upstream: 'nope' }])
  })

  it('answers the doors with persist_baselines and each door named', async () => {
    const { request } = listSetup({ apiSecret: 'top-secret' })
    const res = await request('?upstream=mail', BEARER)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ persist_baselines: true, doors: DOORS.doors })
  })

  it('reports persist_baselines false with an empty door under memory-only baselines', async () => {
    const { request } = listSetup({
      outcome: {
        ok: true,
        persist_baselines: false,
        doors: [{ upstream: null, primed: false, baselines: [] }],
      },
    })
    expect(await (await request()).json()).toEqual({
      persist_baselines: false,
      doors: [{ upstream: null, primed: false, baselines: [] }],
    })
  })
})
