// ---------------------------------------------------------------------------
// Outcome helpers for rendering and filtering audit/feed decisions.
// ---------------------------------------------------------------------------

export type DisplayOutcome =
  | 'allow'
  | 'deny'
  | 'rejected'
  | 'approval_denied'
  | 'approval_timeout'
  | 'client_disconnected'
  | 'shutdown_cancelled'
  | 'rate_limited'
  | 'spend_limited'
  | 'budget_exceeded'
  | 'session_unresolved'
  | 'dry_run'

export type OutcomeFilterValue = Exclude<DisplayOutcome, never>

export interface DecisionLike {
  readonly policy_decision?: string
  readonly block_reason?: string | null
  readonly approval_status?: string | null
  readonly dry_run?: boolean
}

export interface AuditOutcomeParams {
  readonly decision?: string
  readonly reason?: string
  readonly blocked?: boolean
  readonly dry_run?: boolean
}

/** Derive the operator-facing outcome from raw audit/action fields. */
export function deriveDisplayOutcome(record: DecisionLike): DisplayOutcome {
  if (record.dry_run) return 'dry_run'

  switch (record.block_reason) {
    case 'rate_limited':
      return 'rate_limited'
    case 'spend_limited':
      return 'spend_limited'
    case 'budget_exceeded':
      // A named-budget denial (issue #14). It usually rides
      // policy_decision "allow" — the rule allowed, the budget gate blocked —
      // so it must be pinned before the policy_decision fallthrough or the
      // dashboard would render a blocked call as Allow.
      return 'budget_exceeded'
    case 'session_unresolved':
      // A session-keyed control engaged with no resolved identity
      // (issue #218). Rides policy_decision "rate_limit" | "spend_limit" |
      // "allow" — same render-as-Allow hazard as budget_exceeded above.
      return 'session_unresolved'
    case 'approval_denied':
      return 'approval_denied'
    case 'approval_timeout':
      return 'approval_timeout'
    case 'client_disconnected':
      return 'client_disconnected'
    case 'shutdown_cancelled':
      return 'shutdown_cancelled'
    case 'install_denied':
      // Install-time denial (issue #13). Rendered as a deny; #16 may add a
      // dedicated chip. Pinned here so a blocked install never falls through to
      // "allow" regardless of policy_decision.
      return 'deny'
    case 'kill_switch':
      // A call refused by the kill switch, or the operator's kill record
      // itself (issue #402). The kill record rides the constant decision
      // 'kill_switch', so without this pin it would render Allow; the resume
      // record (a null reason) falls through to Allow beside its chip, the
      // applied-reload precedent.
      return 'deny'
    default:
      break
  }

  // A refused policy reload (record_kind policy_reload, issue #341) rides
  // policy_decision 'policy_reload' with the outcome in block_reason and
  // must never render as Allow (the #276 hazard class). An applied reload
  // keeps the drift precedent: an Allow badge beside the Reload chip.
  if (record.policy_decision === 'policy_reload' && record.block_reason != null) return 'rejected'
  if (record.policy_decision === 'deny') return 'deny'
  // Decision-first fallback (issue #276): a rejected record must never render
  // as Allow, whatever its block_reason. Reason pins above exist only where a
  // distinct outcome needs its own rendering; structural rejections
  // (missing_tool_name, tool_name_too_long, header_mismatch, and every future
  // class) land here.
  if (record.policy_decision === 'rejected') return 'rejected'
  return 'allow'
}

/** Format a display outcome into the dashboard badge label. */
export function formatDisplayOutcome(outcome: DisplayOutcome): string {
  switch (outcome) {
    case 'allow':
      return 'Allow'
    case 'deny':
      return 'Deny'
    case 'rejected':
      return 'Rejected'
    case 'approval_denied':
      return 'Approval Denied'
    case 'approval_timeout':
      return 'Approval Timeout'
    case 'client_disconnected':
      return 'Client Disconnected'
    case 'shutdown_cancelled':
      return 'Shutdown Cancelled'
    case 'rate_limited':
      return 'Rate Limited'
    case 'spend_limited':
      return 'Spend Limited'
    case 'budget_exceeded':
      return 'Budget Exceeded'
    case 'session_unresolved':
      return 'Session Unresolved'
    case 'dry_run':
      return 'Dry Run'
  }
}

/** Optional context chip for non-obvious allow-paths. */
export function deriveOutcomeContext(record: DecisionLike): string | null {
  if (deriveDisplayOutcome(record) !== 'allow') return null

  if (record.policy_decision === 'rate_limit') return 'Rate Limit Rule'
  if (record.policy_decision === 'spend_limit') return 'Spend Limit Rule'
  // An operator's acceptance of a drifted definition (issue #60) is a
  // drift_event whose null block_reason reads Allow; the chip says what it is.
  if (record.policy_decision === 'baseline_accepted') return 'Baseline Accepted'
  if (
    record.policy_decision === 'require_approval' ||
    record.approval_status === 'approved' ||
    record.approval_status === 'break_glass'
  ) {
    return 'Via Approval'
  }
  return null
}

/** Match a record against the selected outcome filter. */
export function matchesOutcomeFilter(
  record: DecisionLike,
  filter: OutcomeFilterValue | null,
): boolean {
  if (!filter) return true
  return deriveDisplayOutcome(record) === filter
}

/** Translate outcome filters into server-side /api/audit query params. */
export function outcomeFilterToAuditParams(filter: OutcomeFilterValue | null): AuditOutcomeParams {
  switch (filter) {
    case 'allow':
      return { blocked: false, dry_run: false }
    case 'deny':
      return { decision: 'deny' }
    case 'rejected':
      return { decision: 'rejected' }
    case 'approval_denied':
      return { reason: 'approval_denied' }
    case 'approval_timeout':
      return { reason: 'approval_timeout' }
    case 'client_disconnected':
      return { reason: 'client_disconnected' }
    case 'shutdown_cancelled':
      return { reason: 'shutdown_cancelled' }
    case 'rate_limited':
      return { reason: 'rate_limited' }
    case 'spend_limited':
      return { reason: 'spend_limited' }
    case 'budget_exceeded':
      return { reason: 'budget_exceeded' }
    case 'session_unresolved':
      return { reason: 'session_unresolved' }
    case 'dry_run':
      return { dry_run: true }
    default:
      return {}
  }
}
