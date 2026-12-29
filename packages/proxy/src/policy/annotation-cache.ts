import { createHash } from 'node:crypto'
import type { ToolAnnotationHints } from './types.js'
import type { SurfaceTool } from './surface.js'
import { extractAnnotations, extractTools, pickHints } from './tool-definitions.js'
import { hasControlCharacter, MAX_TOOL_NAME_LENGTH } from '../mcp/tool-name.js'
import { ResponseDiscardedError } from '../upstream/discarded-response.js'
import { canonicalize } from '../util/canonical-json.js'
import { textBytes } from '../util/text-bytes.js'

// ---------------------------------------------------------------------------
// Limits. An upstream chooses its tool names and definitions, and they are
// kept for as long as the door lives, so both are bounded, and everything is
// held as text: parsed, a definition can cost tens of times its size.
// ---------------------------------------------------------------------------

/** Tools baselined per upstream. */
export const MAX_BASELINED_TOOLS = 10_000

/** Definition text baselined per upstream, and as much again for what drifted from it. */
export const MAX_DEFINITION_BYTES = 4 * 1_024 * 1_024

/** Largest changed value a drift event carries whole. */
const MAX_CHANGE_VALUE_BYTES = 4 * 1_024

/** Aspects of a tool definition reported in drift events. */
export type ToolDriftAspect =
  | 'annotations'
  | 'inputSchema'
  | 'description'
  | 'outputSchema'
  | 'title'
  | 'duplicate'
  | 'other'
  /**
   * The door was at its limit when the tool appeared, so it was never
   * baselined, and whether it changed cannot be known.
   */
  | 'no_baseline'

/** Tool definition fields diffed individually for drift reporting. */
const ASPECT_FIELDS = [
  'annotations',
  'inputSchema',
  'description',
  'outputSchema',
  'title',
] as const

/** Stands in a drift event for a value too large to carry. DTO: snake_case. */
export interface OmittedValue {
  /** Size of the value as canonical JSON. */
  readonly omitted_bytes: number
  /** SHA-256 (lowercase hex) of that same JSON. */
  readonly sha256: string
}

/**
 * A single changed aspect of a tool definition relative to its baseline. A
 * side of more than 4 KiB is an {@link OmittedValue}.
 */
export interface ToolDriftChange {
  readonly aspect: ToolDriftAspect
  readonly baseline: unknown
  readonly current: unknown
}

/** Drift detected for one tool between its baseline and the latest tools/list. */
export interface ToolDriftEvent {
  readonly toolName: string
  readonly changes: readonly ToolDriftChange[]
}

/** Result of updating the cache from a tools/list response body. */
export interface ToolCacheUpdateResult {
  /** True when the body was a valid tools/list response and state was updated. */
  readonly updated: boolean
  /** Tools seen for the first time in this update (baselined, not drift). */
  readonly baselined: readonly string[]
  /** Newly detected (or newly changed) drift events from this update. */
  readonly drifted: readonly ToolDriftEvent[]
  /** Previously drifted tools whose definition returned to baseline. */
  readonly reverted: readonly string[]
  /**
   * Present, unique tools whose definition equals the baseline in this
   * update (issue #60): the persistence hook confirms these without a
   * second pass over the list.
   */
  readonly confirmed: readonly string[]
  /** How many tools of this update have no baseline because there is no room for one. */
  readonly unbaselined: number
}

/** A bound on held text, which several caches may share. */
export class DefinitionBudget {
  private used = 0

  constructor(private readonly maxBytes: number = MAX_DEFINITION_BYTES) {}

  /** Whether `bytes` more fit once `freed` are given back. */
  fits(bytes: number, freed = 0): boolean {
    return this.used - freed + bytes <= this.maxBytes
  }

  /** Count bytes that {@link fits} allowed; a negative number gives them back. */
  count(bytes: number): void {
    this.used += bytes
  }
}

/** Budgets for {@link ToolAnnotationCache}, when it does not have its own. */
export interface ToolAnnotationCacheOptions {
  readonly baselineBudget?: DefinitionBudget
  readonly driftBudget?: DefinitionBudget
}

interface BaselineEntry {
  /** Canonical JSON of the full definition as first seen: its fingerprint. */
  readonly definitionKey: string
  /** The hints of the baseline definition. */
  readonly annotations: ToolAnnotationHints | undefined
  /** True when the entry came from a persisted baseline, not a live list. */
  readonly restored: boolean
  /**
   * True until a live list names the tool. A pending entry is inert: it is
   * only a compare set, so `get()` answers undefined and the pipeline keeps
   * judging the tool on MCP defaults, exactly as on a door that never primed.
   */
  readonly pending: boolean
}

/**
 * One baseline as {@link ToolAnnotationCache.snapshotBaselines} reports it
 * (issue #60, `helio baseline list`): the flags the cache holds beside the
 * canonical JSON of the definition. Fresh objects; nothing aliases the cache.
 */
export interface BaselineSnapshot {
  readonly name: string
  /** The canonical JSON of the baseline definition. */
  readonly fingerprint: string
  /** Reloaded from disk and not since accepted. */
  readonly restored: boolean
  /** Restored and not yet named by a live list. */
  readonly pending: boolean
  /** Named by the most recent tools/list. */
  readonly present: boolean
  /** The current definition differs from the baseline. */
  readonly drifted: boolean
}

/** Why {@link ToolAnnotationCache.accept} refused. */
export type BaselineAcceptRefusal =
  | 'unknown_tool'
  | 'not_drifted'
  | 'ambiguous_definition'
  /** The current definition does not fit the text this upstream may have baselined. */
  | 'baseline_limit'

/** The outcome of {@link ToolAnnotationCache.accept}. */
export type BaselineAcceptResult =
  | { readonly ok: false; readonly reason: BaselineAcceptRefusal }
  | {
      readonly ok: true
      readonly previousFingerprint: string
      readonly fingerprint: string
      readonly changes: readonly ToolDriftChange[]
    }

/** A drift event as the cache holds it: its text, and what it counts as. */
interface HeldDrift {
  readonly event: ToolDriftEvent
  readonly key: string
  readonly bytes: number
}

/** The current definition of a drifted tool, kept so that it can be accepted. */
interface HeldDefinition {
  readonly text: string
  readonly bytes: number
}

const NO_BASELINE: readonly ToolDriftChange[] = Object.freeze([
  Object.freeze({ aspect: 'no_baseline' as const, baseline: null, current: null }),
])

/**
 * Baseline-and-diff cache for tool definitions from MCP tools/list responses.
 *
 * Each tool's entire definition is fingerprinted on first sight and diffed on
 * every subsequent tools/list. A definition that changes after baseline is
 * marked as drifted; policy evaluation sees the baseline annotations (the
 * ones the operator reviewed), and the GovernedForwarder gates calls to
 * drifted tools per policies.on_tool_drift. Baselines survive tool removal so
 * a remove/re-add cycle cannot reset them, and they persist across restarts
 * when a baseline store is attached (issue #60): {@link restore} reloads them
 * at boot, and a restored entry is inert until a live list names it. An
 * operator replaces a drifted baseline through {@link accept}.
 *
 * Past {@link MAX_BASELINED_TOOLS} tools or {@link MAX_DEFINITION_BYTES} of
 * definitions a new tool gets no baseline. Known ones are kept and compared as
 * before, and from then on {@link getDrift} answers for every tool without a
 * baseline: otherwise filling the cache would be a way past drift detection.
 */
export class ToolAnnotationCache {
  private readonly baselines = new Map<string, BaselineEntry>()
  private present = new Set<string>()
  private currentAnnotations = new Map<string, ToolAnnotationHints | undefined>()
  private readonly currentDefinitions = new Map<string, HeldDefinition>()
  private readonly driftedTools = new Map<string, HeldDrift>()
  /** Drifted names that have no baseline: first seen more than once in one list. */
  private readonly unbaselinedDrifts = new Set<string>()
  private readonly baselineBudget: DefinitionBudget
  private readonly driftBudget: DefinitionBudget
  /** Stored baselines were left out, so an unknown tool may be one of them. */
  private sealed = false
  /** Some tool was refused a baseline. */
  private overflowed = false

  constructor(options: ToolAnnotationCacheOptions = {}) {
    this.baselineBudget = options.baselineBudget ?? new DefinitionBudget()
    this.driftBudget = options.driftBudget ?? new DefinitionBudget()
  }

  /** Number of tools present in the most recent tools/list. */
  get size(): number {
    return this.present.size
  }

  /** Diff a tools/list JSON-RPC response body against the baselines. */
  update(responseBody: unknown): ToolCacheUpdateResult {
    const tools = extractTools(responseBody)
    if (!tools) return EMPTY_UPDATE

    // First pass: collect the definitions of each name, so duplicates can be
    // handled per-NAME, not per-occurrence. Last-write-wins per-occurrence
    // processing lets a malicious entry's drift be cleared by a benign
    // duplicate in the same payload, a fail-open bypass.
    const byName = new Map<string, Record<string, unknown>[]>()
    for (const tool of tools) {
      if (typeof tool !== 'object' || tool === null) continue
      const t = tool as Record<string, unknown>
      const name = t['name']
      if (!isKeptName(name)) continue
      const definitions = byName.get(name)
      if (definitions) definitions.push(t)
      else byName.set(name, [t])
    }
    // Every definition is written out before anything held is changed: one
    // that cannot be must not leave the rest of the list half compared.
    const listed = [...byName].map(([name, definitions]) => {
      const [first] = definitions
      const single = definitions.length === 1 ? first : undefined
      return { name, definitions, single, key: definitionText(single ?? definitions) }
    })

    const result = emptyResult()
    this.present = new Set()
    this.currentAnnotations = new Map()
    for (const name of [...this.currentDefinitions.keys()]) this.dropCurrent(name)
    try {
      for (const { name, definitions, single, key } of listed) {
        if (single) this.absorb(name, single, key, result)
        else this.absorbDuplicate(name, definitions, key, result)
      }
    } finally {
      if (result.unbaselined > 0) this.overflowed = true
    }
    return result
  }

  /**
   * Incrementally merge a single tool definition into the cache (issue #12, D6).
   *
   * Unlike {@link update}, this touches only the named tool: it adds to (never
   * rebuilds) the `present` set and `currentAnnotations` map. The sideband
   * governance path feeds adapter-origin tools one definition at a time (each
   * `/evaluate` carries at most one), so routing them through the whole-list
   * `update()` would wipe every other tool's current-annotation snapshot on
   * each call and silently degrade the stricter-of-both log-mode drift
   * evaluation. The MCP whole-list path is unaffected: it keeps calling
   * `update()`. Each origin owns its own cache instance, so the accumulate
   * semantics here never mix with update()'s replace semantics.
   *
   * `toolDefinition` must already be in MCP shape (`inputSchema`/`outputSchema`
   * camelCase); the governance service maps the wire `tool` object before
   * calling. Returns the same result shape as `update()` (for one tool); an
   * `unbaselined` tool was not taken at all, and the caller must refuse it.
   * The cache keeps text, so a caller that reuses and rewrites its object
   * cannot move the baseline (issue #380).
   */
  updateSingle(toolDefinition: unknown): ToolCacheUpdateResult {
    if (typeof toolDefinition !== 'object' || toolDefinition === null) {
      return EMPTY_UPDATE
    }
    const t = toolDefinition as Record<string, unknown>
    const name = t['name']
    if (!isKeptName(name)) {
      return EMPTY_UPDATE
    }
    const result = emptyResult()
    this.absorb(name, t, canonicalize(t), result)
    return result
  }

  /** Compare one uniquely named definition with its baseline, or make it the baseline. */
  private absorb(
    name: string,
    definition: Record<string, unknown>,
    definitionKey: string,
    result: MutableResult,
  ): void {
    const baseline = this.baselines.get(name)
    if (!baseline) {
      // A tool first seen via duplicates (drifted, never baselined) that now
      // arrives unique must not stay drifted forever: clear and report it.
      const wasDrifted = this.dropDrift(name)
      if (!this.hasRoomFor(definitionKey)) {
        result.unbaselined++
        return
      }
      this.present.add(name)
      const annotations = compactHints(extractAnnotations(definition))
      this.currentAnnotations.set(name, annotations)
      this.setBaseline(name, { definitionKey, annotations, restored: false, pending: false })
      result.baselined.push(name)
      if (wasDrifted) result.reverted.push(name)
      return
    }

    this.present.add(name)
    this.currentAnnotations.set(name, compactHints(extractAnnotations(definition)))
    this.settlePending(name)
    if (definitionKey === baseline.definitionKey) {
      this.dropCurrent(name)
      if (this.dropDrift(name)) result.reverted.push(name)
      result.confirmed.push(name)
      return
    }

    this.holdCurrent(name, definitionKey)
    const before = JSON.parse(baseline.definitionKey) as Record<string, unknown>
    const changes: ToolDriftChange[] = []
    for (const field of ASPECT_FIELDS) {
      const from = canonicalize(before[field])
      const to = canonicalize(definition[field])
      if (from !== to) {
        changes.push({
          aspect: field,
          baseline: carried(before[field], from),
          current: carried(definition[field], to),
        })
      }
    }
    // The fingerprint changed but no known field did: report the whole
    // definitions so the audit trail still captures what moved.
    if (changes.length === 0) {
      changes.push({
        aspect: 'other',
        baseline: carried(before, baseline.definitionKey),
        current: carried(definition, definitionKey),
      })
    }
    this.holdDrift(name, changes, result)
  }

  /** A name listed more than once is drifted whatever its definitions say. */
  private absorbDuplicate(
    name: string,
    definitions: readonly Record<string, unknown>[],
    definitionsKey: string,
    result: MutableResult,
  ): void {
    const baseline = this.baselines.get(name)
    if (!baseline && !this.unbaselinedDrifts.has(name)) {
      if (!this.hasRoomFor(name)) {
        result.unbaselined++
        return
      }
      this.unbaselinedDrifts.add(name)
      this.baselineBudget.count(textBytes(name))
    }
    this.present.add(name)
    // Unknown annotations → forwarder's MCP fail-closed defaults apply.
    this.currentAnnotations.set(name, undefined)
    this.settlePending(name)
    const key = baseline?.definitionKey
    const change: ToolDriftChange = {
      aspect: 'duplicate',
      baseline: key === undefined ? undefined : carried(JSON.parse(key), key),
      current: carried(definitions, definitionsKey),
    }
    this.holdDrift(name, [change], result)
  }

  // -------------------------------------------------------------------------
  // What is held, and what it counts as
  // -------------------------------------------------------------------------

  /** Whether one more tool fits, with the text it would hold. */
  private hasRoomFor(text: string): boolean {
    return (
      !this.sealed &&
      this.baselines.size + this.unbaselinedDrifts.size < MAX_BASELINED_TOOLS &&
      this.baselineBudget.fits(textBytes(text))
    )
  }

  private setBaseline(name: string, entry: BaselineEntry): void {
    this.dropBaseline(name)
    this.baselineBudget.count(textBytes(entry.definitionKey))
    this.baselines.set(name, entry)
  }

  private dropBaseline(name: string): void {
    const entry = this.baselines.get(name)
    if (!entry) return
    this.baselineBudget.count(-textBytes(entry.definitionKey))
    this.baselines.delete(name)
  }

  /** Keep a drifted tool's definition for {@link accept}, when it fits. */
  private holdCurrent(name: string, text: string): void {
    this.dropCurrent(name)
    const bytes = textBytes(text)
    if (!this.driftBudget.fits(bytes)) return
    this.driftBudget.count(bytes)
    this.currentDefinitions.set(name, { text, bytes })
  }

  private dropCurrent(name: string): void {
    const held = this.currentDefinitions.get(name)
    if (!held) return
    this.driftBudget.count(-held.bytes)
    this.currentDefinitions.delete(name)
  }

  private holdDrift(
    name: string,
    changes: readonly ToolDriftChange[],
    result: MutableResult,
  ): void {
    const before = this.driftedTools.get(name)
    let key = canonicalize(changes)
    let bytes = textBytes(key)
    if (!this.driftBudget.fits(bytes, before?.bytes)) {
      // Never lost, only shortened: each side by its size and hash.
      key = canonicalize(changes.map(shortened))
      bytes = textBytes(key)
    }
    if (before?.key === key) return
    const event = heldEvent(name, key)
    this.driftBudget.count(bytes - (before?.bytes ?? 0))
    this.driftedTools.set(name, { event, key, bytes })
    result.drifted.push(event)
  }

  /** Forget a tool's drift. Returns whether there was any. */
  private dropDrift(name: string): boolean {
    if (this.unbaselinedDrifts.delete(name)) this.baselineBudget.count(-textBytes(name))
    const held = this.driftedTools.get(name)
    if (!held) return false
    this.driftBudget.count(-held.bytes)
    return this.driftedTools.delete(name)
  }

  /**
   * Add persisted baselines for tools not already baselined (issue #60).
   * Fills `baselines` only: `present`, the current annotations and the
   * drift state describe live lists and stay untouched, so nothing restored
   * prints as listed and drift is recomputed by the first live list through
   * the normal compare. Each entry is pending, and inert, until a list names
   * it. A live baseline is never overwritten. Returns the number added.
   *
   * `omitted` says that more were stored than are given here. From then on
   * no tool is baselined: an unknown one may have a stored baseline that it
   * no longer matches, and must not get a fresh one.
   */
  restore(
    entries: readonly { readonly name: string; readonly definition: Record<string, unknown> }[],
    options: { readonly omitted?: boolean } = {},
  ): number {
    let added = 0
    let omitted = options.omitted === true
    for (const { name, definition } of entries) {
      if (this.baselines.has(name)) continue
      const definitionKey = canonicalize(definition)
      if (!this.hasRoomFor(definitionKey)) {
        omitted = true
        continue
      }
      this.setBaseline(name, {
        definitionKey,
        annotations: compactHints(extractAnnotations(definition)),
        restored: true,
        pending: true,
      })
      added += 1
    }
    if (omitted) {
      this.sealed = true
      this.overflowed = true
    }
    return added
  }

  /** Whether the tool's baseline came from the persisted store rather than a live list. */
  isRestored(toolName: string): boolean {
    return this.baselines.get(toolName)?.restored === true
  }

  /**
   * Replace a drifted tool's baseline with its current definition (issue
   * #60, `helio baseline accept`). Refuses a tool absent from the latest
   * list, one that is not drifted, and one the list names more than once
   * (an ambiguous definition is never accepted). On success the drift state
   * is dropped, the promoted definition is a copy, and the returned
   * `changes` are the drift event's, for the audit record.
   */
  accept(toolName: string): BaselineAcceptResult {
    const check = this.peekAccept(toolName)
    if (!check.ok) return check
    const drift = this.driftedTools.get(toolName)
    const previous = this.baselines.get(toolName)
    // peekAccept answered ok, so both exist; the guard keeps the types
    // honest without a cast.
    if (drift === undefined || previous === undefined) {
      return { ok: false, reason: 'unknown_tool' }
    }
    const definitionKey = canonicalize(check.current)
    this.setBaseline(toolName, {
      definitionKey,
      annotations: compactHints(extractAnnotations(check.current)),
      restored: false,
      pending: false,
    })
    const changes = drift.event.changes
    this.dropDrift(toolName)
    this.dropCurrent(toolName)
    return {
      ok: true,
      previousFingerprint: previous.definitionKey,
      fingerprint: definitionKey,
      changes,
    }
  }

  /**
   * The checks of {@link accept} without its effects, plus the current
   * definition that an acceptance would promote: the persistence layer
   * writes it before the cache moves.
   */
  peekAccept(
    toolName: string,
  ):
    | { readonly ok: false; readonly reason: BaselineAcceptRefusal }
    | { readonly ok: true; readonly current: Record<string, unknown> } {
    if (!this.present.has(toolName)) return { ok: false, reason: 'unknown_tool' }
    const drift = this.driftedTools.get(toolName)
    if (!drift) return { ok: false, reason: 'not_drifted' }
    if (drift.event.changes.some((change) => change.aspect === 'duplicate')) {
      return { ok: false, reason: 'ambiguous_definition' }
    }
    const current = this.currentDefinitions.get(toolName)
    const previous = this.baselines.get(toolName)
    if (
      current === undefined ||
      !this.baselineBudget.fits(current.bytes, textBytes(previous?.definitionKey ?? ''))
    ) {
      return { ok: false, reason: 'baseline_limit' }
    }
    return { ok: true, current: JSON.parse(current.text) as Record<string, unknown> }
  }

  /**
   * The baseline definition and fingerprint of each named tool that has one,
   * in the order given, as the persistence layer inserts them (issue #60).
   * Unknown names are skipped. A definition is parsed when it is read.
   */
  baselineRows(names: readonly string[]): readonly {
    readonly tool: string
    readonly definition: Record<string, unknown>
    readonly fingerprint: string
  }[] {
    const rows: { tool: string; definition: Record<string, unknown>; fingerprint: string }[] = []
    for (const name of names) {
      const fingerprint = this.baselines.get(name)?.definitionKey
      if (fingerprint === undefined) continue
      rows.push({
        tool: name,
        get definition() {
          return JSON.parse(fingerprint) as Record<string, unknown>
        },
        fingerprint,
      })
    }
    return rows
  }

  /**
   * Drop baselines that could not be persisted (issue #60), so the next
   * list baselines them again and the persistence write is retried. The
   * names leave `present` and the current maps too, so the door stays
   * fail-closed on them until the write succeeds. Called only with the
   * names a failed first-sight insert covered; those carry no drift state.
   */
  forgetBaselines(names: readonly string[]): void {
    for (const name of names) {
      this.dropBaseline(name)
      this.present.delete(name)
      this.currentAnnotations.delete(name)
      this.dropCurrent(name)
    }
  }

  /** A live list named the tool: its baseline is no longer pending. */
  private settlePending(name: string): void {
    const entry = this.baselines.get(name)
    if (entry?.pending) this.baselines.set(name, { ...entry, pending: false })
  }

  /**
   * Get the **baseline** annotations for a tool: the definition first seen
   * (or restored and since named by a live list), not the latest upstream
   * claim. Returns `undefined` if the tool has no annotations, was never
   * seen, or was restored and no live list has named it yet.
   */
  get(toolName: string): ToolAnnotationHints | undefined {
    const entry = this.baselines.get(toolName)
    if (entry === undefined || entry.pending) return undefined
    return entry.annotations
  }

  /**
   * Get the annotations from the most recent tools/list. Used for the
   * stricter-of-both evaluation of drifted tools in on_tool_drift: log mode.
   * Returns `undefined` for tools absent from the latest list.
   */
  getCurrent(toolName: string): ToolAnnotationHints | undefined {
    return this.currentAnnotations.get(toolName)
  }

  /** Whether the tool was present in the most recent tools/list. */
  has(toolName: string): boolean {
    return this.present.has(toolName)
  }

  /** Whether the tool's current definition differs from its baseline. */
  isDrifted(toolName: string): boolean {
    return this.driftedTools.has(toolName)
  }

  /**
   * The active drift event for a tool, if any. Once some tool was refused a
   * baseline, every tool without one has an event that says so.
   */
  getDrift(toolName: string): ToolDriftEvent | undefined {
    const held = this.driftedTools.get(toolName)
    if (held) return held.event
    if (!this.overflowed || this.baselines.has(toolName)) return undefined
    return { toolName, changes: NO_BASELINE }
  }

  /**
   * The tools present in the most recent tools/list, as snapshots for the
   * authority surface (issue #396). Each entry's `annotations` (the baseline)
   * and `current_annotations` (the latest claim) are fresh objects carrying
   * the four MCP hints picked by key, so nothing returned references a
   * cache-held object (the #380 constraint); `get()` and `getCurrent()` are
   * unchanged. Every present key is copied whatever its value, so coverage
   * sees exactly what `matchAnnotations` sees. Not `snapshotValue`: its
   * last-resort branch returns the caller's reference.
   */
  snapshotTools(): readonly SurfaceTool[] {
    const tools: SurfaceTool[] = []
    for (const name of this.present) {
      tools.push({
        name,
        annotations: pickHints(this.baselines.get(name)?.annotations),
        current_annotations: pickHints(this.currentAnnotations.get(name)),
        drifted: this.driftedTools.has(name),
      })
    }
    return tools
  }

  /**
   * Every baseline the cache holds, sorted by name, with its flags (issue
   * #60, `helio baseline list`). Unlike {@link snapshotTools}, which walks
   * the most recent list, this walks the baselines: a restored entry no
   * live list has named yet, a tool the upstream removed, and a drifted
   * tool a later list omitted all appear. Each entry is a fresh object.
   */
  snapshotBaselines(): readonly BaselineSnapshot[] {
    const names = [...this.baselines.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return names.map((name) => {
      // The map holds every sorted key; the guard keeps the type honest.
      const entry = this.baselines.get(name)
      return {
        name,
        fingerprint: entry?.definitionKey ?? '',
        restored: entry?.restored ?? false,
        pending: entry?.pending ?? false,
        present: this.present.has(name),
        drifted: this.driftedTools.has(name),
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MutableResult extends ToolCacheUpdateResult {
  readonly baselined: string[]
  readonly drifted: ToolDriftEvent[]
  readonly reverted: string[]
  readonly confirmed: string[]
  unbaselined: number
}

/** Whether a listed name is worth keeping: no call may carry any other. */
function isKeptName(name: unknown): name is string {
  return (
    typeof name === 'string' && name.length <= MAX_TOOL_NAME_LENGTH && !hasControlCharacter(name)
  )
}

/** A listed definition as canonical JSON. Throws the discard error when it is nested too deeply. */
function definitionText(value: unknown): string {
  try {
    return canonicalize(value)
  } catch {
    throw ResponseDiscardedError.unserializable()
  }
}

function emptyResult(): MutableResult {
  return { updated: true, baselined: [], drifted: [], reverted: [], confirmed: [], unbaselined: 0 }
}

/** A changed value as an event carries it. `text` is its canonical JSON. */
function carried(value: unknown, text: string): unknown {
  return textBytes(text) <= MAX_CHANGE_VALUE_BYTES ? value : omittedValue(text)
}

function omittedValue(text: string): OmittedValue {
  return {
    omitted_bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  }
}

/**
 * Whether a side of a change was left out for its size. An upstream can write
 * something similar itself, so only the exact shape counts: that carries no
 * hints and no size, and being taken for the real one changes nothing.
 */
export function isOmittedValue(value: unknown): value is OmittedValue {
  if (typeof value !== 'object' || value === null) return false
  const { omitted_bytes: bytes, sha256 } = value as Record<string, unknown>
  return (
    Object.keys(value).length === 2 &&
    Number.isSafeInteger(bytes) &&
    typeof sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(sha256)
  )
}

function shortened(change: ToolDriftChange): ToolDriftChange {
  const side = (value: unknown): unknown =>
    value === undefined || isOmittedValue(value) ? value : omittedValue(canonicalize(value))
  return { ...change, baseline: side(change.baseline), current: side(change.current) }
}

/**
 * An event that holds its changes as text. Whoever reads them while another
 * reader still has them gets the same frozen copy, so any number of calls
 * waiting on one drifted tool cost one.
 */
function heldEvent(toolName: string, text: string): ToolDriftEvent {
  let shared: WeakRef<readonly ToolDriftChange[]> | undefined
  return {
    toolName,
    get changes() {
      const live = shared?.deref()
      if (live) return live
      const stored = JSON.parse(text) as readonly ToolDriftChange[]
      // JSON has no undefined: a side the definition did not have is put back.
      const changes = deepFreeze(
        stored.map(({ aspect, baseline, current }) => ({ aspect, baseline, current })),
      ) as readonly ToolDriftChange[]
      shared = new WeakRef(changes)
      return changes
    },
  }
}

function deepFreeze(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  for (const item of Object.values(value)) deepFreeze(item)
  return Object.freeze(value)
}

const OPAQUE_HINT = Object.freeze({})

/**
 * The four hints alone, with a value no hint should have replaced by one that
 * is as true or false as it was: matching never looks inside it.
 */
function compactHints(source: ToolAnnotationHints | undefined): ToolAnnotationHints | undefined {
  const hints = pickHints(source) as Record<string, unknown> | undefined
  if (hints === undefined) return undefined
  for (const [key, value] of Object.entries(hints)) {
    if (typeof value === 'object' && value !== null) hints[key] = OPAQUE_HINT
    else if (typeof value === 'string' && value.length > 32) hints[key] = 'string'
  }
  return hints as ToolAnnotationHints
}

/** The result of an update whose body was not a tools/list response. */
const EMPTY_UPDATE: ToolCacheUpdateResult = {
  updated: false,
  baselined: [],
  drifted: [],
  reverted: [],
  confirmed: [],
  unbaselined: 0,
}
