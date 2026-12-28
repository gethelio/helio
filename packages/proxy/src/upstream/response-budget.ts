import { windowedLog } from '../util/windowed-log.js'

// ---------------------------------------------------------------------------
// The response budget: how many bytes of upstream answers the proxy works on
// at once.
//
// A limit on one answer is not enough by itself, for the reason given in
// transport/body-gate.ts: parsing costs tens of times the bytes. An answer is
// counted from its first byte until the client has taken it. When there is no
// room it WAITS. It is never refused for that, because the tool already ran.
// ---------------------------------------------------------------------------

const MIB = 1_024 * 1_024

/** Largest accepted answer where an embedder names none: the `upstream.max_response` default. */
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * MIB

/** Answers up to this size draw on their own share, and larger ones are written in slices of it. */
export const SMALL_RESPONSE_BYTES = 64 * 1_024

const SMALL_SHARE_BYTES = 16 * MIB
const MIN_LARGE_SHARE_BYTES = 64 * MIB

/** Large answers in flight at once, counted in answers of the maximum size. */
const LARGE_SHARE_RESPONSES = 2

/** What an answer costs beside its bytes while a client takes it. */
const SEND_OVERHEAD_BYTES = 1_024

// A client is judged by timer ticks, not by wall time: while the event loop
// is busy no client gets a chance to read, and none may be blamed for that.
const TICK_MS = 250
const MAX_IDLE_TICKS = 40
const MAX_TOTAL_TICKS = 240

/** Options for {@link ResponseBudget}. */
export interface ResponseBudgetOptions {
  /** Bytes of large answers in flight at once. */
  readonly largeShareBytes: number
  /** Bytes of small answers in flight at once. Default: 16 MiB. */
  readonly smallShareBytes?: number
  /** How often clients that are not reading are looked for while others wait. Default: 250 ms. */
  readonly tickMs?: number
  /** Operator log. Defaults to stderr. */
  readonly log?: (line: string) => void
}

interface Waiter {
  readonly bytes: number
  readonly grant: () => void
}

interface Sending {
  idleTicks: number
  totalTicks: number
  readonly drop: () => void
}

function callEnded(): Error {
  return new Error('the upstream response arrived, but the call has already ended')
}

/** The answer bytes held for clients, across every door and upstream that shares it. */
export class ResponseBudget {
  readonly largeShareBytes: number
  private readonly smallShareBytes: number
  private readonly tickMs: number
  private readonly logDrop: ReturnType<typeof windowedLog>

  private small = 0
  private large = 0
  private readonly queue: Waiter[] = []
  private readonly sending = new Map<ResponseLease, Sending>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(options: ResponseBudgetOptions) {
    this.largeShareBytes = options.largeShareBytes
    this.smallShareBytes = options.smallShareBytes ?? SMALL_SHARE_BYTES
    this.tickMs = options.tickMs ?? TICK_MS
    this.logDrop = windowedLog(options.log)
  }

  /** The budget for a proxy whose largest accepted answer is `maxBytes`. */
  static forMaxResponse(maxBytes: number): ResponseBudget {
    return new ResponseBudget({
      largeShareBytes: Math.max(MIN_LARGE_SHARE_BYTES, LARGE_SHARE_RESPONSES * maxBytes),
    })
  }

  /** Bytes held right now. */
  get inFlight(): number {
    return this.small + this.large
  }

  /** Answers waiting for room. */
  get waiting(): number {
    return this.queue.length
  }

  /** Open a lease that holds nothing yet. */
  lease(): ResponseLease {
    return new ResponseLease(this)
  }

  // -------------------------------------------------------------------------
  // Accounting, for ResponseLease only
  // -------------------------------------------------------------------------

  /** @internal Add to (or give back from) the shares. */
  count(small: number, large: number): void {
    this.small += small
    this.large += large
    if (small < 0 || large < 0) this.serve()
  }

  /** @internal Whether `extra` more bytes fit the small share. */
  fitsSmall(extra: number): boolean {
    return this.small + extra <= this.smallShareBytes
  }

  /** @internal Queue for the large share. Returns how to leave the queue. */
  enqueue(bytes: number, granted: () => void): () => void {
    // An answer larger than the whole share is let in when the share is empty.
    const waiter: Waiter = { bytes: Math.min(bytes, this.largeShareBytes), grant: granted }
    this.queue.push(waiter)
    this.serve()
    return () => {
      const at = this.queue.indexOf(waiter)
      if (at === -1) return
      this.queue.splice(at, 1)
      this.serve()
    }
  }

  /** @internal Watch a lease whose answer is being written to its client. */
  watch(lease: ResponseLease, drop: () => void): void {
    this.sending.set(lease, { idleTicks: 0, totalTicks: 0, drop })
  }

  /** @internal The client took a slice. */
  progressed(lease: ResponseLease): void {
    const entry = this.sending.get(lease)
    if (entry) entry.idleTicks = 0
  }

  /** @internal The answer was taken, or its client left. */
  unwatch(lease: ResponseLease): void {
    this.sending.delete(lease)
  }

  // -------------------------------------------------------------------------
  // The queue
  // -------------------------------------------------------------------------

  private serve(): void {
    for (;;) {
      const next = this.queue[0]
      if (!next || this.large + next.bytes > this.largeShareBytes) break
      this.queue.shift()
      // Granting counts the bytes, which the next turn of the loop reads.
      next.grant()
    }
    if (this.queue.length === 0 || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
      this.serve()
    }, this.tickMs)
    this.timer.unref()
  }

  /** Close clients that are not reading, only while another answer waits. */
  private tick(): void {
    for (const [lease, entry] of this.sending) {
      entry.idleTicks++
      entry.totalTicks++
      if (entry.idleTicks < MAX_IDLE_TICKS && entry.totalTicks < MAX_TOTAL_TICKS) continue
      if (this.queue.length === 0) return
      this.logDrop(
        (count) =>
          '[helio] Closed a client connection that did not take its answer while other ' +
          `answers waited for room (${String(count)} closed so far).`,
      )
      try {
        entry.drop()
      } catch {
        // The connection is already gone, which is what was wanted.
      }
      lease.release()
    }
  }
}

/** One answer's claim on a {@link ResponseBudget}. */
export class ResponseLease {
  private small = 0
  private large = 0
  private ended = false
  private leaveQueue: (() => void) | null = null

  constructor(private readonly budget: ResponseBudget) {}

  /** Hold `bytes` if that needs no waiting. False, with nothing changed, when it does. */
  tryHold(bytes: number): boolean {
    if (this.ended) return false
    if (this.large > 0) {
      // A large holder never waits again: it would hold room others need
      // while it waits for theirs.
      if (bytes > this.large) this.set(0, bytes)
      return true
    }
    if (bytes <= this.small) return true
    if (bytes > SMALL_RESPONSE_BYTES || !this.budget.fitsSmall(bytes - this.small)) return false
    this.set(bytes, 0)
    return true
  }

  /**
   * Hold `bytes`, waiting for room when there is none. An answer that leaves
   * the small share reserves `reserve` bytes, the most it can still become.
   * Rejects when `signal` aborts or the lease is released first.
   */
  async hold(bytes: number, reserve: number, signal?: AbortSignal): Promise<void> {
    if (this.ended) throw callEnded()
    if (this.tryHold(bytes)) return
    const wanted = Math.max(bytes, reserve)
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal))
        return
      }
      let settled = false
      let leave: (() => void) | null = null
      const finish = (): boolean => {
        if (settled) return false
        settled = true
        signal?.removeEventListener('abort', onAbort)
        this.leaveQueue = null
        return true
      }
      const onAbort = (): void => {
        if (!finish()) return
        leave?.()
        reject(signal ? abortReason(signal) : callEnded())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.leaveQueue = () => {
        if (!finish()) return
        leave?.()
        reject(callEnded())
      }
      leave = this.budget.enqueue(wanted, () => {
        if (!finish()) return
        this.set(0, wanted)
        resolve()
      })
    })
  }

  /** The answer has been read whole: give back what it did not need. */
  settle(bytes: number): void {
    if (this.large > bytes) this.set(0, bytes)
  }

  /** Take over what `other` holds: a shared stream is read before its call is known. */
  adopt(other: ResponseLease): void {
    const { small, large } = other
    other.set(0, 0)
    if (!this.ended) this.set(this.small + small, this.large + large)
  }

  /**
   * Hold the size an answer has on the wire until {@link release}. `drop`
   * closes the client; it runs only if the client stops reading while other
   * answers wait.
   */
  async send(bytes: number, drop: () => void): Promise<void> {
    const size = bytes + SEND_OVERHEAD_BYTES
    if (this.large > 0) this.set(0, size)
    else await this.hold(size, size)
    this.budget.watch(this, drop)
  }

  /** The client took a slice. */
  progress(): void {
    this.budget.progressed(this)
  }

  /** Give everything back. Safe to call more than once; the lease holds nothing after it. */
  release(): void {
    if (this.ended) return
    this.ended = true
    this.budget.unwatch(this)
    this.leaveQueue?.()
    this.set(0, 0)
  }

  private set(small: number, large: number): void {
    const bySmall = small - this.small
    const byLarge = large - this.large
    if (bySmall === 0 && byLarge === 0) return
    this.small = small
    this.large = large
    this.budget.count(bySmall, byLarge)
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('request aborted')
}
