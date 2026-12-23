import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workflowFiles } from './workflow-files.js'

describe('workflowFiles', () => {
  it('lists the .yml and .yaml files and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-workflow-files-'))
    try {
      for (const name of ['d.YML', 'c.txt', 'b.yaml', 'a.yml', 'e.yml.bak']) {
        writeFileSync(join(dir, name), '')
      }
      expect(workflowFiles(dir)).toEqual(['a.yml', 'b.yaml'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
