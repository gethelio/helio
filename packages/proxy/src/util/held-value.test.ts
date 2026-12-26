import { describe, it, expect } from 'vitest'
import { HeldValue } from './held-value.js'

const parse = (text: string): unknown => JSON.parse(text)
/** `count` empty arrays: three bytes each on the wire, far more once parsed. */
const many = (count: number): string => '[],'.repeat(count) + '[]'

describe('HeldValue', () => {
  it.each([
    ['null', 4],
    ['"héllo"', 7],
    ['"日本"', 8],
    ['{"a":[1,2,{"b":null}],"__proto__":{"c":1}}', 42],
  ])('holds %s as its JSON text', (text, bytes) => {
    const held = HeldValue.of(parse(text))
    expect(held.bytes).toBe(bytes)
    expect(JSON.stringify(held.read())).toBe(text)
  })

  it('is a copy: neither the caller nor a reader can change it', () => {
    const source = { a: [1] }
    const held = HeldValue.of(source)
    source.a.push(2)
    ;(held.read() as { a: number[] }).a.push(3)
    expect(held.read()).toEqual({ a: [1] })
  })

  it('returns what JSON cannot carry as it was', () => {
    const cycle: Record<string, unknown> = { name: 'loop' }
    cycle['self'] = cycle
    const value = { when: new Date(5), set: new Set([1]), big: 10n, not: NaN, gone: undefined }
    expect(HeldValue.of(value).read()).toEqual(value)
    const read = HeldValue.of(cycle).read() as Record<string, unknown>
    expect(read['self']).toBe(read)
    expect(HeldValue.of(new Date(5)).bytes).toBe(64 * 1_024)
    expect(HeldValue.of(undefined).read()).toBeUndefined()
  })

  it('does not take a toJSON field a client sent for a method', () => {
    const held = HeldValue.of(parse(`{"toJSON":1,"x":[${many(10)}]}`))
    expect(held.bytes).toBeLessThan(100)
    expect(held.read()).toEqual(parse(`{"toJSON":1,"x":[${many(10)}]}`))
  })

  it.each([
    ['a number too large for a double', `[1e999,${many(100_000)}]`],
    ['nesting too deep to write back', '['.repeat(100_000) + ']'.repeat(100_000)],
  ])('counts %s by what it costs parsed', (_name, text) => {
    expect(HeldValue.of(parse(text)).bytes).toBeGreaterThan(6_000_000)
  })

  it('counts the strings and names of a value it has to hold parsed', () => {
    const name = 'n'.repeat(500_000)
    const value = parse(`{"${name}":"${'v'.repeat(500_000)}","x":1e999}`)
    expect(HeldValue.of(value).bytes).toBeGreaterThan(1_000_000)
  })
})
