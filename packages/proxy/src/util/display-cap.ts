const DISPLAY_CAP_CHARS = 256

/** Shorten a caller-supplied string for a log line or an error message. */
export function displayCap(value: string): string {
  if (value.length <= DISPLAY_CAP_CHARS) return value
  return `${value.slice(0, DISPLAY_CAP_CHARS)}… (truncated)`
}
