import { snapshotValue } from './snapshot.js'
import { textBytes } from './text-bytes.js'

/** The least a value counts as when it has to be held parsed. */
const MIN_PARSED_BYTES = 64 * 1_024

/** What one array, object or scalar costs while it is held parsed, beside its text. */
const PARSED_NODE_BYTES = 64

/** Where the walk below stops: past what any body Helio accepts here can carry, so at a cycle. */
const MAX_COUNTED_NODES = 1_000_000

/**
 * A caller's value as a store keeps it: its own copy, with a known cost. JSON
 * is held as text, since many small values cost tens of times that parsed.
 * A value JSON would change (a `Date`, a `Map`, a cycle) is held as
 * {@link snapshotValue} copies it, and counted by what it is made of: some
 * such values can be sent over HTTP (`1e999` reads as `Infinity`), so none may
 * be held for less than it costs.
 */
export class HeldValue {
  private constructor(
    /** Bytes this value counts as. */
    readonly bytes: number,
    private readonly text: string | undefined,
    private readonly value: unknown,
  ) {}

  static of(value: unknown): HeldValue {
    const { isJson, parsedBytes } = measureSafely(value)
    if (isJson) {
      try {
        const text = JSON.stringify(value)
        return new HeldValue(textBytes(text), text, undefined)
      } catch {
        // Nested deeper than V8 can write.
      }
    }
    return new HeldValue(Math.max(MIN_PARSED_BYTES, parsedBytes), undefined, snapshotValue(value))
  }

  /** The value; a fresh copy each time when it is held as text. */
  read(): unknown {
    return this.text === undefined ? this.value : (JSON.parse(this.text) as unknown)
  }
}

/**
 * What a value costs parsed, and whether a JSON round trip returns it as it
 * is. Walks with its own stack, so depth cannot end it.
 */
function measure(root: unknown): { readonly isJson: boolean; readonly parsedBytes: number } {
  const stack: unknown[] = [root]
  let isJson = true
  let nodes = 0
  let textual = 0
  while (stack.length > 0 && nodes < MAX_COUNTED_NODES) {
    const value = stack.pop()
    nodes++
    if (typeof value === 'string') {
      textual += textBytes(value)
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) isJson = false
    } else if (value === null || typeof value === 'boolean') {
      continue
    } else if (typeof value !== 'object') {
      isJson = false
    } else if (Array.isArray(value)) {
      for (const item of value as readonly unknown[]) {
        if (stack.length >= MAX_COUNTED_NODES) break
        stack.push(item)
      }
    } else if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (stack.length >= MAX_COUNTED_NODES) break
        textual += textBytes(key)
        stack.push(item)
      }
    } else {
      isJson = false
    }
  }
  // Only a library embedder can hand over a cycle; how large it is stays unknown.
  if (stack.length > 0) return OPAQUE
  return { isJson, parsedBytes: nodes * PARSED_NODE_BYTES + textual }
}

const OPAQUE = { isJson: false, parsedBytes: 0 } as const

function measureSafely(value: unknown): ReturnType<typeof measure> {
  try {
    return measure(value)
  } catch {
    // A getter that throws, which again only an embedder can hand over.
    return OPAQUE
  }
}

/** An object JSON writes field by field: no class, no symbols, no `toJSON` of its own. */
function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  // A method, and not a field a client happened to call that.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return false
  return Object.getOwnPropertySymbols(value).length === 0
}
