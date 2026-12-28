import { readdirSync } from 'node:fs'

// ---------------------------------------------------------------------------
// The workflow files the workflow invariant tests read (issue #529): one list,
// so both tests cover every workflow whichever extension it carries.
// ---------------------------------------------------------------------------

/**
 * The names in `dir` ending in `.yml` or `.yaml`, the two extensions GitHub
 * documents for workflow files, sorted. The extension must be lowercase, and
 * subdirectories are not searched.
 */
export function workflowFiles(dir: string): readonly string[] {
  return readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
}
