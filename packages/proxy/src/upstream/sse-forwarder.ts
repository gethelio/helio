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
/** Well inside the 300 s after which Node's fetch ends a body that receives nothing. */
const DEFAULT_PING_INTERVAL_MS = 60_000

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
  /** Time between pings that keep a quiet stream open, in milliseconds. Default: 60 s. */
  pingIntervalMs?: number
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
  private readonly pingIntervalMs: number
  private readonly maxResponseBytes: number
  private readonly inbox: MessageInbox

  private postUrl: string | null = null
  private abortController: AbortController | null = null
  private connected = false
  private pingTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: SseUpstreamForwarderOptions) {
    this.url = options.url
    this.staticHeaders = options.headers ?? {}
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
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
   * Connect to the upstream SSE server and learn the POST endpoint. The
   * connect timeout and the optional caller signal (issue #299) end the wait
   * for the `endpoint` event, and only that: the stream then stays open until
   * `close()` or until the upstream ends it. Rejects while already connected;
   * connecting again after either end, or after a failed connect, is allowed.
   */
  connect(signal?: AbortSignal): Promise<void> {
    if (this.abortController) {
      return Promise.reject(new Error('SSE forwarder is already connected or connecting'))
    }
    if (signal?.aborted) return Promise.reject(connectAborted())
    const controller = new AbortController()
    this.abortController = controller

    // Case-collapse the static names, then re-stamp text/event-stream over
    // a merged accept — the only answer the connect can consume (issue #304).
    const headers = mergeUpstreamHeaders(
      { accept: UPSTREAM_SSE_CONNECT_ACCEPT },
      {},
      this.staticHeaders,
    )
    headers['accept'] = UPSTREAM_SSE_CONNECT_ACCEPT

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (): boolean => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onCallerAbort)
        return true
      }
      const fail = (error: Error): void => {
        if (!settle()) return
        reject(error)
        // Nothing else would close the connection of a refused connect.
        controller.abort()
        this.streamEnded(controller, error)
      }
      const onCallerAbort = (): void => {
        fail(connectAborted())
      }
      const timer = setTimeout(() => {
        fail(
          new Error(
            `SSE connection timed out after ${String(this.connectTimeoutMs)}ms while waiting for endpoint`,
          ),
        )
      }, this.connectTimeoutMs)
      signal?.addEventListener('abort', onCallerAbort, { once: true })

      // A fetch signal covers the body too, so the timer and the caller's
      // signal must not be on it: they would end the open stream (issue #555).
      fetch(this.url, { headers, signal: controller.signal })
        .then((res) => {
          if (!res.ok) {
            fail(new Error(`SSE connection failed: HTTP ${String(res.status)}`))
            return
          }
          if (!res.body) {
            fail(new Error('SSE response has no body'))
            return
          }

          this.consumeStream(
            res.body,
            controller,
            (data) => {
              // close() may come between the arrival of this event and here.
              if (settled || controller.signal.aborted) return
              this.postUrl = this.resolveEndpointUrl(data)
              this.connected = true
              settle()
              this.schedulePing(controller)
              resolve()
            },
            () => {
              fail(
                controller.signal.aborted
                  ? connectAborted()
                  : new Error('SSE stream ended before the endpoint event'),
              )
            },
          )
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) {
            fail(connectAborted())
            return
          }
          fail(describeUnreachableUpstream(err, this.url) ?? toError(err))
        })
    })
  }

  /**
   * Ping the upstream after one interval, and again after each answer. Any
   * answer arrives on the stream, and that is all it is for: a failed ping is
   * ignored, and the stream's own end says whether the upstream is gone.
   */
  private schedulePing(controller: AbortController): void {
    this.pingTimer = setTimeout(() => {
      // A limit of its own: under a long request timeout, one lost answer
      // would hold up every later ping until the stream had been cut.
      const signal = AbortSignal.timeout(Math.ceil(this.pingIntervalMs / 2))
      void this.forward({
        jsonrpc: '2.0',
        id: 'helio-ping',
        method: 'ping',
        internal: true,
        signal,
      })
        .catch(() => undefined)
        .then(() => {
          if (this.abortController === controller) this.schedulePing(controller)
        })
    }, this.pingIntervalMs)
    this.pingTimer.unref()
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
    // The stream can end while the POST below is still open. Nothing waits for
    // the answer yet, and an unhandled rejection would exit the proxy.
    responsePromise.catch(() => undefined)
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
    this.abortController?.abort()
    this.abortController = null
    this.connected = false
    clearTimeout(this.pingTimer)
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
   * Read the event stream for as long as it lasts. `onEnd` runs when it has
   * stopped for any reason, so a caller waiting on an event can stop waiting.
   */
  private consumeStream(
    body: ReadableStream<Uint8Array>,
    controller: AbortController,
    onEndpoint: (data: string) => void,
    onEnd: () => void,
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

    void read()
      .then(() => new Error('SSE stream ended'), toError)
      .then((error) => {
        this.streamEnded(controller, error)
        onEnd()
      })
  }

  /** One stream is over. Does nothing once close() or a later connect() has replaced it. */
  private streamEnded(controller: AbortController, error: Error): void {
    if (this.abortController !== controller) return
    this.abortController = null
    this.connected = false
    clearTimeout(this.pingTimer)
    this.pending.rejectAll(error)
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

function connectAborted(): Error {
  return new Error('SSE connection aborted before the endpoint event')
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function logUnhandled(error: unknown): void {
  // eslint-disable-next-line no-console -- operational error logging
  console.error(`[helio] Could not handle an upstream SSE message: ${String(error)}`)
}

async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined)
}
