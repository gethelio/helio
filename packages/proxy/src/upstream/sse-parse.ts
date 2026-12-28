import type { JsonRpcResponse } from '../mcp/types.js'
import { ByteBuffer, LineReader, firstBytes, lastBytes } from './bounded-reader.js'
import type { BoundedReadOptions } from './bounded-reader.js'
import { ResponseDiscardedError } from './discarded-response.js'

const DATA_FIELD = Buffer.from('data:')
const EVENT_FIELD = Buffer.from('event:')
const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf])
const SPACE = 32
const LINE_FEED = Buffer.from('\n')

/** Longest event name kept. The two Helio acts on are far shorter. */
const MAX_EVENT_NAME_BYTES = 256

/** What an {@link SseReader} makes of its bytes. */
export type SsePart =
  | { readonly kind: 'event'; readonly event: string; readonly data: Buffer }
  /** The event being read is over the limit; the rest of it is skipped. */
  | { readonly kind: 'overflow'; readonly event: string; readonly head: Buffer }
  /** The end of an event that overflowed. */
  | { readonly kind: 'dropped'; readonly event: string; readonly tail: Buffer }

function startsWith(line: Buffer, field: Buffer): boolean {
  return line.length >= field.length && line.compare(field, 0, field.length, 0, field.length) === 0
}

/** A field's value: what follows the colon, without the one optional space. */
function valueOf(line: Buffer, field: Buffer): Buffer {
  return line.subarray(line[field.length] === SPACE ? field.length + 1 : field.length)
}

/**
 * Split an SSE byte stream into events whose data is at most `maxBytes`. A
 * longer event is skipped to its blank line and the stream goes on.
 */
export class SseReader {
  private readonly lines: LineReader
  private event = ''
  /** The first data line alone, so an event of one line is never copied. */
  private first: Buffer | null = null
  private joined: ByteBuffer | null = null
  /** The last data bytes of the event being skipped; null while none is. */
  private skipping: Buffer | null = null
  private inDataLine = false
  private atStart = true

  constructor(private readonly maxBytes: number) {
    this.lines = new LineReader(maxBytes + DATA_FIELD.length + 1)
  }

  /** Bytes of the unfinished event. */
  get held(): number {
    return this.lines.held + this.dataSize
  }

  private get dataSize(): number {
    return this.joined?.size ?? this.first?.length ?? 0
  }

  *push(chunk: Uint8Array): Generator<SsePart> {
    for (const part of this.lines.push(chunk)) {
      if (part.kind === 'line') {
        yield* this.line(part.bytes)
      } else if (part.kind === 'overflow') {
        // A comment or an unknown field may be as long as it likes: it is
        // skipped, and the event around it is unharmed.
        this.inDataLine = startsWith(part.head, DATA_FIELD)
        if (this.inDataLine) yield* this.data(valueOf(part.head, DATA_FIELD), true)
      } else if (this.inDataLine && this.skipping) {
        this.skipping = lastBytes(this.skipping, part.tail)
      }
    }
  }

  private *line(raw: Buffer): Generator<SsePart> {
    let line = raw
    if (this.atStart) {
      this.atStart = false
      if (startsWith(line, BYTE_ORDER_MARK)) line = line.subarray(BYTE_ORDER_MARK.length)
    }
    if (line.length === 0) {
      yield* this.end()
    } else if (startsWith(line, DATA_FIELD)) {
      yield* this.data(valueOf(line, DATA_FIELD), false)
    } else if (startsWith(line, EVENT_FIELD)) {
      this.event = valueOf(line, EVENT_FIELD).subarray(0, MAX_EVENT_NAME_BYTES).toString()
    }
  }

  private *data(value: Buffer, overlong: boolean): Generator<SsePart> {
    if (this.skipping) {
      this.skipping = lastBytes(this.skipping, value)
      return
    }
    const before = this.dataSize
    const size = before === 0 ? value.length : before + 1 + value.length
    if (overlong || size > this.maxBytes) {
      const held = this.takeData()
      const parts = before === 0 ? [value] : [firstBytes(held), LINE_FEED, firstBytes(value)]
      this.skipping = lastBytes(Buffer.alloc(0), value)
      yield { kind: 'overflow', event: this.event, head: firstBytes(Buffer.concat(parts)) }
      return
    }
    if (before === 0) {
      this.first = value
      return
    }
    if (!this.joined) {
      this.joined = new ByteBuffer(this.maxBytes)
      this.joined.add(this.first ?? Buffer.alloc(0))
      this.first = null
    }
    this.joined.add(LINE_FEED)
    this.joined.add(value)
  }

  private takeData(): Buffer {
    const data = this.joined?.take() ?? this.first ?? Buffer.alloc(0)
    this.first = null
    this.joined = null
    return data
  }

  private *end(): Generator<SsePart> {
    const event = this.event
    const tail = this.skipping
    this.event = ''
    this.skipping = null
    const data = this.takeData()
    if (tail) yield { kind: 'dropped', event, tail }
    else if (event || data.length > 0) yield { kind: 'event', event, data }
  }
}

/** Whether an event carries a JSON-RPC message: `message` is SSE's default type. */
function isMessage(event: string): boolean {
  return event === '' || event === 'message'
}

/**
 * Read a Streamable HTTP POST response whose body is an SSE stream, returning
 * the first `message` event that is a JSON-RPC response for `requestId`.
 *
 * Unlike the long-lived `sse` transport GET stream, the POST response stream
 * carries the reply and then closes. Server-initiated notifications (no `id`)
 * are ignored here. A message over the limit fails the call: this stream
 * exists to answer it.
 */
export async function readSseJsonRpcResponse(
  res: Response,
  requestId: string | number | null,
  options: BoundedReadOptions,
): Promise<JsonRpcResponse> {
  const { maxBytes, lease, signal } = options
  if (!res.body) {
    throw new Error('upstream SSE response had no body')
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const events = new SseReader(maxBytes)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      await lease.hold(Math.min(maxBytes, events.held + value.length), maxBytes, signal)
      for (const part of events.push(value)) {
        if (!isMessage(part.event)) continue
        if (part.kind !== 'event') throw ResponseDiscardedError.tooLarge(maxBytes)
        const message = parseMessage(part.data)
        if (message?.['id'] !== requestId) continue
        lease.settle(part.data.length)
        return message as unknown as JsonRpcResponse
      }
      if (events.held === 0) lease.settle(0)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }

  throw new Error(
    `upstream SSE stream closed with no JSON-RPC response for id ${String(requestId)}`,
  )
}

function parseMessage(data: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(data.toString())
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
