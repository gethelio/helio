import type {
  CompletedTool,
  EvidenceEntry,
  EvidenceKeyAllowlistPreview,
  EvidenceStoreOptions,
  PutContextResult,
  PutEvidenceResult,
  SessionState,
} from './types.js'
import { HeldValue } from '../util/held-value.js'
import { textBytes } from '../util/text-bytes.js'
import { windowedLog } from '../util/windowed-log.js'

// ---------------------------------------------------------------------------
// EvidenceStore — in-memory per-session evidence cache with TTL expiry.
//
// Evidence entries are written by the SDK via the sideband API and read by
// the policy engine to enforce evidence requirements. Context entries are
// arbitrary key-value pairs set by the SDK for session-level metadata.
//
// Stored values are the store's own copies, snapshotted at the write
// boundary (issue #379) and held as JSON text, so a reader gets a fresh copy.
//
// A caller chooses its session id, so nothing it writes may grow without
// bound. What a session holds is counted, and at the total the session unused
// for longest is dropped whole. Dropped state reads as missing, and missing is
// denied: the bound can cost a caller a repeated call, never a rule.
//
// TTL is enforced in two places:
// 1. On read (lazy eviction) — expired entries are deleted and never returned.
// 2. On sweep (active eviction) — a periodic timer removes expired entries
//    and empty sessions to prevent memory leaks from abandoned sessions.
// ---------------------------------------------------------------------------

/** Internal per-session storage. */
interface SessionData {
  readonly evidence: Map<string, StoredEvidence>
  readonly seenEvidenceKeys: Set<string>
  readonly context: Map<string, HeldValue>
  readonly completedTools: Map<string, CompletedTool>
  lastTouchedAtMs: number
  /** What everything above counts as. */
  bytes: number
}

/** An evidence entry with its data as the store holds it. */
interface StoredEvidence {
  readonly entry: Omit<EvidenceEntry, 'data'>
  readonly held: HeldValue
}

const MAX_BYTES = 8 * 1_024 * 1_024
const MAX_SESSION_BYTES = 2 * 1_024 * 1_024

/** Tool names recorded per session. Names a rule requires are recorded past it. */
const MAX_TOOL_NAMES = 1_000

// What a session and each entry cost beside their text.
const SESSION_BYTES = 1_024
const ENTRY_BYTES = 512

/** How often expired values are looked for in every session to make room. */
const PURGE_INTERVAL_MS = 1_000

function evidenceBytes(evidence: StoredEvidence): number {
  return ENTRY_BYTES + evidence.held.bytes
}

/** What a key or a tool name costs beside the value under it. */
function keyBytes(name: string): number {
  return ENTRY_BYTES + textBytes(name)
}

/** An entry as readers see it; its data is read only when it is asked for. */
function toEntry({ entry, held }: StoredEvidence): EvidenceEntry {
  return {
    evidence_key: entry.evidence_key,
    get data() {
      return held.read()
    },
    tool_name: entry.tool_name,
    timestamp: entry.timestamp,
    expires_at: entry.expires_at,
  }
}

/** Input for putEvidence (omits computed fields). */
export interface PutEvidenceInput {
  readonly evidence_key: string
  readonly data: unknown
  readonly tool_name: string
  readonly ttl_seconds?: number
}

export class EvidenceStore {
  private static readonly EVIDENCE_ALLOWLIST_PREVIEW_LIMIT = 20
  private static readonly MAX_UNIQUE_REJECTION_WARNINGS = 20
  private static readonly REJECTION_WARNING_SUMMARY_INTERVAL = 50

  /** In the order they were last used, the longest unused first. */
  private readonly sessions = new Map<string, SessionData>()
  private readonly maxBytes: number
  private readonly maxSessionBytes: number
  private readonly logDropped: ReturnType<typeof windowedLog>
  private bytes = 0
  private purgedAtMs = -Infinity
  private requiredTools: ReadonlySet<string> = new Set()
  private readonly defaultTtlSeconds: number
  private readonly sessionInactivityMs: number
  private readonly now: () => number
  private readonly warnedRejectedEvidenceKeys = new Set<string>()
  private allowedEvidenceKeys: Set<string> | null
  private suppressedRejectionWarningCount = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(options: EvidenceStoreOptions = {}) {
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 300
    this.sessionInactivityMs = options.sessionInactivityMs ?? 3_600_000
    this.maxBytes = options.maxBytes ?? MAX_BYTES
    this.maxSessionBytes = options.maxSessionBytes ?? MAX_SESSION_BYTES
    this.logDropped = windowedLog(options.log)
    this.now = options.now ?? Date.now
    this.allowedEvidenceKeys = options.allowedEvidenceKeys
      ? new Set(options.allowedEvidenceKeys)
      : null

    const intervalMs = options.cleanupIntervalMs ?? 60_000
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        this.cleanup()
      }, intervalMs)
      this.timer.unref()
    }
  }

  // -------------------------------------------------------------------------
  // Write operations
  // -------------------------------------------------------------------------

  /** Insert or update an evidence entry for a session. */
  putEvidence(sessionId: string, input: PutEvidenceInput): PutEvidenceResult {
    if (this.closed) return { stored: false, reason: 'closed' }
    if (!this.isEvidenceKeyAllowed(input.evidence_key)) {
      const allowlist = this.buildAllowlistPreview(EvidenceStore.EVIDENCE_ALLOWLIST_PREVIEW_LIMIT)
      this.warnRejectedEvidenceKey(input.evidence_key, allowlist)
      return {
        stored: false,
        reason: 'key_not_in_policy_allowlist',
        rejectedKey: input.evidence_key,
        allowlist,
      }
    }

    const key = input.evidence_key
    const session = this.ensureSession(sessionId)
    const ttl = input.ttl_seconds ?? this.defaultTtlSeconds
    const evidence: StoredEvidence = {
      entry: {
        evidence_key: key,
        tool_name: input.tool_name,
        timestamp: new Date(this.now()).toISOString(),
        expires_at: this.now() + ttl * 1_000,
      },
      held: HeldValue.of(input.data),
    }

    const cost =
      evidenceBytes(evidence) +
      textBytes(input.tool_name) +
      (session.seenEvidenceKeys.has(key) ? 0 : keyBytes(key))
    if (!this.fits(session, cost, () => this.evidenceCost(session, key))) {
      return { stored: false, reason: 'session_full' }
    }
    this.deleteEvidence(session, key)
    session.seenEvidenceKeys.add(key)
    session.evidence.set(key, evidence)
    this.charge(session, cost)
    this.makeRoom()
    return { stored: true }
  }

  /** Set an arbitrary context value for a session. */
  putContext(sessionId: string, key: string, value: unknown): PutContextResult {
    if (this.closed) return { stored: false, reason: 'closed' }

    const session = this.ensureSession(sessionId)
    const held = HeldValue.of(value)
    const costOf = (entry: HeldValue | undefined): number =>
      entry === undefined ? 0 : keyBytes(key) + entry.bytes
    const before = costOf(session.context.get(key))
    if (!this.fits(session, costOf(held), () => before)) {
      return { stored: false, reason: 'session_full' }
    }
    session.context.set(key, held)
    this.charge(session, costOf(held) - before)
    this.makeRoom()
    return { stored: true }
  }

  // -------------------------------------------------------------------------
  // Read operations
  // -------------------------------------------------------------------------

  /** Get a single evidence entry, or undefined if missing/expired. */
  getEvidence(sessionId: string, evidenceKey: string): EvidenceEntry | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined

    const evidence = session.evidence.get(evidenceKey)
    if (!evidence) return undefined

    this.touchSession(sessionId, session)

    // Lazy eviction
    if (evidence.entry.expires_at <= this.now()) {
      this.deleteEvidence(session, evidenceKey)
      return undefined
    }

    return toEntry(evidence)
  }

  /** Check whether valid (non-expired) evidence exists. */
  hasEvidence(sessionId: string, evidenceKey: string): boolean {
    return this.getEvidence(sessionId, evidenceKey) !== undefined
  }

  /**
   * Check whether evidence with this key has ever been seen in the session.
   *
   * Distinct from hasEvidence(): a key may be "seen" but currently expired.
   */
  hasSeenEvidence(sessionId: string, evidenceKey: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.touchSession(sessionId, session)
    return session.seenEvidenceKeys.has(evidenceKey)
  }

  /** Get a single context value, or undefined if missing. */
  getContext(sessionId: string, key: string): unknown {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    this.touchSession(sessionId, session)
    return session.context.get(key)?.read()
  }

  /**
   * Record that a tool was invoked in a session (for dependency chains).
   *
   * Dependency-chain success is *sticky*: once a tool has successfully
   * completed in a session, a later failed retry of the same tool must not
   * revoke the dependency. Otherwise an agent could legitimately satisfy a
   * dependency, get mid-session credentials, then lose access by accidentally
   * re-calling the same tool with a bad argument. The stored entry therefore
   * keeps `succeeded: true` once set; the timestamp refreshes on every call
   * so operators still see the most recent invocation time.
   *
   * Past 1,000 names in one session a new name is recorded only when a rule
   * `requires` it: an agent must not be able to push a prerequisite out.
   */
  recordToolCall(sessionId: string, toolName: string, succeeded: boolean): void {
    if (this.closed) return

    const session = this.ensureSession(sessionId)
    const existing = session.completedTools.get(toolName)
    if (!existing) {
      const full = session.completedTools.size >= MAX_TOOL_NAMES
      if (full && !this.requiredTools.has(toolName)) return
      this.charge(session, keyBytes(toolName))
    }
    const stickySuccess = existing?.succeeded === true || succeeded
    const entry: CompletedTool = {
      tool_name: toolName,
      timestamp: new Date(this.now()).toISOString(),
      succeeded: stickySuccess,
    }
    session.completedTools.set(toolName, entry)
    if (!existing) this.makeRoom()
  }

  /** Check whether a tool was called in a session (regardless of outcome). */
  hasCompletedTool(sessionId: string, toolName: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.touchSession(sessionId, session)
    return session.completedTools.has(toolName)
  }

  /** Check whether a tool was called AND succeeded in a session. */
  hasSuccessfulTool(sessionId: string, toolName: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.touchSession(sessionId, session)
    const entry = session.completedTools.get(toolName)
    return entry !== undefined && entry.succeeded
  }

  /**
   * Get a raw evidence entry WITHOUT lazy eviction.
   * Used by the grounding layer to distinguish "never stored" from "stored but expired".
   */
  peekEvidence(sessionId: string, evidenceKey: string): EvidenceEntry | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    this.touchSession(sessionId, session)
    const evidence = session.evidence.get(evidenceKey)
    return evidence && toEntry(evidence)
  }

  /** Get the full combined state for a session (evidence + context + completed tools). */
  getSessionState(sessionId: string): SessionState {
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { session_id: sessionId, evidence: {}, context: {}, completed_tools: [] }
    }
    this.touchSession(sessionId, session)

    const now = this.now()
    const evidence: Record<string, EvidenceEntry> = {}

    for (const [key, stored] of session.evidence) {
      if (stored.entry.expires_at > now) {
        evidence[key] = { ...toEntry(stored) }
      }
    }

    const context: Record<string, unknown> = {}
    for (const [key, value] of session.context) {
      context[key] = value.read()
    }

    return {
      session_id: sessionId,
      evidence,
      context,
      completed_tools: [...session.completedTools.values()],
    }
  }

  // -------------------------------------------------------------------------
  // Maintenance
  // -------------------------------------------------------------------------

  /** Sweep all sessions, removing expired evidence and empty sessions. */
  cleanup(): void {
    const now = this.now()

    for (const [sessionId, session] of this.sessions) {
      this.purgeExpired(session)

      // Remove sessions with no evidence, no context, and no tool history
      if (
        session.evidence.size === 0 &&
        session.seenEvidenceKeys.size === 0 &&
        session.context.size === 0 &&
        session.completedTools.size === 0
      ) {
        this.dropSession(sessionId, session)
        continue
      }

      if (
        session.evidence.size === 0 &&
        now - session.lastTouchedAtMs >= this.sessionInactivityMs
      ) {
        this.dropSession(sessionId, session)
      }
    }
  }

  /** Stop the cleanup timer and clear all state. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true

    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }

    this.sessions.clear()
    this.bytes = 0
  }

  // -------------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------------

  /** Number of tracked sessions (for testing/debugging). */
  get sessionCount(): number {
    return this.sessions.size
  }

  /** What all sessions count as together, in bytes. */
  get stateBytes(): number {
    return this.bytes
  }

  /** Number of evidence entries for a session (including expired, pre-eviction). */
  evidenceCount(sessionId: string): number {
    const session = this.sessions.get(sessionId)
    return session ? session.evidence.size : 0
  }

  /** Number of evidence keys ever seen in a session. */
  seenEvidenceCount(sessionId: string): number {
    const session = this.sessions.get(sessionId)
    return session ? session.seenEvidenceKeys.size : 0
  }

  /**
   * Replace the evidence key allowlist.
   *
   * Unknown keys submitted through putEvidence() are ignored once an allowlist
   * is configured.
   */
  setAllowedEvidenceKeys(keys: readonly string[]): void {
    this.allowedEvidenceKeys = new Set(keys)
  }

  /**
   * Replace the tool names some rule `requires`. They are recorded however
   * many names a session has used.
   */
  setRequiredTools(names: Iterable<string>): void {
    this.requiredTools = new Set(names)
  }

  // -------------------------------------------------------------------------
  // The bound
  // -------------------------------------------------------------------------

  private charge(session: SessionData, bytes: number): void {
    session.bytes += bytes
    this.bytes += bytes
  }

  /**
   * Whether a session has room for `cost` once `replaced()` is given back.
   * Expired values are cleared before the answer is no.
   */
  private fits(session: SessionData, cost: number, replaced: () => number): boolean {
    if (session.bytes - replaced() + cost <= this.maxSessionBytes) return true
    this.purgeExpired(session)
    return session.bytes - replaced() + cost <= this.maxSessionBytes
  }

  /** Bring the total back under its bound. The session just written is the last to go. */
  private makeRoom(): void {
    if (this.bytes <= this.maxBytes) return
    const now = this.now()
    if (now - this.purgedAtMs >= PURGE_INTERVAL_MS) {
      this.purgedAtMs = now
      for (const session of this.sessions.values()) this.purgeExpired(session)
    }
    for (const [id, session] of this.sessions) {
      if (this.bytes <= this.maxBytes || this.sessions.size === 1) return
      this.dropSession(id, session)
      this.logDropped(
        (count) =>
          `[helio] Dropped the evidence and call history of the session unused for longest: ` +
          `sessions hold the ${String(this.maxBytes)} bytes they may (${String(count)} dropped ` +
          'so far). A rule that needs what it held denies until it is recorded again.',
      )
    }
  }

  private dropSession(id: string, session: SessionData): void {
    if (this.sessions.delete(id)) this.bytes -= session.bytes
  }

  /** What an evidence entry gives back when it goes. Its key stays known, and counted. */
  private evidenceCost(session: SessionData, key: string): number {
    const evidence = session.evidence.get(key)
    return evidence ? evidenceBytes(evidence) + textBytes(evidence.entry.tool_name) : 0
  }

  private deleteEvidence(session: SessionData, key: string): void {
    const cost = this.evidenceCost(session, key)
    if (session.evidence.delete(key)) this.charge(session, -cost)
  }

  /** Remove expired values. Their keys stay known, so the gate can still say they expired. */
  private purgeExpired(session: SessionData): void {
    const now = this.now()
    for (const [key, { entry }] of session.evidence) {
      if (entry.expires_at <= now) this.deleteEvidence(session, key)
    }
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private ensureSession(sessionId: string): SessionData {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      this.touchSession(sessionId, existing)
      return existing
    }
    const session: SessionData = {
      evidence: new Map(),
      seenEvidenceKeys: new Set(),
      context: new Map(),
      completedTools: new Map(),
      lastTouchedAtMs: this.now(),
      bytes: 0,
    }
    this.sessions.set(sessionId, session)
    this.charge(session, SESSION_BYTES + textBytes(sessionId))
    this.makeRoom()
    return session
  }

  private touchSession(sessionId: string, session: SessionData): void {
    session.lastTouchedAtMs = this.now()
    // Moves it to the end: a Map iterates in insertion order.
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, session)
  }

  private isEvidenceKeyAllowed(evidenceKey: string): boolean {
    if (this.allowedEvidenceKeys === null) return true
    return this.allowedEvidenceKeys.has(evidenceKey)
  }

  private buildAllowlistPreview(limit: number): EvidenceKeyAllowlistPreview {
    if (this.allowedEvidenceKeys === null) {
      return { allowedKeys: [], allowedKeyCount: 0, truncated: false }
    }

    const allKeys = [...this.allowedEvidenceKeys].sort()
    const allowedKeys = allKeys.slice(0, limit)
    return {
      allowedKeys,
      allowedKeyCount: allKeys.length,
      truncated: allKeys.length > allowedKeys.length,
    }
  }

  private warnRejectedEvidenceKey(
    rejectedKey: string,
    allowlist: EvidenceKeyAllowlistPreview,
  ): void {
    if (this.warnedRejectedEvidenceKeys.has(rejectedKey)) return

    if (this.warnedRejectedEvidenceKeys.size < EvidenceStore.MAX_UNIQUE_REJECTION_WARNINGS) {
      this.warnedRejectedEvidenceKeys.add(rejectedKey)
      const displayed = JSON.stringify(allowlist.allowedKeys)
      const scope = allowlist.truncated
        ? `showing ${String(allowlist.allowedKeys.length)} of ${String(allowlist.allowedKeyCount)}`
        : `${String(allowlist.allowedKeyCount)} total`
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `[helio] Evidence rejected: key "${rejectedKey}" not in policy allowlist (configured keys: ${displayed}; ${scope}). Add evidence.requires for this key, or update the SDK call site to a configured key.`,
      )
      return
    }

    this.suppressedRejectionWarningCount += 1
    if (
      this.suppressedRejectionWarningCount === 1 ||
      this.suppressedRejectionWarningCount % EvidenceStore.REJECTION_WARNING_SUMMARY_INTERVAL === 0
    ) {
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `[helio] Evidence rejection warnings: suppressing additional unique keys after ${String(EvidenceStore.MAX_UNIQUE_REJECTION_WARNINGS)} samples (${String(this.suppressedRejectionWarningCount)} suppressed so far).`,
      )
    }
  }
}
