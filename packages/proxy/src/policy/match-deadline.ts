import { closeSync, openSync } from 'node:fs'
import { devNull } from 'node:os'
import { createContext, Script } from 'node:vm'

// ---------------------------------------------------------------------------
// Match deadline: the time limit on matching config patterns against values
// that a caller, an adapter or an upstream chose.
// ---------------------------------------------------------------------------

/**
 * Longest one evaluation may spend matching, in milliseconds.
 *
 * An ordinary evaluation takes microseconds, and a linear regex over the
 * largest accepted body a few milliseconds.
 */
export const MATCH_DEADLINE_MS = 100

/**
 * Why matching ended without an answer. `timeout`: it passed the deadline.
 * `error`: it threw, as a regex does when a long value overflows its
 * backtrack stack. `no_descriptors`: it was not started, because the process
 * has too few free file descriptors to keep a time limit.
 */
export type MatchStopCause = 'timeout' | 'error' | 'no_descriptors'

/** How matching ended without an answer. */
export interface MatchStop {
  readonly cause: MatchStopCause
  /** The error's name, for `error`. Never its message, which may hold the value. */
  readonly error?: string
}

/** The caller's reason for a refusal, by cause. */
export const MATCH_STOP_REASON: Readonly<Record<MatchStopCause, string>> = {
  timeout: `Policy evaluation did not finish within ${String(MATCH_DEADLINE_MS)} ms`,
  error: 'Policy evaluation failed on a value in this call',
  no_descriptors: 'Policy evaluation could not start: Helio is out of resources',
}

const REWRITE =
  'Rewrite its regex or glob: no alternatives that overlap inside a repeated group, ' +
  'no unanchored repetition, at most one "*" in a glob.'

/**
 * The operator's line for a refused call: names the config entry, never the
 * value, which may hold secrets.
 */
export function matchStopWarning(entry: string, stop: MatchStop): string {
  switch (stop.cause) {
    case 'timeout':
      return `[helio] Warning: ${entry} did not finish matching within ${String(MATCH_DEADLINE_MS)} ms, denying request. ${REWRITE}`
    case 'error':
      return `[helio] Warning: ${entry} failed while matching (${stop.error ?? 'unknown error'}), denying request. ${REWRITE}`
    case 'no_descriptors':
      return (
        '[helio] Warning: too few free file descriptors to evaluate a call, denying request. ' +
        'Raise the descriptor limit, or limit the connections to Helio.'
      )
  }
}

// ---------------------------------------------------------------------------
// Running under the limit
// ---------------------------------------------------------------------------

const slot: { run: (() => unknown) | undefined } = { run: undefined }
const context = createContext(slot)
const script = new Script('run()')

/**
 * Descriptors that must be free before a limited run. The run itself needs
 * up to four (on Linux); the rest covers what other threads open meanwhile.
 */
const SPARE_DESCRIPTORS = 8

/**
 * Whether a limited run can start. Node ends the process, with no error to
 * catch, when it cannot create the event loop that keeps the time limit, and
 * a client can use up the descriptors by opening connections.
 */
function hasSpareDescriptors(): boolean {
  const opened: number[] = []
  try {
    for (let i = 0; i < SPARE_DESCRIPTORS; i++) opened.push(openSync(devNull, 'r'))
    return true
  } catch {
    return false
  } finally {
    for (const descriptor of opened) closeSync(descriptor)
  }
}

/**
 * Run `match` and return its result, or `onStop(stop)` when it gave none.
 *
 * Regexes and globs backtrack, and for some patterns the time grows
 * exponentially with the length of the value. The match runs on the thread
 * that serves every request, so nothing on that thread can end it: a timer
 * would not fire. `node:vm` can, because its timeout is kept by another
 * thread. The load-time check in `parser.ts` finds only some slow patterns
 * and no globs, so this limit is the control and that check is the early
 * warning.
 *
 * `match` may be stopped at any point, so it must be synchronous and change
 * nothing that outlives it, except a marker that is written in one step.
 * `onStop` must choose the outcome that refuses the call: "no match" would
 * skip a deny rule, and "match" would trigger an allow rule.
 *
 * A call made inside another runs under the outer limit alone, and its own
 * `onStop` is not used: two `node:vm` limits that end together can cancel
 * each other, and the match then runs without one.
 *
 * One run costs about 100 microseconds. Wrap a whole evaluation, never one
 * pattern of many.
 */
export function withMatchDeadline<T>(
  match: () => T,
  onStop: (stop: MatchStop) => T,
  timeoutMs: number = MATCH_DEADLINE_MS,
): T {
  if (slot.run) return match()
  if (!hasSpareDescriptors()) return onStop({ cause: 'no_descriptors' })
  slot.run = match
  let stop: MatchStop
  try {
    return script.runInContext(context, { timeout: timeoutMs }) as T
  } catch (err) {
    const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown }
    stop =
      code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        ? { cause: 'timeout' }
        : { cause: 'error', ...(typeof name === 'string' && { error: name }) }
  } finally {
    slot.run = undefined
  }
  return onStop(stop)
}
