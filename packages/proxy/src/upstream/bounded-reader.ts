import { ResponseDiscardedError } from './discarded-response.js'
import { SMALL_RESPONSE_BYTES } from './response-budget.js'
import type { ResponseLease } from './response-budget.js'

// ---------------------------------------------------------------------------
// Reading an upstream without trusting it: nothing here holds more bytes than
// the limit it is given, and each arriving byte is looked at once.
// ---------------------------------------------------------------------------

/** How much of either end of a skipped message is kept, to read its id from. */
const END_BYTES = 256

const LF = 10
const CR = 13

/** What every bounded read needs. */
export interface BoundedReadOptions {
  /** Largest accepted answer, in bytes after decompression. */
  readonly maxBytes: number
  /** Holds the bytes read; the caller releases it. */
  readonly lease: ResponseLease
  /** Ends a wait for room. */
  readonly signal?: AbortSignal
}

/** One growing buffer, so many tiny chunks cost their bytes and not an object each. */
export class ByteBuffer {
  private buffer: Buffer = Buffer.alloc(0)
  private used = 0

  constructor(private readonly maxBytes: number) {}

  get size(): number {
    return this.used
  }

  get capacity(): number {
    return this.buffer.length
  }

  get last(): number | undefined {
    return this.used > 0 ? this.buffer[this.used - 1] : undefined
  }

  /** Append a chunk the caller has checked fits. `expected` sizes the buffer once. */
  add(chunk: Uint8Array, expected = 0): void {
    const end = this.used + chunk.length
    if (end > this.buffer.length) {
      const wanted = Math.max(end, this.buffer.length * 2, 1_024, expected)
      const grown = Buffer.allocUnsafeSlow(Math.max(end, Math.min(wanted, this.maxBytes)))
      this.buffer.copy(grown, 0, 0, this.used)
      this.buffer = grown
    }
    this.buffer.set(chunk, this.used)
    this.used = end
  }

  /** Hand the bytes over and start again empty. */
  take(): Buffer {
    const bytes = this.buffer.subarray(0, this.used)
    this.buffer = Buffer.alloc(0)
    this.used = 0
    return bytes
  }
}

// ---------------------------------------------------------------------------
// A whole body
// ---------------------------------------------------------------------------

/** The length a response declares for the bytes it will read as, when that can be known. */
function declaredLength(res: Response): number | undefined {
  // On a compressed answer the header counts the bytes on the wire, which
  // says nothing about the bytes that come out.
  if (res.headers.has('content-encoding')) return undefined
  const length = res.headers.get('content-length')
  return length !== null && /^\d+$/.test(length) ? Number(length) : undefined
}

/**
 * Read a response body as text, counting it as it arrives. Throws
 * {@link ResponseDiscardedError} past `maxBytes`, and stops the upstream.
 */
export async function readBounded(res: Response, options: BoundedReadOptions): Promise<string> {
  const { maxBytes, lease, signal } = options
  if (!res.body) return ''
  const declared = declaredLength(res)
  if (declared !== undefined && declared > maxBytes) {
    await res.body.cancel().catch(() => undefined)
    throw ResponseDiscardedError.tooLarge(maxBytes)
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const buffer = new ByteBuffer(maxBytes)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const end = buffer.size + value.length
      if (end > maxBytes) throw ResponseDiscardedError.tooLarge(maxBytes)
      await lease.hold(end, declared ?? maxBytes, signal)
      // A declared size is a claim until its bytes come: only an answer that
      // already holds room for all of it gets a buffer for all of it.
      buffer.add(value, end > SMALL_RESPONSE_BYTES ? declared : 0)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  lease.settle(buffer.size)
  // TextDecoder and not Buffer#toString: it drops a byte order mark, as Response#text does.
  return new TextDecoder().decode(buffer.take())
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** What a {@link LineReader} makes of its bytes. */
export type LinePart =
  | { readonly kind: 'line'; readonly bytes: Buffer }
  /** The line being read is over the limit; the rest of it is skipped. */
  | { readonly kind: 'overflow'; readonly head: Buffer }
  /** The end of a line that overflowed. */
  | { readonly kind: 'dropped'; readonly tail: Buffer }

/**
 * Split a byte stream into lines of at most `maxBytes`, line ending excluded.
 * A longer line is skipped to its newline, holding only its two ends, so the
 * stream it came on stays usable.
 */
export class LineReader {
  private readonly buffer: ByteBuffer
  /** The last bytes of the line being skipped; null while none is. */
  private skipping: Buffer | null = null

  constructor(private readonly maxBytes: number) {
    // One more than the limit, for the CR of a CRLF ending.
    this.buffer = new ByteBuffer(maxBytes + 1)
  }

  /** Bytes of the unfinished line. */
  get held(): number {
    return this.buffer.size
  }

  *push(input: Uint8Array): Generator<LinePart> {
    const chunk = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    let at = 0
    while (at < chunk.length) {
      const newline = chunk.indexOf(LF, at)
      const ends = newline !== -1
      const piece = chunk.subarray(at, ends ? newline : chunk.length)
      at = ends ? newline + 1 : chunk.length

      if (this.skipping) {
        this.skipping = lastBytes(this.skipping, piece)
        if (ends) {
          const tail = this.skipping
          this.skipping = null
          yield { kind: 'dropped', tail }
        }
        continue
      }

      const size = this.buffer.size + piece.length
      if (!ends && size <= this.maxBytes + 1) {
        this.buffer.add(piece)
        continue
      }
      const last = piece.length > 0 ? piece[piece.length - 1] : this.buffer.last
      const length = ends && last === CR ? size - 1 : size
      if (length > this.maxBytes) {
        const before = this.buffer.take()
        const head = Buffer.concat([before.subarray(0, END_BYTES), piece.subarray(0, END_BYTES)])
        const tail = lastBytes(Buffer.from(before.subarray(-END_BYTES)), piece)
        if (!ends) this.skipping = tail
        yield { kind: 'overflow', head: head.subarray(0, END_BYTES) }
        if (ends) yield { kind: 'dropped', tail }
        continue
      }
      if (this.buffer.size === 0) {
        yield { kind: 'line', bytes: piece.subarray(0, length) }
      } else {
        this.buffer.add(piece)
        yield { kind: 'line', bytes: this.buffer.take().subarray(0, length) }
      }
    }
  }
}

/** The last {@link END_BYTES} of `before` followed by `piece`, copied out of both. */
export function lastBytes(before: Buffer, piece: Buffer): Buffer {
  return Buffer.from(Buffer.concat([before, piece.subarray(-END_BYTES)]).subarray(-END_BYTES))
}

/** The first {@link END_BYTES} of a message, copied out of it. */
export function firstBytes(bytes: Buffer): Buffer {
  return Buffer.from(bytes.subarray(0, END_BYTES))
}

// ---------------------------------------------------------------------------
// The id and kind of a message too long to parse
// ---------------------------------------------------------------------------

const ID_VALUE = String.raw`("(?:[^"\\]|\\.)*"|-?\d+)`
const VERSION = String.raw`"jsonrpc"\s*:\s*"2\.0"`
const ID_AT_START = new RegExp(
  String.raw`^\s*\{\s*(?:${VERSION}\s*,\s*)?"id"\s*:\s*${ID_VALUE}\s*,`,
)
// Exactly one closing brace before the end, so the id belongs to the message
// itself. Unescaped quotes cannot occur inside a JSON string, so text that
// merely looks like this does not match.
const ID_AT_END = new RegExp(String.raw`,\s*"id"\s*:\s*${ID_VALUE}\s*(?:,\s*${VERSION}\s*)?\}\s*$`)
// The members a server writes ahead of the method, in either order.
const METHOD_AT_START = new RegExp(
  String.raw`^\s*\{\s*(?:(?:${VERSION}|"id"\s*:\s*${ID_VALUE})\s*,\s*){0,2}"method"\s*:`,
)

function readId(match: RegExpExecArray | null): string | undefined {
  if (match?.[1] === undefined) return undefined
  try {
    return String(JSON.parse(match[1]))
  } catch {
    // An id no JSON parser accepts is no id. It must not throw: this runs
    // while reading a stream that other calls share.
    return undefined
  }
}

/** The top-level id in the first bytes of a JSON-RPC message, when it is there. */
export function idAtStart(head: Buffer): string | undefined {
  return readId(ID_AT_START.exec(head.toString()))
}

/** The top-level id in the last bytes of a JSON-RPC message, when it is there. */
export function idAtEnd(tail: Buffer): string | undefined {
  return readId(ID_AT_END.exec(tail.toString()))
}

/** Whether the first bytes of a JSON-RPC message show a method: it is no answer. */
export function methodAtStart(head: Buffer): boolean {
  return METHOD_AT_START.test(head.toString())
}
