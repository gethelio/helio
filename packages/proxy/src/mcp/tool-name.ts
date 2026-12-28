/**
 * Longest `params.name` a `tools/call` may carry, in characters. The name is a
 * key: audit rows, limiter buckets and per-session evidence are all held under
 * it, so an unbounded name is stored and read back many times over.
 */
export const MAX_TOOL_NAME_LENGTH = 1_024

/** Stands in for a longer name wherever one would be recorded. */
export const TOOL_NAME_TOO_LONG = '<tool_name_too_long>'
