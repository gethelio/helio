import { createHash } from 'node:crypto'

// ---------------------------------------------------------------------------
// The bound on stored tool arguments.
//
// A call's arguments are evaluated, approved and forwarded whole; only the
// audit copy is bounded. Without a bound every large call, a denied one
// included, would be written to disk and read back in full.
// ---------------------------------------------------------------------------

/** Largest serialized `tool_input` stored whole, the size the sideband accepts. */
export const MAX_STORED_INPUT_BYTES = 64 * 1_024

// What a truncated row keeps: the small top-level fields, so a path or an
// amount survives beside a large `content`.
const MAX_KEPT_FIELDS = 64
const MAX_KEPT_FIELD_BYTES = 4 * 1_024
const MAX_KEPT_TOTAL_BYTES = 32 * 1_024

/**
 * What was left out of a truncated `tool_input`, stored as
 * `evidence_chain.tool_input_truncated`. It is not kept inside `tool_input`,
 * where a caller could send a field of the same name. DTO: snake_case,
 * because it is part of the audit record.
 */
export interface ToolInputTruncation {
  /** Size of the whole arguments, serialized as JSON. */
  readonly bytes: number
  /** SHA-256 (lowercase hex) of that same JSON. */
  readonly sha256: string
  /** How many top-level fields are missing from the stored `tool_input`. */
  readonly omitted_fields: number
}

/** A `tool_input` ready to store. */
export interface StoredInput {
  readonly json: string
  /** Present only when fields were left out. */
  readonly truncation?: ToolInputTruncation
}

/** Serialize `input` for storage, leaving large fields out when the whole is over 64 KiB. */
export function boundStoredInput(input: Record<string, unknown>): StoredInput {
  const json = JSON.stringify(input)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes <= MAX_STORED_INPUT_BYTES) return { json }

  const names = Object.keys(input)
  const kept: Array<readonly [string, unknown]> = []
  let total = 0
  for (const name of names) {
    if (kept.length === MAX_KEPT_FIELDS) break
    const value = JSON.stringify(input[name]) as string | undefined
    if (value === undefined) continue
    const size = Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8')
    if (size > MAX_KEPT_FIELD_BYTES || total + size > MAX_KEPT_TOTAL_BYTES) continue
    kept.push([name, input[name]])
    total += size
  }
  return {
    json: JSON.stringify(Object.fromEntries(kept)),
    truncation: {
      bytes,
      sha256: createHash('sha256').update(json).digest('hex'),
      omitted_fields: names.length - kept.length,
    },
  }
}

/** Add the truncation marker to a record's evidence chain, or return the chain as it is. */
export function withTruncationMarker(
  chain: Record<string, unknown> | null,
  truncation: ToolInputTruncation | undefined,
): Record<string, unknown> | null {
  return truncation === undefined ? chain : { ...chain, tool_input_truncated: truncation }
}
