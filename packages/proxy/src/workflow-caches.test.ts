/**
 * `release.yml` restores and saves no GitHub Actions cache. A cache is shared
 * with the CI runs on `main`, so whatever wrote to it there would end up in
 * the npm package, the Docker image or the SBOM of a release. The other
 * workflows publish nothing and may cache.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'

const REPO_ROOT = join(import.meta.dirname, '../../..')

/** The inputs that turn a cache on: setup actions, then the Docker build. */
const CACHE_INPUTS = ['cache', 'cache-from', 'cache-to'] as const

/** Actions that cache unless told not to, with the input that says so. */
const CACHES_BY_DEFAULT: Readonly<Record<string, string>> = {
  'docker/setup-qemu-action': 'cache-image',
  'docker/setup-buildx-action': 'cache-binary',
}

/** The keys this test reads from a workflow file. */
interface Workflow {
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly Step[] }>>
}

interface Step {
  readonly name?: string
  readonly uses?: string
  readonly with?: Readonly<Record<string, unknown>>
}

/** What each step of a workflow caches, as `job: step (input)`. */
function cacheUses(source: string): readonly string[] {
  const { jobs } = yaml.load(source) as Workflow
  return Object.entries(jobs).flatMap(([job, { steps = [] }]) =>
    steps.flatMap((step) => {
      const label = `${job}: ${step.name ?? step.uses ?? 'unnamed step'}`
      if (step.uses?.startsWith('actions/cache')) return [`${label} (actions/cache)`]
      const optOut = CACHES_BY_DEFAULT[step.uses?.split('@')[0] ?? '']
      if (optOut !== undefined && step.with?.[optOut] !== false) return [`${label} (${optOut})`]
      return CACHE_INPUTS.filter((input) => {
        const value = step.with?.[input]
        return value !== undefined && value !== false && value !== ''
      }).map((input) => `${label} (${input})`)
    }),
  )
}

describe('workflow caches', () => {
  it('release.yml uses none', () => {
    const source = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
    expect(cacheUses(source)).toEqual([])
  })

  it('finds each way to turn a cache on', () => {
    const source = `
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - name: Node
        uses: actions/setup-node@v7
        with: { cache: pnpm }
      - name: Off
        uses: pnpm/action-setup@v4
        with: { cache: false }
      - uses: actions/cache/restore@v4
        with: { key: k, path: p }
      - name: QEMU
        uses: docker/setup-qemu-action@v3
      - name: Buildx
        uses: docker/setup-buildx-action@v4
        with: { cache-binary: false }
      - name: Image
        uses: docker/build-push-action@v7
        with: { cache-from: type=gha, cache-to: 'type=gha,mode=max' }
`
    expect(cacheUses(source)).toEqual([
      'build: Node (cache)',
      'build: actions/cache/restore@v4 (actions/cache)',
      'build: QEMU (cache-image)',
      'build: Image (cache-from)',
      'build: Image (cache-to)',
    ])
  })
})
