import picomatch from 'picomatch'
import type { ToolMatcher } from './types.js'

// ---------------------------------------------------------------------------
// Tool-name globs: the one builder behind `match.tool`, the install rules'
// `match.name` and the budget contributors' `match.tool`.
// ---------------------------------------------------------------------------

/** The globs that stand for every name when they are the whole pattern. */
const EVERY_NAME: ReadonlySet<string> = new Set(['*', '**'])

/**
 * Compile a glob over tool or package names. Throws what picomatch throws.
 *
 * picomatch matches file paths: its `*` stops at a slash, and neither `*` nor
 * `**` matches `..`. A rule on `*` would then skip a tool called
 * `github/create_issue`, so the two globs that mean "any" never reach it.
 * Inside a longer glob `*` still stops at a slash: letting it cross one would
 * widen the allow rules of existing configs.
 */
export function compileToolGlob(pattern: string): ToolMatcher {
  if (EVERY_NAME.has(pattern)) return { pattern, test: () => true }
  const test = picomatch(pattern, { dot: true })
  return { pattern, test }
}
