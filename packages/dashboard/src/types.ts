// ---------------------------------------------------------------------------
// Dashboard API response types.
//
// These mirror the shapes returned by the proxy's dashboard REST API and
// SSE event stream. Defined here (not imported from @gethelio/proxy) to
// keep the packages decoupled at the API contract boundary.
// ---------------------------------------------------------------------------

// -- Health ------------------------------------------------------------------

export interface AuthSessionResponse {
  readonly auth_required: boolean
  readonly authenticated: boolean
  readonly expires_at?: string
  readonly csrf_token?: string
}

export interface HealthResponse {
  readonly status: string
  readonly version: string
  readonly uptime: number
}

// -- Audit -------------------------------------------------------------------

export interface AuditRecord {
  readonly id: string
  readonly timestamp: string
  readonly session_id: string | null
  /** Identity strategy that produced session_id (issue #218), or null. */
  readonly session_source: string | null
  /**
   * The client's verbatim MCP-Protocol-Version wire claim (issue #219) —
   * the client's claim, not the upstream era, and not validated. Null when
   * the request carried no header or the record has no MCP wire.
   */
  readonly protocol_version: string | null
  /** Upstream attribution (issue #292), or null — singular mode, sideband records, pre-column rows. */
  readonly upstream: string | null
  readonly agent_id: string | null
  readonly environment: string | null
  readonly tool_name: string
  /** Absent, like `evidence_chain` and `upstream_response`, when `body_omitted_bytes` is set. */
  readonly tool_input?: Record<string, unknown>
  readonly policy_decision: string
  readonly block_reason: string | null
  readonly matched_rule: string | null
  readonly matched_rule_index: number | null
  readonly evidence_chain?: Record<string, unknown> | null
  readonly approval_status: string | null
  readonly approved_by: string | null
  readonly upstream_response?: unknown
  readonly upstream_error: string | null
  readonly upstream_http_status: number | null
  readonly upstream_latency_ms: number | null
  readonly total_duration_ms: number
  readonly approval_wait_ms: number
  readonly proxy_compute_ms: number
  readonly flagged_destructive: boolean
  readonly dry_run: boolean
  readonly created_at: string
  readonly record_kind:
    | 'tool_call'
    | 'drift_event'
    | 'install_scan'
    | 'evaluation_expired'
    | 'policy_reload'
    | 'kill_switch'
    | 'policy_simulation'
    | 'policy_generation'
  readonly origin: string
  readonly metadata: Record<string, unknown> | null
  /** Stored size of the three body fields, when they were too large to send. */
  readonly body_omitted_bytes?: number
}

export interface AuditListResponse {
  readonly data: readonly AuditRecord[]
  readonly total: number
  readonly limit: number
  readonly offset: number
}

export interface AuditRecordResponse {
  readonly data: AuditRecord
}

// -- Feed (same shape as AuditListResponse) ----------------------------------

export type FeedResponse = AuditListResponse

// -- Approvals ---------------------------------------------------------------

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'timeout'
  | 'break_glass'
  | 'client_disconnected'
  | 'shutdown_cancelled'
  | 'cancelled'

/** One breached budget on a break-glass approval ticket (issue #14). */
export interface BudgetBreachContext {
  readonly name: string
  readonly limit: number
  readonly spent: number
  readonly attempted_amount: number
  readonly currency: string
  readonly window: string
}

/**
 * One changed aspect of a tool definition on a drift-escalated ticket
 * (issue #60). A side the tool gained or dropped is missing from the wire
 * object (never null); a JSON `null` side is a value.
 */
export interface ToolDriftChange {
  readonly aspect: string
  readonly baseline?: unknown
  readonly current?: unknown
}

/**
 * The drift context on a ticket raised for a drifted tool (issue #60).
 * `mode` is the CALL's `on_tool_drift` mode, identical on every ticket the
 * call raises; which gate holds this ticket is read from its other fields.
 */
export interface ToolDriftContext {
  readonly changes: readonly ToolDriftChange[]
  readonly mode: 'require_approval' | 'log'
}

export interface ApprovalTicket {
  readonly id: string
  readonly tool_name: string
  readonly tool_input: Record<string, unknown>
  readonly matched_rule: string | null
  readonly rule_index: number | null
  readonly channel_name: string
  readonly session_id: string | null
  /** Identity strategy behind session_id (issue #251); absent when unattributed. */
  readonly session_source?: string
  /** Upstream attribution (issue #292); absent in singular mode. */
  readonly upstream?: string
  readonly requested_at: string
  readonly timeout_at: string
  readonly timeout_ms: number
  /** Present on break-glass (budget) tickets: the overages one approval covers. */
  readonly breached_budgets?: readonly BudgetBreachContext[]
  /** Present when the tool was drifted at submit time (issue #60). */
  readonly tool_drift?: ToolDriftContext
  readonly status: ApprovalStatus
  readonly resolved_at?: string
  readonly resolved_by?: string
  readonly denial_reason?: string
  readonly break_glass_reason?: string
  readonly escalated_at?: string
  readonly escalated_to?: readonly string[]
  readonly notification_failures?: readonly ApprovalNotificationFailure[]
}

export interface ApprovalsResponse {
  readonly data: readonly ApprovalTicket[]
  readonly total: number
  readonly limit: number
  readonly offset: number
}

// -- Limits ------------------------------------------------------------------

export interface RateLimitKeyState {
  readonly key: string
  readonly current: number
  readonly limit: number
  readonly window_ms: number
  readonly reset_at_ms: number
}

export interface SpendLimitKeyState {
  readonly key: string
  readonly current_spend: number
  readonly limit: number
  readonly currency: string
  readonly window_ms: number
  readonly reset_at_ms: number
}

export interface LimitsResponse {
  readonly rate_limits: readonly RateLimitKeyState[]
  readonly spend_limits: readonly SpendLimitKeyState[]
}

// -- Budgets (issue #14) -------------------------------------------------------

export interface BudgetBucketState {
  readonly bucket_key: string
  readonly spent: number
  readonly remaining: number
  /** Epoch ms when the oldest entry ages out; null for session pots. */
  readonly reset_at_ms: number | null
  readonly last_activity_ms: number
}

export interface BudgetState {
  readonly name: string
  readonly limit: number
  readonly currency: string
  /** Raw config window string: a duration like "24h", or "session". */
  readonly window: string
  readonly key: 'global' | 'session' | 'sender_id'
  readonly on_exceed: 'deny' | 'require_approval'
  readonly buckets: readonly BudgetBucketState[]
}

export interface BudgetsResponse {
  readonly budgets: readonly BudgetState[]
}

/** One ledger row from GET /api/budgets/:name/events. */
export interface BudgetEventRecord {
  readonly id: string
  readonly budget_name: string
  readonly bucket_key: string
  readonly kind: 'spend' | 'approved_overage'
  readonly amount: number
  readonly currency: string
  readonly tool_name: string
  readonly origin: string
  readonly audit_record_id: string | null
  readonly timestamp: string
  readonly timestamp_ms: number
  readonly created_at: string
  /**
   * Upstream attribution joined from the referenced audit record (issue
   * #292), or null — singular mode, unresolved or null audit ids, rows
   * predating the audit column. Nulls are ordinary, never an error state.
   */
  readonly upstream: string | null
}

export interface BudgetEventsResponse {
  readonly data: readonly BudgetEventRecord[]
  readonly total: number
  readonly limit: number
  readonly offset: number
}

// -- Analytics ---------------------------------------------------------------

export interface TimeBucket {
  readonly bucket: string
  readonly count: number
}

export interface DecisionCount {
  readonly decision: string
  readonly count: number
}

export interface ToolCount {
  readonly tool_name: string
  /**
   * Upstream half of the (tool, upstream) pair (issue #297): null in
   * singular mode. Optional — unlike the record/event mirrors — because
   * older proxies omit it and this surface has an explicit degradation
   * idiom (the `by_block_reason` precedent in AnalyticsPage).
   */
  readonly upstream?: string | null
  readonly count: number
}

export interface AnalyticsResponse {
  readonly total: number
  readonly allowed_total?: number
  readonly by_decision: readonly DecisionCount[]
  readonly blocked_total?: number
  readonly dry_run_total?: number
  readonly applied_total?: number
  readonly by_block_reason?: ReadonlyArray<{ reason: string; count: number }>
  readonly top_tools: readonly ToolCount[]
  readonly approval_rate: number | null
  readonly per_hour: readonly TimeBucket[]
}

// -- Policy status (issue #396) ---------------------------------------------

/** The readiness block of `GET /api/policy/status`: recent activity against the floor. */
export interface PolicyStatusReadiness {
  readonly ready: boolean
  /** True when the loaded policy enforces something; the banner never shows then. */
  readonly suppressed: boolean
  readonly calls_in_window: number
  readonly tool_doors_called_in_window: number
  /** The earliest persisted tool call within retention, or null on an empty store. */
  readonly first_seen: string | null
  readonly thresholds: { readonly min_calls: number; readonly min_tool_doors: number }
}

/**
 * `GET /api/policy/status`, schema version 1. The dashboard reads the window
 * and the readiness block; the other blocks are the CLI's and are typed
 * loosely here on purpose.
 */
export interface PolicyStatusResponse {
  readonly schema_version: number
  readonly generated_at: string
  readonly window: string
  readonly policy: Readonly<Record<string, unknown>>
  readonly surface: Readonly<Record<string, unknown>>
  readonly coverage: Readonly<Record<string, unknown>>
  readonly persisted: Readonly<Record<string, unknown>>
  readonly readiness: PolicyStatusReadiness
}

// -- Evidence ----------------------------------------------------------------

export interface EvidenceResponse {
  readonly data: unknown
}

// -- SSE Events --------------------------------------------------------------

export interface ActionEvent {
  readonly id: string
  readonly tool_name: string
  readonly policy_decision: string
  readonly block_reason: string | null
  readonly approval_status: string | null
  readonly session_id: string | null
  /** Identity strategy that produced session_id (issue #218), or null. */
  readonly session_source: string | null
  /** The client's verbatim MCP-Protocol-Version wire claim (issue #219), or null. */
  readonly protocol_version: string | null
  readonly agent_id: string | null
  readonly environment: string | null
  readonly timestamp: string
  readonly total_duration_ms: number
  readonly approval_wait_ms: number
  readonly proxy_compute_ms: number
  readonly flagged_destructive: boolean
  readonly dry_run: boolean
  readonly matched_rule: string | null
  readonly matched_rule_index: number | null
  // record_kind + origin let the live Feed render an origin/kind chip. metadata is
  // intentionally omitted here — the Feed fetches the full AuditRecord on card expand.
  readonly record_kind: AuditRecord['record_kind']
  readonly origin: string
  /** Upstream attribution from the audit record (issue #292), or null. */
  readonly upstream: string | null
}

export interface ApprovalRequestedEvent {
  readonly ticket_id: string
  readonly tool_name: string
  readonly channel: string
  readonly requested_at: string
  /** Upstream attribution from the ticket (issue #292), or null. */
  readonly upstream: string | null
}

export interface ApprovalResolvedEvent {
  readonly ticket_id: string
  readonly status: string
  readonly resolved_by?: string
  readonly resolved_at: string
}

export interface ApprovalNotificationFailure {
  readonly channel: string
  readonly phase: 'initial' | 'escalation'
  readonly error: string
  readonly failed_at: string
}

export interface ApprovalNotificationFailedEvent {
  readonly ticket_id: string
  readonly channel: string
  readonly phase: 'initial' | 'escalation'
  readonly error: string
}

export interface LimitWarningEvent {
  readonly key: string
  readonly type: 'rate' | 'spend'
  readonly current: number
  readonly limit: number
  readonly utilization: number
  /**
   * Upstream name parsed from a partitioned bucket key (issue #292), or
   * null — session keys, singular tool keys, and sideband keys have no door.
   */
  readonly upstream: string | null
}

export interface BudgetUpdateEvent {
  readonly name: string
  readonly bucket_key: string
  readonly kind: 'spend' | 'approved_overage'
  readonly amount: number
  readonly spent: number
  readonly remaining: number
  readonly limit: number
  readonly currency: string
  readonly utilization: number
  /** The charging door's upstream attribution (issue #292), or null. */
  readonly upstream: string | null
}

export interface BudgetBreachedEvent {
  readonly name: string
  readonly bucket_key: string
  readonly on_exceed: 'deny' | 'require_approval'
  readonly attempted_amount: number
  readonly spent: number
  readonly limit: number
  readonly currency: string
  /** The charging door's upstream attribution (issue #292), or null. */
  readonly upstream: string | null
}

export type DashboardEventType =
  | 'action'
  | 'approval_requested'
  | 'approval_resolved'
  | 'approval_notification_failed'
  | 'limit_warning'
  | 'budget_update'
  | 'budget_breached'

export interface DashboardEventMap {
  action: ActionEvent
  approval_requested: ApprovalRequestedEvent
  approval_resolved: ApprovalResolvedEvent
  approval_notification_failed: ApprovalNotificationFailedEvent
  limit_warning: LimitWarningEvent
  budget_update: BudgetUpdateEvent
  budget_breached: BudgetBreachedEvent
}
