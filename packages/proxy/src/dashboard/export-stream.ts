import { CSV_HEADER_LINE, recordToRow } from '../audit/csv.js'
import type { AuditRecord } from '../audit/types.js'

// ---------------------------------------------------------------------------
// Streamed audit exports: one record in memory at a time, and byte for byte
// the document that serializing every record at once would produce.
// ---------------------------------------------------------------------------

/** The chunks of `JSON.stringify([...records], null, 2)`. */
export function* jsonChunks(records: Iterable<AuditRecord>): Generator<string, void, undefined> {
  let first = true
  for (const record of records) {
    // Serialized as an array of one and stripped of its brackets, so the
    // record carries the indentation it has inside the whole array.
    yield (first ? '[\n' : ',\n') + JSON.stringify([record], null, 2).slice(2, -2)
    first = false
  }
  yield first ? '[]' : '\n]'
}

/** The chunks of `recordsToCsv([...records])`. */
export function* csvChunks(records: Iterable<AuditRecord>): Generator<string, void, undefined> {
  yield CSV_HEADER_LINE
  for (const record of records) yield `\n${recordToRow(record)}`
}

/** A chunk is sent once this much text is ready, so small records share one. */
const CHUNK_CHARS = 64 * 1_024

/** Encode text chunks as a byte stream, producing the next only when the client has taken the last. */
export function textStream(
  chunks: Generator<string, void, undefined>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder()
  return new ReadableStream(
    {
      pull(controller) {
        let text = ''
        while (text.length < CHUNK_CHARS) {
          const next = chunks.next()
          if (next.done) {
            if (text !== '') controller.enqueue(encoder.encode(text))
            controller.close()
            return
          }
          text += next.value
        }
        controller.enqueue(encoder.encode(text))
      },
      cancel() {
        chunks.return()
      },
    },
    // Nothing is read ahead of the client.
    { highWaterMark: 0 },
  )
}
