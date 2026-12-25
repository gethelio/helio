import { createHash } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { boundStoredInput, MAX_STORED_INPUT_BYTES } from './stored-input.js'

/** `{"content":"xxx"}` of exactly `bytes` bytes. */
function contentOf(bytes: number): Record<string, unknown> {
  return { content: 'x'.repeat(bytes - '{"content":""}'.length) }
}

describe('boundStoredInput', () => {
  it('keeps 64 KiB whole and truncates one byte more', () => {
    const whole = contentOf(MAX_STORED_INPUT_BYTES)
    expect(boundStoredInput(whole)).toEqual({ json: JSON.stringify(whole) })

    const over = contentOf(MAX_STORED_INPUT_BYTES + 1)
    expect(boundStoredInput(over)).toEqual({
      json: '{}',
      truncation: {
        bytes: MAX_STORED_INPUT_BYTES + 1,
        sha256: createHash('sha256').update(JSON.stringify(over)).digest('hex'),
        omitted_fields: 1,
      },
    })
  })

  it('counts bytes, not characters', () => {
    const input = { content: '\u20ac'.repeat(MAX_STORED_INPUT_BYTES / 3) }
    expect(JSON.stringify(input).length).toBeLessThan(MAX_STORED_INPUT_BYTES)

    expect(boundStoredInput(input).truncation?.bytes).toBeGreaterThan(MAX_STORED_INPUT_BYTES)
  })

  it('keeps the small fields beside a large one, in their order', () => {
    const { json, truncation } = boundStoredInput({
      path: '/srv/report.txt',
      content: 'x'.repeat(100_000),
      amount: 12.5,
      options: { overwrite: true },
    })

    expect(json).toBe('{"path":"/srv/report.txt","amount":12.5,"options":{"overwrite":true}}')
    expect(truncation?.omitted_fields).toBe(1)
  })

  it('keeps a field of 4 KiB with its name and omits a larger one', () => {
    const { json } = boundStoredInput({
      fits: 'x'.repeat(4_096 - 'fits'.length - 2),
      over: 'x'.repeat(4_096 - 'over'.length - 1),
      content: 'x'.repeat(100_000),
    })

    expect(Object.keys(JSON.parse(json) as object)).toEqual(['fits'])
  })

  it('keeps at most 64 fields and 32 KiB, however many there are', () => {
    const many = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, i) => [`key_${String(i)}`, 'value']),
    )
    const small = boundStoredInput(many)
    expect(Object.keys(JSON.parse(small.json) as object)).toHaveLength(64)
    expect(small.truncation?.omitted_fields).toBe(10_000 - 64)

    const wide = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`key_${String(i)}`, 'x'.repeat(3_000)]),
    )
    const { json } = boundStoredInput(wide)
    expect(Buffer.byteLength(json)).toBeGreaterThan(28 * 1_024)
    expect(Buffer.byteLength(json)).toBeLessThan(33 * 1_024)
  })

  it('counts a field name against the bound', () => {
    const { json } = boundStoredInput({ ['k'.repeat(5_000)]: 1, content: 'x'.repeat(100_000) })
    expect(json).toBe('{}')
  })

  it('keeps an own __proto__ field as data', () => {
    const input = JSON.parse(`{"__proto__":{"a":1},"content":"${'x'.repeat(100_000)}"}`) as Record<
      string,
      unknown
    >
    expect(boundStoredInput(input).json).toBe('{"__proto__":{"a":1}}')
  })
})
