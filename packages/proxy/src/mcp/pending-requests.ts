import { randomInt } from 'node:crypto'
import type { ResponseLease } from '../upstream/response-budget.js'
import type { JsonRpcResponse, McpRequest } from './types.js'

const DEFAULT_TIMEOUT_MS = 30_000

type ClientId = string | number | null

/** The parts of a request that say whose call it is. */
export type CallIdentity = Pick<McpRequest, 'session' | 'responseLease' | 'internal'> & {
  readonly id: ClientId
}

/** A call waiting for its answer, and the id to send upstream in place of the client's. */
export interface PendingCall {
  readonly wireId: number
  readonly response: Promise<JsonRpcResponse>
}

interface PendingEntry {
  readonly wireId: number
  readonly clientId: ClientId
  readonly sessionId: string | undefined
  readonly internal: boolean
  resolve: (response: JsonRpcResponse) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  lease: ResponseLease | undefined
}

/**
 * Matches answers to calls on a stream that many clients share.
 *
 * Used by StdioForwarder and SseUpstreamForwarder. A client chooses its
 * JSON-RPC ids without knowing about the others, so two of them can use the
 * same one, and one client can use an id again. Each call therefore goes
 * upstream under an id of its own, never used twice, and its answer gets the
 * client's id back.
 */
export class PendingRequests {
  private readonly timeoutMs: number
  private readonly pending = new Map<string, PendingEntry>()
  // A random start, so that two proxies in front of one server, or one that
  // was restarted, do not count through the same ids. Leaves room below 2^31.
  private lastWireId = randomInt(2 ** 30)

  constructor(timeoutMs: number = DEFAULT_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs
  }

  /**
   * Register a call. Its promise resolves when `resolve()` is called with the
   * wire id, or rejects on timeout. The request's lease is where the response
   * stays counted once it has come.
   */
  add(call: CallIdentity): PendingCall {
    const wireId = ++this.lastWireId
    const key = String(wireId)
    const response = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`request ${String(call.id)} timed out after ${String(this.timeoutMs)}ms`))
      }, this.timeoutMs)
      this.pending.set(key, {
        wireId,
        clientId: call.id,
        sessionId: call.session?.id,
        internal: call.internal === true,
        resolve,
        reject,
        timer,
        lease: call.responseLease,
      })
    })
    return { wireId, response }
  }

  /**
   * What to send upstream for a client's message: a cancellation translated,
   * anything else as it is. Goes by the method alone, because a client can
   * put an id on a notification and a server may act on it all the same.
   * Undefined when there is nothing to send, and an error when the client
   * waits for an answer to that.
   */
  toRelay(request: McpRequest): McpRequest | undefined {
    if (request.method !== 'notifications/cancelled') return request
    const translated = this.translateCancellation(request)
    if (translated === undefined && request.id !== undefined) {
      throw new Error('the cancellation names no waiting call of this session')
    }
    return translated
  }

  /**
   * The request a client's `notifications/cancelled` names, with the wire id
   * in place of the client's. Undefined when it names no waiting call of that
   * session, or more than one: it must not cancel a call of someone else.
   * Helio's own calls are never a match.
   */
  translateCancellation(request: McpRequest): McpRequest | undefined {
    const params = request.params as Record<string, unknown> | null | undefined
    const clientId = params?.['requestId']
    const matches = [...this.pending.values()].filter(
      (entry) =>
        entry.clientId === clientId && entry.sessionId === request.session?.id && !entry.internal,
    )
    const [match] = matches
    if (match === undefined || matches.length > 1) return undefined
    return { ...request, params: { ...params, requestId: match.wireId } }
  }

  /**
   * Resolve the call that went out as `wireId`, giving the response its
   * client's id back. Returns `true` if the id was found and resolved,
   * `false` otherwise. The bytes `held` for the response move to the
   * request's own lease.
   */
  resolve(wireId: ClientId, response: JsonRpcResponse, held?: ResponseLease): boolean {
    const key = String(wireId)
    const entry = this.pending.get(key)
    if (!entry) return false
    // First, while the timer still runs: whatever happens, the call ends.
    if (held) entry.lease?.adopt(held)
    clearTimeout(entry.timer)
    this.pending.delete(key)
    response.id = entry.clientId
    entry.resolve(response)
    return true
  }

  /**
   * Reject the call that went out as `wireId`.
   * Returns `true` if the id was found and rejected, `false` otherwise.
   */
  reject(wireId: string | number, error: Error): boolean {
    const key = String(wireId)
    const entry = this.pending.get(key)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(key)
    entry.reject(error)
    return true
  }

  /** Reject all pending requests (e.g. on shutdown or crash). */
  rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  /** Number of currently pending requests. */
  get size(): number {
    return this.pending.size
  }
}
