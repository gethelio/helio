import type { Context, MiddlewareHandler } from 'hono'
import { INVALID_REQUEST, PARSE_ERROR, makeJsonRpcErrorWithoutId } from '../mcp/types.js'

// ---------------------------------------------------------------------------
// The body gate: how large one request body may be, and how many body bytes
// the main port works on at once.
//
// A limit on one body is not enough by itself. Parsing JSON can take tens of
// times the body's size in heap, so a handful of bodies that each fit the
// limit can still exhaust the process when they are handled together. Every
// admitted body therefore stays counted until the work it started is done.
// ---------------------------------------------------------------------------

/** Largest accepted body on an MCP door whose embedder names none: the `listen.max_body` default. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1_024 * 1_024

/**
 * Bodies up to this size draw on their own share, so large calls held on an
 * approval cannot block ordinary ones.
 */
export const SMALL_BODY_BYTES = 64 * 1_024

/** Bytes of small bodies in flight at once. */
const SMALL_SHARE_BYTES = 2 * 1_024 * 1_024

/**
 * What a waiting call counts as at least. One held on an approval costs
 * several KiB of heap however short its body is, so counting only the body
 * would let tens of thousands of tiny ones wait at once.
 */
const MIN_COUNTED_BYTES = 1_024

/** Large bodies in flight at once, counted in bodies of the maximum size. */
const LARGE_SHARE_BODIES = 2

// One line per window, not one per refusal: the caller is unauthenticated,
// so a per-count summary would let it choose the log volume. The `/sse`
// session cap logs the same way.
const REFUSAL_LOG_WINDOW_MS = 10_000

// ---------------------------------------------------------------------------
// Bytes in flight
// ---------------------------------------------------------------------------

/** One request's claim on a {@link BodyBudget}. */
export interface BodyLease {
  /**
   * Set how many bytes this request holds, moving it between the shares as
   * its size asks. Fewer than 1 KiB count as 1 KiB. Returns false, and
   * changes nothing, when they do not fit.
   */
  readonly resize: (bytes: number) => boolean
  /** Give every held byte back. Safe to call more than once. */
  readonly release: () => void
}

/** The body bytes admitted and not yet finished with, across every route that shares it. */
export class BodyBudget {
  private small = 0
  private large = 0

  constructor(
    private readonly largeShareBytes: number,
    private readonly smallShareBytes: number,
  ) {}

  /** The budget for a port whose largest accepted body is `maxBytes`. */
  static forMaxBody(maxBytes: number): BodyBudget {
    return new BodyBudget(LARGE_SHARE_BODIES * maxBytes, SMALL_SHARE_BYTES)
  }

  /** Both shares together: the most this budget ever admits at once. */
  get capacity(): number {
    return this.largeShareBytes + this.smallShareBytes
  }

  /** Bytes held right now. */
  get inFlight(): number {
    return this.small + this.large
  }

  /** Open a lease that holds nothing yet. */
  lease(): BodyLease {
    let heldSmall = 0
    let heldLarge = 0
    const hold = (small: number, large: number): void => {
      this.small += small - heldSmall
      this.large += large - heldLarge
      heldSmall = small
      heldLarge = large
    }
    return {
      resize: (size) => {
        const bytes = Math.max(size, MIN_COUNTED_BYTES)
        if (bytes > SMALL_BODY_BYTES) {
          if (this.large - heldLarge + bytes > this.largeShareBytes) return false
          hold(0, bytes)
        } else {
          if (this.small - heldSmall + bytes > this.smallShareBytes) return false
          hold(bytes, 0)
        }
        return true
      },
      release: () => {
        hold(0, 0)
      },
    }
  }
}

const heldWork = new WeakMap<Context, Promise<unknown>>()

/**
 * Keep this request's body counted until `work` settles, for work that
 * outlives the response: a notification is answered 202 while its forward,
 * and any approval it waits on, still holds the arguments.
 */
export function holdBodyUntil(c: Context, work: Promise<unknown>): void {
  heldWork.set(c, work)
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** Why the gate answered instead of the handler. */
export type BodyRefusal = 'too_large' | 'overloaded' | 'unreadable'

const REFUSAL_STATUS = { too_large: 413, overloaded: 503, unreadable: 400 } as const

/** Refusal bodies for the MCP doors: JSON-RPC errors without an id, since nothing was parsed. */
export function jsonRpcRefusal(refusal: BodyRefusal): object {
  switch (refusal) {
    case 'too_large':
      return makeJsonRpcErrorWithoutId(INVALID_REQUEST, 'Request body too large')
    case 'overloaded':
      return makeJsonRpcErrorWithoutId(
        INVALID_REQUEST,
        'Too many request bytes in flight, retry shortly',
      )
    case 'unreadable':
      return makeJsonRpcErrorWithoutId(PARSE_ERROR, 'invalid JSON')
  }
}

/** Refusal bodies for the REST routes. */
export function plainRefusal(refusal: BodyRefusal): object {
  switch (refusal) {
    case 'too_large':
      return { error: 'request_body_too_large' }
    case 'overloaded':
      return { error: 'too_many_request_bytes_in_flight' }
    case 'unreadable':
      return { error: 'Invalid JSON' }
  }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** Options for {@link createBodyGate}. */
export interface BodyGateOptions {
  /** Largest accepted body. A body of exactly this size is accepted. */
  readonly maxBytes: number
  /** Shared bytes-in-flight budget; without one only `maxBytes` applies. */
  readonly budget?: BodyBudget
  /** The route the operator log line names. */
  readonly label: string
  /** The response body for each refusal. */
  readonly refusalBody: (refusal: BodyRefusal) => object
  /** Clock for the log window. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Operator log. Defaults to stderr. */
  readonly log?: (line: string) => void
}

/**
 * Create middleware that refuses a request body over `maxBytes` with 413 and
 * one that does not fit the shared budget with 503, before a handler reads it.
 *
 * A declared length is checked from the header alone. That is sound because
 * Node's HTTP parser hands over exactly the declared number of bytes and
 * rejects a negative, repeated or conflicting length. A chunked body declares
 * nothing, so it is read here, counted as it arrives, and handed on whole.
 *
 * Register this before the handlers and after the Origin guard: Hono runs
 * middleware in registration order.
 */
export function createBodyGate(options: BodyGateOptions): MiddlewareHandler {
  const { maxBytes, budget, label } = options
  const now = options.now ?? Date.now
  // eslint-disable-next-line no-console -- operational error logging
  const log = options.log ?? console.error
  let tooLargeCount = 0
  let overloadedCount = 0
  let lastLogAt: number | null = null

  const logRefusal = (status: 413 | 503): void => {
    if (status === 413) tooLargeCount += 1
    else overloadedCount += 1
    const at = now()
    if (lastLogAt !== null && at - lastLogAt < REFUSAL_LOG_WINDOW_MS) return
    lastLogAt = at
    log(
      `[helio] ${label} refused a request body (${String(status)}). So far: ` +
        `${String(tooLargeCount)} over the ${String(maxBytes)}-byte limit, ` +
        `${String(overloadedCount)} while too many body bytes were in flight.`,
    )
  }

  const refuse = (c: Context, refusal: BodyRefusal): Response => {
    const status = REFUSAL_STATUS[refusal]
    if (status !== 400) logRefusal(status)
    if (status === 503) c.header('retry-after', '1')
    return c.json(options.refusalBody(refusal), status)
  }

  return async (c, next) => {
    const { headers } = c.req.raw
    const length = headers.has('transfer-encoding') ? null : headers.get('content-length')
    const lease = budget?.lease()
    let deferred = false
    try {
      if (length !== null) {
        const bytes = /^\d+$/.test(length) ? Number(length) : Infinity
        if (bytes > maxBytes) return refuse(c, 'too_large')
        if (lease?.resize(bytes) === false) return refuse(c, 'overloaded')
      } else if (c.req.raw.body) {
        const read = await readCapped(c.req.raw.body, maxBytes, lease)
        if (typeof read === 'string') return refuse(c, read)
        // Built from the original so the method, headers and abort signal
        // carry over: a held call must still learn that its client left.
        c.req.raw = new Request(c.req.raw, { body: read })
      }
      await next()
      const work = heldWork.get(c)
      if (work && lease) {
        deferred = true
        void work.then(lease.release, lease.release)
      }
      return
    } finally {
      if (!deferred) lease?.release()
    }
  }
}

/** Read a body of undeclared length, holding the bytes on `lease` as they arrive. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  lease: BodyLease | undefined,
): Promise<Uint8Array<ArrayBuffer> | BodyRefusal> {
  const reader = body.getReader()
  // One growing buffer, not a list of chunks: a client that sends one byte
  // per chunk would otherwise cost far more than the bytes it is counted for.
  let buffer = new Uint8Array(0)
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return buffer.subarray(0, size)
      const end = size + value.length
      if (end > maxBytes) return 'too_large'
      if (lease?.resize(end) === false) return 'overloaded'
      if (end > buffer.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, buffer.length * 2)))
        grown.set(buffer.subarray(0, size))
        buffer = grown
      }
      buffer.set(value, size)
      size = end
    }
  } catch {
    // The client went away or its transfer was malformed.
    return 'unreadable'
  }
}
