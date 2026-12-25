// ---------------------------------------------------------------------------
// Audit record types — the canonical shape of every audit log entry.
// ---------------------------------------------------------------------------

/** A single audit log entry recording a tool call and its governance outcome. */
export interface AuditRecord {
  /** Unique record identifier (UUID v4). */
  readonly id: string
  /** ISO 8601 timestamp of when the tool call was received by the proxy. */
  readonly timestamp: string
  /** Resolved governance session id, or the adapter-supplied id on sideband records. */
  readonly session_id: string | null
  /**
   * Which identity strategy produced session_id (issue #218): `header`,
   * `meta`, `legacy_header`, or `transport` on the MCP door, `sideband` for
   * adapter-supplied ids. Null when no session resolved.
   */
  readonly session_source: string | null
  /** Agent identifier from config or request header, if present. */
  readonly agent_id: string | null
  /** Runtime environment label configured on proxy startup, if set. */
  readonly environment: string | null
  /** The name of the tool that was called. */
  readonly tool_name: string
  /** The arguments passed to the tool call. */
  readonly tool_input: Record<string, unknown>
  /** The policy engine's decision: allow, deny, require_approval, etc. */
  readonly policy_decision: string
  /** Structured block reason (when blocked), e.g. evidence_expired. */
  readonly block_reason: string | null
  /** Name of the policy rule that matched, if any. */
  readonly matched_rule: string | null
  /** Index of the matched rule in config order, if any. */
  readonly matched_rule_index: number | null
  /** Evidence context from the evidence grounding system. */
  readonly evidence_chain: Record<string, unknown> | null
  /** Approval workflow status: pending, approved, denied, timeout. */
  readonly approval_status: string | null
  /** Identity of the approver, if approval was granted. */
  readonly approved_by: string | null
  /**
   * The stored tool outcome. The MCP door (`GovernedForwarder`) stores the
   * upstream JSON-RPC response body; a sideband row stores the bare
   * `result` the adapter reported at `/audit`, even when its declared
   * origin is `mcp`. Under `audit.include_responses: true` either is
   * stored verbatim. Under `false` a {@link ResponseSummary} replaces it:
   * the envelope read by its JSON-RPC members, the bare result by the
   * row's `upstream_error` (`has_error: true` means the adapter reported
   * `status: error`); the store picks the reading by origin, so an adapter
   * that declares `origin: mcp` has its bare result summarized as an
   * envelope. Null on a row the MCP door denied (no upstream request was
   * made), and on a sideband row when the `/audit` report carried no
   * `result`, the evaluation ended at `/evaluate` (a block or a dry run
   * takes no report), it expired unreported (`evaluation_expired`), or the
   * row is an install scan.
   */
  readonly upstream_response: unknown
  /** Error message from upstream, if the call failed. */
  readonly upstream_error: string | null
  /** HTTP status code returned by upstream, if a response was received. */
  readonly upstream_http_status: number | null
  /** Time in milliseconds the upstream request took. */
  readonly upstream_latency_ms: number | null
  /** End-to-end time from request receipt to final response. */
  readonly total_duration_ms: number
  /** Time spent waiting in the approval queue, if applicable. */
  readonly approval_wait_ms: number
  /** Proxy compute time excluding approval waits and upstream processing. */
  readonly proxy_compute_ms: number
  /** Whether the tool was flagged as potentially destructive (destructiveHint). */
  readonly flagged_destructive: boolean
  /** Whether this record was produced in dry-run mode. */
  readonly dry_run: boolean
  /**
   * Record category discriminator (issues #12/#16). `'tool_call'` is the
   * default for governed tool calls; `'drift_event'` for tool-definition drift
   * records; `'install_scan'` for sideband install evaluations; and
   * `'evaluation_expired'` for sideband evaluations whose `/audit` never
   * arrived (the bypass/tamper signal — block_reason stays null so they do not
   * count as enforcement blocks); and `'policy_reload'` for a config reload
   * attempt the proxy records about itself (issue #341): the outcome is in
   * `block_reason` and under `evidence_chain.policy_reload`, and the decision
   * column holds the constant `policy_reload` so analytics can exclude the kind;
   * and `'kill_switch'` for an operator kill or resume (issue #402), the same
   * pattern under `evidence_chain.kill_switch` with the constant `kill_switch`;
   * and `'policy_simulation'` for one `helio policy simulate` run (issue
   * #490), the same pattern under `evidence_chain.policy_simulation` with the
   * constant `policy_simulation`, the one record a process other than the
   * proxy writes; and `'policy_generation'` for one policy generation run
   * (issue #522), the same pattern under `evidence_chain.policy_generation`
   * with the constant `policy_generation`, stamped with the candidate's hash
   * when a candidate was written and carrying none otherwise.
   */
  readonly record_kind:
    | 'tool_call'
    | 'drift_event'
    | 'install_scan'
    | 'evaluation_expired'
    | 'policy_reload'
    | 'kill_switch'
    | 'policy_simulation'
    | 'policy_generation'
  /**
   * Enforcement origin: `'mcp'` for the proxy path, or an adapter-supplied
   * origin string (e.g. `'openclaw'`) for sideband-governed calls. Surfaces
   * the enforcement-grade ladder (structural vs host-enforced) per record.
   */
  readonly origin: string
  /**
   * Adapter-supplied context object (reserved keys: `channel_id`, `sender_id`,
   * `sender_name`, `conversation_id`). Null for MCP-origin records. Backs
   * `match.metadata.*` (#13) and the dashboard metadata columns (#16).
   */
  readonly metadata: Record<string, unknown> | null
  /**
   * The client's verbatim MCP-Protocol-Version wire claim on the inbound
   * request (issue #219) — the CLIENT'S claim, not the upstream era, and not
   * a validated fact. Recorded uncapped: truncation would manufacture a
   * false claim in an audit record. Null when the request carried no header
   * and on records with no MCP wire (drift events, sideband records).
   */
  readonly protocol_version: string | null
  /**
   * Name of the upstream MCP server this record is attributed to (issue
   * #292). Null in singular mode (no named upstreams configured), on
   * sideband records (no MCP door), and on rows that predate the column.
   * Required-nullable like session_source/protocol_version: a producer that
   * could silently omit it would exempt that door from attribution.
   */
  readonly upstream: string | null
  /**
   * SHA-256 (lowercase hex) of the config file bytes in force when the
   * record was written (issue #341); the value `helio config hash` prints.
   * Stamped by the writer, never by a record builder. Null on rows written
   * before the column existed.
   */
  readonly config_sha256: string | null
  /** ISO 8601 timestamp of when the record was persisted. */
  readonly created_at: string
}

/**
 * A record as a list read returns it when its bodies are too large to carry:
 * everything but the three body fields, and how many bytes they hold. The
 * stored record is unchanged; the export still returns it whole. DTO:
 * snake_case, it is a REST response body.
 */
export interface ReducedAuditRecord extends Omit<
  AuditRecord,
  'tool_input' | 'evidence_chain' | 'upstream_response'
> {
  readonly tool_input?: undefined
  readonly evidence_chain?: undefined
  readonly upstream_response?: undefined
  /** Stored size of the omitted `tool_input`, `evidence_chain` and `upstream_response`. */
  readonly body_omitted_bytes: number
}

/** One record of a bounded read: whole, or reduced. */
export type ListedAuditRecord =
  | (AuditRecord & { readonly body_omitted_bytes?: undefined })
  | ReducedAuditRecord

/** What a record builder produces: the stored shape without the ids and with the writer-stamped hash optional. */
export type AuditRecordInput = Omit<AuditRecord, 'id' | 'created_at' | 'config_sha256'> & {
  readonly config_sha256?: string | null
}

// ---------------------------------------------------------------------------
// Query types for the dashboard API.
// ---------------------------------------------------------------------------

/** Fields available for filtering audit record queries. */
export interface AuditQueryFilters {
  /** Filter by tool name (exact match). */
  readonly tool_name?: string
  /** Filter by policy decision (exact match). */
  readonly policy_decision?: string
  /** Filter by block reason (exact match). */
  readonly block_reason?: string
  /** Filter by whether a call was blocked (block_reason non-null). */
  readonly blocked?: boolean
  /** Filter by session ID (exact match). */
  readonly session_id?: string
  /**
   * Filter by session identity source (exact match — the five-value
   * `header` / `meta` / `legacy_header` / `transport` / `sideband`
   * vocabulary, issue #250). SQL equality: rows whose session_source is
   * NULL never match any filter value.
   */
  readonly session_source?: string
  /**
   * Filter by upstream name (exact match). SQL equality: rows whose
   * upstream is NULL never match any filter value.
   */
  readonly upstream?: string
  /** Filter by agent ID (exact match). */
  readonly agent_id?: string
  /** Include only records created at or after this ISO 8601 timestamp. */
  readonly from?: string
  /** Include only records created at or before this ISO 8601 timestamp. */
  readonly to?: string
  /** Include only records flagged as destructive (true) or not (false). */
  readonly flagged_destructive?: boolean
  /** Include only dry-run records (true) or non-dry-run records (false). */
  readonly dry_run?: boolean
  /** Filter by record kind (tool_call / drift_event / install_scan / evaluation_expired). */
  readonly record_kind?: string
  /** Filter by enforcement origin (e.g. 'mcp', 'openclaw'). */
  readonly origin?: string
  /** Filter by metadata.channel_id (adapter-supplied; JSON-extracted, substring match). */
  readonly channel_id?: string
  /** Filter by metadata.sender_id (adapter-supplied; JSON-extracted, substring match). */
  readonly sender_id?: string
  /** Include only records where upstream HTTP status is >= this value. */
  readonly upstream_status_min?: number
  /** Include only records where upstream HTTP status is <= this value. */
  readonly upstream_status_max?: number
}

/** Pagination options for list queries. */
export interface AuditPaginationOptions {
  /** Maximum number of records to return (default: 50, max: 1,000 — `LIST_MAX_PAGE_SIZE`). */
  readonly limit?: number
  /** Number of records to skip (default: 0). */
  readonly offset?: number
  /** Sort order by created_at (default: 'desc'). */
  readonly order?: 'asc' | 'desc'
}

/** Paginated result set from a list query. */
export interface AuditListResult<Row = ListedAuditRecord> {
  readonly records: readonly Row[]
  readonly total: number
  readonly limit: number
  readonly offset: number
}

// ---------------------------------------------------------------------------
// Replay reads (issue #488): what a policy simulation asks the store for.
// ---------------------------------------------------------------------------

/** The window and the two exact filters a replay applies, every one on `timestamp`. */
export interface ReplayFilters {
  /** Include only rows whose `timestamp` is at or after this ISO 8601 instant. */
  readonly from?: string
  /** Include only rows whose `timestamp` is at or before this ISO 8601 instant. */
  readonly to?: string
  /** Exact match on `upstream`; a null column never matches. */
  readonly upstream?: string
  /** Exact match on `session_id`; a null column never matches. */
  readonly sessionId?: string
}

/** The replay filters plus the epoch and the warm-up bound. */
export interface ReplayRowFilters extends ReplayFilters {
  /**
   * Exact match on `config_sha256`; `null` selects the rows with no hash,
   * absent selects every epoch.
   */
  readonly configSha256?: string | null
  /** Exclusive upper bound on `timestamp`: the warm-up before an epoch's first row. */
  readonly before?: string
}

/**
 * One run of equal `config_sha256` among the tool calls of a window in
 * `timestamp` order (issue #488): a config epoch. Null is its own value,
 * and a rollback (A, B, A) is three runs. DTO: snake_case, it is printed
 * as part of a simulation result.
 */
export interface ConfigEpochRun {
  readonly config_sha256: string | null
  readonly rows: number
  readonly first_timestamp: string
  readonly last_timestamp: string
  /**
   * The `rowid` of the run's first and last rows in the listing's own
   * `(timestamp, rowid)` order (issue #490): a run boundary is a position
   * in that order, and a reload at the boundary instant belongs to the side
   * its rowid puts it on. Join keys for {@link EpochReloads}; a report
   * copies fields by name and never prints them.
   */
  readonly first_rowid: number
  readonly last_rowid: number
}

/**
 * The applied `policy_reload` rows that describe one config epoch (issue
 * #490): `within` is every applied reload carrying the run's hash between
 * the neighboring runs, oldest first, and `opener` is the latest of them
 * that no genuine row of the run precedes (undefined when a row of the run
 * was inserted before every reload to its hash, and for a null-hash run).
 * The opener is a member of `within`.
 */
export interface EpochReloads {
  readonly opener: AuditRecord | undefined
  readonly within: readonly AuditRecord[]
}

// ---------------------------------------------------------------------------
// Aggregate types — for dashboard analytics.
// ---------------------------------------------------------------------------

/** Time-bucket aggregation for dashboard charts. */
export interface AuditTimeBucket {
  /** ISO 8601 timestamp for the start of the bucket. */
  readonly bucket: string
  /** Number of records in this bucket. */
  readonly count: number
}

/** One called tool-door pair in the persisted window (issue #396). */
export interface PersistedPair {
  readonly tool_name: string
  /** The MCP door's configured name; null in singular mode and for every sideband row. */
  readonly upstream: string | null
  /** `mcp` for the proxy path, the adapter's declared origin for sideband rows. */
  readonly origin: string
  readonly calls: number
}

/**
 * What the audit store holds for the authority report (issue #396). Every
 * window figure counts tool calls persisted since `since`; `first_seen` is
 * the earliest persisted tool call within retention.
 */
export interface PersistedSummary {
  readonly since: string
  readonly calls: number
  readonly sessions: number
  readonly first_seen_in_window: string | null
  /** The newest persisted tool call within the window; null on an empty window (issue #522). */
  readonly last_seen_in_window: string | null
  readonly pairs: readonly PersistedPair[]
  readonly first_seen: string | null
}

/** Aggregated statistics for the dashboard. */
export interface AuditAggregateStats {
  /** Total number of records in the time range. */
  readonly total: number
  /** Total records that resolved without a block (`block_reason IS NULL`), excluding drift events. */
  readonly allowed_total: number
  /** Total records that resolved with a block (`block_reason IS NOT NULL`). */
  readonly blocked_total: number
  /** Total records produced in dry-run mode (`dry_run = 1`). */
  readonly dry_run_total: number
  /** Total records produced in applied mode (`dry_run = 0`). */
  readonly applied_total: number
  /** Counts grouped by policy decision. */
  readonly by_decision: ReadonlyArray<{
    readonly decision: string
    readonly count: number
  }>
  /** Counts grouped by block reason for blocked records only. */
  readonly by_block_reason: ReadonlyArray<{
    readonly reason: string
    readonly count: number
  }>
  /**
   * Top tools by call count (max 10 rows). Each row is a (tool, upstream)
   * pair (issue #297): same-named tools on different upstreams stay
   * distinct. Upstream is null in singular mode, so all-null groups reduce
   * to exactly the pre-#297 per-tool rows.
   */
  readonly top_tools: ReadonlyArray<{
    readonly tool_name: string
    readonly upstream: string | null
    readonly count: number
  }>
  /** Approval rate (approved / total require_approval decisions), or null if none. */
  readonly approval_rate: number | null
  /** Records per hour over the time range. */
  readonly per_hour: readonly AuditTimeBucket[]
}

// ---------------------------------------------------------------------------
// Activation report types (issue #400): what the store holds for
// `helio report activation`. Every field is a count, a date or a token; the
// two names carried here (a rule name, a tool name) are projected out by the
// report unless names are asked for.
// ---------------------------------------------------------------------------

/** One block reason and its count inside the report window. */
export interface ActivationBlockReasonCount {
  readonly reason: string
  readonly count: number
}

/**
 * The windowed decision classes of `helio report activation`. The three
 * classes `permitted`, `blocked` and `dry_run` partition the persisted tool
 * calls of the window (a dry-run row counts as dry-run whatever its
 * `block_reason`), so they sum to `PersistedSummary.calls` over the same
 * `since`. `blocked_by_reason` breaks down the `blocked` class only.
 */
export interface ActivationWindow {
  readonly since: string
  readonly permitted: number
  readonly blocked: number
  readonly dry_run: number
  readonly approvals_requested: number
  /** Tool calls persisted with no session id. */
  readonly anonymous_calls: number
  /** Distinct `config_sha256` values on the window's tool calls. */
  readonly config_versions: number
  readonly blocked_by_reason: readonly ActivationBlockReasonCount[]
  /** Reload records persisted in the window, and the applied subset. */
  readonly reloads_recorded: number
  readonly reloads_applied: number
}

/**
 * The retention-wide dated facts of `helio report activation`. Each `at` is
 * the row's `created_at` (insert time). `any_policy_block` is the existence
 * check that decides whether `first_blocked_call` was walked for at all;
 * `newest_record_hash` is null on an empty table, and its `hash` is null
 * when the newest row of any kind carries no config hash;
 * `first_policy_generation` is the earliest `policy_generation` record
 * within retention (issue #522).
 */
export interface ActivationTimeline {
  readonly first_rule_decided_call: {
    readonly created_at: string
    readonly matched_rule: string
  } | null
  readonly first_applied_reload: { readonly created_at: string } | null
  readonly first_policy_generation: { readonly created_at: string } | null
  readonly any_policy_block: boolean
  readonly first_blocked_call: {
    readonly created_at: string
    readonly block_reason: string
    readonly tool_name: string
  } | null
  readonly newest_record_hash: { readonly hash: string | null } | null
}

// ---------------------------------------------------------------------------
// Store options — constructor config for the AuditStore.
// ---------------------------------------------------------------------------

/** Options for constructing an AuditStore. */
export interface AuditStoreOptions {
  /** Path to the SQLite database file (use ':memory:' for in-memory). */
  readonly path: string
  /** Retention duration string (e.g. "90d"). Records older than this are purged. */
  readonly retention: string
  /** Whether to store upstream response bodies. */
  readonly includeResponses: boolean
  /** Interval in milliseconds for retention cleanup (default: 86_400_000 = 24h). Set to 0 to disable. */
  readonly cleanupIntervalMs?: number
}
