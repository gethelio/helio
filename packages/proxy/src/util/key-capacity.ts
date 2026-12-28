import { heapLimitBytes } from './heap.js'
import { windowedLog } from './windowed-log.js'

const KEYS_PER_STEP = 10_000
const HEAP_STEP_BYTES = 512 * 1_024 * 1_024

/** How often a full table looks for expired keys before it refuses a new one. */
const SWEEP_INTERVAL_MS = 1_000

/**
 * How many keys one limiter table may hold: 10,000 for every 512 MiB of heap.
 * Callers choose their session ids, so without a bound the table is theirs to
 * grow.
 */
export function limiterKeyCapacity(heapBytes: number = heapLimitBytes()): number {
  return Math.max(1, Math.floor((KEYS_PER_STEP * heapBytes) / HEAP_STEP_BYTES))
}

/** Options for {@link KeyCapacity}. */
export interface KeyCapacityOptions {
  /** What the table counts, for the operator log, e.g. `rate limits`. */
  readonly label: string
  /** Most keys held at once. Default: {@link limiterKeyCapacity}. */
  readonly maxKeys?: number
  readonly now: () => number
  readonly size: () => number
  /** Drop every key whose window has passed. */
  readonly sweep: () => void
  /** Operator log. Defaults to stderr. */
  readonly log?: (line: string) => void
}

/**
 * The bound on a limiter table. A full table refuses calls that need a NEW
 * key. It never drops one to make room: that would hand a caller back a limit
 * it had already spent.
 */
export class KeyCapacity {
  readonly maxKeys: number
  private readonly log: ReturnType<typeof windowedLog>
  private sweptAtMs = -Infinity

  constructor(private readonly options: KeyCapacityOptions) {
    this.maxKeys = options.maxKeys ?? limiterKeyCapacity()
    this.log = windowedLog(options.log)
  }

  /** Whether there is no room for one more key. Expired keys are cleared first. */
  isFull(): boolean {
    const { now, size, sweep, label } = this.options
    if (size() < this.maxKeys) return false
    const at = now()
    if (at - this.sweptAtMs >= SWEEP_INTERVAL_MS) {
      this.sweptAtMs = at
      sweep()
      if (size() < this.maxKeys) return false
    }
    this.log(
      (count) =>
        `[helio] Refused a call that needs a new key: ${label} already track ` +
        `${String(this.maxKeys)} keys, the most this heap size allows (${String(count)} so far). ` +
        'Keys already tracked are unaffected.',
    )
    return true
  }
}

/** What an agent is told when a call cannot be counted, and so cannot be allowed. */
export function capacitySuggestion(label: string): string {
  return (
    `Helio already tracks the most keys it can for ${label}, and a call that cannot be counted ` +
    'is refused. Keep using a session that already made calls, or retry later.'
  )
}
