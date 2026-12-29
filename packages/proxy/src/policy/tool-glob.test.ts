import { describe, it, expect } from 'vitest'
import { compileBudgets } from '../budget/parser.js'
import { compilePolicies } from './parser.js'

// ---------------------------------------------------------------------------
// The one glob builder behind rules, install rules and budget contributors.
// Each case goes through the public compilers, so none can keep its own.
// ---------------------------------------------------------------------------

type Test = (name: string) => boolean

function matchers(glob: string): Readonly<Record<string, Test>> {
  const { policy } = compilePolicies({
    default: 'allow',
    dry_run: false,
    rules: [{ match: { tool: glob }, action: 'deny' }],
    install: { default: 'allow', rules: [{ match: { name: glob }, action: 'deny_install' }] },
  })
  const [budget] = compileBudgets([
    {
      name: 'pot',
      limit: 1,
      currency: 'USD',
      window: '1h',
      key: 'global',
      on_exceed: 'deny',
      contributors: [{ match: { tool: glob }, field: '$.amount' }],
    },
  ])
  const rule = policy.rules[0]?.match.tool
  const install = policy.install?.rules[0]?.match.name
  const contributor = budget?.contributors[0]?.match.tool
  if (!rule || !install || !contributor) throw new Error('expected three matchers')
  return {
    rule: (name) => rule.test(name),
    install: (name) => install.test(name),
    budget: (name) => contributor.test(name),
  }
}

describe.each(['rule', 'install', 'budget'])('tool globs in a %s', (kind) => {
  const matches = (glob: string, name: string): boolean | undefined => matchers(glob)[kind]?.(name)

  it.each(['*', '**', '***', '****'])('%s alone matches every name', (glob) => {
    for (const name of [
      'send_email',
      'github/create_issue',
      '@scope/pkg',
      'a/b/c',
      '.hidden',
      '..',
      '../up',
      'a/../b',
      '/',
      '\nlead',
      'mid\ndle',
    ]) {
      expect(matches(glob, name), JSON.stringify(name)).toBe(true)
    }
  })

  it('keeps a * inside a longer glob from crossing a slash', () => {
    expect(matches('read_*', 'read_file')).toBe(true)
    expect(matches('read_*', 'read_a/delete_b')).toBe(false)
    expect(matches('github/*', 'github/create_issue')).toBe(true)
    expect(matches('github/*', 'github/a/b')).toBe(false)
    expect(matches('github/**', 'github/a/b')).toBe(true)
    expect(matches('*_delete', 'team/x_delete')).toBe(false)
  })

  it('lets a ** cross a slash only as a whole segment', () => {
    for (const name of ['delete_x', 'team/delete_x', 'a/b/delete_x']) {
      expect(matches('**/delete_*', name), name).toBe(true)
    }
    expect(matches('**delete_*', 'team/delete_x')).toBe(false)
    expect(matches('delete_**', 'delete_a/b')).toBe(false)
  })

  it('reads an escaped star as the name "*", not as every name', () => {
    expect(matches('\\*', '*')).toBe(true)
    expect(matches('\\*', 'send_email')).toBe(false)
  })
})
