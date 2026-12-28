import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { AuditStore } from './store.js'
import { AuditWriter } from './writer.js'
import type { AuditRecord } from './types.js'
import { boundStoredResponse, MAX_STORED_RESPONSE_BYTES } from './stored-response.js'
import { dependencyFactOf } from '../policy/simulate/context.js'
import { mcpRow } from '../__tests__/helpers/simulation-rows.js'

const envelopeOf = (result: unknown): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id: 1,
  result,
})

/** An envelope that serializes to exactly `bytes`. */
function envelopeOfSize(bytes: number): Record<string, unknown> {
  const empty = JSON.stringify(envelopeOf({ text: '' })).length
  return envelopeOf({ text: 'a'.repeat(bytes - empty) })
}

describe('boundStoredResponse', () => {
  it('keeps a response of exactly the limit whole and truncates one byte more', () => {
    const at = envelopeOfSize(MAX_STORED_RESPONSE_BYTES)
    expect(boundStoredResponse(at)).toEqual({ json: JSON.stringify(at) })

    const over = envelopeOfSize(MAX_STORED_RESPONSE_BYTES + 1)
    const text = JSON.stringify(over)
    const stored = boundStoredResponse(over)
    expect(JSON.parse(stored.json ?? '')).toEqual(envelopeOf({}))
    expect(stored.truncation).toEqual({
      bytes: MAX_STORED_RESPONSE_BYTES + 1,
      sha256: createHash('sha256').update(text).digest('hex'),
    })
  })

  it('counts bytes and not characters', () => {
    const body = envelopeOf({ text: 'é'.repeat(MAX_STORED_RESPONSE_BYTES / 2) })
    expect(boundStoredResponse(body).truncation).toBeDefined()
  })

  it('uses the bytes it is given instead of serializing again', () => {
    const body = envelopeOf({ ok: true })
    const stored = boundStoredResponse(body, Buffer.from('{"given":1}'))
    expect(stored).toEqual({ json: '{"given":1}' })
  })

  it('keeps the envelope and the small fields of a large result or error', () => {
    const big = 'a'.repeat(MAX_STORED_RESPONSE_BYTES)
    const result = boundStoredResponse(envelopeOf({ isError: false, big, note: 'kept' }))
    expect(JSON.parse(result.json ?? '')).toEqual(envelopeOf({ isError: false, note: 'kept' }))
    const error = boundStoredResponse({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'no', data: big },
    })
    expect(JSON.parse(error.json ?? '')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: 'no' },
    })
  })

  it('keeps the small fields of a bare tool result', () => {
    const body = { isError: true, content: ['a'.repeat(MAX_STORED_RESPONSE_BYTES)] }
    expect(JSON.parse(boundStoredResponse(body).json ?? '')).toEqual({ isError: true })
  })

  it('never stores more than the fields it promises', () => {
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`f${String(i)}`, 'b'.repeat(2_000)]),
    )
    const stored = boundStoredResponse(envelopeOf(many))
    expect(stored.json?.length).toBeLessThan(33 * 1_024)
  })

  it('says so when a response cannot be written as JSON', () => {
    const deep: unknown = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000))
    expect(boundStoredResponse(deep)).toEqual({ json: null, truncation: { unserializable: true } })
  })
})

describe('a large response in the audit trail', () => {
  function write(record: Partial<AuditRecord>, includeResponses = true): AuditRecord {
    const store = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses,
      cleanupIntervalMs: 0,
    })
    const writer = new AuditWriter({ store, flushIntervalMs: 0 })
    writer.push(mcpRow(record))
    writer.flush()
    const [stored] = store.listForExport().records
    writer.close()
    if (!stored) throw new Error('nothing was stored')
    return stored
  }

  const big = 'a'.repeat(MAX_STORED_RESPONSE_BYTES)

  it('is marked on the record, beside what the record already carried', () => {
    const stored = write({
      upstream_response: envelopeOf({ big }),
      evidence_chain: { rate_limit: { allowed: true } },
    })
    expect(stored.upstream_response).toEqual(envelopeOf({}))
    expect(stored.evidence_chain).toMatchObject({
      rate_limit: { allowed: true },
      upstream_response_truncated: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
    })
  })

  it('is summarized from the whole answer when responses are not stored', () => {
    const response = envelopeOf({ content: [{ type: 'text', text: big }, { type: 'image' }] })
    const stored = write({ upstream_response: response, evidence_chain: null }, false)
    expect(stored.upstream_response).toEqual({
      success: true,
      has_error: false,
      error_code: null,
      content_types: ['image', 'text'],
      content_count: 2,
    })
    expect(stored.evidence_chain).toBeNull()
  })

  it.each([true, false])('gives simulation the same verdict (include_responses: %s)', (include) => {
    const outcomes: ReadonlyArray<Record<string, unknown>> = [
      envelopeOf({ ok: 1 }),
      { jsonrpc: '2.0', id: 1, error: { code: -1, message: 'no' } },
      { jsonrpc: '2.0', id: 1, error: 'just text' },
      { success: true },
      { success: false, has_error: true },
      { other: 1 },
    ]
    const padding = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`p${String(i)}`, big]))
    for (const outcome of outcomes) {
      for (const origin of ['mcp', 'adapter']) {
        const base = { origin, session_id: 's', block_reason: null, dry_run: false }
        const whole = write({ ...base, upstream_response: outcome }, include)
        const truncated = write({ ...base, upstream_response: { ...padding, ...outcome } }, include)
        expect(dependencyFactOf(truncated)).toBe(dependencyFactOf(whole))
      }
    }
  })

  it('is not held by the buffer, while both hooks can still read it', () => {
    const store = new AuditStore({
      path: ':memory:',
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const seen: unknown[] = []
    const writer = new AuditWriter({
      store,
      flushIntervalMs: 0,
      onPush: (record) => seen.push(record.upstream_response),
      onPersist: (record) => seen.push(record.upstream_response),
    })
    const body = envelopeOf({ ok: true })
    writer.push(mcpRow({ upstream_response: body }))
    // The caller goes on to use its answer; the record keeps what it was.
    body['result'] = 'changed later'
    writer.flush()
    writer.close()
    expect(seen[1]).toEqual(envelopeOf({ ok: true }))
  })

  it('leaves the row when the response cannot be written as JSON', () => {
    const deep: unknown = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000))
    const stored = write({ upstream_response: deep, tool_name: 'deep' })
    expect(stored).toMatchObject({
      tool_name: 'deep',
      upstream_response: null,
      evidence_chain: { upstream_response_truncated: { unserializable: true } },
    })
  })
})
