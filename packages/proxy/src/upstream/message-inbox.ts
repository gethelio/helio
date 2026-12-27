import type { PendingRequests } from '../mcp/pending-requests.js'
import type { JsonRpcResponse } from '../mcp/types.js'
import { idAtEnd, idAtStart, methodAtStart } from './bounded-reader.js'
import { ResponseDiscardedError } from './discarded-response.js'
import type { ResponseBudget, ResponseLease } from './response-budget.js'
import { windowedLog } from '../util/windowed-log.js'

/** Options for {@link MessageInbox}. */
export interface MessageInboxOptions {
  readonly pending: PendingRequests
  readonly budget: ResponseBudget
  /** The size limit the stream is read with. */
  readonly maxBytes: number
  /** Names the upstream in log lines, e.g. `[helio][payments]`. */
  readonly logTag: string
}

/**
 * Hands the messages of a stream that many calls share (a stdio child's
 * stdout, a legacy SSE stream) to the calls that wait for them.
 */
export class MessageInbox {
  /** Whether the message being skipped needs nothing more: it failed its call, or is no answer. */
  private settled = false
  private readonly logUnmatched = windowedLog()

  constructor(private readonly options: MessageInboxOptions) {}

  /**
   * Deliver one whole message. When there is no room for it yet, returns a
   * promise, and the caller must stop reading the stream until it settles.
   */
  deliver(data: Buffer): Promise<void> | undefined {
    const lease = this.options.budget.lease()
    if (lease.tryHold(data.length)) {
      this.dispatch(data, lease)
      return undefined
    }
    return lease.hold(data.length, data.length).then(() => {
      this.dispatch(data, lease)
    })
  }

  /**
   * A message went over the limit: fail its call now if its start names one.
   * A request or notification of the server ends no call.
   */
  overflowed(head: Buffer): void {
    this.settled = methodAtStart(head) || this.discard(idAtStart(head))
  }

  /**
   * A message that went over the limit has ended. Unless its start settled
   * it, its end may still name the call to fail.
   */
  dropped(tail: Buffer): void {
    if (this.settled) {
      this.settled = false
      return
    }
    if (this.discard(idAtEnd(tail))) return
    const { logTag, maxBytes } = this.options
    this.logUnmatched(
      (count) =>
        `${logTag} Skipped an upstream message over the ${String(maxBytes)}-byte limit ` +
        '(upstream.max_response) that names no call where it can be read; its call will time ' +
        `out (${String(count)} so far).`,
    )
  }

  private discard(id: string | undefined): boolean {
    if (id === undefined) return false
    this.options.pending.reject(id, ResponseDiscardedError.tooLarge(this.options.maxBytes))
    return true
  }

  private dispatch(data: Buffer, lease: ResponseLease): void {
    try {
      const message = parseObject(data)
      const id = message?.['id']
      // A message with a method is the server's own request or notification,
      // whose id has nothing to do with the calls waiting here.
      if (message?.['method'] !== undefined) return
      if (typeof id === 'string' || typeof id === 'number' || id === null) {
        this.options.pending.resolve(id, message as unknown as JsonRpcResponse, lease)
      }
    } finally {
      lease.release()
    }
  }
}

function parseObject(data: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data.toString())
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    // Not JSON, for example log output on stdout.
    return undefined
  }
}
