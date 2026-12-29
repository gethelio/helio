import picomatch from 'picomatch'
import type { ToolMatcher } from './types.js'

// ---------------------------------------------------------------------------
// Tool-name globs: the one builder behind `match.tool`, the install rules'
// `match.name` and the budget contributors' `match.tool`.
// ---------------------------------------------------------------------------

/** A glob of stars alone, which stands for every name. */
const EVERY_NAME = /^\*+$/

/**
 * Compile a glob over tool or package names. Throws what picomatch throws.
 *
 * picomatch matches file paths, so its `*` stops at a slash. A rule on `*`
 * would then skip a tool called `github/create_issue`, so the globs that mean
 * "any" never reach picomatch. Inside a longer glob `*` still stops at a slash,
 * and `**` crosses one only as a whole path segment: letting them cross would
 * widen the allow rules of existing configs.
 */
export function compileToolGlob(pattern: string): ToolMatcher {
  if (EVERY_NAME.test(pattern)) return { pattern, test: () => true }
  const test = picomatch(pattern, { dot: true })
  return { pattern, test }
}
