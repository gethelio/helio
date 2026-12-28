import { createHash } from 'node:crypto'

// ---------------------------------------------------------------------------
// The bound on stored upstream responses.
//
// The client gets its answer whole; only the audit copy is bounded. The bound
// is larger than the one on arguments (stored-input.ts), because the answer is
// the record of what the agent was given, and it keeps nearly all of them whole.
// ---------------------------------------------------------------------------

/** Largest serialized `upstream_response` stored whole. */
export const MAX_STORED_RESPONSE_BYTES = 256 * 1_024

const MAX_KEPT_FIELDS = 64
const MAX_KEPT_FIELD_BYTES = 4 * 1_024
const MAX_KEPT_TOTAL_BYTES = 32 * 1_024

/** Fields that say how the call went. They are kept ahead of any other. */
const OUTCOME_FIELDS: readonly string[] = ['jsonrpc', 'id', 'success', 'has_error']

/**
 * What was left out of a truncated `upstream_response`, stored as
 * `evidence_chain.upstream_response_truncated`. DTO: snake_case, because it is
 * part of the audit record.
 */
export type ResponseTruncation =
  | {
      /** Size of the whole response, serialized as JSON. */
      readonly bytes: number
      /** SHA-256 (lowercase hex) of that same JSON. */
      readonly sha256: string
    }
  /** The response could not be written as JSON, so none of it is stored. */
  | { readonly unserializable: true }

/** An `upstream_response` ready to store. */
export interface StoredResponse {
  /** The column's text; null when the record has no response. */
  readonly json: string | null
  /** Present only when something was left out. */
  readonly truncation?: ResponseTruncation
}

/**
 * The stored form of a response: whole up to 256 KiB. A larger one keeps its
 * JSON-RPC envelope and the small top-level fields of `result` or `error`; a
 * bare tool result keeps its own small fields. `serialized` is the body as
 * JSON where the caller has it already.
 */
export function boundStoredResponse(body: unknown, serialized?: Buffer): StoredResponse {
  let text: Buffer
  try {
    text = serialized ?? Buffer.from((JSON.stringify(body) as string | undefined) ?? 'null')
  } catch {
    return { json: null, truncation: { unserializable: true } }
  }
  if (text.length <= MAX_STORED_RESPONSE_BYTES) return { json: text.toString() }
  return {
    json: JSON.stringify(outline(body)),
    truncation: { bytes: text.length, sha256: createHash('sha256').update(text).digest('hex') },
  }
}

/** Add the truncation marker to a record's evidence chain, or return the chain as it is. */
export function withResponseMarker(
  chain: Record<string, unknown> | null,
  truncation: ResponseTruncation | undefined,
): Record<string, unknown> | null {
  return truncation === undefined ? chain : { ...chain, upstream_response_truncated: truncation }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function outline(body: unknown): unknown {
  if (!isObject(body)) return null
  if (!('jsonrpc' in body)) return smallFields(body)
  const { result, error, ...envelope } = body
  return {
    // Its presence is what makes this an envelope to every reader.
    jsonrpc: null,
    ...smallFields(envelope),
    ...(error !== undefined && { error: isObject(error) ? smallFields(error) : null }),
    ...(result !== undefined && { result: isObject(result) ? smallFields(result) : null }),
  }
}

/** The fields of up to 4 KiB each, at most 64 of them and 32 KiB in all. */
function smallFields(source: Record<string, unknown>): Record<string, unknown> {
  const names = [
    ...OUTCOME_FIELDS.filter((name) => Object.hasOwn(source, name)),
    ...Object.keys(source).filter((name) => !OUTCOME_FIELDS.includes(name)),
  ]
  const kept: Array<readonly [string, unknown]> = []
  let total = 0
  for (const name of names) {
    if (kept.length === MAX_KEPT_FIELDS) break
    const value = JSON.stringify(source[name]) as string | undefined
    if (value === undefined) continue
    const size = Buffer.byteLength(name) + Buffer.byteLength(value)
    if (size > MAX_KEPT_FIELD_BYTES || total + size > MAX_KEPT_TOTAL_BYTES) continue
    kept.push([name, source[name]])
    total += size
  }
  return Object.fromEntries(kept)
}
