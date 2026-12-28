import { describe, it, expect } from 'vitest'
import { SseReader, readSseJsonRpcResponse as readWith } from './sse-parse.js'
import type { SsePart } from './sse-parse.js'
import { ResponseBudget } from './response-budget.js'
import { ResponseDiscardedError } from './discarded-response.js'
import type { JsonRpcResponse } from '../mcp/types.js'

const LIMIT = 100_000

async function readSseJsonRpcResponse(
  res: Response,
  requestId: string | number | null,
  budget = ResponseBudget.forMaxResponse(LIMIT),
): Promise<JsonRpcResponse> {
  const lease = budget.lease()
  try {
    return await readWith(res, requestId, { maxBytes: LIMIT, lease })
  } finally {
    lease.release()
  }
}

/** Feed text and return the whole events, as strings. */
function feed(reader: SseReader, text: string): Array<{ event: string; data: string }> {
  const events: Array<{ event: string; data: string }> = []
  for (const part of reader.push(Buffer.from(text))) {
    if (part.kind === 'event') events.push({ event: part.event, data: part.data.toString() })
  }
  return events
}

describe('SseReader', () => {
  it('emits a complete event on a blank-line boundary', () => {
    expect(feed(new SseReader(LIMIT), 'event: message\ndata: {"id":1}\n\n')).toEqual([
      { event: 'message', data: '{"id":1}' },
    ])
  })

  it('reassembles an event split across chunks', () => {
    const reader = new SseReader(LIMIT)
    expect(feed(reader, 'event: message\ndata: {"id":')).toEqual([])
    expect(feed(reader, '1}\n\n')).toEqual([{ event: 'message', data: '{"id":1}' }])
  })

  it('handles CRLF line endings', () => {
    expect(feed(new SseReader(LIMIT), 'event: message\r\ndata: {"id":1}\r\n\r\n')).toEqual([
      { event: 'message', data: '{"id":1}' },
    ])
  })

  it('accepts event/data fields with no space after colon', () => {
    expect(feed(new SseReader(LIMIT), 'event:message\ndata:{"id":1}\n\n')).toEqual([
      { event: 'message', data: '{"id":1}' },
    ])
  })

  it('joins several data lines and ignores comments, ids and retries', () => {
    expect(
      feed(new SseReader(LIMIT), ': hi\nid: 4\nretry: 9\ndata: a\ndata: b\ndata:\ndata: c\n\n'),
    ).toEqual([{ event: '', data: 'a\nb\n\nc' }])
  })

  it('skips a byte order mark at the start of the stream', () => {
    expect(feed(new SseReader(LIMIT), '\uFEFFdata: x\n\n')).toEqual([{ event: '', data: 'x' }])
  })

  it('yields data of exactly the limit and skips one byte more, then goes on', () => {
    const reader = new SseReader(10)
    const kinds = (text: string): string[] =>
      [...reader.push(Buffer.from(text))].map((part) => part.kind)
    expect(kinds('data: 0123456789\r\n\r\n')).toEqual(['event'])
    expect(kinds('data:0123456789\n\n')).toEqual(['event'])
    expect(kinds('data: 01234567890\n\n')).toEqual(['overflow', 'dropped'])
    expect(kinds('data:01234567890\n\n')).toEqual(['overflow', 'dropped'])
    expect(kinds('data: ok\n\n')).toEqual(['event'])
  })

  it('counts the data lines of one event together, and reports both of its ends', () => {
    const reader = new SseReader(1_000)
    const parts: SsePart[] = [...reader.push(Buffer.from('event: message\ndata: HEAD\n'))]
    for (let i = 0; i < 100; i++) {
      parts.push(...reader.push(Buffer.from(`data: ${'a'.repeat(100)}\n`)))
    }
    parts.push(...reader.push(Buffer.from('data: TAIL\n\n')))
    expect(parts.map((part) => part.kind)).toEqual(['overflow', 'dropped'])
    const [overflow, dropped] = parts
    expect(overflow?.event).toBe('message')
    expect(overflow?.kind === 'overflow' && overflow.head.toString()).toMatch(/^HEAD\na/)
    expect(dropped?.kind === 'dropped' && dropped.tail.toString()).toMatch(/TAIL$/)
    expect(reader.held).toBe(0)
  })

  it('does not blame the event for an over-long line that is not data', () => {
    const reader = new SseReader(10)
    expect(feed(reader, `: ${'c'.repeat(500)}\ndata: ok\n\n`)).toEqual([{ event: '', data: 'ok' }])
  })
})

describe('readSseJsonRpcResponse', () => {
  it('returns the message event matching the request id', async () => {
    const stream = new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('accepts default message events without an event line', async () => {
    const stream = new Response('data: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('returns JSON-RPC error responses with a matching id', async () => {
    const stream = new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"error":{"code":-32600,"message":"bad"}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32600, message: 'bad' },
    })
  })

  it('ignores non-message event types (e.g. server heartbeats)', async () => {
    const stream = new Response(
      'event: ping\ndata: {}\n\n' +
        'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('skips notification events and returns the matching response', async () => {
    const stream = new Response(
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
        'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('reads a response split across multiple stream chunks', async () => {
    const payload = 'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n'
    const encoder = new TextEncoder()
    const chunks = [payload.slice(0, 20), payload.slice(20)]
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(chunks[index]))
          index += 1
          return
        }
        controller.close()
      },
    })
    const stream = new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    const msg = await readSseJsonRpcResponse(stream, 7)
    expect(msg).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('throws when the stream closes without a matching response', async () => {
    const stream = new Response('event: message\ndata: {"jsonrpc":"2.0","method":"x"}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
    await expect(readSseJsonRpcResponse(stream, 7)).rejects.toThrow(/no JSON-RPC response/i)
  })

  it('returns an answer of exactly the limit and discards one byte more', async () => {
    const answer = (bytes: number): string => {
      const empty = JSON.stringify({ jsonrpc: '2.0', id: 7, result: '' })
      return JSON.stringify({ jsonrpc: '2.0', id: 7, result: 'a'.repeat(bytes - empty.length) })
    }
    const msg = await readSseJsonRpcResponse(new Response(`data: ${answer(LIMIT)}\n\n`), 7)
    expect(msg.id).toBe(7)
    await expect(
      readSseJsonRpcResponse(new Response(`data: ${answer(LIMIT + 1)}\n\n`), 7),
    ).rejects.toThrow(ResponseDiscardedError)
  })

  it('keeps characters whole when every chunk is one byte', async () => {
    const bytes = Buffer.from('data: {"jsonrpc":"2.0","id":7,"result":"é🌞"}\n\n')
    let at = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const byte = bytes[at++]
        if (byte === undefined) controller.close()
        else controller.enqueue(Uint8Array.of(byte))
      },
    })
    expect(await readSseJsonRpcResponse(new Response(body), 7)).toMatchObject({ result: 'é🌞' })
  })

  it('stops an event that never ends and cancels the upstream', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('data: '))
      },
      pull(controller) {
        controller.enqueue(Buffer.alloc(10_000, 97))
      },
      cancel() {
        cancelled = true
      },
    })
    await expect(readSseJsonRpcResponse(new Response(body), 7)).rejects.toThrow(
      ResponseDiscardedError,
    )
    expect(cancelled).toBe(true)
  })

  it('holds what the answer weighs and not the whole limit', async () => {
    const budget = ResponseBudget.forMaxResponse(LIMIT)
    const lease = budget.lease()
    const result = 'a'.repeat(70_000)
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 7, result })
    await readWith(new Response(`data: ${answer}\n\n`), 7, { maxBytes: LIMIT, lease })
    expect(budget.inFlight).toBe(answer.length)
    lease.release()
  })
})
