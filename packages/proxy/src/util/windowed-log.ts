const WINDOW_MS = 10_000

/**
 * A log for something a caller can cause as often as it likes: at most one
 * line per 10 seconds, carrying the count so far. `line` is given that count.
 */
export function windowedLog(
  // eslint-disable-next-line no-console -- operational error logging
  log: (line: string) => void = console.error,
  now: () => number = Date.now,
): (line: (count: number) => string) => void {
  let count = 0
  let lastAt: number | null = null
  return (line) => {
    count++
    const at = now()
    if (lastAt !== null && at - lastAt < WINDOW_MS) return
    lastAt = at
    log(line(count))
  }
}
