import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  PARSE_ERROR,
  INVALID_REQUEST,
  makeJsonRpcError,
  makeJsonRpcErrorWithoutId,
} from '../mcp/types.js'
import type { McpForwarder, McpRequest } from '../mcp/types.js'
import { parseJsonRpcRequest } from '../mcp/validation.js'
import {
  DEFAULT_SESSION_IDENTITY,
  paramsMeta,
  resolveSession,
  type CompiledSessionIdentity,
} from '../mcp/session-resolver.js'
import { isJsonContentType } from './content-type.js'
import { buildForwardHeaders } from './forward-headers.js'
import {
  BodyBudget,
  createBodyGate,
  DEFAULT_MAX_BODY_BYTES,
  holdBodyUntil,
  jsonRpcRefusal,
} from './body-gate.js'
import { createOriginGuard } from './origin-guard.js'
import { normalizeUpstreamOutcome } from './response-normalizer.js'
import { displayCap } from '../util/display-cap.js'

const encoder = new TextEncoder()

const MCP_SESSION_HEADER = 'mcp-session-id'

// Stale-session sweeper tuning. A session whose lastActivity is older than
// STALE_THRESHOLD_MS is evicted (the map entry dropped and the writer
// closed) so the session map cannot grow unboundedly when clients
// disappear without a clean abort signal. lastActivity is set when the
// session is created and refreshed at every write ATTEMPT in
// writeSessionEvent, before the write settles, not on success. The
// dashboard SSE sweep in dashboard/api.ts lands on the same numbers at its
// 30 s heartbeat default (a 90 s threshold, a 60 s sweep) but derives them
// from that heartbeat, heartbeats its connections, and refreshes lastWrite
// only when a write completes, so this block is not a mirror of that one.
const STALE_THRESHOLD_MS = 90_000
const SWEEP_INTERVAL_MS = 60_000

// Concurrent-session cap (issue #232). The Origin guard cannot gate the
// Origin-less GET, so the session map's bound must be an invariant Helio
// owns rather than a property of client disconnect behavior or front-end
// topology. This is a concurrency invariant, not a memory SLA: it
// guarantees the map never exceeds a fixed entry count. Realistic legacy
// deployments run tens of concurrent streams, not thousands (modern
// clients use the sessionless /mcp transport). Hardcoded on purpose: the
// SSE path is frozen for bug fixes only (#224), and a knob that raises or
// disables the cap silently disables a governance control.
//
// Do NOT add a periodic keepalive/heartbeat write to the downstream /sse
// stream. lastActivity is refreshed only when writeSessionEvent attempts a
// write, and a held-open unproven session receives no writes at all, so it
// goes idle and is swept within STALE_THRESHOLD_MS + SWEEP_INTERVAL_MS; a
// heartbeat would refresh it forever and let held-open connections pin the
// cap indefinitely.
const MAX_CONCURRENT_SESSIONS = 1024

// Cap-refusal log window. Deliberately time-based, unlike the origin
// guard's count-based cadence (#238 tracks the shared policy): that shape
// is safe there only because it fires on Origin-BEARING requests, which
// #213 already 403s, whereas the cap refusal fires on the Origin-less GET
// an attacker actually sends, so a per-count summary would scale log
// volume with flood rate. One line per window does not.
const REFUSAL_LOG_WINDOW_MS = 10_000

interface SseSession {
  writer: WritableStreamDefaultWriter<Uint8Array>
  lastActivity: number
}

/** Options for SSE route request-forwarding behavior. */
export interface SseRouteOptions {
  /** Caller `x-*` headers that may be forwarded upstream. */
  readonly forwardHeadersAllowlist?: readonly string[]
  /** Origins allowed to send an `Origin` header (issue #213). Default: none. */
  readonly allowedOrigins?: readonly string[]
  /** Largest accepted request body, in bytes. Default: 4 MiB. */
  readonly maxBodyBytes?: number
  /** Bytes in flight, shared with the port's other routes. Default: this route's own. */
  readonly bodyBudget?: BodyBudget
  /** Compiled session identity chain (issue #218). Default: the schema default chain. */
  readonly session?: CompiledSessionIdentity
  /**
   * @internal Test seam for the concurrent-session cap (issue #232), so
   * tests need not mint 1024 real streams. Not wired to config — the cap
   * is a hardcoded invariant (see MAX_CONCURRENT_SESSIONS).
   */
  readonly maxConcurrentSessions?: number
  /**
   * The route path label operator log lines name (issue #295). Defaults to
   * `/sse`; a multi-upstream mount passes its own path (e.g. `/sse/<name>`)
   * so the cap-refusal line names the door that refused.
   */
  readonly routeLabel?: string
}

const ssePostQuerySchema = z.object({
  sessionId: z.string().min(1),
})

/** Format an SSE event string. */
function sseEvent(event: string, data: string): string {
  return `event: ${event}\ndata: ${data}\n\n`
}

/**
 * Create a Hono sub-app that handles MCP SSE transport.
 *
 * Older MCP clients connect via GET to establish an SSE stream, then
 * POST JSON-RPC messages. Responses are pushed back through the SSE stream.
 */
export function createSseRoute(forwarder: McpForwarder, options: SseRouteOptions = {}): Hono {
  const sessions = new Map<string, SseSession>()
  const app = new Hono()
  const forwardHeaderAllowlist = options.forwardHeadersAllowlist ?? []
  const sessionIdentity = options.session ?? DEFAULT_SESSION_IDENTITY
  const maxConcurrentSessions = options.maxConcurrentSessions ?? MAX_CONCURRENT_SESSIONS
  const routeLabel = options.routeLabel ?? '/sse'

  // Time-based cap-refusal throttle: the first refusal logs immediately,
  // then at most one summary per window carrying the cumulative count.
  let refusalCount = 0
  let lastRefusalLogAt: number | null = null

  const logRefusal = (): void => {
    refusalCount += 1
    const now = Date.now()
    if (lastRefusalLogAt !== null && now - lastRefusalLogAt < REFUSAL_LOG_WINDOW_MS) return
    lastRefusalLogAt = now
    // eslint-disable-next-line no-console -- operational error logging
    console.error(
      `[helio] ${routeLabel} at session cap (${String(maxConcurrentSessions)}); refusing new streams (${String(refusalCount)} refusals so far).`,
    )
  }

  // Hono runs middleware in registration order — the guard and the gate must
  // stay above the handlers or they never run for matched requests, and the
  // guard comes first so a disallowed Origin is refused whatever it sends.
  app.use('*', createOriginGuard(options.allowedOrigins ?? []))
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  app.use(
    '*',
    createBodyGate({
      maxBytes,
      budget: options.bodyBudget ?? BodyBudget.forMaxBody(maxBytes),
      label: routeLabel,
      refusalBody: jsonRpcRefusal,
    }),
  )

  const writeSessionEvent = (sessionId: string, eventPayload: string): void => {
    const session = sessions.get(sessionId)
    if (!session) return
    session.lastActivity = Date.now()

    void session.writer.write(encoder.encode(eventPayload)).catch(() => {
      sessions.delete(sessionId)
      void session.writer.close().catch(() => {
        // Expected if the writer is already closed.
      })
    })
  }

  const sweepInterval = setInterval(() => {
    const now = Date.now()
    for (const [id, session] of sessions) {
      if (now - session.lastActivity > STALE_THRESHOLD_MS) {
        sessions.delete(id)
        void session.writer.close().catch(() => {
          // Expected if the writer is already closed.
        })
      }
    }
  }, SWEEP_INTERVAL_MS)
  sweepInterval.unref()

  // SSE connection — client establishes the event stream
  app.get('/', (c) => {
    // Refuse-new at the cap, never evict: an established stream is a
    // governed agent's response channel, and evicting one would hand a
    // flooding attacker a lever to drop legitimate live streams. The
    // refusal is an HTTP-level capacity condition (no request was parsed),
    // so the body is plain JSON, not a JSON-RPC envelope, and mints
    // nothing — no id, no stream, no map entry.
    if (sessions.size >= maxConcurrentSessions) {
      logRefusal()
      return c.json({ error: 'session capacity reached' }, 503)
    }

    const sessionId = randomUUID()
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const writer = writable.getWriter()

    sessions.set(sessionId, { writer, lastActivity: Date.now() })

    // Send the endpoint event so the client knows where to POST
    const endpointData = sseEvent('endpoint', `?sessionId=${sessionId}`)
    writeSessionEvent(sessionId, endpointData)

    // Clean up on disconnect
    c.req.raw.signal.addEventListener('abort', () => {
      sessions.delete(sessionId)
      void writer.close().catch(() => {
        // Expected on client disconnect — writer already closed
      })
    })

    return new Response(readable, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    })
  })

  // Message endpoint — client POSTs JSON-RPC requests here
  app.post('/', async (c) => {
    const parsedQuery = ssePostQuerySchema.safeParse(c.req.query())
    if (!parsedQuery.success) {
      return c.json(
        makeJsonRpcErrorWithoutId(INVALID_REQUEST, 'missing sessionId query parameter'),
        400,
      )
    }
    const sessionId = parsedQuery.data.sessionId

    const session = sessions.get(sessionId)
    if (!session) {
      return c.json(makeJsonRpcErrorWithoutId(INVALID_REQUEST, 'unknown session'), 404)
    }

    // Require JSON content type
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json(
        makeJsonRpcErrorWithoutId(INVALID_REQUEST, 'Content-Type must be application/json'),
        415,
      )
    }

    // Parse JSON body
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json(makeJsonRpcErrorWithoutId(PARSE_ERROR, 'invalid JSON'), 400)
    }

    // Validate JSON-RPC envelope
    const parsedRequest = parseJsonRpcRequest(body)
    if (!parsedRequest.success) {
      // Echo a usable id; `id: null` means none was extractable, so the body
      // takes the id-omitting shape. `=== null` deliberately — a truthiness
      // check would swallow the usable falsy ids 0 and ''.
      const errorBody =
        parsedRequest.id === null
          ? makeJsonRpcErrorWithoutId(INVALID_REQUEST, parsedRequest.message)
          : makeJsonRpcError(parsedRequest.id, INVALID_REQUEST, parsedRequest.message)
      return c.json(errorBody, 400)
    }

    const id = parsedRequest.request.id
    const method = parsedRequest.request.method
    const params = parsedRequest.request.params

    const forwardHeaders = buildForwardHeaders(c.req.raw.headers, forwardHeaderAllowlist)

    // Verbatim wire session id — upstream relay only. NOT the minted stream
    // id: an id the upstream never minted must not be sent to it.
    const transportSessionId = c.req.header(MCP_SESSION_HEADER)

    // Resolve governance identity from the RAW request headers; the minted
    // stream id is the implicit final fallback, so /sse requests keep
    // today's per-stream isolation while explicit headers can override it.
    const resolvedSession = resolveSession(
      {
        headers: Object.fromEntries(c.req.raw.headers),
        meta: paramsMeta(params),
        transportSessionId,
        transportMintedId: sessionId,
      },
      sessionIdentity,
    )

    // Build MCP request
    const mcpRequest: McpRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
      session: resolvedSession,
      transportSessionId,
      headers: forwardHeaders,
      signal: c.req.raw.signal,
    }

    // JSON-RPC notifications (no id) are fire-and-forget.
    // Forward upstream without tying to the downstream abort lifecycle, and
    // return 202 Accepted with an empty body.
    if (id === undefined) {
      const notificationRequest: McpRequest = { ...mcpRequest, signal: undefined }
      const work = forwarder.forward(notificationRequest).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        // eslint-disable-next-line no-console -- operational error logging
        console.error(
          `[helio] Upstream notification forward failed (${displayCap(method)}): ${message}`,
        )
      })
      holdBodyUntil(c, work)
      return c.body(null, 202)
    }

    // Forward to upstream
    let result
    try {
      result = await forwarder.forward(mcpRequest)
    } catch (err) {
      const forwardingError = err instanceof Error ? err : new Error(String(err))
      // eslint-disable-next-line no-console -- operational error logging
      console.error('[helio] Upstream forwarding failed:', forwardingError.message)
      const normalized = normalizeUpstreamOutcome({ requestId: id, forwardingError })
      const errorEvent = sseEvent('message', JSON.stringify(normalized.body))
      writeSessionEvent(sessionId, errorEvent)
      return c.body(null, 202)
    }

    // Write response to SSE stream
    const normalized = normalizeUpstreamOutcome({
      requestId: id,
      upstreamResponse: result.response,
    })
    const messageEvent = sseEvent('message', JSON.stringify(normalized.body))
    writeSessionEvent(sessionId, messageEvent)

    return c.body(null, 202)
  })

  return app
}
