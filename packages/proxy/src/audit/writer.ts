/* eslint-disable no-console -- audit writer reports errors to stderr */
import { randomUUID } from 'node:crypto'
import { boundStoredInput, withTruncationMarker } from './stored-input.js'
import { withResponseMarker } from './stored-response.js'
import type { StoredResponse } from './stored-response.js'
import type { AuditRecordInput } from './types.js'
import type { AuditStore } from './store.js'

// ---------------------------------------------------------------------------
// AuditWriter — async buffered writer for audit records.
//
// Accepts records via push() and flushes them to the underlying AuditStore
// in batches. Flushing is triggered by a buffer size threshold or a periodic
// timer, whichever fires first. This ensures audit writes never block the
// request path while keeping write latency bounded.
// ---------------------------------------------------------------------------

/** Options for constructing an AuditWriter. */
export interface AuditWriterOptions {
  /** The underlying synchronous store to flush records into. */
  readonly store: AuditStore
  /** Max records before a flush is triggered (default: 50). */
  readonly bufferSize?: number
  /** Max milliseconds between flushes (default: 100). */
  readonly flushIntervalMs?: number
  /** Optional callback invoked when a record enters the in-memory buffer. */
  readonly onPush?: (record: AuditRecordInput, id: string) => void
  /**
   * Optional callback invoked after a record is successfully persisted. Its
   * `upstream_response` reads as it was stored.
   */
  readonly onPersist?: (record: AuditRecordInput, id: string) => void
  /** The hash of the config in force at construction; every record that leaves `config_sha256` nullish is stamped with the current value. */
  readonly configSha256?: string
}

/** A buffered entry: the pre-generated ID, the record, and its response as it will be stored. */
interface BufferEntry {
  readonly id: string
  readonly record: AuditRecordInput
  readonly response: StoredResponse
}

/**
 * Async buffered audit record writer.
 *
 * Records are pushed into an in-memory buffer and flushed to the AuditStore
 * in batches — either when the buffer reaches `bufferSize` or every
 * `flushIntervalMs`, whichever comes first.
 */
export class AuditWriter {
  private readonly store: AuditStore
  private readonly bufferSize: number
  private readonly onPush: ((record: AuditRecordInput, id: string) => void) | undefined
  private readonly onPersist: ((record: AuditRecordInput, id: string) => void) | undefined
  /**
   * The hash of the config file in force (issue #341), stamped onto every
   * record whose builder left `config_sha256` nullish. Seeded at
   * construction so no record is pushed unstamped before the first
   * `setConfigSha256`; replaced by the reload path once the new policy is
   * in force. Null only when the caller never had a hash (library
   * embeddings without a config file).
   */
  private configSha256: string | null
  private buffer: BufferEntry[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private flushSoonTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(options: AuditWriterOptions) {
    this.store = options.store
    this.bufferSize = options.bufferSize ?? 50
    this.onPush = options.onPush
    this.onPersist = options.onPersist
    this.configSha256 = options.configSha256 ?? null

    const intervalMs = options.flushIntervalMs ?? 100
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        if (this.buffer.length > 0) {
          this.flush()
        }
      }, intervalMs)
      this.timer.unref()
    }
  }

  /**
   * Push an audit record into the buffer. Returns immediately.
   *
   * A UUID is pre-generated so it can be shared with the SSE event bus
   * (via the onPush callback) and later reused at insert time.
   *
   * If the buffer reaches the configured threshold, a near-term async flush
   * is scheduled. This keeps request-path latency bounded even under bursty
   * write load.
   *
   * `serialized` is `upstream_response` as JSON where the caller has it.
   */
  push(input: AuditRecordInput, id: string = randomUUID(), serialized?: Buffer): void {
    if (this.closed) return
    this.enqueue(input, id, serialized)
    if (this.buffer.length >= this.bufferSize) {
      this.scheduleFlushSoon()
    }
  }

  /**
   * Push a record and schedule a high-priority async flush.
   *
   * Security-critical records (deny, break-glass, rate/spend blocks) use this
   * path so they are persisted on the next tick without blocking the request.
   * A fatal-process crash still invokes the crash-drain hook, which calls
   * `flush()` synchronously before exit.
   */
  pushImmediate(input: AuditRecordInput, id: string = randomUUID(), serialized?: Buffer): void {
    if (this.closed) return
    this.enqueue(input, id, serialized)
    this.scheduleFlushSoon()
  }

  /**
   * Replace the config hash every later record is stamped with. Called by
   * the reload path after the new policy is in force, before the reload's
   * own record is pushed, so the reload record and every call it governs
   * carry the new hash.
   */
  setConfigSha256(hash: string): void {
    this.configSha256 = hash
  }

  /**
   * Buffer a record. Its response is turned into the stored text here and not
   * at the flush: the answer stops being counted once the client has taken
   * it, and a buffer of parsed answers would hold them past that.
   */
  private enqueue(input: AuditRecordInput, id: string, serialized?: Buffer): void {
    const prepared = this.prepare(input)
    const { json, truncation } = this.store.prepareResponse(prepared, serialized)
    const record = {
      ...prepared,
      evidence_chain: withResponseMarker(prepared.evidence_chain, truncation),
    }
    this.buffer.push({ id, record: withStoredResponse(record, json), response: { json } })
    this.onPush?.(record, id)
  }

  /**
   * Ready a record for the buffer: bound its arguments, and stamp the active
   * config hash when its builder left the field nullish (a record that already
   * carries a hash is passed through). The result is what `onPush`, the store,
   * and `onPersist` see.
   *
   * The bound is applied here and not only at insert, because the request's
   * bytes stop being counted when the call ends: a buffer of full arguments
   * would hold them past that. The store applies it again for the records that
   * reach it without the writer, which changes nothing on these.
   */
  private prepare(record: AuditRecordInput): AuditRecordInput {
    const bounded = this.boundInput(record)
    return bounded.config_sha256 == null
      ? { ...bounded, config_sha256: this.configSha256 }
      : bounded
  }

  private boundInput(record: AuditRecordInput): AuditRecordInput {
    try {
      const { json, truncation } = boundStoredInput(record.tool_input)
      if (truncation === undefined) return record
      return {
        ...record,
        tool_input: JSON.parse(json) as Record<string, unknown>,
        evidence_chain: withTruncationMarker(record.evidence_chain, truncation),
      }
    } catch {
      // Arguments nested too deeply to serialize. A push runs on the request
      // path and must not fail the call, so the insert reports it instead.
      return record
    }
  }

  /**
   * Schedule a flush on the next tick, coalescing multiple calls into one.
   */
  private scheduleFlushSoon(): void {
    if (this.closed || this.flushSoonTimer !== null) return
    this.flushSoonTimer = setTimeout(() => {
      this.flushSoonTimer = null
      if (this.buffer.length > 0) {
        this.flush()
      }
    }, 0)
    this.flushSoonTimer.unref()
  }

  /** Flush all buffered records to the store in a single transaction. */
  flush(): void {
    if (this.buffer.length === 0) return

    const entries = this.buffer
    this.buffer = []

    try {
      this.store.insertBatch(
        entries.map((e) => e.record),
        (_record, err) => {
          console.error('[helio] AuditWriter: failed to insert record:', err)
        },
        entries.map((e) => e.id),
        (record, id) => {
          this.onPersist?.(record, id)
        },
        entries.map((e) => e.response),
      )
    } catch (err) {
      // Transaction-level failure — log and continue
      console.error('[helio] AuditWriter: batch flush failed:', err)
    }
  }

  /** Flush remaining records, stop the timer, and close the underlying store. */
  close(): void {
    if (this.closed) return
    this.closed = true

    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.flushSoonTimer !== null) {
      clearTimeout(this.flushSoonTimer)
      this.flushSoonTimer = null
    }

    this.flush()
    this.store.close()
  }
}

/** The record with its response behind a getter, so that only the stored text is held. */
function withStoredResponse(record: AuditRecordInput, json: string | null): AuditRecordInput {
  return Object.defineProperty({ ...record }, 'upstream_response', {
    enumerable: true,
    get: (): unknown => (json === null ? null : (JSON.parse(json) as unknown)),
  })
}
