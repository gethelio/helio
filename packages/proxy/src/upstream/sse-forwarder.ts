import { PendingRequests } from '../mcp/pending-requests.js'
import { describeUnreachableUpstream } from './connection-error.js'
import { mergeUpstreamHeaders, UPSTREAM_SSE_CONNECT_ACCEPT } from './merge-headers.js'
import { MessageInbox } from './message-inbox.js'
import { DEFAULT_MAX_RESPONSE_BYTES, ResponseBudget } from './response-budget.js'
import { SseReader } from './sse-parse.js'
import type { SsePart } from './sse-parse.js'
import type {
  McpForwarder,
  McpRequest,
  McpResponse,
  ForwardResult,
  JsonRpcResponse,
} from '../mcp/types.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

function buildRequestSignal(request: McpRequest, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal
}

/** Options for constructing an SseUpstreamForwarder. */
export interface SseUpstreamForwarderOptions {
  /** The upstream SSE server URL (e.g. "http://localhost:8080/sse"). */
  url: string
  /** Static headers to include on every request. */
  headers?: Record<string, string>
  /** Timeout in milliseconds for individual requests. */
  requestTimeoutMs?: number
  /** Timeout in milliseconds while establishing the SSE connection. */
  connectTimeoutMs?: number
  /** Largest accepted message, in bytes. Default: 8 MiB. */
  maxResponseBytes?: number
  /** Answer bytes in flight, shared with every other upstream and door. Default: its own. */
  responseBudget?: ResponseBudget
}

// ---------------------------------------------------------------------------
// SseUpstreamForwarder
// ---------------------------------------------------------------------------

/**
 * Forward MCP requests to an upstream server that speaks SSE transport.
 *
 * Connects via GET to establish an SSE stream, learns the POST endpoint
 * from the `endpoint` event, and matches answers to calls by an id of its own.
 */
export class SseUpstreamForwarder implements McpForwarder {
  private readonly url: string
  private readonly staticHeaders: Record<string, string>
  private readonly pending: PendingRequests
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly maxResponseBytes: number
  private readonly inbox: MessageInbox

  private postUrl: string | null = null
  private abortController: AbortController | null = null
  private connected = false

  constructor(options: SseUpstreamForwarderOptions) {
    this.url = options.url
    this.staticHeaders = options.headers ?? {}
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.pending = new PendingRequests(this.requestTimeoutMs)
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.inbox = new MessageInbox({
      pending: this.pending,
      budget: options.responseBudget ?? ResponseBudget.forMaxResponse(this.maxResponseBytes),
      maxBytes: this.maxResponseBytes,
      logTag: '[helio]',
    })
  }

  /**
   * Connect to the upstream SSE server and learn the POST endpoint. An
   * optional caller signal aborts the wait for the endpoint event alongside
   * the connect timeout (issue #299).
   */
  connect(signal?: AbortSignal): Promise<void> {
    const controller = new AbortController()
    this.abortController = controller
    const timeoutSignal = AbortSignal.timeout(this.connectTimeoutMs)
    const connectSignals = [controller.signal, timeoutSignal]
    if (signal !== undefined) connectSignals.push(signal)
    const timeoutError = (): Error =>
      new Error(
        `SSE connection timed out after ${String(this.connectTimeoutMs)}ms while waiting for endpoint`,
      )

    // Case-collapse the static names, then re-stamp text/event-stream over
    // a merged accept — the only answer the connect can consume (issue #304).
    const headers = mergeUpstreamHeaders(
      { accept: UPSTREAM_SSE_CONNECT_ACCEPT },
      {},
      this.staticHeaders,
    )
    headers['accept'] = UPSTREAM_SSE_CONNECT_ACCEPT

    return new Promise<void>((resolve, reject) => {
      let resolved = false

      fetch(this.url, {
        headers,
        signal: AbortSignal.any(connectSignals),
      })
        .then((res) => {
          if (!res.ok) {
            reject(new Error(`SSE connection failed: HTTP ${String(res.status)}`))
            return
          }
          if (!res.body) {
            reject(new Error('SSE response has no body'))
            return
          }

          this.consumeStream(
            res.body,
            (data) => {
              if (resolved) return
              this.postUrl = this.resolveEndpointUrl(data)
              this.connected = true
              resolved = true
              resolve()
            },
            (ended) => {
              // The stream closed, or the read was aborted, before the
              // endpoint event: the connect must not stay pending.
              if (resolved) return
              resolved = true
              if (timeoutSignal.aborted) reject(timeoutError())
              else if (ended === 'aborted')
                reject(new Error('SSE connection aborted before the endpoint event'))
              else reject(new Error('SSE stream ended before the endpoint event'))
            },
          )
        })
        .catch((err: unknown) => {
          if (!resolved) {
            const asError = err instanceof Error ? err : new Error(String(err))
            if (asError.name === 'TimeoutError') {
              reject(timeoutError())
              return
            }
            reject(describeUnreachableUpstream(err, this.url) ?? asError)
          }
        })
    })
  }

  async forward(request: McpRequest): Promise<ForwardResult> {
    if (!this.connected || !this.postUrl) {
      throw new Error('SSE forwarder not connected')
    }

    const text = (message: McpRequest, id?: number): string => {
      // Build clean JSON-RPC body (strip MCP-level fields)
      const body: Record<string, unknown> = {
        jsonrpc: message.jsonrpc,
        method: message.method,
      }
      if (id !== undefined) body['id'] = id
      if (message.params !== undefined) body['params'] = message.params
      return JSON.stringify(body)
    }

    const headers = mergeUpstreamHeaders(
      { 'content-type': 'application/json' },
      request.headers ?? {},
      this.staticHeaders,
    )

    // The truthful value must be authoritative: both message POSTs below
    // serialize the body themselves, so the wire content-type always
    // describes those bytes — a caller-forwarded or constructor-static
    // value must not override the base the merge seeded (issue #287). This
    // is a re-stamp, not a strip. A caller-supplied content-length never
    // transmits (undici stalls the request instead of sending a lied
    // length); dropping it lets undici compute the truthful length.
    headers['content-type'] = 'application/json'
    delete headers['content-length']

    // Omission must be authoritative: the message POST never carries
    // mcp-method or mcp-name (they postdate this deprecated transport), and
    // the wire session id may only come from transportSessionId below — a
    // caller-supplied value of any of the three must not survive the merge
    // (issues #264, #218).
    delete headers['mcp-method']
    delete headers['mcp-name']
    delete headers['mcp-session-id']
    // Helio seeds no accept on this leg and asserts none — the framed answer
    // arrives on the event stream, not the POST response — so a caller- or
    // constructor-supplied value is dropped (issue #304). The delete is
    // JS-layer absence only, not wire absence: undici then stamps its own
    // default (*/*), which is the runtime talking, not a Helio advertisement.
    delete headers['accept']

    // Only the verbatim transport session id reaches the wire — never a
    // proxy-resolved governance id (issue #218).
    if (request.transportSessionId) {
      headers['mcp-session-id'] = request.transportSessionId
    }

    const start = performance.now()

    const signal = buildRequestSignal(request, this.requestTimeoutMs)

    const relayed = this.pending.toRelay(request)

    // Notifications (missing id) — fire and forget
    if (request.id === undefined || !relayed) {
      if (!relayed) {
        return {
          response: {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: { jsonrpc: '2.0' },
          },
          durationMs: performance.now() - start,
        }
      }
      let res: Response
      try {
        res = await fetch(this.postUrl, {
          method: 'POST',
          headers,
          body: text(relayed),
          signal,
        })
      } catch (error) {
        const asError = error instanceof Error ? error : new Error(String(error))
        const isTimeout = asError.name === 'TimeoutError'
        if (request.signal?.aborted) {
          throw new Error('request aborted by downstream client')
        }
        if (isTimeout) {
          throw new Error(
            `upstream notification POST timed out after ${String(this.requestTimeoutMs)}ms`,
          )
        }
        throw describeUnreachableUpstream(error, this.postUrl) ?? asError
      }
      if (!res.ok) {
        throw new Error(`upstream notification POST failed: HTTP ${String(res.status)}`)
      }
      await discardBody(res)
      const durationMs = performance.now() - start
      const response: McpResponse = {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { jsonrpc: '2.0' },
      }
      return { response, durationMs }
    }

    // Request with id — POST and wait for SSE response
    const { wireId, response: responsePromise } = this.pending.add({
      ...request,
      id: request.id,
    })
    let removeAbortListener = () => {}
    if (request.signal) {
      if (request.signal.aborted) {
        const abortError = new Error('request aborted by downstream client')
        this.pending.reject(wireId, abortError)
        await responsePromise.catch(() => {
          // Ensure the rejected pending promise is observed before rethrowing.
        })
        throw abortError
      }
      const onAbort = () => {
        this.pending.reject(wireId, new Error('request aborted by downstream client'))
      }
      removeAbortListener = () => {
        request.signal?.removeEventListener('abort', onAbort)
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const postRes = await fetch(this.postUrl, {
        method: 'POST',
        headers,
        body: text(relayed, wireId),
        signal,
      })
      if (!postRes.ok) {
        throw new Error(`upstream request POST failed: HTTP ${String(postRes.status)}`)
      }
      // The answer comes on the event stream; nothing reads this body.
      await discardBody(postRes)
    } catch (error) {
      const asError = error instanceof Error ? error : new Error(String(error))
      const isTimeout = asError.name === 'TimeoutError'
      const isAborted = request.signal?.aborted === true
      const networkFailure = describeUnreachableUpstream(error, this.postUrl) ?? asError
      const postFailure = isTimeout
        ? new Error(`upstream request POST timed out after ${String(this.requestTimeoutMs)}ms`)
        : networkFailure
      this.pending.reject(
        wireId,
        isAborted ? new Error('request aborted by downstream client') : postFailure,
      )
      await responsePromise.catch(() => {
        // Ensure the rejected pending promise is observed before rethrowing.
      })
      throw isAborted ? new Error('request aborted by downstream client') : postFailure
    }

    let jsonRpcResponse: JsonRpcResponse
    try {
      jsonRpcResponse = await responsePromise
    } finally {
      removeAbortListener()
    }
    const durationMs = performance.now() - start

    const response: McpResponse = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: jsonRpcResponse,
    }
    return { response, durationMs }
  }

  /** Close the SSE connection and reject all pending requests. */
  close(): Promise<void> {
    this.connected = false
    this.abortController?.abort()
    this.pending.rejectAll(new Error('SSE forwarder closing'))
    return Promise.resolve()
  }

  /** Resolve a potentially relative endpoint URL against the upstream base URL. */
  private resolveEndpointUrl(data: string): string {
    const trimmed = data.trim()
    try {
      // Try as absolute URL first
      new URL(trimmed)
      return trimmed
    } catch {
      // Relative — resolve against the upstream URL
      return new URL(trimmed, this.url).href
    }
  }

  /**
   * Read the event stream for as long as it lasts. `onEnd` reports how the
   * stream stopped (the server closed it, the read was aborted, or it
   * failed), so a caller waiting on an event can stop waiting.
   */
  private consumeStream(
    body: ReadableStream<Uint8Array>,
    onEndpoint: (data: string) => void,
    onEnd: (ended: 'closed' | 'aborted' | 'failed') => void,
  ): void {
    const reader = body.getReader()
    const events = new SseReader(this.maxResponseBytes)

    const read = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        try {
          for (const part of events.push(value)) {
            if (part.kind === 'event' && part.event === 'endpoint') {
              onEndpoint(part.data.toString())
            } else if (part.event === 'message') {
              await this.receive(part)
            }
          }
        } catch (error) {
          // Before the endpoint is known this is a failed connect.
          if (!this.connected) throw error
          logUnhandled(error)
        }
      }
    }

    read().then(
      () => {
        this.connected = false
        this.pending.rejectAll(new Error('SSE stream ended'))
        onEnd('closed')
      },
      (err: unknown) => {
        // AbortError is expected on close()
        const isAbort = err instanceof Error && err.name === 'AbortError'
        if (!isAbort) {
          this.connected = false
          this.pending.rejectAll(err instanceof Error ? err : new Error(String(err)))
        }
        onEnd(isAbort ? 'aborted' : 'failed')
      },
    )
  }

  /**
   * Handle one part of a `message` event, waiting for room when its answer
   * needs it. Every call shares this stream, and an error that left here
   * would end it for all of them.
   */
  private async receive(part: SsePart): Promise<void> {
    try {
      if (part.kind === 'event') await this.inbox.deliver(part.data)
      else if (part.kind === 'overflow') this.inbox.overflowed(part.head)
      else this.inbox.dropped(part.tail)
    } catch (error) {
      logUnhandled(error)
    }
  }
}

function logUnhandled(error: unknown): void {
  // eslint-disable-next-line no-console -- operational error logging
  console.error(`[helio] Could not handle an upstream SSE message: ${String(error)}`)
}

async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined)
}
