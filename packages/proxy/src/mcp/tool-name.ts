/**
 * Longest `params.name` a `tools/call` may carry, in characters. The name is a
 * key: audit rows, limiter buckets and per-session evidence are all held under
 * it, so an unbounded name is stored and read back many times over.
 */
export const MAX_TOOL_NAME_LENGTH = 1_024

/** Stands in for a longer name wherever one would be recorded. */
export const TOOL_NAME_TOO_LONG = '<tool_name_too_long>'

/** Stands in for a malformed name wherever one would be recorded. */
export const TOOL_NAME_MALFORMED = '<tool_name_malformed>'

const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/u
const DOT_SEGMENT = /(?:^|\/)\.{1,2}(?:\/|$)/

/**
 * Whether a tool or package name can slip past a rule that covers the tool it
 * ends up running: it holds a control character or a Unicode line or
 * paragraph separator, starts or ends with whitespace, or has a `.` or `..`
 * segment. Globs miss some of these names, and an upstream that trims or
 * resolves names would run the tool that the rule denies.
 */
export function isMalformedName(name: string): boolean {
  return CONTROL_CHARACTER.test(name) || name !== name.trim() || DOT_SEGMENT.test(name)
}

/** Whether a call may carry this name; every door refuses the others before any rule. */
export function isCallableName(name: string): boolean {
  return name !== '' && name.length <= MAX_TOOL_NAME_LENGTH && !isMalformedName(name)
}
