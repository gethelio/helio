import Database from 'better-sqlite3'
import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { POLICY_RELOAD_OUTCOMES } from '../config/reload-outcomes.js'
import { parseDuration } from '../config/schema.js'
import { StartupError } from '../startup-error.js'
import {
  extractResponseSummary,
  summarizeToolResult,
  type ResponseSummary,
} from '../upstream/response-summary.js'
import { clamp } from '../util/clamp.js'
import { boundStoredInput, withTruncationMarker } from './stored-input.js'
import { boundStoredResponse, withResponseMarker } from './stored-response.js'
import type { StoredResponse } from './stored-response.js'
import type {
  ActivationTimeline,
  ActivationWindow,
  ConfigEpochRun,
  EpochReloads,
  PersistedSummary,
  AuditRecord,
  AuditRecordInput,
  AuditQueryFilters,
  AuditPaginationOptions,
  AuditListResult,
  AuditAggregateStats,
  AuditStoreOptions,
  ListedAuditRecord,
  ReplayFilters,
  ReplayRowFilters,
} from './types.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * policy_decision values that describe upstream definition changes, not tool
 * calls: drift seen, drift reverted, and an operator's acceptance of a drifted
 * definition (issue #60). Load-bearing: `NON_TOOL_KINDS_SQL` names no drift
 * kind, so the allowed-call total excludes drift by decision alone.
 */
const DRIFT_EVENT_DECISIONS_SQL = "('tool_drift', 'tool_drift_reverted', 'baseline_accepted')"

/**
 * policy_decision values excluded from top-tools rankings: they do not name a
 * real tool call. Drift events describe definition changes; `rejected` records
 * a tools/call whose name is missing or too long, under a reserved sentinel
 * (issue #132). Both would otherwise pollute tool-usage rankings.
 */
const NON_TOOL_DECISIONS_SQL =
  "('tool_drift', 'tool_drift_reverted', 'baseline_accepted', 'rejected')"

/** SQL for a text column cut to 1,024 characters when it is over 4 KiB, so the whole value never leaves SQLite. */
const shortened = (column: string): string =>
  `CASE WHEN octet_length(${column}) > 4096 THEN substr(${column}, 1, 1024) || '… (truncated)' ELSE ${column} END`

/**
 * record_kind of the proxy's own config reload records (issue #341), for the
 * two selects that read reloads alone.
 */
const POLICY_RELOAD_KIND_SQL = "'policy_reload'"

/**
 * The kind of a `helio policy simulate` run's record (issue #490), the one
 * record a process other than the proxy writes. The last-policy-write seek
 * excludes it: a simulation is stamped with the candidate's hash and writes
 * no policy.
 */
const POLICY_SIMULATION_KIND_SQL = "'policy_simulation'"

/**
 * The kind of a policy generation run's record (issue #522), written by the
 * generating process and stamped with the candidate's hash when a candidate
 * was written. The last-policy-write seek excludes it: a generation writes
 * no policy either.
 */
const POLICY_GENERATION_KIND_SQL = "'policy_generation'"

/**
 * Every record_kind written about the proxy or the trail rather than about
 * a call: config reloads (issue #341), kill-switch transitions (issue #402),
 * policy simulations (issue #490) and policy generations (issue #522), the
 * two records a process other than the proxy writes. Excluded from every
 * decision aggregate (they are not decisions about calls) and kept in the
 * raw total and the per-hour series. A `record_kind` list, never a
 * `policy_decision` one: the decision list names decisions on tool calls
 * that carry no real tool.
 */
const NON_TOOL_KINDS_SQL =
  "('kill_switch', 'policy_reload', 'policy_simulation', 'policy_generation')"

/**
 * Maximum records a single bulk export may return. Shared by the dashboard
 * export route schema and the CLI export command so the advertised cap and
 * the store's actual cap cannot diverge.
 */
export const EXPORT_MAX_RECORDS = 10_000

/**
 * The bodies one `list()` page carries, and the largest one row may add. A
 * body is far larger as objects than as stored text, and a database can hold
 * rows written before arguments were bounded, so a page is limited by size as
 * well as by row count.
 */
const PAGE_BODY_BYTES = 4 * 1_024 * 1_024
const PAGE_ROW_BODY_BYTES = 1_024 * 1_024

/** The largest body a single-record read carries. */
const RECORD_BODY_BYTES = 8 * 1_024 * 1_024

/**
 * Maximum page size for paginated `list()` reads. Shared with the dashboard
 * audit route schema for the same reason as {@link EXPORT_MAX_RECORDS}.
 */
export const LIST_MAX_PAGE_SIZE = 1_000

// ---------------------------------------------------------------------------
// Schema DDL
// ---------------------------------------------------------------------------

const CREATE_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS audit_records (
  id                TEXT PRIMARY KEY,
  timestamp         TEXT NOT NULL,
  session_id        TEXT,
  session_source    TEXT,
  agent_id          TEXT,
  environment       TEXT,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT NOT NULL,
  policy_decision   TEXT NOT NULL,
  block_reason      TEXT,
  matched_rule      TEXT,
  matched_rule_index INTEGER,
  evidence_chain    TEXT,
  approval_status   TEXT,
  approved_by       TEXT,
  upstream_response TEXT,
  upstream_error    TEXT,
  upstream_http_status INTEGER,
  upstream_latency_ms REAL,
  total_duration_ms REAL NOT NULL,
  approval_wait_ms  REAL NOT NULL DEFAULT 0,
  proxy_compute_ms  REAL NOT NULL,
  flagged_destructive INTEGER NOT NULL DEFAULT 0,
  dry_run           INTEGER NOT NULL DEFAULT 0,
  record_kind       TEXT NOT NULL DEFAULT 'tool_call',
  origin            TEXT NOT NULL DEFAULT 'mcp',
  metadata          TEXT,
  protocol_version  TEXT,
  created_at        TEXT NOT NULL,
  upstream          TEXT,
  config_sha256     TEXT
);
`

const CREATE_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_audit_created_at      ON audit_records (created_at);
CREATE INDEX IF NOT EXISTS idx_audit_tool_name        ON audit_records (tool_name);
CREATE INDEX IF NOT EXISTS idx_audit_policy_decision  ON audit_records (policy_decision);
CREATE INDEX IF NOT EXISTS idx_audit_session_id       ON audit_records (session_id);
CREATE INDEX IF NOT EXISTS idx_audit_block_reason     ON audit_records (block_reason);
CREATE INDEX IF NOT EXISTS idx_audit_upstream_status_created_at ON audit_records (upstream_http_status, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_record_kind     ON audit_records (record_kind);
CREATE INDEX IF NOT EXISTS idx_audit_origin          ON audit_records (origin);
CREATE INDEX IF NOT EXISTS idx_audit_upstream        ON audit_records (upstream);
CREATE INDEX IF NOT EXISTS idx_audit_config_sha256   ON audit_records (config_sha256);
CREATE INDEX IF NOT EXISTS idx_audit_kind_created_at ON audit_records (record_kind, created_at);
`

/**
 * The index the persisted-window statements are served from (issue #396).
 * Without it SQLite picks `idx_audit_record_kind` for
 * `record_kind = 'tool_call' AND created_at >= ?` and visits every row.
 */
const KIND_CREATED_AT_INDEX = 'idx_audit_kind_created_at'

/**
 * The persisted-window statements behind `persistedSummary` (issue #396):
 * a positive `record_kind = 'tool_call'` filter (which leaves out reload,
 * drift-event, install-scan and expired rows and every future non-tool kind)
 * plus the non-tool decision list the top-tools ranking uses. The pairs are
 * grouped by `tool_name, upstream, origin`: a sideband row's door is its
 * origin (`upstream` is always null there), so a singular-mode MCP row and an
 * adapter row for one tool name are two doors.
 * @internal Exported so the store tests can assert the query plan.
 */
export const PERSISTED_SUMMARY_SQL = {
  totals: `SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions,
      MIN(created_at) AS first_seen_in_window, MAX(created_at) AS last_seen_in_window
    FROM audit_records
    WHERE record_kind = 'tool_call' AND created_at >= ? AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}`,
  pairs: `SELECT ${shortened('tool_name')} AS tool_name, upstream, origin, COUNT(*) AS calls
    FROM audit_records
    WHERE record_kind = 'tool_call' AND created_at >= ? AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}
    GROUP BY audit_records.tool_name, upstream, origin`,
  first_seen: `SELECT MIN(created_at) AS first_seen
    FROM audit_records
    WHERE record_kind = 'tool_call' AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}`,
} as const

/**
 * The windowed statements behind `activationWindow` (issue #400). Every one
 * leads with `record_kind = ... AND created_at >= ?` so the planner takes
 * `idx_audit_kind_created_at` (a range, never a scan). `classes` carries the
 * same non-tool decision list as `PERSISTED_SUMMARY_SQL.totals`, so its three
 * disjoint sums (`dry_run = 0` on permitted and on blocked; `dry_run = 1` on
 * its own) add up to that statement's `calls`; every `SUM` is coalesced
 * because `SUM` over no rows is null while `COUNT` is 0. `blocked_by_reason`
 * carries `block_reason IS NOT NULL AND dry_run = 0`, the `blocked` class's
 * own predicate, so it breaks that class down and nothing else. `reloads` is
 * window-bound like the rest.
 * @internal Exported so the store tests can assert the query plans.
 */
export const ACTIVATION_WINDOW_SQL = {
  classes: `SELECT
      COALESCE(SUM(block_reason IS NULL AND dry_run = 0), 0) AS permitted,
      COALESCE(SUM(block_reason IS NOT NULL AND dry_run = 0), 0) AS blocked,
      COALESCE(SUM(dry_run = 1), 0) AS dry_run,
      COALESCE(SUM(policy_decision = 'require_approval'), 0) AS approvals_requested,
      COALESCE(SUM(session_id IS NULL), 0) AS anonymous_calls,
      COUNT(DISTINCT config_sha256) AS config_versions
    FROM audit_records
    WHERE record_kind = 'tool_call' AND created_at >= ? AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}`,
  blocked_by_reason: `SELECT block_reason AS reason, COUNT(*) AS count
    FROM audit_records
    WHERE record_kind = 'tool_call' AND created_at >= ? AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}
      AND block_reason IS NOT NULL AND dry_run = 0
    GROUP BY block_reason
    ORDER BY block_reason`,
  reloads: `SELECT COUNT(*) AS recorded, COALESCE(SUM(block_reason IS NULL), 0) AS applied
    FROM audit_records
    WHERE record_kind = ${POLICY_RELOAD_KIND_SQL} AND created_at >= ?`,
} as const

/**
 * Every `block_reason` value a shipped record can carry that is NOT a policy
 * block on a tool call (issue #400): the nameless-call, over-long-name,
 * control-character and header-mismatch rejections, the refused reload outcomes (an applied reload stores a null
 * `block_reason` and is not listed), the install-scan denial, and the kill
 * switch (a kill record and every call refused while killed, issue #402).
 * Held in
 * byte order (`Buffer.compare` over UTF-8, the order of SQLite's BINARY
 * collation) because the list generates the range seeks of
 * `ACTIVATION_TIMELINE_SQL.any_policy_block`. A future kind that writes a
 * reason outside this list makes that check hit and the first-block walk run
 * once to its end on a database with no policy block; add the value here when
 * the kind lands.
 */
export const NON_BLOCK_REASONS: readonly string[] = sortByBytes([
  'missing_tool_name',
  'tool_name_too_long',
  'tool_name_control_character',
  'header_mismatch',
  'install_denied',
  'kill_switch',
  ...POLICY_RELOAD_OUTCOMES.filter((outcome) => outcome !== 'applied'),
])

/** Sort strings by their UTF-8 bytes, the order SQLite's BINARY collation uses. */
function sortByBytes(values: readonly string[]): readonly string[] {
  return [...values].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
}

/**
 * The existence check "does any block_reason outside `excluded` exist",
 * generated as one covering range seek per GAP between the byte-sorted
 * excluded keys (below the first, between each pair, above the last), each
 * `LIMIT 1`, joined by `UNION ALL` under one more `LIMIT 1`. An index filter
 * (`NOT IN`) is a scan of every excluded key sorting before the first hit, and
 * a term the index cannot evaluate (`dry_run`) is a row lookup per key; a
 * range seek skips both, so every branch reads only index keys and the check
 * costs the same on every face. No upper sentinel closes the last branch: a
 * reason sorting past a sentinel would go unseen.
 * @internal Exported so the store tests can pin the byte order.
 */
export function buildAnyPolicyBlockSql(excluded: readonly string[]): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`
  const keys = sortByBytes(excluded)
  const ranges: string[] = []
  let previous: string | undefined
  for (const key of keys) {
    ranges.push(
      previous === undefined
        ? `block_reason IS NOT NULL AND block_reason < ${quote(key)}`
        : `block_reason > ${quote(previous)} AND block_reason < ${quote(key)}`,
    )
    previous = key
  }
  ranges.push(
    previous === undefined ? 'block_reason IS NOT NULL' : `block_reason > ${quote(previous)}`,
  )
  const branches = ranges.map(
    (range) =>
      `SELECT 1 FROM (SELECT 1 FROM audit_records INDEXED BY idx_audit_block_reason WHERE ${range} LIMIT 1)`,
  )
  return `${branches.join(' UNION ALL ')} LIMIT 1`
}

/**
 * The retention-wide statements behind `activationTimeline` (issue #400).
 * `first_applied_reload` is a seek on `idx_audit_kind_created_at`;
 * `newest_record_hash` is one step back on `idx_audit_created_at`;
 * `any_policy_block` is the generated gap-range check on
 * `idx_audit_block_reason` (see {@link buildAnyPolicyBlockSql}). The two
 * walks read `idx_audit_kind_created_at` in `created_at` order and stop at
 * the first qualifying row: `first_rule_decided_call` (nothing indexes
 * `matched_rule`) and `first_blocked_call` (the `blocked` class's predicate,
 * so a dry-run deny or a rejected row is never the first enforcement
 * decision, and never a call refused by the kill switch, which is an
 * operator halt and not a policy decision), each bounded by the rows before
 * its first match and costing
 * about 2.5 s per million rows when no such row exists. The check exists so
 * the empty face of the second walk is skipped whenever the history holds no
 * reason outside {@link NON_BLOCK_REASONS}.
 * @internal Exported so the store tests can assert the query plans.
 */
export const ACTIVATION_TIMELINE_SQL = {
  first_rule_decided_call: `SELECT created_at, matched_rule
    FROM audit_records
    WHERE record_kind = 'tool_call' AND matched_rule IS NOT NULL
    ORDER BY created_at LIMIT 1`,
  first_applied_reload: `SELECT created_at
    FROM audit_records
    WHERE record_kind = ${POLICY_RELOAD_KIND_SQL} AND block_reason IS NULL
    ORDER BY created_at LIMIT 1`,
  first_policy_generation: `SELECT created_at
    FROM audit_records
    WHERE record_kind = ${POLICY_GENERATION_KIND_SQL}
    ORDER BY created_at LIMIT 1`,
  any_policy_block: buildAnyPolicyBlockSql(NON_BLOCK_REASONS),
  first_blocked_call: `SELECT created_at, block_reason, ${shortened('tool_name')} AS tool_name
    FROM audit_records
    WHERE record_kind = 'tool_call' AND block_reason IS NOT NULL AND dry_run = 0
      AND block_reason <> 'kill_switch'
      AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL}
    ORDER BY created_at LIMIT 1`,
  newest_record_hash: `SELECT config_sha256 FROM audit_records
    WHERE record_kind NOT IN (${POLICY_SIMULATION_KIND_SQL}, ${POLICY_GENERATION_KIND_SQL})
    ORDER BY created_at DESC LIMIT 1`,
} as const

// ---------------------------------------------------------------------------
// Bounded reads
// ---------------------------------------------------------------------------

const BODY_COLUMNS = ['tool_input', 'evidence_chain', 'upstream_response'] as const

/** Stored size of a row's bodies. SQLite reads it from the row header, not the values. */
const BODY_BYTES_SQL = BODY_COLUMNS.map((name) => `COALESCE(octet_length(${name}), 0)`).join(' + ')

const PLAIN_COLUMNS_SQL = `id, timestamp, session_id, session_source, agent_id, environment,
  ${shortened('tool_name')} AS tool_name, policy_decision, block_reason, matched_rule,
  matched_rule_index, approval_status, approved_by, upstream_http_status, upstream_latency_ms,
  total_duration_ms, approval_wait_ms, proxy_compute_ms, flagged_destructive, dry_run,
  record_kind, origin, metadata, protocol_version, upstream, config_sha256, created_at`

const WHOLE_ROW_SQL = `SELECT ${PLAIN_COLUMNS_SQL}, upstream_error, ${BODY_COLUMNS.join(', ')}
  FROM audit_records WHERE rowid = ?`

const REDUCED_ROW_SQL = `SELECT ${PLAIN_COLUMNS_SQL}, ${shortened('upstream_error')} AS upstream_error,
  '{}' AS tool_input, NULL AS evidence_chain, NULL AS upstream_response
  FROM audit_records WHERE rowid = ?`

/** A row's position and sizes, read before the row itself. */
interface RowHead {
  readonly rid: number
  readonly body_bytes: number
  readonly error_bytes: number
}

const ROW_HEAD_SQL = `rowid AS rid, ${BODY_BYTES_SQL} AS body_bytes,
  COALESCE(octet_length(upstream_error), 0) AS error_bytes`

const INSERT_SQL = `
INSERT INTO audit_records (
  id, timestamp, session_id, session_source, agent_id, environment, tool_name, tool_input,
  policy_decision, block_reason, matched_rule, matched_rule_index, evidence_chain, approval_status,
  approved_by, upstream_response, upstream_error, upstream_latency_ms,
  upstream_http_status,
  total_duration_ms, approval_wait_ms, proxy_compute_ms,
  flagged_destructive, dry_run, record_kind, origin, metadata, protocol_version, created_at,
  upstream, config_sha256
) VALUES (
  @id, @timestamp, @session_id, @session_source, @agent_id, @environment, @tool_name, @tool_input,
  @policy_decision, @block_reason, @matched_rule, @matched_rule_index, @evidence_chain, @approval_status,
  @approved_by, @upstream_response, @upstream_error, @upstream_latency_ms,
  @upstream_http_status,
  @total_duration_ms, @approval_wait_ms, @proxy_compute_ms,
  @flagged_destructive, @dry_run, @record_kind, @origin, @metadata, @protocol_version, @created_at,
  @upstream, @config_sha256
)
`

const REQUIRED_AUDIT_COLUMNS = [
  'environment',
  'block_reason',
  'matched_rule_index',
  'total_duration_ms',
  'approval_wait_ms',
  'proxy_compute_ms',
  'upstream_http_status',
  'record_kind',
  'origin',
  'metadata',
  // Deliberately listed (issue #218): pre-0.12 local DBs fail fast with the
  // documented delete-these-files message — the pre-1.0 clean-break policy.
  'session_source',
  // Same clean break, same unreleased cycle (issue #219): released users see
  // ONE break, at v0.12.0.
  'protocol_version',
  // The ratified exception to the clean break (issue #292): a database that
  // is complete except for this column is migrated in place by
  // migrateAdditiveAuditColumns instead of failing the assertion.
  'upstream',
  // The second additive column under the same exception (issue #341): a
  // v0.13 database missing only this one, or a v0.12.0 database missing
  // both, migrates in place; anything older still clean-breaks.
  'config_sha256',
] as const

// ---------------------------------------------------------------------------
// Raw row type (what SQLite returns before deserialization)
// ---------------------------------------------------------------------------

interface RawAuditRow {
  id: string
  timestamp: string
  session_id: string | null
  session_source: string | null
  agent_id: string | null
  environment: string | null
  tool_name: string
  tool_input: string
  policy_decision: string
  block_reason: string | null
  matched_rule: string | null
  matched_rule_index: number | null
  evidence_chain: string | null
  approval_status: string | null
  approved_by: string | null
  upstream_response: string | null
  upstream_error: string | null
  upstream_http_status: number | null
  upstream_latency_ms: number | null
  total_duration_ms: number
  approval_wait_ms: number
  proxy_compute_ms: number
  flagged_destructive: number
  dry_run: number
  record_kind: string
  origin: string
  metadata: string | null
  protocol_version: string | null
  created_at: string
  upstream: string | null
  config_sha256: string | null
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deserializeRow(row: RawAuditRow): AuditRecord {
  return {
    id: row.id,
    timestamp: row.timestamp,
    session_id: row.session_id,
    session_source: row.session_source,
    agent_id: row.agent_id,
    environment: row.environment,
    tool_name: row.tool_name,
    tool_input: JSON.parse(row.tool_input) as Record<string, unknown>,
    policy_decision: row.policy_decision,
    block_reason: row.block_reason,
    matched_rule: row.matched_rule,
    matched_rule_index: row.matched_rule_index,
    evidence_chain: row.evidence_chain
      ? (JSON.parse(row.evidence_chain) as Record<string, unknown>)
      : null,
    approval_status: row.approval_status,
    approved_by: row.approved_by,
    upstream_response: row.upstream_response
      ? (JSON.parse(row.upstream_response) as unknown)
      : null,
    upstream_error: row.upstream_error,
    upstream_http_status: row.upstream_http_status,
    upstream_latency_ms: row.upstream_latency_ms,
    total_duration_ms: row.total_duration_ms,
    approval_wait_ms: row.approval_wait_ms,
    proxy_compute_ms: row.proxy_compute_ms,
    flagged_destructive: row.flagged_destructive === 1,
    dry_run: row.dry_run === 1,
    record_kind: row.record_kind as AuditRecord['record_kind'],
    origin: row.origin,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    protocol_version: row.protocol_version,
    upstream: row.upstream,
    config_sha256: row.config_sha256,
    created_at: row.created_at,
  }
}

function buildWhereClause(filters: AuditQueryFilters): {
  clause: string
  params: unknown[]
} {
  const conditions: string[] = []
  const params: unknown[] = []

  if (filters.tool_name !== undefined) {
    conditions.push('tool_name LIKE ?')
    params.push(`%${filters.tool_name}%`)
  }
  if (filters.policy_decision !== undefined) {
    conditions.push('policy_decision = ?')
    params.push(filters.policy_decision)
  }
  if (filters.block_reason !== undefined) {
    conditions.push('block_reason = ?')
    params.push(filters.block_reason)
  }
  if (filters.blocked !== undefined) {
    conditions.push(filters.blocked ? 'block_reason IS NOT NULL' : 'block_reason IS NULL')
  }
  if (filters.record_kind !== undefined) {
    conditions.push('record_kind = ?')
    params.push(filters.record_kind)
  }
  if (filters.origin !== undefined) {
    conditions.push('origin LIKE ?')
    params.push(`%${filters.origin}%`)
  }
  if (filters.channel_id !== undefined) {
    conditions.push("json_extract(metadata, '$.channel_id') LIKE ?")
    params.push(`%${filters.channel_id}%`)
  }
  if (filters.sender_id !== undefined) {
    conditions.push("json_extract(metadata, '$.sender_id') LIKE ?")
    params.push(`%${filters.sender_id}%`)
  }
  if (filters.session_id !== undefined) {
    conditions.push('session_id = ?')
    params.push(filters.session_id)
  }
  if (filters.session_source !== undefined) {
    conditions.push('session_source = ?')
    params.push(filters.session_source)
  }
  if (filters.upstream !== undefined) {
    conditions.push('upstream = ?')
    params.push(filters.upstream)
  }
  if (filters.agent_id !== undefined) {
    conditions.push('agent_id = ?')
    params.push(filters.agent_id)
  }
  if (filters.from !== undefined) {
    conditions.push('created_at >= ?')
    params.push(filters.from)
  }
  if (filters.to !== undefined) {
    conditions.push('created_at <= ?')
    params.push(filters.to)
  }
  if (filters.flagged_destructive !== undefined) {
    conditions.push('flagged_destructive = ?')
    params.push(filters.flagged_destructive ? 1 : 0)
  }
  if (filters.dry_run !== undefined) {
    conditions.push('dry_run = ?')
    params.push(filters.dry_run ? 1 : 0)
  }
  if (filters.upstream_status_min !== undefined) {
    conditions.push('upstream_http_status >= ?')
    params.push(filters.upstream_status_min)
  }
  if (filters.upstream_status_max !== undefined) {
    conditions.push('upstream_http_status <= ?')
    params.push(filters.upstream_status_max)
  }

  const clause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { clause, params }
}

/**
 * The WHERE clause of a replay read (issue #488): the kind predicate the
 * caller names, then the window, the warm-up bound, the two exact filters
 * and the epoch, every value a `?` placeholder. The window and the bound
 * compare `timestamp`, the instant the door took before it decided, never
 * `created_at`.
 */
function buildReplayWhereClause(
  kindPredicate: string,
  filters: ReplayRowFilters,
): { clause: string; params: unknown[] } {
  const conditions: string[] = [kindPredicate]
  const params: unknown[] = []
  if (filters.from !== undefined) {
    conditions.push('timestamp >= ?')
    params.push(filters.from)
  }
  if (filters.to !== undefined) {
    conditions.push('timestamp <= ?')
    params.push(filters.to)
  }
  if (filters.before !== undefined) {
    conditions.push('timestamp < ?')
    params.push(filters.before)
  }
  if (filters.upstream !== undefined) {
    conditions.push('upstream = ?')
    params.push(filters.upstream)
  }
  if (filters.sessionId !== undefined) {
    conditions.push('session_id = ?')
    params.push(filters.sessionId)
  }
  if (filters.configSha256 === null) {
    conditions.push('config_sha256 IS NULL')
  } else if (filters.configSha256 !== undefined) {
    conditions.push('config_sha256 = ?')
    params.push(filters.configSha256)
  }
  return { clause: `WHERE ${conditions.join(' AND ')}`, params }
}

/** The kind predicate of the rows a replay walks: the calls and the evaluations that expired unreported. */
const REPLAY_KINDS_SQL = "record_kind IN ('tool_call', 'evaluation_expired')"

/**
 * The position bounds of one config epoch's neighbors (issue #490), on the
 * aliased row: after the previous run's last row and before the next run's
 * first row in `(timestamp, rowid)` order, each side open when the named
 * parameter is null. Shared by both statements of {@link AuditStore.epochReloads}.
 */
function epochBoundsSql(alias: string): string {
  return `(@prev_last IS NULL
        OR ${alias}.timestamp > @prev_last
        OR (${alias}.timestamp = @prev_last AND ${alias}.rowid > @prev_last_rowid))
      AND (@before IS NULL
        OR ${alias}.timestamp < @before
        OR (${alias}.timestamp = @before AND ${alias}.rowid < @next_first_rowid))`
}

/** The additive nullable columns that migrate in place (issues #292, #341), in the order they were added. */
const ADDITIVE_AUDIT_COLUMNS: ReadonlyArray<{ readonly name: string; readonly ddl: string }> = [
  { name: 'upstream', ddl: 'upstream TEXT' },
  { name: 'config_sha256', ddl: 'config_sha256 TEXT' },
]

/**
 * In-place migration for the additive columns, the ratified narrow
 * exception to the pre-1.0 clean-break policy. Runs only when EVERY missing
 * required column is additive (a v0.13 file missing `config_sha256`, a
 * v0.12.0 file missing both); anything else falls through untouched to
 * `assertRequiredSchema`'s clean-break error. One probe-then-ALTER per
 * column, with the #292 race recovery: when the ALTER throws, re-probe;
 * present means another opener landed it (not ours to report); absent
 * means rethrow the original error.
 *
 * @returns the names THIS call added, in order; the caller logs one notice each.
 * @internal Exported for direct race-path testing only.
 */
export function migrateAdditiveAuditColumns(db: DatabaseType): string[] {
  const probe = (): Set<string> => {
    const rows = db.pragma('table_info(audit_records)') as Array<{ name: string }>
    return new Set(rows.map((row) => row.name))
  }
  const existing = probe()
  const missing = new Set<string>(REQUIRED_AUDIT_COLUMNS.filter((name) => !existing.has(name)))
  if (missing.size === 0) return []
  const additive = new Set(ADDITIVE_AUDIT_COLUMNS.map((column) => column.name))
  for (const name of missing) {
    if (!additive.has(name)) return []
  }
  const added: string[] = []
  for (const column of ADDITIVE_AUDIT_COLUMNS) {
    if (!missing.has(column.name)) continue
    try {
      db.exec(`ALTER TABLE audit_records ADD COLUMN ${column.ddl}`)
    } catch (err) {
      if (probe().has(column.name)) continue
      throw err
    }
    added.push(column.name)
  }
  return added
}

/**
 * Tighten the permissions of the sqlite database file (and its WAL/SHM
 * sidecar files, if they already exist) to mode 0600. The audit DB contains
 * every governance decision the proxy has ever made — it must not be
 * readable by other local users regardless of the operator's umask.
 *
 * No-op on Windows and for the in-memory store.
 */
function restrictAuditFilePerms(dbPath: string): void {
  if (dbPath === ':memory:' || process.platform === 'win32') return
  try {
    chmodSync(dbPath, 0o600)
  } catch {
    // Best-effort: if the fs does not support POSIX perms, do not crash.
  }
  for (const suffix of ['-wal', '-shm'] as const) {
    try {
      chmodSync(dbPath + suffix, 0o600)
    } catch {
      // Sidecars are created lazily on first write; ignore ENOENT.
    }
  }
}

/**
 * Summarize a record's `upstream_response` for storage under
 * `audit.include_responses: false`.
 *
 * The MCP door (`GovernedForwarder`, origin `mcp`) stores the upstream
 * JSON-RPC envelope; every other origin is a sideband row holding the
 * adapter's bare tool result, whose outcome is the row's `upstream_error`
 * (set exactly when the adapter reported `status: error`). The origin
 * column is the only shape fact the row carries: `mcp` is also a legal
 * adapter origin, so an adapter that declares it has its bare result read
 * as an envelope, the same collision the per-origin counts document.
 */
function summarizeResponse(record: AuditRecordInput): ResponseSummary {
  return record.origin === 'mcp'
    ? extractResponseSummary(record.upstream_response)
    : summarizeToolResult(record.upstream_response, record.upstream_error != null)
}

// ---------------------------------------------------------------------------
// AuditStore
// ---------------------------------------------------------------------------

/**
 * The retention cutoff of one sweep, computed once and shared with every
 * registered hook: `iso` for `created_at`-style string comparisons, `ms`
 * for epoch-millisecond columns.
 */
export interface RetentionSweepCutoff {
  readonly iso: string
  readonly ms: number
}

/**
 * SQLite-backed audit record store.
 *
 * All read/write operations are synchronous (better-sqlite3 design).
 * The AuditWriter wraps this with a batching/buffering layer.
 */
export class AuditStore {
  private readonly db: DatabaseType
  private readonly insertStmt: Statement
  private readonly retentionMs: number
  private readonly includeResponses: boolean
  private readonly retentionSweepHooks: Array<(cutoff: RetentionSweepCutoff) => void> = []
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  /**
   * How many rows the constructor's retention purge deleted (issue #490):
   * what a read command that opened the file says it removed, by insert
   * time, before it read anything.
   */
  readonly purgedAtOpen: number

  constructor(options: AuditStoreOptions) {
    this.db = new Database(options.path)

    // WAL mode for better concurrent read/write performance
    this.db.pragma('journal_mode = WAL')
    // NORMAL synchronous is safe with WAL and faster than FULL
    this.db.pragma('synchronous = NORMAL')

    // Tighten before any schema writes so the main db file is never even
    // briefly world-readable.
    restrictAuditFilePerms(options.path)

    this.retentionMs = parseDuration(options.retention)
    this.includeResponses = options.includeResponses

    // Create table first, migrate the additive columns, validate schema, then
    // create indexes. This preserves an explicit clean-break policy for
    // incompatible pre-1.0 local schemas; the additive columns are the one
    // ratified exception (issues #292, #341). Every open migrates —
    // `helio start` and `helio export` construct the store the same way.
    this.db.exec(CREATE_TABLE_DDL)
    for (const name of migrateAdditiveAuditColumns(this.db)) {
      // eslint-disable-next-line no-console -- Intentional operational notice; stderr keeps stdout clean for piped exports
      console.error(`[helio] Audit DB migrated: added column "${name}"`)
    }
    this.assertRequiredSchema(options.path)
    // The one-time build of the (record_kind, created_at) index runs here,
    // before `helio start` binds its port and before `helio export` writes
    // its first byte: about two seconds per million rows, once. Say so on a
    // non-empty database; a fresh file builds its indexes silently.
    if (this.needsKindCreatedAtIndexBuild()) {
      // eslint-disable-next-line no-console -- Intentional operational notice; stderr keeps stdout clean for piped exports
      console.error(
        `[helio] Audit DB migrated: adding index "${KIND_CREATED_AT_INDEX}" (once; about two seconds per million rows)`,
      )
    }
    this.db.exec(CREATE_INDEX_DDL)

    // Prepare the insert statement once
    this.insertStmt = this.db.prepare(INSERT_SQL)

    // Run initial cleanup. This transaction will create the WAL/SHM
    // sidecar files if they did not exist yet, so the second
    // restrictAuditFilePerms call below catches them.
    this.purgedAtOpen = this.purgeExpired()
    restrictAuditFilePerms(options.path)

    // Schedule periodic cleanup. Also re-tightens file permissions in case
    // sqlite unlinked and recreated the WAL/SHM sidecars during a checkpoint,
    // which would otherwise let them drift back to umask defaults.
    const intervalMs = options.cleanupIntervalMs ?? 86_400_000
    if (intervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.runRetentionSweep()
        restrictAuditFilePerms(options.path)
      }, intervalMs)
      this.cleanupTimer.unref()
    }
  }

  /**
   * Register a hook to run on every retention sweep, receiving the sweep's
   * cutoff. This is how co-resident tables (the budget ledger) join the
   * store's single sweep schedule instead of running their own timers.
   * Hooks registered after construction miss the constructor's initial
   * purge — call {@link runRetentionSweep} once after registering to cover
   * rows that aged out while the process was down.
   */
  onRetentionSweep(fn: (cutoff: RetentionSweepCutoff) => void): void {
    this.retentionSweepHooks.push(fn)
  }

  /**
   * One full retention sweep: purge expired audit records, then fire every
   * registered hook with the sweep's cutoff. Hook failures degrade to a
   * logged error — a broken co-resident purge must not stop the audit
   * table's own retention.
   */
  runRetentionSweep(): void {
    const ms = Date.now() - this.retentionMs
    const cutoff: RetentionSweepCutoff = { iso: new Date(ms).toISOString(), ms }
    this.purgeBefore(cutoff.iso)
    for (const hook of this.retentionSweepHooks) {
      try {
        hook(cutoff)
      } catch (err) {
        // eslint-disable-next-line no-console -- Intentional operational warning
        console.error('[helio] retention sweep hook failed:', err)
      }
    }
  }

  /**
   * Package-internal: the store's open database handle, for components that
   * co-locate their tables in the audit db (the budget ledger). Sharing the
   * handle keeps one connection, one WAL domain, and one file-permission
   * hardening pass. Not part of the public embedding API — do not re-export
   * anything built on this from the package root.
   */
  get database(): DatabaseType {
    return this.db
  }

  /**
   * Validate that the on-disk audit schema contains all required canonical columns.
   *
   * This keeps the clean-break migration policy while surfacing an actionable
   * error for stale local databases instead of a low-level SQLite failure.
   */
  private assertRequiredSchema(dbPath: string): void {
    const rows = this.db.pragma('table_info(audit_records)') as Array<{ name: string }>
    const existing = new Set(rows.map((row) => row.name))
    const missing = REQUIRED_AUDIT_COLUMNS.filter((name) => !existing.has(name))
    if (missing.length === 0) return

    const quotedColumns = missing.map((name) => `"${name}"`).join(', ')
    // StartupError: the message is the complete operator diagnosis; the CLI
    // prints it clean and exits instead of crash-dumping (issue #233).
    throw new StartupError(
      '[helio] Audit DB schema mismatch: missing required columns ' +
        `${quotedColumns}. ` +
        `This local database was created by an older Helio build. ` +
        `Delete "${dbPath}", "${dbPath}-wal", and "${dbPath}-shm", then restart Helio.`,
    )
  }

  /**
   * The form a record's response is stored in: bounded, or summarized under
   * `include_responses: false`. `serialized` is the response as JSON where
   * the caller has it already.
   */
  prepareResponse(record: AuditRecordInput, serialized?: Buffer): StoredResponse {
    if (record.upstream_response == null) return { json: null }
    if (!this.includeResponses) return { json: JSON.stringify(summarizeResponse(record)) }
    return boundStoredResponse(record.upstream_response, serialized)
  }

  /**
   * Insert a single audit record. Returns the generated record ID.
   *
   * @param record - The record to insert (id and created_at are auto-generated).
   * @param createdAt - Optional override for the created_at timestamp (for testing).
   * @param id - Optional pre-generated ID (used by AuditWriter to share ID with SSE event bus).
   * @param prepared - The result of {@link prepareResponse} when it was made
   *   earlier; `record.upstream_response` is then not read.
   */
  insert(
    record: AuditRecordInput,
    createdAt?: string,
    id?: string,
    prepared?: StoredResponse,
  ): string {
    const resolvedId = id ?? randomUUID()
    const now = createdAt ?? new Date().toISOString()
    const input = boundStoredInput(record.tool_input)
    const response = prepared ?? this.prepareResponse(record)
    const evidenceChain = withResponseMarker(
      withTruncationMarker(record.evidence_chain, input.truncation),
      response.truncation,
    )

    this.insertStmt.run({
      id: resolvedId,
      timestamp: record.timestamp,
      session_id: record.session_id,
      session_source: record.session_source,
      agent_id: record.agent_id,
      environment: record.environment,
      tool_name: record.tool_name,
      tool_input: input.json,
      policy_decision: record.policy_decision,
      block_reason: record.block_reason,
      matched_rule: record.matched_rule,
      matched_rule_index: record.matched_rule_index,
      evidence_chain: evidenceChain ? JSON.stringify(evidenceChain) : null,
      approval_status: record.approval_status,
      approved_by: record.approved_by,
      upstream_response: response.json,
      upstream_error: record.upstream_error,
      upstream_http_status: record.upstream_http_status,
      upstream_latency_ms: record.upstream_latency_ms,
      total_duration_ms: record.total_duration_ms,
      approval_wait_ms: record.approval_wait_ms,
      proxy_compute_ms: record.proxy_compute_ms,
      flagged_destructive: record.flagged_destructive ? 1 : 0,
      dry_run: record.dry_run ? 1 : 0,
      record_kind: record.record_kind,
      origin: record.origin,
      metadata: record.metadata ? JSON.stringify(record.metadata) : null,
      protocol_version: record.protocol_version,
      upstream: record.upstream ?? null,
      config_sha256: record.config_sha256 ?? null,
      created_at: now,
    })

    return resolvedId
  }

  /**
   * Insert multiple audit records in a single SQLite transaction.
   *
   * Significantly faster than calling `insert()` in a loop because SQLite
   * only syncs the WAL once per transaction. Records that fail to insert
   * are skipped (the error callback is invoked) without aborting the batch.
   *
   * @param records - The records to insert.
   * @param onError - Optional callback for per-record insert failures.
   * @param onPersist - Optional callback for per-record successful inserts.
   * @param ids - Optional pre-generated IDs (one per record). When provided,
   *   each ID is passed to `insert()` so the same UUID can be shared with
   *   the SSE event bus before the record is persisted.
   * @param prepared - Optional stored responses (one per record), see `insert()`.
   * @returns The number of records successfully inserted.
   */
  insertBatch(
    records: ReadonlyArray<AuditRecordInput>,
    onError?: (record: AuditRecordInput, err: unknown) => void,
    ids?: ReadonlyArray<string>,
    onPersist?: (record: AuditRecordInput, id: string) => void,
    prepared?: ReadonlyArray<StoredResponse>,
  ): number {
    let inserted = 0
    this.db.transaction(() => {
      for (const [i, record] of records.entries()) {
        try {
          const insertedId = this.insert(record, undefined, ids?.[i], prepared?.[i])
          onPersist?.(record, insertedId)
          inserted++
        } catch (err) {
          if (onError) onError(record, err)
        }
      }
    })()
    return inserted
  }

  /** Get a single record by ID, or undefined if not found. */
  get(id: string): AuditRecord | undefined {
    const row = this.db.prepare('SELECT * FROM audit_records WHERE id = ?').get(id) as
      | RawAuditRow
      | undefined
    return row ? deserializeRow(row) : undefined
  }

  /** Get a single record by ID, reduced when its bodies are over 8 MiB. */
  getBounded(id: string): ListedAuditRecord | undefined {
    const head = this.db
      .prepare(`SELECT ${ROW_HEAD_SQL} FROM audit_records WHERE id = ?`)
      .get(id) as RowHead | undefined
    if (head === undefined) return undefined
    return this.readRow(head, head.body_bytes + head.error_bytes <= RECORD_BODY_BYTES)
  }

  /**
   * Query records with filters and pagination. Capped at 1,000 per page and
   * at 4 MiB of bodies: every row of the page is returned, and one whose
   * bodies do not fit comes back as a {@link ReducedAuditRecord}.
   */
  list(filters: AuditQueryFilters = {}, pagination: AuditPaginationOptions = {}): AuditListResult {
    const limit = clamp(pagination.limit ?? 50, 1, LIST_MAX_PAGE_SIZE)
    const offset = Math.max(pagination.offset ?? 0, 0)
    const heads = this.select<RowHead>(
      ROW_HEAD_SQL,
      filters,
      limit,
      offset,
      pagination.order === 'asc' ? 'ASC' : 'DESC',
    )
    let room = PAGE_BODY_BYTES
    const records = heads.map((head) => {
      const bytes = head.body_bytes + head.error_bytes
      const whole = bytes <= PAGE_ROW_BODY_BYTES && bytes <= room
      if (whole) room -= bytes
      return this.readRow(head, whole)
    })
    return { records, total: this.count(filters), limit, offset }
  }

  private readRow(head: RowHead, whole: boolean): ListedAuditRecord {
    const row = this.db
      .prepare(whole ? WHOLE_ROW_SQL : REDUCED_ROW_SQL)
      .get(head.rid) as RawAuditRow
    const record = deserializeRow(row)
    if (whole) return record
    const {
      tool_input: _input,
      evidence_chain: _chain,
      upstream_response: _response,
      ...rest
    } = record
    return { ...rest, body_omitted_bytes: head.body_bytes }
  }

  /**
   * Query records for bulk export. Unlike `list()`, which enforces the
   * dashboard's 1,000-row page cap, this path allows up to
   * {@link EXPORT_MAX_RECORDS} in a single call. Always oldest-first
   * (ascending `created_at`), so a capped export keeps the earliest records.
   */
  listForExport(filters: AuditQueryFilters = {}, limit?: number): AuditListResult<AuditRecord> {
    const clamped = clamp(limit ?? EXPORT_MAX_RECORDS, 1, EXPORT_MAX_RECORDS)
    const rows = this.select<RawAuditRow>('*', filters, clamped, 0, 'ASC')
    return {
      records: rows.map(deserializeRow),
      total: this.count(filters),
      limit: clamped,
      offset: 0,
    }
  }

  /**
   * The records of {@link listForExport}, in the same order and whole, read
   * one at a time so an export holds one row whatever the trail holds. The
   * set of rows is fixed at the first step; one that retention deletes before
   * its turn is skipped. No statement stays open between steps, so writes go
   * on and an abandoned export leaves nothing behind.
   */
  *iterateForExport(
    filters: AuditQueryFilters = {},
    limit?: number,
  ): Generator<AuditRecord, void, undefined> {
    const clamped = clamp(limit ?? EXPORT_MAX_RECORDS, 1, EXPORT_MAX_RECORDS)
    const heads = this.select<{ rid: number }>('rowid AS rid', filters, clamped, 0, 'ASC')
    const read = this.db.prepare('SELECT * FROM audit_records WHERE rowid = ?')
    for (const { rid } of heads) {
      const row = read.get(rid) as RawAuditRow | undefined
      if (row !== undefined) yield deserializeRow(row)
    }
  }

  private select<Row>(
    columns: string,
    filters: AuditQueryFilters,
    limit: number,
    offset: number,
    order: 'ASC' | 'DESC',
  ): Row[] {
    const { clause, params } = buildWhereClause(filters)
    // rowid tiebreaker: created_at has millisecond resolution and a batched
    // flush stamps many rows identically, so without it the cut point of a
    // capped export (and tie order across queries) would be nondeterministic.
    return this.db
      .prepare(
        `SELECT ${columns} FROM audit_records ${clause} ORDER BY created_at ${order}, rowid ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[]
  }

  /** Count records matching the given filters. */
  count(filters: AuditQueryFilters = {}): number {
    const { clause, params } = buildWhereClause(filters)
    const result = this.db
      .prepare(`SELECT COUNT(*) as total FROM audit_records ${clause}`)
      .get(...params) as { total: number }
    return result.total
  }

  /**
   * Get aggregate statistics for a time range. The optional upstream filter
   * scopes EVERY sub-aggregate (totals, by_decision, by_block_reason,
   * top_tools, approval_rate, per_hour) — "analytics for this door", not one
   * filtered chart. Exact match: null-upstream rows never match any value.
   */
  aggregate(from?: string, to?: string, filters: { upstream?: string } = {}): AuditAggregateStats {
    const rangeFilters: AuditQueryFilters = { from, to, upstream: filters.upstream }
    const { clause, params } = buildWhereClause(rangeFilters)

    // Policy reload records (issue #341) and kill-switch records (issue
    // #402) describe the proxy's own reloads and halts, not decisions about
    // calls: an applied reload or a resume has a null block_reason and a
    // refused reload or a kill carries its outcome there, so without this
    // guard they would count as allowed calls and as blocks. They stay in
    // `total` and `per_hour` so "Total Actions" and "Actions Per Hour" agree
    // with the feed, and out of every decision aggregate.
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) as total,
           COALESCE(SUM(CASE WHEN block_reason IS NULL AND policy_decision NOT IN ${DRIFT_EVENT_DECISIONS_SQL} AND record_kind NOT IN ${NON_TOOL_KINDS_SQL} THEN 1 ELSE 0 END), 0) as allowed_total,
           COALESCE(SUM(CASE WHEN block_reason IS NOT NULL AND record_kind NOT IN ${NON_TOOL_KINDS_SQL} THEN 1 ELSE 0 END), 0) as blocked_total,
           COALESCE(SUM(CASE WHEN dry_run = 1 AND record_kind NOT IN ${NON_TOOL_KINDS_SQL} THEN 1 ELSE 0 END), 0) as dry_run_total,
           COALESCE(SUM(CASE WHEN dry_run = 0 AND record_kind NOT IN ${NON_TOOL_KINDS_SQL} THEN 1 ELSE 0 END), 0) as applied_total
         FROM audit_records ${clause}`,
      )
      .get(...params) as {
      total: number
      allowed_total: number
      blocked_total: number
      dry_run_total: number
      applied_total: number
    }

    // By decision
    const decisionClause = clause
      ? `${clause} AND record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
      : `WHERE record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
    const by_decision = this.db
      .prepare(
        `SELECT policy_decision as decision, COUNT(*) as count
         FROM audit_records ${decisionClause}
         GROUP BY policy_decision
         ORDER BY count DESC`,
      )
      .all(...params) as Array<{ decision: string; count: number }>

    const blockedClause = clause
      ? `${clause} AND block_reason IS NOT NULL AND record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
      : `WHERE block_reason IS NOT NULL AND record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
    const by_block_reason = this.db
      .prepare(
        `SELECT block_reason as reason, COUNT(*) as count
         FROM audit_records ${blockedClause}
         GROUP BY block_reason
         ORDER BY count DESC`,
      )
      .all(...params) as Array<{ reason: string; count: number }>

    // Top tools (limit 10) — non-tool decisions (drift events and nameless-call
    // rejections) and the proxy's own records (reloads, kill-switch
    // transitions) are excluded: they do not name a real tool call and would
    // inflate tool-usage rankings.
    const toolsClause = clause
      ? `${clause} AND policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL} AND record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
      : `WHERE policy_decision NOT IN ${NON_TOOL_DECISIONS_SQL} AND record_kind NOT IN ${NON_TOOL_KINDS_SQL}`
    const top_tools = this.db
      .prepare(
        `SELECT ${shortened('tool_name')} AS tool_name, upstream, COUNT(*) as count
         FROM audit_records ${toolsClause}
         GROUP BY audit_records.tool_name, upstream
         ORDER BY count DESC
         LIMIT 10`,
      )
      .all(...params) as Array<{ tool_name: string; upstream: string | null; count: number }>

    // Approval rate
    const approvalFilters: AuditQueryFilters = {
      ...rangeFilters,
      policy_decision: 'require_approval',
    }
    const { clause: approvalClause, params: approvalParams } = buildWhereClause(approvalFilters)
    const approvalResult = this.db
      .prepare(
        `SELECT
           COUNT(CASE WHEN approval_status = 'approved' THEN 1 END) as approved,
           COUNT(*) as total_approval
         FROM audit_records ${approvalClause}`,
      )
      .get(...approvalParams) as { approved: number; total_approval: number }
    const approval_rate =
      approvalResult.total_approval > 0
        ? approvalResult.approved / approvalResult.total_approval
        : null

    // Per hour buckets
    const per_hour = this.db
      .prepare(
        `SELECT
           strftime('%Y-%m-%dT%H:00:00Z', created_at) as bucket,
           COUNT(*) as count
         FROM audit_records ${clause}
         GROUP BY bucket
         ORDER BY bucket ASC`,
      )
      .all(...params) as Array<{ bucket: string; count: number }>

    return {
      total: totals.total,
      allowed_total: totals.allowed_total,
      blocked_total: totals.blocked_total,
      dry_run_total: totals.dry_run_total,
      applied_total: totals.applied_total,
      by_decision,
      by_block_reason,
      top_tools,
      approval_rate,
      per_hour,
    }
  }

  /**
   * What the store holds for the authority report (issue #396): the tool
   * calls persisted since `sinceIso` (denied, dry-run and sideband rows
   * included), the pairs they were called on, and the earliest persisted
   * tool call within retention. `created_at` is insert time, so the window
   * is "persisted in", not "occurred in". Every statement is one range
   * search on `idx_audit_kind_created_at`; the retention-wide part is a
   * single `MIN` seek. No retention-wide COUNT runs here.
   */
  persistedSummary(sinceIso: string): PersistedSummary {
    const totals = this.db.prepare(PERSISTED_SUMMARY_SQL.totals).get(sinceIso) as {
      calls: number
      sessions: number
      first_seen_in_window: string | null
      last_seen_in_window: string | null
    }
    const pairs = this.db.prepare(PERSISTED_SUMMARY_SQL.pairs).all(sinceIso) as Array<{
      tool_name: string
      upstream: string | null
      origin: string
      calls: number
    }>
    const first = this.db.prepare(PERSISTED_SUMMARY_SQL.first_seen).get() as {
      first_seen: string | null
    }
    return {
      since: sinceIso,
      calls: totals.calls,
      sessions: totals.sessions,
      first_seen_in_window: totals.first_seen_in_window,
      last_seen_in_window: totals.last_seen_in_window,
      pairs,
      first_seen: first.first_seen,
    }
  }

  /**
   * The windowed decision classes for `helio report activation` (issue
   * #400): three disjoint sums over the tool calls persisted since
   * `sinceIso` (they add up to `persistedSummary(sinceIso).calls`), the
   * approvals requested, the anonymous calls, the distinct config hashes and
   * the reload records of the window. Every statement is one range on
   * `idx_audit_kind_created_at`; nothing here is retention-wide.
   */
  activationWindow(sinceIso: string): ActivationWindow {
    const classes = this.db.prepare(ACTIVATION_WINDOW_SQL.classes).get(sinceIso) as {
      permitted: number
      blocked: number
      dry_run: number
      approvals_requested: number
      anonymous_calls: number
      config_versions: number
    }
    const reasons = this.db
      .prepare(ACTIVATION_WINDOW_SQL.blocked_by_reason)
      .all(sinceIso) as Array<{
      reason: string
      count: number
    }>
    const reloads = this.db.prepare(ACTIVATION_WINDOW_SQL.reloads).get(sinceIso) as {
      recorded: number
      applied: number
    }
    return {
      since: sinceIso,
      permitted: classes.permitted,
      blocked: classes.blocked,
      dry_run: classes.dry_run,
      approvals_requested: classes.approvals_requested,
      anonymous_calls: classes.anonymous_calls,
      config_versions: classes.config_versions,
      blocked_by_reason: reasons,
      reloads_recorded: reloads.recorded,
      reloads_applied: reloads.applied,
    }
  }

  /**
   * The retention-wide dated facts for `helio report activation` (issue
   * #400). Two seeks, one covering existence check and up to two walks (see
   * {@link ACTIVATION_TIMELINE_SQL}); the first-block walk runs only when
   * the check finds a reason outside {@link NON_BLOCK_REASONS}. The newest
   * record of any kind but `policy_simulation` carries the config hash in
   * force when it was written (the writer stamps every record at push), so
   * that one seek is the "last policy write" the report compares the config
   * file against; a simulation record is stamped with the candidate's hash
   * and writes no policy, so the seek steps over it (issue #490), and so is
   * a generation record (issue #522), whose own earliest row is the
   * `first_policy_generation` seek.
   */
  activationTimeline(): ActivationTimeline {
    const firstRule = this.db.prepare(ACTIVATION_TIMELINE_SQL.first_rule_decided_call).get() as
      | { created_at: string; matched_rule: string }
      | undefined
    const firstReload = this.db.prepare(ACTIVATION_TIMELINE_SQL.first_applied_reload).get() as
      | { created_at: string }
      | undefined
    const firstGeneration = this.db
      .prepare(ACTIVATION_TIMELINE_SQL.first_policy_generation)
      .get() as { created_at: string } | undefined
    const anyBlock = this.db.prepare(ACTIVATION_TIMELINE_SQL.any_policy_block).get() !== undefined
    const firstBlocked = anyBlock
      ? (this.db.prepare(ACTIVATION_TIMELINE_SQL.first_blocked_call).get() as
          | { created_at: string; block_reason: string; tool_name: string }
          | undefined)
      : undefined
    const newest = this.db.prepare(ACTIVATION_TIMELINE_SQL.newest_record_hash).get() as
      | { config_sha256: string | null }
      | undefined
    return {
      first_rule_decided_call: firstRule ?? null,
      first_applied_reload: firstReload ?? null,
      first_policy_generation: firstGeneration ?? null,
      any_policy_block: anyBlock,
      first_blocked_call: firstBlocked ?? null,
      newest_record_hash: newest === undefined ? null : { hash: newest.config_sha256 },
    }
  }

  // -------------------------------------------------------------------------
  // Replay reads (issue #488): the rows a policy simulation walks, selected,
  // ordered and dated by `timestamp`, the instant the door took before it
  // decided. `created_at` is the insert instant, and a batched flush stamps
  // many rows alike, so it is not the order the decisions ran in. No index
  // covers `timestamp`: the planner takes the kind index and sorts.
  // -------------------------------------------------------------------------

  /**
   * The tool calls of the window cut into runs of equal `config_sha256` in
   * `(timestamp, rowid)` order, a null hash being its own value: the config
   * epochs a simulation can select. A rollback (A, B, A) yields three runs.
   * Each run carries the rowids of its first and last rows in that order,
   * the positions {@link epochReloads} bounds a run's reloads by.
   */
  listConfigEpochs(filters: ReplayFilters): readonly ConfigEpochRun[] {
    const { clause, params } = buildReplayWhereClause("record_kind = 'tool_call'", filters)
    const rows = this.db
      .prepare(
        `SELECT config_sha256, timestamp, rowid FROM audit_records ${clause} ORDER BY timestamp ASC, rowid ASC`,
      )
      .all(...params) as Array<{ config_sha256: string | null; timestamp: string; rowid: number }>
    const runs: Array<{
      config_sha256: string | null
      rows: number
      first_timestamp: string
      last_timestamp: string
      first_rowid: number
      last_rowid: number
    }> = []
    for (const row of rows) {
      const current = runs[runs.length - 1]
      if (current && current.config_sha256 === row.config_sha256) {
        current.rows += 1
        current.last_timestamp = row.timestamp
        current.last_rowid = row.rowid
      } else {
        runs.push({
          config_sha256: row.config_sha256,
          rows: 1,
          first_timestamp: row.timestamp,
          last_timestamp: row.timestamp,
          first_rowid: row.rowid,
          last_rowid: row.rowid,
        })
      }
    }
    return runs
  }

  /**
   * The applied reloads that describe one config epoch (issue #490), for
   * the first-policy predicate of `helio policy simulate`. `within` is every
   * applied `policy_reload` row carrying the run's hash after the previous
   * run's last row and before the next run's first row in `(timestamp,
   * rowid)` order (no bound on the side with no neighbor), oldest first.
   * `opener` is the latest of them that no genuine row of the run precedes:
   * a tool call of the run's hash in the same bounds whose `timestamp` AND
   * `created_at` are both before the reload's. A call in flight across the
   * reload (an upstream wait, an approval hold) carries the new hash with a
   * `timestamp` from before the reload and a `created_at` from after it,
   * and is not the run's start; a reload and a late call stamped alike by
   * one batched flush keep the reload. Both reads are by hash and position,
   * never by the replay filters: the reload's place in the trail is a
   * physical fact a `--upstream` or `--session` filter does not change, so
   * a row the filter hid still rules a later reload out as the opener. A
   * null-hash run has neither (an applied reload always carries a hash).
   */
  epochReloads(
    run: ConfigEpochRun,
    previousRun?: ConfigEpochRun,
    nextRun?: ConfigEpochRun,
  ): EpochReloads {
    if (run.config_sha256 === null) return { opener: undefined, within: [] }
    const params = {
      hash: run.config_sha256,
      prev_last: previousRun?.last_timestamp ?? null,
      prev_last_rowid: previousRun?.last_rowid ?? null,
      before: nextRun?.first_timestamp ?? null,
      next_first_rowid: nextRun?.first_rowid ?? null,
    }
    const within = this.db
      .prepare(
        `SELECT r.* FROM audit_records r
         WHERE r.record_kind = ${POLICY_RELOAD_KIND_SQL} AND r.block_reason IS NULL
           AND r.config_sha256 = @hash
           AND ${epochBoundsSql('r')}
         ORDER BY r.timestamp ASC, r.rowid ASC`,
      )
      .all(params) as RawAuditRow[]
    const opener = this.db
      .prepare(
        `SELECT r.* FROM audit_records r
         WHERE r.record_kind = ${POLICY_RELOAD_KIND_SQL} AND r.block_reason IS NULL
           AND r.config_sha256 = @hash
           AND ${epochBoundsSql('r')}
           AND NOT EXISTS (
             SELECT 1 FROM audit_records c
             WHERE c.record_kind = 'tool_call' AND c.config_sha256 = @hash
               AND ${epochBoundsSql('c')}
               AND c.timestamp < r.timestamp AND c.created_at < r.created_at)
         ORDER BY r.timestamp DESC, r.rowid DESC LIMIT 1`,
      )
      .get(params) as RawAuditRow | undefined
    return {
      opener: opener === undefined ? undefined : deserializeRow(opener),
      within: within.map(deserializeRow),
    }
  }

  /**
   * The `tool_call` and `evaluation_expired` rows a replay walks, in
   * `timestamp` order with `rowid` breaking ties, one row at a time, so a
   * 90-day trail is never held in memory. The statement stays stepped
   * between rows: another read on this connection is fine, a write on it
   * (the retention timer) is not, so a replay opens the store with
   * `cleanupIntervalMs: 0`, as the one-shot CLI commands do.
   */
  *iterateReplayRows(filters: ReplayRowFilters): IterableIterator<AuditRecord> {
    const { clause, params } = buildReplayWhereClause(REPLAY_KINDS_SQL, filters)
    const stmt = this.db.prepare(
      `SELECT * FROM audit_records ${clause} ORDER BY timestamp ASC, rowid ASC`,
    )
    for (const row of stmt.iterate(...params) as IterableIterator<RawAuditRow>) {
      yield deserializeRow(row)
    }
  }

  /**
   * Every operator acceptance of a drifted baseline (issue #60's
   * `baseline_accepted` drift event), oldest first by `timestamp`: the
   * replay unwinds a baseline table row through the acceptances after a
   * call to the definition the call was judged on.
   */
  listBaselineAcceptances(): readonly AuditRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_records
         WHERE record_kind = 'drift_event' AND policy_decision = 'baseline_accepted'
         ORDER BY timestamp ASC, rowid ASC`,
      )
      .all() as RawAuditRow[]
    return rows.map(deserializeRow)
  }

  /**
   * The largest limiter window, in milliseconds, among the `rate_limit` and
   * `spend_limit` snapshots on the selected rows, 0 when none: how far
   * before an epoch's first row a replay warms the limiters up from.
   */
  maxSnapshotWindowMs(filters: ReplayRowFilters): number {
    const { clause, params } = buildReplayWhereClause(REPLAY_KINDS_SQL, filters)
    const { window_ms } = this.db
      .prepare(
        `SELECT COALESCE(MAX(MAX(
           COALESCE(json_extract(evidence_chain, '$.rate_limit.window_ms'), 0),
           COALESCE(json_extract(evidence_chain, '$.spend_limit.window_ms'), 0)
         )), 0) AS window_ms
         FROM audit_records ${clause}`,
      )
      .get(...params) as { window_ms: number }
    return window_ms
  }

  /** True when the table holds rows and the composite index is not there yet. */
  private needsKindCreatedAtIndexBuild(): boolean {
    const index = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(KIND_CREATED_AT_INDEX)
    if (index !== undefined) return false
    return this.db.prepare('SELECT 1 FROM audit_records LIMIT 1').get() !== undefined
  }

  /** Delete records older than the retention period. Returns the count of deleted records. */
  purgeExpired(): number {
    return this.purgeBefore(new Date(Date.now() - this.retentionMs).toISOString())
  }

  private purgeBefore(cutoffIso: string): number {
    const result = this.db.prepare('DELETE FROM audit_records WHERE created_at < ?').run(cutoffIso)
    return result.changes
  }

  /** Close the database and stop the cleanup timer. */
  close(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
    this.db.close()
  }
}
