import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { verifyBearer } from '../auth/bearer.js'
import { cors } from 'hono/cors'
import { serveStatic } from '@hono/node-server/serve-static'
import type { HttpBindings } from '@hono/node-server'
import { streamSSE } from 'hono/streaming'
import { MAX_TIMER_MS } from '../config/schema.js'
import { VERSION } from '../version.js'
import type { AuditStore } from '../audit/store.js'
import { createBodyGate, plainRefusal } from '../transport/body-gate.js'
import { EXPORT_MAX_RECORDS, LIST_MAX_PAGE_SIZE } from '../audit/store.js'
import { csvChunks, jsonChunks, textStream } from './export-stream.js'
import type { ApprovalRouter } from '../approval/router.js'
import type { ApprovalQueue } from '../approval/queue.js'
import { createApprovalApp } from '../approval/api.js'
import type { RateLimiter } from '../policy/rate-limiter.js'
import type { SpendLimiter } from '../policy/spend-limiter.js'
import type { EvidenceStore } from '../evidence/store.js'
import { clampInt } from '../util/clamp.js'
import { formatZodErrors } from '../util/format-zod-errors.js'
import type { DashboardEventBus } from './event-bus.js'
import { DashboardSessionStore } from './session.js'
import type { AdapterLivenessEntry } from '../sideband/governance-service.js'
import type { BudgetState } from '../budget/engine.js'
import type { BudgetEventsPage } from '../budget/ledger.js'
import { budgetEventsToCsv } from '../budget/csv.js'
import { DEFAULT_STATUS_WINDOW, parseStatusWindow } from '../policy/status.js'
import type { PolicyStatusReport } from '../policy/status.js'
import { markerNote, removeMarker, writeMarker } from '../kill-switch/marker.js'
import type { KillSwitch } from '../kill-switch/state.js'
import type { AcceptBaselineOutcome, BaselineListEntry } from '../policy/governed-forwarder.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Dependencies for the dashboard API. */
export interface DashboardAppDeps {
  readonly auditStore: AuditStore
  readonly approvalRouter: ApprovalRouter
  readonly approvalQueue: ApprovalQueue
  readonly rateLimiter: RateLimiter
  readonly spendLimiter: SpendLimiter
  readonly evidenceStore: EvidenceStore
  readonly eventBus: DashboardEventBus
  /**
   * Adapter liveness source for `GET /api/adapters` (issue #126) — a narrow
   * view of the SDK sideband's GovernanceService. Absent when the SDK
   * sideband is disabled; the endpoint then serves an empty list.
   */
  readonly adapterLiveness?: { listAdapters(): AdapterLivenessEntry[] }
  /**
   * Budget read surface for `GET /api/budgets`,
   * `GET /api/budgets/:name/events`, and
   * `GET /api/budgets/:name/events/export` (issues #14, #155) — narrow
   * views of the BudgetEngine (live pot states) and BudgetLedger (spend
   * history). Optional on the adapterLiveness pattern: absent (direct
   * embedders), the listings serve empty lists and the export serves an
   * empty artifact, all with 200.
   */
  readonly budgets?: {
    listStates(): BudgetState[]
    listEvents(name: string, page: { limit: number; offset: number }): BudgetEventsPage
    listEventsForExport(name: string, limit: number): BudgetEventsPage
  }
  /**
   * The authority report for `GET /api/policy/status` (issue #396), assembled
   * by `helio start` over its primed surface, the loaded policy and the audit
   * store at request time. Absent (direct embedders, tests without it), the
   * endpoint answers 503 and says so rather than serving an empty report:
   * the surface lives only in the running proxy.
   */
  readonly policyStatus?: { report(window: string): PolicyStatusReport }
  /**
   * The kill switch (issue #402) for `POST` and `DELETE /api/kill-switch`:
   * the process's state object and the marker path beside its config.
   * Absent (direct embedders, tests without it), both verbs answer 503.
   */
  readonly killSwitch?: { readonly state: KillSwitch; readonly markerPath: string }
  /**
   * Tool baseline acceptance (issue #60) for `POST /api/baselines/accept`:
   * `helio start` resolves the door by upstream name and calls its
   * forwarder's `acceptBaseline`. Absent (direct embedders, tests without
   * it), the route answers 503.
   */
  readonly baselines?: {
    accept(input: {
      readonly tool: string
      readonly upstream?: string
      readonly actor: string
    }): BaselineAcceptOutcome
    /**
     * `GET /api/baselines` (issue #60, `helio baseline list`): every door,
     * or the one named; `helio start` answers from each door's forwarder.
     */
    list(input: { readonly upstream?: string }): BaselineListOutcome
  }
}

/**
 * What the `baselines` dependency answers: the door's outcome, or
 * `unknown_upstream` when no door matches the request (a name that is not
 * configured, or any name on a single-upstream config).
 */
export type BaselineAcceptOutcome =
  | AcceptBaselineOutcome
  | { readonly ok: false; readonly reason: 'unknown_upstream' }

/** One door's baselines as `GET /api/baselines` reports them (issue #60). */
export interface BaselineListDoor {
  /** The configured upstream name; null on a single-upstream config. */
  readonly upstream: string | null
  /** A live list has applied on this door. */
  readonly primed: boolean
  readonly baselines: readonly BaselineListEntry[]
}

/**
 * What the `baselines.list` dependency answers: every door asked for, with
 * the process-wide `policies.persist_baselines` value, or `unknown_upstream`
 * when no door matches the name.
 */
export type BaselineListOutcome =
  | {
      readonly ok: true
      readonly persist_baselines: boolean
      readonly doors: readonly BaselineListDoor[]
    }
  | { readonly ok: false; readonly reason: 'unknown_upstream' }

/** Options for the dashboard API. */
export interface DashboardAppOptions {
  /** Bearer token for authenticating POST (mutating) endpoints. */
  readonly apiSecret?: string
  /** Absolute path to the dashboard's built static assets directory. */
  readonly staticDir?: string
  /** SSE heartbeat interval in milliseconds. Defaults to 30 000 (30s). */
  readonly sseHeartbeatMs?: number
  /**
   * @internal Test seam for the concurrent-connection cap (issue #285), so
   * tests need not mint 256 real streams. Not wired to config — the cap is
   * a hardcoded invariant (see MAX_SSE_CONNECTIONS).
   */
  readonly maxSseConnections?: number
  /**
   * @internal Test seam for the stale-connection sweep cadence (issue
   * #327), so sweeper tests need not wait out the production floor. `0`
   * DISABLES the sweeper entirely (the repo-wide sweep-interval
   * convention). Not wired to config — the 10 s floor stays the
   * production default.
   */
  readonly sweepIntervalMs?: number
}

/** Lifecycle handle for dashboard app startup and shutdown. */
export interface DashboardAppLifecycle {
  readonly app: Hono
  close: () => void
}

interface DashboardAuthState {
  mode: 'bearer' | 'session'
  csrfToken?: string
}

/** The optional body of `POST /api/kill-switch` (issue #402). */
const killSwitchBodySchema = z.object({
  actor: z.string().min(1).max(200).optional(),
})

/** The body of `POST /api/baselines/accept` (issue #60). */
const baselineAcceptBodySchema = z
  .object({
    tool: z.string().min(1),
    upstream: z.string().min(1).optional(),
    actor: z.string().min(1).max(200).optional(),
  })
  .strict()

/** The HTTP status and the one-sentence suggestion of each refusal. */
const BASELINE_ACCEPT_REFUSALS: Record<
  Exclude<BaselineAcceptOutcome, { ok: true }>['reason'],
  { readonly status: 404 | 409; readonly suggestion: string }
> = {
  unknown_upstream: {
    status: 404,
    suggestion:
      'no upstream matches: pass --upstream <name> on a named-upstreams config, drop it on a single-upstream config',
  },
  unknown_tool: {
    status: 404,
    suggestion: 'the tool is not in the current tools/list of that upstream',
  },
  door_not_primed: {
    status: 409,
    suggestion: 'the upstream has not primed yet; retry once "Annotation cache primed" has printed',
  },
  not_drifted: { status: 409, suggestion: 'the tool is not drifted; nothing to accept' },
  ambiguous_definition: {
    status: 409,
    suggestion:
      'the upstream lists the tool more than once; Helio cannot accept an ambiguous definition, fix the upstream',
  },
  baseline_limit: {
    status: 409,
    suggestion:
      'the current definition does not fit the 4 MiB of definitions Helio baselines per upstream; shorten it on the upstream',
  },
}

const optionalQueryString = z.preprocess(
  (value) => (typeof value === 'string' && value.length > 0 ? value : undefined),
  z.string().optional(),
)

const optionalQueryInt = z.preprocess((value) => {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}, z.number().int().optional())

const queryBoolean = z.preprocess(
  (value) => (value === 'true' ? true : value === 'false' ? false : undefined),
  z.boolean().optional(),
)

const clampedQueryInt = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (value) => clampInt(typeof value === 'string' ? value : undefined, fallback, min, max),
    z.number().int(),
  )

const feedQuerySchema = z.object({
  limit: clampedQueryInt(50, 1, 200),
  offset: clampedQueryInt(0, 0, Number.MAX_SAFE_INTEGER),
  // The feed's server-side filters (issues #292, #316): attribution and
  // session identity source must narrow the fetch window itself, because
  // slicing an unfiltered newest-N window client-side would miss rare
  // matches on a busy stream.
  upstream: optionalQueryString,
  session_source: optionalQueryString,
})

const auditExportQuerySchema = z.object({
  format: z.preprocess((value) => (value === 'csv' ? 'csv' : 'json'), z.enum(['json', 'csv'])),
  limit: clampedQueryInt(EXPORT_MAX_RECORDS, 1, EXPORT_MAX_RECORDS),
  tool: optionalQueryString,
  decision: optionalQueryString,
  reason: optionalQueryString,
  blocked: queryBoolean,
  dry_run: queryBoolean,
  session: optionalQueryString,
  agent: optionalQueryString,
  from: optionalQueryString,
  to: optionalQueryString,
  upstream_status_min: optionalQueryInt,
  upstream_status_max: optionalQueryInt,
  origin: optionalQueryString,
  record_kind: optionalQueryString,
  channel_id: optionalQueryString,
  sender_id: optionalQueryString,
  upstream: optionalQueryString,
  session_source: optionalQueryString,
})

const auditQuerySchema = z.object({
  limit: clampedQueryInt(50, 1, LIST_MAX_PAGE_SIZE),
  offset: clampedQueryInt(0, 0, Number.MAX_SAFE_INTEGER),
  tool: optionalQueryString,
  decision: optionalQueryString,
  reason: optionalQueryString,
  blocked: queryBoolean,
  session: optionalQueryString,
  agent: optionalQueryString,
  from: optionalQueryString,
  to: optionalQueryString,
  destructive: queryBoolean,
  dry_run: queryBoolean,
  upstream_status_min: optionalQueryInt,
  upstream_status_max: optionalQueryInt,
  origin: optionalQueryString,
  record_kind: optionalQueryString,
  channel_id: optionalQueryString,
  sender_id: optionalQueryString,
  upstream: optionalQueryString,
  session_source: optionalQueryString,
})

const budgetEventsQuerySchema = z.object({
  limit: clampedQueryInt(50, 1, LIST_MAX_PAGE_SIZE),
  offset: clampedQueryInt(0, 0, Number.MAX_SAFE_INTEGER),
})

const budgetEventsExportQuerySchema = z.object({
  format: z.preprocess((value) => (value === 'csv' ? 'csv' : 'json'), z.enum(['json', 'csv'])),
  limit: clampedQueryInt(EXPORT_MAX_RECORDS, 1, EXPORT_MAX_RECORDS),
})

const analyticsQuerySchema = z.object({
  from: optionalQueryString,
  to: optionalQueryString,
  upstream: optionalQueryString,
})

/** The window is validated by `parseStatusWindow` so an empty value is refused, not defaulted. */
const policyStatusQuerySchema = z.object({
  window: z.string().optional(),
})

/** An empty `upstream` is refused, not read as "every door". */
const baselineListQuerySchema = z.object({
  upstream: z.string().trim().min(1).optional(),
})

const authSessionBodySchema = z.object({
  secret: z.string(),
})

const SESSION_COOKIE = 'helio_session'
const SESSION_TTL_MS = 8 * 60 * 60 * 1_000
/** The largest body any dashboard route takes is a secret, a name or a reason. */
const DASHBOARD_MAX_BODY_BYTES = 64 * 1_024

function parseCookieValue(cookieHeader: string | undefined, key: string): string | undefined {
  if (!cookieHeader) return undefined
  const pairs = cookieHeader.split(';')
  for (const pair of pairs) {
    const [rawName, ...rest] = pair.trim().split('=')
    if (rawName !== key) continue
    try {
      return decodeURIComponent(rest.join('='))
    } catch {
      return undefined
    }
  }
  return undefined
}

function serializeCookie(
  name: string,
  value: string,
  options: { maxAgeMs: number; secure: boolean },
): string {
  const maxAgeSeconds = Math.max(0, Math.floor(options.maxAgeMs / 1_000))
  const expiresAt = new Date(Date.now() + Math.max(0, options.maxAgeMs)).toUTCString()
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${String(maxAgeSeconds)}`,
    `Expires=${expiresAt}`,
  ]
  if (options.secure) attrs.push('Secure')
  return attrs.join('; ')
}

function clearCookie(name: string, options: { secure: boolean }): string {
  const attrs = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ]
  if (options.secure) attrs.push('Secure')
  return attrs.join('; ')
}

function shouldSetSecureCookie(url: string, xForwardedProto: string | undefined): boolean {
  if (xForwardedProto?.toLowerCase() === 'https') return true
  return new URL(url).protocol === 'https:'
}

/**
 * Whether `host` is a private-network IPv4 literal (RFC 1918).
 *
 * Validates a real dotted-quad with in-range octets, NOT a string prefix. A
 * prefix check would admit attacker-controlled DNS names such as
 * `192.168.attacker.com` or `10.evil.io`, which resolve anywhere but are
 * treated as private for CORS. Hostnames (any non-numeric label) fail the
 * dotted-quad match and are rejected.
 */
function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

// ---------------------------------------------------------------------------
// SSE connection cap (issue #285)
// ---------------------------------------------------------------------------

// Hard cap on concurrent GET /api/events streams. Generous relative to
// realistic operator-dashboard tab counts: one browser profile holds at
// most ~6 concurrent streams over HTTP/1.1, so 256 covers 40+ simultaneous
// browser profiles plus scripted consumers. Hardcoded on purpose (no
// config knob), mirroring the transport /sse session cap: a knob that
// raises or disables the cap silently disables a resource bound.
//
// Unlike /sse — which has no heartbeat, so a held-open unproven session
// receives no writes at all, goes idle, and is swept — this endpoint
// heartbeats its connections and refreshes lastWrite on every RESOLVED
// write, so held-open authorized tabs pin the cap BY DESIGN: anyone who
// can pin it already holds the operator credential (or local access in
// explicitly-enabled open mode) on an auth-gated loopback port, and
// keeping live operator views alive is the heartbeat's entire purpose.
// The operator remedy is closing tabs or a restart.
const MAX_SSE_CONNECTIONS = 256

// Cap-refusal log window: time-based, one summary line per window, so log
// volume does not scale with a refused client's retry rate (mirroring the
// transport /sse cap's throttle).
const REFUSAL_LOG_WINDOW_MS = 10_000

// ---------------------------------------------------------------------------
// Dashboard API factory
// ---------------------------------------------------------------------------

/**
 * Create a Hono app for the dashboard REST + SSE API.
 *
 * Served on a separate port (default 3100) via `startSidebandServer()`.
 * Provides read access to audit, approval, limit, and evidence data,
 * plus write access to approval actions (approve/deny/break-glass).
 */
export function createDashboardAppWithLifecycle(
  deps: DashboardAppDeps,
  options?: DashboardAppOptions,
): DashboardAppLifecycle {
  const {
    auditStore,
    approvalRouter,
    approvalQueue,
    rateLimiter,
    spendLimiter,
    evidenceStore,
    eventBus,
    adapterLiveness,
    budgets,
    policyStatus,
    killSwitch,
    baselines,
  } = deps
  const apiSecret = options?.apiSecret
  const sessionStore = apiSecret
    ? new DashboardSessionStore({
        signingKey: randomBytes(32).toString('hex'),
        ttlMs: SESSION_TTL_MS,
      })
    : undefined

  const app = new Hono<{ Variables: { auth?: DashboardAuthState } }>()

  // Unhandled Error exceptions are normalized to JSON 500 with an `error`
  // field (without this they fall through to Hono's default text/plain 500);
  // the error details are logged server-side only and never reach the client.
  // HTTPExceptions keep their intended response.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse()
    // eslint-disable-next-line no-console -- Intentional operational error log
    console.error('[helio] Unhandled dashboard API error:', err)
    return c.json({ error: 'Internal server error' }, 500)
  })

  // CORS — needed during development when React dev server (e.g. port 5173)
  // calls the dashboard API (port 3100). In production/Docker the SPA is served
  // same-origin so CORS isn't triggered. Admits localhost plus validated
  // private-network IPv4 literals (Docker bridge, LAN); every other origin,
  // including hostnames, gets no CORS headers.
  app.use(
    '*',
    cors({
      origin: (origin) => {
        if (!origin) return origin
        try {
          const url = new URL(origin)
          const h = url.hostname
          if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0') return origin
          if (isPrivateIpv4(h)) return origin
        } catch {
          // Invalid origin URL — reject
        }
        return null
      },
    }),
  )

  // Ahead of auth: login reads a body before any credential is checked, and a
  // web page the operator visits can post to it. In open mode the same is true
  // of the approval routes.
  app.use(
    '*',
    createBodyGate({
      maxBytes: DASHBOARD_MAX_BODY_BYTES,
      label: 'the dashboard',
      refusalBody: plainRefusal,
    }),
  )

  // API auth middleware — when apiSecret is configured, every /api/* route
  // except health and auth session endpoints requires either:
  // - Authorization: Bearer <apiSecret>, or
  // - a valid dashboard session cookie.
  if (apiSecret) {
    app.use('/api/*', async (c, next) => {
      if (
        c.req.path === '/api/health' ||
        c.req.path === '/api/auth/session' ||
        c.req.path === '/api/auth/logout'
      ) {
        return next()
      }

      const headerAuth = c.req.header('authorization')
      if (verifyBearer(headerAuth, apiSecret)) {
        c.set('auth', { mode: 'bearer' })
        return next()
      }

      const sessionToken = parseCookieValue(c.req.header('cookie'), SESSION_COOKIE)
      const session = sessionToken ? sessionStore?.validate(sessionToken) : undefined
      if (!session) {
        return c.json({ error: 'Unauthorized' }, 401)
      }

      c.set('auth', { mode: 'session', csrfToken: session.csrfToken })
      return next()
    })

    // CSRF guard for mutating requests that authenticate via cookie session.
    app.use('/api/*', async (c, next) => {
      if (
        c.req.path === '/api/health' ||
        c.req.path === '/api/auth/session' ||
        c.req.path === '/api/auth/logout'
      ) {
        return next()
      }
      if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
        return next()
      }

      const auth = c.get('auth')
      if (auth?.mode !== 'session') return next()
      const csrfHeader = c.req.header('x-helio-csrf')
      if (!csrfHeader || csrfHeader !== auth.csrfToken) {
        return c.json({ error: 'Invalid CSRF token' }, 403)
      }
      return next()
    })
  }

  // -------------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------------

  app.get('/api/health', (c) => {
    return c.json({ status: 'ok', version: VERSION, uptime: process.uptime() })
  })

  // -------------------------------------------------------------------------
  // Auth session
  // -------------------------------------------------------------------------

  app.get('/api/auth/session', (c) => {
    if (!apiSecret) {
      return c.json({ auth_required: false, authenticated: true })
    }

    const bearerAuth = c.req.header('authorization')
    if (verifyBearer(bearerAuth, apiSecret)) {
      return c.json({ auth_required: true, authenticated: true })
    }

    const token = parseCookieValue(c.req.header('cookie'), SESSION_COOKIE)
    const session = token ? sessionStore?.validate(token) : undefined
    if (!session) {
      return c.json({ auth_required: true, authenticated: false })
    }

    return c.json({
      auth_required: true,
      authenticated: true,
      expires_at: new Date(session.expiresAtMs).toISOString(),
      csrf_token: session.csrfToken,
    })
  })

  app.post('/api/auth/session', async (c) => {
    if (!apiSecret) {
      return c.json({ auth_required: false, authenticated: true })
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400)
    }

    const bodyResult = authSessionBodySchema.safeParse(rawBody)
    if (!bodyResult.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(bodyResult.error) }, 400)
    }
    const body = bodyResult.data
    if (!verifyBearer(`Bearer ${body.secret}`, apiSecret)) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const session = sessionStore?.create()
    if (!session) return c.json({ error: 'Unauthorized' }, 401)

    const secure = shouldSetSecureCookie(c.req.url, c.req.header('x-forwarded-proto'))
    c.header(
      'set-cookie',
      serializeCookie(SESSION_COOKIE, session.token, { maxAgeMs: SESSION_TTL_MS, secure }),
    )
    return c.json({
      auth_required: true,
      authenticated: true,
      expires_at: new Date(session.expiresAtMs).toISOString(),
      csrf_token: session.csrfToken,
    })
  })

  app.post('/api/auth/logout', (c) => {
    const token = parseCookieValue(c.req.header('cookie'), SESSION_COOKIE)
    if (token) sessionStore?.revoke(token)
    const secure = shouldSetSecureCookie(c.req.url, c.req.header('x-forwarded-proto'))
    c.header('set-cookie', clearCookie(SESSION_COOKIE, { secure }))
    return c.json({ ok: true })
  })

  // -------------------------------------------------------------------------
  // Feed — recent actions (newest first, simple pagination)
  // -------------------------------------------------------------------------

  app.get('/api/feed', (c) => {
    const query = feedQuerySchema.parse(c.req.query())
    const limit = query.limit
    const offset = query.offset

    const result = auditStore.list(
      { upstream: query.upstream, session_source: query.session_source },
      { limit, offset, order: 'desc' },
    )
    return c.json({
      data: result.records,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    })
  })

  // -------------------------------------------------------------------------
  // Audit — searchable log with filters + pagination
  // -------------------------------------------------------------------------

  // Export MUST be registered before /:id to avoid matching "export" as an id
  app.get('/api/audit/export', (c) => {
    const query = auditExportQuerySchema.parse(c.req.query())
    const format = query.format
    const limit = query.limit

    const filters = {
      tool_name: query.tool,
      policy_decision: query.decision,
      block_reason: query.reason,
      blocked: query.blocked,
      dry_run: query.dry_run,
      session_id: query.session,
      agent_id: query.agent,
      from: query.from,
      to: query.to,
      upstream_status_min: query.upstream_status_min,
      upstream_status_max: query.upstream_status_max,
      origin: query.origin,
      record_kind: query.record_kind,
      channel_id: query.channel_id,
      sender_id: query.sender_id,
      upstream: query.upstream,
      session_source: query.session_source,
    }

    const records = auditStore.iterateForExport(filters, limit)
    return format === 'csv'
      ? new Response(textStream(csvChunks(records)), {
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="helio-audit-export.csv"',
          },
        })
      : new Response(textStream(jsonChunks(records)), {
          headers: {
            'content-type': 'application/json',
            'content-disposition': 'attachment; filename="helio-audit-export.json"',
          },
        })
  })

  app.get('/api/audit/:id', (c) => {
    const record = auditStore.getBounded(c.req.param('id'))
    if (!record) {
      return c.json({ error: 'Record not found' }, 404)
    }
    return c.json({ data: record })
  })

  app.get('/api/audit', (c) => {
    const query = auditQuerySchema.parse(c.req.query())
    const limit = query.limit
    const offset = query.offset

    const filters = {
      tool_name: query.tool,
      policy_decision: query.decision,
      block_reason: query.reason,
      blocked: query.blocked,
      session_id: query.session,
      agent_id: query.agent,
      from: query.from,
      to: query.to,
      flagged_destructive: query.destructive,
      dry_run: query.dry_run,
      upstream_status_min: query.upstream_status_min,
      upstream_status_max: query.upstream_status_max,
      origin: query.origin,
      record_kind: query.record_kind,
      channel_id: query.channel_id,
      sender_id: query.sender_id,
      upstream: query.upstream,
      session_source: query.session_source,
    }

    const result = auditStore.list(filters, { limit, offset, order: 'desc' })
    return c.json({
      data: result.records,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    })
  })

  // -------------------------------------------------------------------------
  // Approvals — mount the canonical approval REST API under /api/approvals.
  //
  // The approval REST API is served exclusively by this sideband. The
  // factory is intentionally created with `apiSecret: undefined` so it does
  // NOT register its own auth middleware — the dashboard's own /api/* auth
  // middleware above already covers /api/approvals/* with the same secret.
  // Double-registering the check would be redundant at best and create
  // suppression drift at worst if the two middlewares ever diverged.
  // -------------------------------------------------------------------------

  const approvalApp = createApprovalApp(approvalRouter, approvalQueue, {
    apiSecret: undefined,
  })
  app.route('/api/approvals', approvalApp)

  // -------------------------------------------------------------------------
  // Limits — combined rate + spend limit status
  // -------------------------------------------------------------------------

  app.get('/api/limits', (c) => {
    return c.json({
      rate_limits: rateLimiter.listKeyStates(),
      spend_limits: spendLimiter.listKeyStates(),
    })
  })

  // Adapter liveness (issue #126) — same raw envelope as /api/limits. Empty
  // (not 404/503) without the SDK sideband, so dashboards need no probe.
  app.get('/api/adapters', (c) => {
    return c.json({ adapters: adapterLiveness?.listAdapters() ?? [] })
  })

  // -------------------------------------------------------------------------
  // Budgets (issue #14) — named cross-tool spend pots
  // -------------------------------------------------------------------------

  // Raw envelope like /api/limits, but configured budgets appear even with
  // zero live buckets — the dashboard shows every pot at full headroom.
  app.get('/api/budgets', (c) => {
    return c.json({ budgets: budgets?.listStates() ?? [] })
  })

  // One budget's spend history (ledger rows), newest first. An unknown name
  // lists nothing with 200: names are config, not secrets, and 404 semantics
  // would race hot-reloads.
  app.get('/api/budgets/:name/events', (c) => {
    const query = budgetEventsQuerySchema.parse(c.req.query())
    const page = budgets?.listEvents(c.req.param('name'), {
      limit: query.limit,
      offset: query.offset,
    }) ?? { events: [], total: 0 }
    return c.json({
      data: page.events,
      total: page.total,
      limit: query.limit,
      offset: query.offset,
    })
  })

  // Bulk ledger export (issue #155) — the audit export's contract
  // (attachment download, bare body, EXPORT_MAX_RECORDS cap) with the
  // listing's own semantics: newest first, history across config resets,
  // unknown names and an absent dep export empty. Newest-first is the
  // deliberate opposite of the audit export: with no time filters, a capped
  // export must keep the most recent spend reachable. The filename embeds
  // the budget name stripped to the config-name charset so the arbitrary
  // route param can never reach the header raw.
  app.get('/api/budgets/:name/events/export', (c) => {
    const query = budgetEventsExportQuerySchema.parse(c.req.query())
    const name = c.req.param('name')
    const page = budgets?.listEventsForExport(name, query.limit) ?? { events: [], total: 0 }

    const safeName = name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
    const filename = safeName ? `helio-budget-${safeName}-events` : 'helio-budget-events'

    if (query.format === 'csv') {
      return new Response(budgetEventsToCsv(page.events), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}.csv"`,
        },
      })
    }

    return new Response(JSON.stringify(page.events, null, 2), {
      headers: {
        'content-type': 'application/json',
        'content-disposition': `attachment; filename="${filename}.json"`,
      },
    })
  })

  // -------------------------------------------------------------------------
  // Analytics — aggregated stats for dashboard charts
  // -------------------------------------------------------------------------

  app.get('/api/analytics', (c) => {
    const query = analyticsQuerySchema.parse(c.req.query())
    const now = new Date()
    const defaultFrom = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
    const from = query.from ?? defaultFrom
    const to = query.to ?? now.toISOString()

    const stats = auditStore.aggregate(from, to, { upstream: query.upstream })
    return c.json(stats)
  })

  // -------------------------------------------------------------------------
  // Policy status: the authority surface, coverage and persisted window
  // (issue #396). Raw-shape, auth required like analytics.
  // -------------------------------------------------------------------------

  app.get('/api/policy/status', (c) => {
    if (!policyStatus) {
      return c.json({ error: 'policy status is not available in this process' }, 503)
    }
    const query = policyStatusQuerySchema.parse(c.req.query())
    const window = query.window ?? DEFAULT_STATUS_WINDOW
    const parsed = parseStatusWindow(window)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    return c.json(policyStatus.report(window))
  })

  // -------------------------------------------------------------------------
  // Kill switch (issue #402): POST kills, DELETE resumes. Both sit under the
  // /api/* bearer-or-cookie and CSRF middleware above. Open mode refuses both
  // before any write or unlink, naming the marker's basename: the operator
  // is on the box, and the path is not for a body that may be pasted around.
  // -------------------------------------------------------------------------

  const killSwitchUnavailable = { error: 'kill switch is not available in this process' }
  const killSwitchRequiresSecret = (markerPath: string) => ({
    error: 'kill_switch_requires_secret',
    marker: basename(markerPath),
    suggestion:
      'run helio kill -c <config> or helio resume -c <config>, or create and delete the marker file by hand',
  })

  app.post('/api/kill-switch', async (c) => {
    if (!killSwitch) return c.json(killSwitchUnavailable, 503)
    if (!apiSecret) return c.json(killSwitchRequiresSecret(killSwitch.markerPath), 403)

    // The body is optional: `{ actor }` names who pulled the switch; the
    // credential's mode stands in when the body gives none.
    let actorFromBody: string | undefined
    const raw = await c.req.text()
    if (raw.length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400)
      }
      const result = killSwitchBodySchema.safeParse(parsed)
      if (!result.success) {
        return c.json({ error: 'Validation error', details: formatZodErrors(result.error) }, 400)
      }
      actorFromBody = result.data.actor
    }
    const actor = actorFromBody ?? c.get('auth')?.mode ?? 'api'

    const { state, markerPath } = killSwitch
    if (state.killed) {
      const snapshot = state.snapshot()
      return c.json(
        { killed: true, changed: false, durable: snapshot.durable, since: snapshot.since },
        200,
      )
    }
    // The write itself is the test of whether this process can write the
    // config directory. Written first: a kill that wrote the file is a FILE
    // hold like any other, so helio resume, a hand deletion and DELETE lift
    // it identically; only a failed write takes the memory hold.
    const written = writeMarker(markerPath, markerNote(actor, new Date()))
    if (written.ok) {
      state.setFileHold(true, { surface: 'api', actor, atBoot: false })
      return c.json(
        { killed: true, changed: true, durable: true, since: state.snapshot().since },
        200,
      )
    }
    state.setMemoryHold(true, 'api', { actor, atBoot: false })
    return c.json(
      {
        killed: true,
        changed: true,
        durable: false,
        since: state.snapshot().since,
        note:
          `this process cannot write the marker beside the config (${written.code}), so this ` +
          'halt is memory-only and ends with the process; run helio kill -c <config> where the ' +
          'config directory is writable',
      },
      200,
    )
  })

  app.delete('/api/kill-switch', (c) => {
    if (!killSwitch) return c.json(killSwitchUnavailable, 503)
    if (!apiSecret) return c.json(killSwitchRequiresSecret(killSwitch.markerPath), 403)

    const { state, markerPath } = killSwitch
    if (!state.killed) return c.json({ killed: false, changed: false }, 200)
    // The file is the state: the holds clear only once the marker is gone.
    // A failed unlink changes nothing, or the next poll would halt again.
    const removed = removeMarker(markerPath)
    if (!removed.ok) {
      return c.json(
        {
          error: 'marker_unlink_failed',
          killed: true,
          code: removed.code,
          suggestion:
            'run helio resume -c <config> where the config directory is writable, or delete the marker by hand',
        },
        409,
      )
    }
    const actor = c.get('auth')?.mode ?? 'api'
    state.setFileHold(false, { surface: 'api', actor, atBoot: false })
    state.setMemoryHold(false, 'api', { actor, atBoot: false })
    return c.json({ killed: false, changed: true }, 200)
  })

  // -------------------------------------------------------------------------
  // Tool baselines (issue #60)
  // -------------------------------------------------------------------------

  // A read: it serves in open mode like the policy status route, and under
  // a secret the `/api/*` middleware admits a bearer or a cookie session
  // (GET is exempt from the CSRF guard). The query form, not a path
  // parameter, so a per-upstream status surface can embed a door object.
  app.get('/api/baselines', (c) => {
    if (!baselines) return c.json({ error: 'baselines are not available in this process' }, 503)
    const query = baselineListQuerySchema.safeParse(c.req.query())
    if (!query.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(query.error) }, 400)
    }
    const outcome = baselines.list(
      query.data.upstream === undefined ? {} : { upstream: query.data.upstream },
    )
    if (!outcome.ok) {
      const refusal = BASELINE_ACCEPT_REFUSALS[outcome.reason]
      return c.json({ error: outcome.reason, suggestion: refusal.suggestion }, refusal.status)
    }
    return c.json({ persist_baselines: outcome.persist_baselines, doors: outcome.doors }, 200)
  })

  app.post('/api/baselines/accept', async (c) => {
    if (!baselines) return c.json({ error: 'baselines are not available in this process' }, 503)
    // Open mode is refused before anything else, as for the kill switch: an
    // acceptance replaces the control every later call is judged against.
    if (!apiSecret) {
      return c.json(
        {
          error: 'baseline_accept_requires_secret',
          suggestion:
            'set dashboard.api_secret and restart, then run helio baseline accept <tool> -c <config>',
        },
        403,
      )
    }
    let parsed: unknown
    try {
      parsed = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400)
    }
    const body = baselineAcceptBodySchema.safeParse(parsed)
    if (!body.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(body.error) }, 400)
    }
    const actor = body.data.actor ?? c.get('auth')?.mode ?? 'api'
    const outcome = baselines.accept({
      tool: body.data.tool,
      ...(body.data.upstream === undefined ? {} : { upstream: body.data.upstream }),
      actor,
    })
    if (!outcome.ok) {
      const refusal = BASELINE_ACCEPT_REFUSALS[outcome.reason]
      return c.json({ error: outcome.reason, suggestion: refusal.suggestion }, refusal.status)
    }
    return c.json(
      {
        accepted: true,
        tool: outcome.tool,
        upstream: outcome.upstream,
        previous_fingerprint: outcome.previous_fingerprint,
        fingerprint: outcome.fingerprint,
        persisted: outcome.persisted,
        audit_record_id: outcome.audit_record_id,
      },
      200,
    )
  })

  // -------------------------------------------------------------------------
  // Evidence — session evidence state
  // -------------------------------------------------------------------------

  app.get('/api/evidence/:session_id', (c) => {
    const sessionId = c.req.param('session_id')
    const session = evidenceStore.getSessionState(sessionId)
    return c.json({ data: session })
  })

  // -------------------------------------------------------------------------
  // Events — SSE stream for real-time updates
  //
  // Connections are tracked in a map for stale-connection sweeping.
  // Ordinary client disconnects reclaim their slot immediately via abort
  // (stream.onAbort below); the sweeper is the backstop for clients that
  // died WITHOUT disconnecting — stopped reading, socket open, no FIN or
  // RST. Writes to such a client PEND once its transport buffers fill;
  // they never reject (hono's StreamingApi.write swallows writer
  // failures), so staleness means "no write has COMPLETED for three
  // heartbeat intervals". The sweeper drops a stale entry from the map
  // AND severs its transport. Between buffer-fill and the sweep, queued
  // chunks accumulate in JS memory on the dead connection — unbounded by
  // size but bounded in time by stale + sweep — and the sever discards
  // them and releases the socket.
  // -------------------------------------------------------------------------

  const activeConnections = new Map<
    string,
    { readonly cleanup: () => void; readonly sever: () => void; lastWrite: number }
  >()
  let closed = false

  const heartbeatMs = Math.max(options?.sseHeartbeatMs ?? 30_000, 1_000)
  const staleThresholdMs = heartbeatMs * 3
  const sweepIntervalMs =
    options?.sweepIntervalMs ?? Math.min(Math.max(heartbeatMs * 2, 10_000), MAX_TIMER_MS)
  const maxSseConnections = options?.maxSseConnections ?? MAX_SSE_CONNECTIONS

  let sweepInterval: NodeJS.Timeout | undefined
  if (sweepIntervalMs > 0) {
    sweepInterval = setInterval(() => {
      const now = Date.now()
      for (const [id, conn] of activeConnections) {
        if (now - conn.lastWrite > staleThresholdMs) {
          conn.cleanup()
          conn.sever()
          activeConnections.delete(id)
        }
      }
    }, sweepIntervalMs)
    sweepInterval.unref()
  }

  const close = () => {
    if (closed) return
    closed = true
    clearInterval(sweepInterval)
    for (const conn of [...activeConnections.values()]) {
      conn.cleanup()
    }
    activeConnections.clear()
  }

  // Time-based cap-refusal throttle (mirroring the transport /sse cap's):
  // the first refusal logs immediately, then at most one summary per
  // window carrying the cumulative count.
  let refusalCount = 0
  let lastRefusalLogAt: number | null = null

  const logRefusal = (): void => {
    refusalCount += 1
    const now = Date.now()
    if (lastRefusalLogAt !== null && now - lastRefusalLogAt < REFUSAL_LOG_WINDOW_MS) return
    lastRefusalLogAt = now
    // eslint-disable-next-line no-console -- operational error logging
    console.error(
      `[helio] /api/events at connection cap (${String(maxSseConnections)}); refusing new streams (${String(refusalCount)} refusals so far).`,
    )
  }

  app.get('/api/events', (c) => {
    // Refuse-new at the cap, never evict: an established stream is a live
    // operator view, and evicting one would silently kill it, while
    // refuse-new fails the newcomer loudly. The refusal is an HTTP-level
    // capacity condition and mints nothing — no connId, no map entry, no
    // stream, no SSE headers.
    if (activeConnections.size >= maxSseConnections) {
      logRefusal()
      return c.json({ error: 'connection capacity reached' }, 503)
    }

    return streamSSE(c, async (stream) => {
      if (closed) return

      const connId = randomUUID()
      let streamClosed = false
      let stopHeartbeat = () => {}
      let unsubscribeFromEvents = () => {}
      let releaseStream!: () => void
      const holdOpen = new Promise<void>((resolve) => {
        releaseStream = resolve
      })

      const cleanup = () => {
        if (streamClosed) return
        streamClosed = true
        unsubscribeFromEvents()
        stopHeartbeat()
        activeConnections.delete(connId)
        releaseStream()
      }

      // Sweep-time sever: abort the SSE stream (discards queued chunks and
      // settles any pended write) and destroy the Node server response
      // beneath it, releasing the socket. c.env is the @hono/node-server
      // adapter binding ({ incoming, outgoing }); in-process fixtures
      // (app.request) have no outgoing and degrade to abort-only, which is
      // a full in-process sever. The cast is a narrow local one on purpose:
      // re-typing the app's env generic would ripple through exported
      // types. ONLY the sweeper calls this — ordinary disconnects are
      // already dying transports, and the shutdown drain must keep ending
      // streams gracefully.
      const sever = () => {
        stream.abort()
        ;(c.env as Partial<HttpBindings> | undefined)?.outgoing?.destroy()
      }

      // Belt for the cap check above: unreachable while hono's streamSSE
      // runs this callback synchronously up to its first await — the
      // initial heartbeat write below, AFTER this set — so no interleaved
      // request can be admitted between the outer check and this
      // registration. It guards a future Hono that defers the callback,
      // where two requests could pass the outer check before either
      // registers. The loser already carries SSE headers (streamSSE sets
      // them before the callback runs), so it cannot become a 503 — close
      // it immediately by returning; do NOT hold the stream open, which
      // would occupy the very resource being refused and invite a reconnect
      // storm. Degrade chain: one immediately-closed empty 200 stream → one
      // EventSource retry → the outer check's terminal 503.
      if (activeConnections.size >= maxSseConnections) return

      activeConnections.set(connId, { cleanup, sever, lastWrite: Date.now() })

      // Registered before the first await: a client that cancels ahead of the
      // initial write aborts the stream while the handler is suspended there,
      // and hono does not replay an abort to a listener added later.
      stream.onAbort(cleanup)

      // Send initial heartbeat. The catch is a belt: unreachable for
      // disconnects while hono's StreamingApi.write swallows writer
      // failures (it resolves regardless). Kept for a future hono that
      // surfaces rejections: cleanup() must run BEFORE streamSSE's
      // finally { stream.close() }, so the map entry cannot outlive the
      // stream.
      try {
        await stream.writeSSE({ data: '', event: 'heartbeat' })
      } catch {
        cleanup()
        return
      }
      // Cleaned up while the write was pending: subscribing now would leak.
      if (!activeConnections.has(connId)) return

      // Subscribe to all dashboard events
      const unsubscribe = eventBus.onAny((eventType, data) => {
        void stream
          .writeSSE({
            event: eventType,
            data: JSON.stringify(data),
            id: randomUUID(),
          })
          .then(() => {
            const conn = activeConnections.get(connId)
            if (conn) conn.lastWrite = Date.now()
          })
          .catch(() => {
            // Belt: unreachable for disconnects while hono's
            // StreamingApi.write swallows writer failures (it resolves
            // regardless); disconnects surface via onAbort, and
            // dead-but-unaborted clients make writes pend for the sweeper.
            // Kept so a future hono that surfaces rejections still cleans
            // up — and so a surfaced rejection on this void chain can never
            // become an unhandled rejection.
            cleanup()
          })
      })
      unsubscribeFromEvents = unsubscribe

      // Periodic heartbeat to keep connection alive
      const heartbeat = setInterval(() => {
        void stream
          .writeSSE({ data: '', event: 'heartbeat' })
          .then(() => {
            const conn = activeConnections.get(connId)
            if (conn) conn.lastWrite = Date.now()
          })
          .catch(() => {
            // Belt: unreachable for disconnects while hono's
            // StreamingApi.write swallows writer failures (it resolves
            // regardless); disconnects surface via onAbort, and
            // dead-but-unaborted clients make writes pend for the sweeper.
            // Kept so a future hono that surfaces rejections still cleans
            // up — and so a surfaced rejection on this void chain can never
            // become an unhandled rejection.
            cleanup()
          })
      }, heartbeatMs)
      stopHeartbeat = () => {
        clearInterval(heartbeat)
      }

      // Hold the stream open indefinitely
      await holdOpen
    })
  })

  // -------------------------------------------------------------------------
  // /api/* 404 guard — any /api/* path that did not match an explicit route
  // above returns a JSON 404. Without this, an unknown /api/* GET would fall
  // through to the SPA catch-all below and be served the dashboard HTML with
  // status 200 — an API client probing the sideband would then try to parse
  // an HTML body as JSON and get a confusing error. The guard sits after
  // every /api/* route (so legitimate endpoints still win) and before the
  // static file mount (so unknowns never reach the SPA fallback).
  // -------------------------------------------------------------------------

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

  // -------------------------------------------------------------------------
  // Static file serving — serves the dashboard React SPA.
  //
  // Mounted AFTER all /api/* routes so API endpoints always take precedence.
  // The SPA fallback serves index.html for all non-API GET requests, so
  // React Router can handle client-side routing.
  // -------------------------------------------------------------------------

  const staticDir = options?.staticDir
  if (staticDir) {
    // Cache index.html at startup for root and SPA fallback responses.
    const indexHtml = readFileSync(join(staticDir, 'index.html'), 'utf-8')

    // Serve index.html explicitly for root and /index.html before serveStatic.
    app.get('/', (c) => c.html(indexHtml))
    app.get('/index.html', (c) => c.html(indexHtml))

    // Serve static assets (JS, CSS, images, etc.)
    app.use('/*', serveStatic({ root: staticDir }))

    // SPA fallback — any non-API GET that didn't match a static file (e.g.
    // React Router routes like /audit/abc123 that have no file on disk)
    app.get('*', (c) => c.html(indexHtml))
  }

  return {
    app: app as unknown as Hono,
    close,
  }
}

/**
 * Create a Hono app for the dashboard REST + SSE API.
 *
 * This wrapper preserves the original API for call sites that do not need
 * an explicit lifecycle close hook.
 */
export function createDashboardApp(deps: DashboardAppDeps, options?: DashboardAppOptions): Hono {
  return createDashboardAppWithLifecycle(deps, options).app
}
