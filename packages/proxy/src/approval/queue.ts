import { randomUUID } from 'node:crypto'
import type {
  ApprovalTicket,
  ApprovalStatus,
  BudgetBreachContext,
  ToolDriftContext,
} from './types.js'
import { HeldValue } from '../util/held-value.js'
import { snapshotValue } from '../util/snapshot.js'

// ---------------------------------------------------------------------------
// ApprovalQueue — in-memory storage for approval tickets.
//
// Tickets are created when the approval router holds a request pending
// human decision. The queue stores tickets and supports resolution,
// listing, and cleanup of old resolved tickets.
//
// Follows the EvidenceStore pattern: injectable clock, cleanup timer,
// close() for graceful teardown.
// ---------------------------------------------------------------------------

/** Options for constructing an ApprovalQueue. */
export interface ApprovalQueueOptions {
  /** Clock function for testable time. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Interval (ms) between cleanup sweeps. 0 disables cleanup. Default: 60000. */
  readonly cleanupIntervalMs?: number
  /** How long (ms) to keep resolved tickets before cleanup. Default: 3600000 (1 hour). */
  readonly resolvedRetentionMs?: number
}

/** Filter options for listing tickets. */
export interface ApprovalListFilter {
  readonly status?: ApprovalStatus
}

/**
 * Bytes of arguments resolved tickets keep between them. A pending ticket
 * holds its call's arguments whole, and the request's own limits bound those;
 * a resolved one is history, and an hour of it would not be bounded.
 */
const MAX_RESOLVED_INPUT_BYTES = 1_024 * 1_024

export class ApprovalQueue {
  private readonly tickets = new Map<string, ApprovalTicket>()
  /** Argument bytes of each resolved ticket, in order of resolution. */
  private readonly resolvedBytes = new Map<string, number>()
  private resolvedTotalBytes = 0
  private evictionTimer: ReturnType<typeof setImmediate> | null = null
  private readonly now: () => number
  private readonly resolvedRetentionMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(options: ApprovalQueueOptions = {}) {
    this.now = options.now ?? Date.now
    this.resolvedRetentionMs = options.resolvedRetentionMs ?? 3_600_000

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

  /**
   * Create and store a new approval ticket.
   *
   * @returns the created ticket (with generated ID and timestamps).
   */
  add(params: {
    tool_name: string
    /** A held value is parsed on each read instead of being kept parsed. */
    tool_input: Record<string, unknown> | HeldValue
    matched_rule: string | null
    rule_index: number | null
    channel_name: string
    session_id: string | null
    timeout_ms: number
    /** Breached budget context on break-glass / merged tickets (issue #14). */
    breached_budgets?: readonly BudgetBreachContext[]
    /** Drift context when the tool was drifted at submit time (issue #60). */
    tool_drift?: ToolDriftContext
    /** Identity-strategy attribution for session_id (issue #251). */
    session_source?: string | null
    /** Upstream attribution (issue #292); absent in singular mode. */
    upstream?: string | null
  }): ApprovalTicket {
    if (this.closed) throw new Error('ApprovalQueue is closed')

    const now = this.now()
    const input = params.tool_input
    const ticket: ApprovalTicket = {
      id: randomUUID(),
      tool_name: params.tool_name,
      get tool_input() {
        return input instanceof HeldValue ? (input.read() as Record<string, unknown>) : input
      },
      matched_rule: params.matched_rule,
      rule_index: params.rule_index,
      channel_name: params.channel_name,
      session_id: params.session_id,
      // Wire-darkness spelling: set only when attributed, never null.
      ...(params.session_source != null && { session_source: params.session_source }),
      ...(params.upstream != null && { upstream: params.upstream }),
      requested_at: new Date(now).toISOString(),
      timeout_at: new Date(now + params.timeout_ms).toISOString(),
      timeout_ms: params.timeout_ms,
      // Absent (not empty) on plain rule tickets: presence is the marker a
      // future standing-approval store must exclude (issue #127).
      ...(params.breached_budgets?.length ? { breached_budgets: params.breached_budgets } : {}),
      // Absent when the tool was not drifted. The changes reference the
      // annotation cache's definitions and the ticket is a long-lived wire
      // object, so the one choke point both router paths share snapshots
      // them (issue #379); a later tools/list cannot rewrite a held ticket.
      // The cache's own events come frozen, and every ticket for one shares
      // it: thousands of calls can wait on the same drifted tool.
      ...(params.tool_drift?.changes.length
        ? {
            tool_drift: {
              changes: Object.isFrozen(params.tool_drift.changes)
                ? params.tool_drift.changes
                : snapshotValue(params.tool_drift.changes),
              mode: params.tool_drift.mode,
            },
          }
        : {}),
      status: 'pending',
      notification_failures: [],
    }

    this.tickets.set(ticket.id, ticket)
    return ticket
  }

  // -------------------------------------------------------------------------
  // Read operations
  // -------------------------------------------------------------------------

  /** Get a ticket by ID. Returns undefined if not found. */
  get(id: string): ApprovalTicket | undefined {
    return this.tickets.get(id)
  }

  /** List tickets, optionally filtered by status. */
  list(filter?: ApprovalListFilter): ApprovalTicket[] {
    const results: ApprovalTicket[] = []
    for (const ticket of this.tickets.values()) {
      if (filter?.status && ticket.status !== filter.status) continue
      results.push(ticket)
    }
    return results
  }

  /** Shortcut: list only pending tickets. */
  listPending(): ApprovalTicket[] {
    return this.list({ status: 'pending' })
  }

  // -------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------

  /**
   * Resolve a pending ticket.
   *
   * @returns `true` if the ticket was resolved, `false` if not found or
   *          already resolved (no double-resolution).
   */
  resolve(
    id: string,
    status:
      | 'approved'
      | 'denied'
      | 'timeout'
      | 'break_glass'
      | 'client_disconnected'
      | 'shutdown_cancelled'
      | 'cancelled',
    resolvedBy?: string,
    options?: { denial_reason?: string; break_glass_reason?: string },
  ): boolean {
    const ticket = this.tickets.get(id)
    if (!ticket || ticket.status !== 'pending') return false

    ticket.status = status
    ticket.resolved_at = new Date(this.now()).toISOString()
    if (resolvedBy) ticket.resolved_by = resolvedBy
    if (options?.denial_reason) ticket.denial_reason = options.denial_reason
    if (options?.break_glass_reason) ticket.break_glass_reason = options.break_glass_reason

    const bytes = inputBytes(ticket)
    this.resolvedBytes.set(id, bytes)
    this.resolvedTotalBytes += bytes
    this.scheduleEviction()
    return true
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  /** Remove resolved tickets older than the retention period. */
  cleanup(): void {
    const cutoff = this.now() - this.resolvedRetentionMs

    for (const [id, ticket] of this.tickets) {
      if (ticket.status === 'pending') continue
      if (ticket.resolved_at && new Date(ticket.resolved_at).getTime() < cutoff) {
        this.drop(id)
      }
    }
  }

  /**
   * Evict on the next turn of the event loop, never inside `resolve`: the
   * call that was waiting reads its ticket once more when it continues.
   */
  private scheduleEviction(): void {
    if (this.evictionTimer !== null || this.resolvedTotalBytes <= MAX_RESOLVED_INPUT_BYTES) return
    this.evictionTimer = setImmediate(() => {
      this.evictionTimer = null
      for (const id of this.resolvedBytes.keys()) {
        if (this.resolvedTotalBytes <= MAX_RESOLVED_INPUT_BYTES) return
        this.drop(id)
      }
    })
    this.evictionTimer.unref()
  }

  private drop(id: string): void {
    this.tickets.delete(id)
    this.resolvedTotalBytes -= this.resolvedBytes.get(id) ?? 0
    this.resolvedBytes.delete(id)
  }

  /** Clear the cleanup timer and mark the queue as closed. */
  close(): void {
    this.closed = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.evictionTimer !== null) {
      clearImmediate(this.evictionTimer)
      this.evictionTimer = null
    }
  }
}

function inputBytes(ticket: ApprovalTicket): number {
  try {
    return Buffer.byteLength(JSON.stringify(ticket.tool_input), 'utf8')
  } catch {
    // Nested too deeply to measure: counted as more than the whole bound.
    return MAX_RESOLVED_INPUT_BYTES + 1
  }
}
