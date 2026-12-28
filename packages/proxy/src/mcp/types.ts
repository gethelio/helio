import type { ResponseLease } from '../upstream/response-budget.js'

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 error codes
// ---------------------------------------------------------------------------

/** JSON-RPC parse error — invalid JSON received. */
export const PARSE_ERROR = -32700

/** JSON-RPC invalid request — not a valid JSON-RPC request object. */
export const INVALID_REQUEST = -32600

/** JSON-RPC invalid params — the request's params are structurally invalid. */
export const INVALID_PARAMS = -32602

/** JSON-RPC internal error — unexpected server-side failure. */
export const INTERNAL_ERROR = -32603

/**
 * MCP 2026-07-28 HeaderMismatch — a standard request header disagrees with
 * the body field it mirrors, or is missing when required. Emitted by modern
 * upstream servers and by Helio's own inbound door (issue #226). Helio's
 * door never requires the `MCP-Protocol-Version` header itself (an absent,
 * legacy, or malformed claim selects the agreement-only tier); its
 * missing-required cases are `Mcp-Method`, `Mcp-Name`, and the
 * `params._meta` protocol-version mirror, all under a modern claim only.
 * DEVIATION, stated: for a MISSING mirror the spec's own code is -32602
 * (missing required `_meta` field); Helio deliberately uses -32020 for the
 * whole agreement class, per issue #226 — -32602 predates the revision and
 * is ambiguous as a dual-era signal, so do not "fix" this back.
 */
export const HEADER_MISMATCH = -32020

// ---------------------------------------------------------------------------
// JSON-RPC types
// ---------------------------------------------------------------------------

/** A JSON-RPC 2.0 request object. */
export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: unknown
}

/** A JSON-RPC 2.0 error object. */
export interface JsonRpcErrorData {
  code: number
  message: string
  data?: unknown
}

/** A JSON-RPC 2.0 response object. */
export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: string | number | null
  result?: unknown
  error?: JsonRpcErrorData
}

// ---------------------------------------------------------------------------
// MCP types
// ---------------------------------------------------------------------------

/** Resolved governance session identity (issue #218). */
export interface ResolvedSession {
  readonly id: string
  /** Strategy that produced it — recorded in the audit trail. */
  readonly source: 'header' | 'meta' | 'legacy_header' | 'transport'
}

/** A parsed MCP request enriched with session context. */
export interface McpRequest extends JsonRpcRequest {
  /** Proxy-resolved governance session identity (undefined when no strategy matched). */
  session?: ResolvedSession
  /** Verbatim Mcp-Session-Id from the wire. Transport relay ONLY — never governance. */
  transportSessionId?: string
  /**
   * The client's verbatim MCP-Protocol-Version wire claim (issue #219) —
   * captured raw, with no normalization, for the audit trail. It is the
   * CLIENT'S claim, not the upstream era. Since issue #226 the
   * streamable-http route validates header/body agreement before
   * forwarding, so on a FORWARDED request a claim of `2026-07-28` has
   * passed the agreement door; tier-2 claims (legacy, unknown, malformed)
   * and notification claims remain unvalidated as captured. Streamable
   * HTTP only: the header postdates the deprecated SSE transport, and
   * stdio has no headers, so both leave it unset.
   */
  protocolVersion?: string
  /** Per-request headers to forward to upstream (e.g. Authorization, X-* headers). */
  headers?: Record<string, string>
  /**
   * What the answer to this request holds of the response budget. The route
   * that built the request releases it once the client has taken the answer.
   * Unset on internal requests, whose forwarder opens and releases its own.
   */
  responseLease?: ResponseLease
  /** Set on requests Helio makes for itself, which no client may cancel. */
  internal?: boolean
  /** Abort signal tied to the downstream client request lifecycle. */
  signal?: AbortSignal
}

/**
 * An inbound request rejected by the header/body agreement door (issue
 * #226), as protocol facts: what the body said, what the headers claimed,
 * and why they disagree. Deliberately camelCase and transport-free (no Hono
 * types, no audit field names) — the audit-record mapping lives solely in
 * `buildHeaderMismatchAuditRecord` on the audit side.
 */
export interface HeaderMismatchRejection {
  /** Human-readable mismatch reason; echoed values are display-capped. */
  readonly reason: string
  /** The body's JSON-RPC method. */
  readonly method: string
  /** The body's params, verbatim as parsed. */
  readonly params?: unknown
  /**
   * The body's name-bearing string field (`params.name` / `params.uri`),
   * when the method defines one and the body carries a string value.
   */
  readonly bodyName?: string
  /** The client's verbatim MCP-Protocol-Version wire claim, if any. */
  readonly protocolVersion?: string
  /** The inbound marker headers that were present, verbatim as received. */
  readonly headers: Readonly<Record<string, string>>
  /** Proxy-resolved governance session identity, when a strategy matched. */
  readonly session?: ResolvedSession
  /** Time from route-handler entry to rejection, in milliseconds. */
  readonly durationMs: number
}

/** The response returned by an MCP forwarder. */
export interface McpResponse {
  status: number
  headers: Record<string, string>
  body: unknown
}

/** The result of forwarding an MCP request, including timing metadata. */
export interface ForwardResult {
  response: McpResponse
  /** Time in milliseconds the upstream request took. */
  durationMs: number
  /** The response body as JSON text, when it has been serialized already. */
  serialized?: Buffer
}

/** Interface for forwarding MCP requests to an upstream server. */
export interface McpForwarder {
  forward(request: McpRequest): Promise<ForwardResult>
}

/**
 * Optional extension for forwarders that support Helio-internal routing.
 *
 * `forwardInternal` is used by startup/maintenance paths (e.g. annotation
 * cache priming) that may require transport-specific session handling.
 * `resetInternalSession` lets those same callers self-heal after a failed
 * attempt: drop the managed internal session (and any cached era) so the
 * next internal call re-probes from scratch instead of retrying against
 * whatever state caused the failure.
 */
export interface McpForwarderWithInternal extends McpForwarder {
  forwardInternal?(request: McpRequest): Promise<ForwardResult>
  resetInternalSession?: () => void
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a well-formed JSON-RPC 2.0 error response echoing a usable request
 * id. The id parameter is deliberately narrower than `JsonRpcResponse.id`:
 * this helper cannot emit `id: null`, so a caller with no usable id must
 * use `makeJsonRpcErrorWithoutId` instead of passing null through.
 */
export function makeJsonRpcError(
  id: string | number,
  code: number,
  message: string,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  }
}

/**
 * Build a JSON-RPC 2.0 error response with the `id` member omitted entirely.
 *
 * The MCP 2026-07-28 error-response type declares `id` as optional and does
 * not permit `null`, so omission is the conforming shape whenever no usable
 * `string | number` request id exists: pre-parse door rejections (before a
 * body is parsed) and post-parse failures with no extractable id (invalid
 * envelopes, notifications, explicit `id: null`). With a usable id in hand,
 * use `makeJsonRpcError` and echo it instead.
 */
export function makeJsonRpcErrorWithoutId(code: number, message: string): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    error: { code, message },
  }
}
