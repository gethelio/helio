import { spawnSync } from 'node:child_process'
import { describe, it, expect } from 'vitest'
import { MATCH_DEADLINE_MS, withMatchDeadline } from './match-deadline.js'

/** A match that would run for hours: exponential in the length of the value. */
const stall = (): string => String(/^(\w|\d)+$/.test(`${'1'.repeat(60)}!`))

/** Run a module body in a process of its own, killed after 10 s. */
function inChild(body: string, before = '') {
  const module = new URL('./match-deadline.ts', import.meta.url).href
  const code = `import { withMatchDeadline } from ${JSON.stringify(module)}\n${body}`
  return spawnSync(
    'bash',
    ['-c', `${before}exec "$0" --input-type=module -e "$1"`, process.execPath, code],
    { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' },
  )
}

describe('withMatchDeadline', () => {
  it('returns what the match returns', () => {
    expect(
      withMatchDeadline(
        () => 'matched',
        () => 'late',
      ),
    ).toBe('matched')
  })

  it('stops a match that runs past the deadline', () => {
    const start = performance.now()
    const result = withMatchDeadline(stall, () => 'late')
    const elapsed = performance.now() - start
    expect(result).toBe('late')
    expect(elapsed).toBeGreaterThanOrEqual(MATCH_DEADLINE_MS * 0.9)
    expect(elapsed).toBeLessThan(5_000)
  })

  it('works again after a deadline', () => {
    withMatchDeadline(stall, () => 'late')
    expect(
      withMatchDeadline(
        () => 1,
        () => 2,
      ),
    ).toBe(1)
  })

  it('reports a match that throws, and works again', () => {
    const stop = withMatchDeadline<unknown>(
      () => {
        throw new RangeError('from the match')
      },
      (result) => result,
    )
    expect(stop).toEqual({ cause: 'error', error: 'RangeError' })
    expect(
      withMatchDeadline(
        () => 'matched',
        () => 'stopped',
      ),
    ).toBe('matched')
  })

  // Two node:vm limits that end together can cancel each other, so a nested
  // run must not start a second one.
  // Two node:vm limits that end together can cancel each other, so a nested
  // run must not start a second one. In a child: a lost limit never returns.
  it('stops nested runs at the outer limit, even when both limits would end together', () => {
    const child = inChild(`
      const stall = () => /^(\\w|\\d)+$/.test('1'.repeat(60) + '!')
      const seen = new Set()
      for (let run = 0; run < 10; run++) {
        const start = performance.now()
        seen.add(withMatchDeadline(
          () => {
            while (performance.now() - start < 20.4);
            withMatchDeadline(stall, () => 'inner stopped', 20)
            return stall()
          },
          (stop) => 'outer ' + stop.cause,
          40,
        ))
      }
      console.log([...seen].join(' '))
    `)
    expect(child.signal).toBeNull()
    expect(child.stdout.trim()).toBe('outer timeout')
  }, 15_000)

  it.skipIf(process.platform === 'win32')(
    'refuses instead of aborting the process when no descriptor is free',
    () => {
      const child = inChild(
        `
        import { openSync, closeSync } from 'node:fs'
        const run = () => withMatchDeadline(() => 'matched', (stop) => stop.cause)
        const seen = [run()]
        const open = []
        try { for (;;) open.push(openSync('/dev/null', 'r')) } catch {}
        seen.push(run())
        for (const descriptor of open) closeSync(descriptor)
        seen.push(run())
        console.log(seen.join(' '))
        `,
        'ulimit -n 64 && ',
      )
      expect(child.signal).toBeNull()
      expect(child.stdout.trim()).toBe('matched no_descriptors matched')
    },
    15_000,
  )
})
