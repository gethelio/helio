/**
 * Longest `params.name` a `tools/call` may carry, in characters. The name is a
 * key: audit rows, limiter buckets and per-session evidence are all held under
 * it, so an unbounded name is stored and read back many times over.
 */
export const MAX_TOOL_NAME_LENGTH = 1_024

/** Stands in for a longer name wherever one would be recorded. */
export const TOOL_NAME_TOO_LONG = '<tool_name_too_long>'

/** Stands in for a name with a control character wherever one would be recorded. */
export const TOOL_NAME_CONTROL_CHARACTER = '<tool_name_control_character>'

const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/u

/**
 * Whether a tool or package name holds a control character or a Unicode line
 * or paragraph separator. Globs do not match some names with a line break, so
 * a deny rule could miss one that an upstream then trims to a real tool name.
 */
export function hasControlCharacter(name: string): boolean {
  return CONTROL_CHARACTER.test(name)
}
