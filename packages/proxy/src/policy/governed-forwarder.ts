import { requiredToolsOf } from '../evidence/grounding.js'
import { createHash, randomUUID } from 'node:crypto'
import type {
  McpForwarder,
  McpForwarderWithInternal,
  McpRequest,
  ForwardResult,
  McpResponse,
} from '../mcp/types.js'
import { INTERNAL_ERROR, INVALID_PARAMS } from '../mcp/types.js'
import { isModernProtocolClaim } from '../mcp/protocol-version.js'
import type { CompiledPolicy } from './types.js'
import type { PolicyDecision } from './engine.js'
import { decide } from './decision-pipeline.js'
import type { DriftMode } from './decision-pipeline.js'
import { ToolAnnotationCache } from './annotation-cache.js'
import { classifyPrimeFailure, listToolsInternal } from '../upstream/list-tools.js'
import {
  DISCARDED_MESSAGE,
  ResponseDiscardedError,
  discardedResponseData,
  serializeAnswer,
} from '../upstream/discarded-response.js'
import { windowedLog } from '../util/windowed-log.js'
import type { SurfaceTool } from './surface.js'
import type {
  ToolDriftEvent,
  ToolCacheUpdateResult,
  BaselineAcceptRefusal,
} from './annotation-cache.js'
import type { BaselinePersistence } from '../baseline/store.js'
import { buildBaselineAcceptedRecord } from '../baseline/record.js'
import { canonicalize } from '../util/canonical-json.js'
import { formatUtcDay } from '../util/format-time.js'
import { helioLogTag } from '../util/log-label.js'
import type { AuditWriter } from '../audit/writer.js'
import type { AuditRecordInput } from '../audit/types.js'
import type { EvidenceStore } from '../evidence/store.js'
import type { EvidenceCheckResult, DependencyCheckResult } from '../evidence/grounding.js'
import {
  buildPolicyDeniedFeedback,
  buildEvidenceMissingFeedback,
  buildEvidenceExpiredFeedback,
  buildDependencyMissingFeedback,
  buildApprovalDeniedFeedback,
  buildApprovalTimeoutFeedback,
  buildClientDisconnectedFeedback,
  buildShutdownCancelledFeedback,
  buildRateLimitedFeedback,
  buildSpendLimitedFeedback,
  buildToolDriftFeedback,
  buildKillSwitchFeedback,
  KILL_SWITCH_MESSAGE,
  buildBudgetExceededFeedback,
  buildBudgetApprovalDeniedFeedback,
  buildBudgetApprovalTimeoutFeedback,
  ruleInfo,
} from '../feedback/self-repair.js'
import type { ApprovalRouter } from '../approval/router.js'
import type {
  ApprovalAuditContext,
  ApprovalOutcome,
  BudgetBreachContext,
  ToolDriftContext,
} from '../approval/types.js'
import type { RateLimiter, RateLimitResult } from './rate-limiter.js'
import type { SpendLimiter, SpendLimitResult } from './spend-limiter.js'
import { ruleBucketKey, toolLimitKey } from './bucket-key.js'
import { resolvePath } from './matchers.js'
import type { BudgetEngine, BudgetPeekEntry } from '../budget/engine.js'
import type { CompiledApproval } from './types.js'
import {
  gateSession,
  gateBudgetCharges,
  isWellFormedSessionId,
  sessionLimitKey,
  sessionUnresolvedControlMessage,
  warnSessionUnresolvedEngagementOnce,
  warnAnonymousPoolingOnce,
} from './session-gate.js'
import { buildSessionUnresolvedFeedback } from '../feedback/self-repair.js'
import { DEFAULT_SESSION_IDENTITY } from '../mcp/session-resolver.js'
import { MAX_TOOL_NAME_LENGTH, TOOL_NAME_TOO_LONG } from '../mcp/tool-name.js'
import type { CompiledSessionIdentity } from '../mcp/session-resolver.js'

/**
 * Custom JSON-RPC error code for policy denials.
 *
 * Allocated before MCP 2026-07-28 partitioned the implementation-defined
 * error range. That revision places -32000 to -32019 in a legacy sub-range:
 * new codes must not be allocated there, and receivers must not assume any
 * specific meaning for this code. Kept as grandfathered (issue #235
 * ruling); the durable denial contract for clients is the error's data
 * payload (blocked, reason, rule), never this number.
 */
const POLICY_DENIED = -32001

/** Options for constructing a GovernedForwarder. */
export interface GovernedForwarderOptions {
  /** The current environment label (e.g. "production", "staging"). */
  environment?: string
  /** Async audit writer for recording tool call decisions. */
  auditWriter?: AuditWriter
  /** In-memory evidence store for evidence grounding. */
  evidenceStore?: EvidenceStore
  /** Approval router for handling require_approval decisions. */
  approvalRouter?: ApprovalRouter
  /** Rate limiter for handling rate_limit decisions. */
  rateLimiter?: RateLimiter
  /** Spend limiter for handling spend_limit decisions. */
  spendLimiter?: SpendLimiter
  /** Budget engine for named cross-tool budgets (issue #14). */
  budgetEngine?: BudgetEngine
  /**
   * Compiled session identity config (issue #218): the `on_unresolved` mode
   * and the strategy summary deny messages name. Defaults to the schema
   * default chain (deny mode) for direct/library construction.
   */
  session?: CompiledSessionIdentity
  /**
   * The operator-chosen upstream entry name (issue #295, multi-upstream
   * substrate). Unset in singular mode — every governance surface then
   * behaves exactly as today. The multi-upstream composition loop (issue
   * #294) passes each entry's name.
   */
  upstreamName?: string
  /**
   * The kill switch (issue #402), read per call: while `killed`, every
   * tools/call is refused with the `kill_switch` self-repair body before any
   * evaluation, under global dry-run too; every other method passes through.
   */
  killSwitch?: { readonly killed: boolean }
  /**
   * The persisted baseline store (issue #60). When set, `restoreBaselines()`
   * reloads this door's rows at boot, every applied list persists first-sight
   * baselines and confirms unchanged ones, and `acceptBaseline()` replaces a
   * row. Unset under `policies.persist_baselines: false`: baselines then live
   * in memory only, as before.
   */
  baselineStore?: BaselinePersistence
}

/**
 * Phase-1 outcome: what an action branch decided, minus the forward itself.
 * `commitRuleLimit` records a peeked rate/spend rule counter and runs at the
 * forward site. Peek and record share one event-loop tick only when no await
 * sits between them; a budget break-glass approval wait is such an await.
 */
interface ActionGateBase {
  approvalOutcome?: ApprovalOutcome
  approvalWaitMs: number
  approvalContext?: ApprovalAuditContext
  rateLimitResult?: RateLimitResult
  spendLimitResult?: SpendLimitResult
  commitRuleLimit?: () => void
}

type ActionGateResult =
  | (ActionGateBase & { proceed: true; result?: undefined })
  | (ActionGateBase & { proceed: false; result: ForwardResult })

/** Build a blocked phase-1 outcome carrying only the block result. */
function blocked(result: ForwardResult): ActionGateResult {
  return { proceed: false, result, approvalWaitMs: 0 }
}

/** Phase-2 outcome: the budget gate's verdict plus its audit chain blocks. */
type BudgetGateResult =
  | {
      kind: 'proceed'
      result?: undefined
      /** Wire-ready per-budget blocks for the audit record's evidence_chain. */
      chain?: Array<Record<string, unknown>>
      /** Records all charges; returns post-commit chain blocks. */
      commit?: (auditRecordId: string) => Array<Record<string, unknown>>
    }
  | {
      kind: 'blocked'
      result: ForwardResult
      chain: Array<Record<string, unknown>>
      commit?: undefined
    }
  | {
      /**
       * Every breach is `on_exceed: require_approval` (issue #14): the caller
       * awaits one composite break-glass ticket, then either commits (breached
       * budgets as `approved_overage`, the rest as `spend`) and forwards, or
       * blocks with nothing recorded.
       */
      kind: 'approval'
      result?: undefined
      chain: Array<Record<string, unknown>>
      /** Records all charges with break-glass kinds; returns chain blocks. */
      commit: (auditRecordId: string) => Array<Record<string, unknown>>
      /** The breached entries the ticket lists (config order). */
      breaches: BudgetPeekEntry[]
      /** Ticket context for `ApprovalTicket.breached_budgets`. */
      breachContexts: BudgetBreachContext[]
      /**
       * Routing for the composite ticket: the FIRST breached budget's
       * approval config (deterministic config-order tie-break), with the
       * dashboard channel as the explicit fallback so the matched rule's
       * approval config can never leak into a budget ticket.
       */
      approval: CompiledApproval
    }

/** The break-glass outcome the audit record attributes (issue #14). */
interface BudgetApprovalAudit {
  outcome: ApprovalOutcome
  /** Snapshotted at resolution time — the queue may clean the ticket later. */
  denialReason?: string
  escalatedAt?: string
  escalatedTo?: string[]
}

/** Wire-ready evidence_chain block for one budget's view of a call. */
function budgetChainBlock(
  entry: BudgetPeekEntry,
  kind?: 'spend' | 'approved_overage',
): Record<string, unknown> {
  return {
    name: entry.budget.name,
    bucket_key: entry.bucketKey,
    allowed: entry.allowed,
    amount: entry.amount,
    spent: entry.spent,
    limit: entry.budget.limit,
    remaining: entry.remaining,
    currency: entry.budget.currency,
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(kind ? { kind } : {}),
    ...(entry.stale ? { stale: true } : {}),
  }
}

/** Result of attempting to prime the tool annotation cache. */
export interface AnnotationCachePrimeResult {
  /** True when cache update succeeded from a valid tools/list response shape. */
  readonly success: boolean
  /** Number of tools currently cached after the attempt. */
  readonly toolsCached: number
  /** Failure reason when success is false. */
  readonly reason?: string
  /**
   * The persistence counts (issue #60), set only when a baseline store is
   * attached: the primed line prints them. A result without them prints the
   * memory-only line.
   */
  readonly persisted?: boolean
  /** Present tools whose baseline was restored from the store. */
  readonly restored?: number
  /** Tools baselined for the first time by this prime. */
  readonly baselinedNow?: number
  /** Present tools currently drifted from their baseline. */
  readonly drifted?: number
}

/** The outcome of {@link GovernedForwarder.acceptBaseline}. */
/** One baseline of a door as {@link GovernedForwarder.listBaselines} reports it (issue #60). */
export interface BaselineListEntry {
  readonly tool: string
  readonly upstream: string | null
  /** Hex SHA-256 of the canonical JSON the store and the accept body carry as `fingerprint`. */
  readonly fingerprint_sha256: string
  readonly first_seen: string | null
  readonly last_confirmed: string | null
  readonly accepted_at: string | null
  readonly accepted_by: string | null
  /** Reloaded from disk and not since accepted. */
  readonly restored: boolean
  /** Named by the most recent tools/list. */
  readonly present: boolean
  /** The current definition differs from the baseline. */
  readonly drifted: boolean
}

/** The outcome of {@link GovernedForwarder.listBaselines}. */
export interface BaselineListOutcome {
  /** A live list has applied on this door. */
  readonly primed: boolean
  /** A baseline store is attached (`policies.persist_baselines`). */
  readonly persisted: boolean
  readonly baselines: readonly BaselineListEntry[]
}

export type AcceptBaselineOutcome =
  | { readonly ok: false; readonly reason: 'door_not_primed' | BaselineAcceptRefusal }
  | {
      readonly ok: true
      readonly tool: string
      readonly upstream: string | null
      readonly previous_fingerprint: string
      readonly fingerprint: string
      readonly persisted: boolean
      readonly audit_record_id: string | null
    }

/** An applied list plus, when persistence failed, why. */
type AppliedToolDefinitionUpdate = ToolCacheUpdateResult & {
  readonly persistenceError?: string
}

/**
 * A McpForwarder decorator that evaluates policy rules before forwarding
 * tools/call requests to the upstream MCP server.
 *
 * - tools/call: evaluate policy → allow, deny, or reject (unimplemented action)
 * - tools/list: forward, then cache tool annotations for future evaluations
 * - All other methods: pass through directly
 */
export class GovernedForwarder implements McpForwarder {
  private readonly inner: McpForwarder
  private policy: CompiledPolicy
  private readonly environment: string | undefined
  private readonly session: CompiledSessionIdentity
  private readonly auditWriter: AuditWriter | undefined
  private readonly evidenceStore: EvidenceStore | undefined
  private readonly approvalRouter: ApprovalRouter | undefined
  private readonly rateLimiter: RateLimiter | undefined
  private readonly spendLimiter: SpendLimiter | undefined
  private readonly budgetEngine: BudgetEngine | undefined
  private readonly upstreamName: string | undefined
  private readonly killSwitch: { readonly killed: boolean } | undefined
  private readonly baselineStore: BaselinePersistence | undefined
  private readonly annotationCache = new ToolAnnotationCache()
  private readonly logUnbaselined = windowedLog()
  /** When each baseline was first seen, from the store's rows or this process's inserts. */
  private readonly baselineFirstSeen = new Map<string, string>()
  /** True once a live tools/list has been applied to this door. */
  private livePrimed = false
  private agentKeyWarned = false
  private senderKeyWarned = false

  constructor(inner: McpForwarder, policy: CompiledPolicy, options?: GovernedForwarderOptions) {
    this.inner = inner
    this.policy = policy
    this.environment = options?.environment
    this.auditWriter = options?.auditWriter
    this.evidenceStore = options?.evidenceStore
    this.approvalRouter = options?.approvalRouter
    this.rateLimiter = options?.rateLimiter
    this.spendLimiter = options?.spendLimiter
    this.budgetEngine = options?.budgetEngine
    this.upstreamName = options?.upstreamName
    this.killSwitch = options?.killSwitch
    this.baselineStore = options?.baselineStore
    this.session = options?.session ?? DEFAULT_SESSION_IDENTITY
    if (this.evidenceStore) {
      this.evidenceStore.setAllowedEvidenceKeys(collectAllowedEvidenceKeys(policy))
      this.evidenceStore.setRequiredTools(requiredToolsOf(policy))
    }
  }

  /**
   * Swap the compiled policy atomically and reconcile limit bucket state
   * against the new configuration.
   *
   * Rate and spend limit buckets are preserved when their underlying rule
   * config is unchanged — this is what makes a benign hot-reload (e.g. a
   * `vim :w` with no real edits, or a whitespace-only config change) safe:
   * operators do not get a surprise zero of their live rate/spend state
   * mid-window. Buckets whose config changed or whose rule was removed are
   * evicted by the limiters' `reconcile()` methods, so the next check
   * lazy-creates a fresh bucket under the new config.
   *
   * See `packages/proxy/src/policy/rate-limiter.ts` and `spend-limiter.ts`
   * for the per-bucket compare-and-evict semantics.
   */
  updatePolicy(policy: CompiledPolicy): void {
    this.policy = policy
    if (this.evidenceStore) {
      this.evidenceStore.setAllowedEvidenceKeys(collectAllowedEvidenceKeys(policy))
      this.evidenceStore.setRequiredTools(requiredToolsOf(policy))
    }

    if (this.rateLimiter) {
      const rateConfigs: Array<{ maxCalls: number; windowMs: number; ruleIndex: number }> = []
      for (const rule of policy.rules) {
        const limits = rule.limits
        if (limits?.maxCalls !== undefined && limits.windowMs !== undefined) {
          rateConfigs.push({
            maxCalls: limits.maxCalls,
            windowMs: limits.windowMs,
            // Rate bucket keys are rule-discriminated (ruleBucketKey), so
            // reconcile must match tuples at the owning rule's index.
            ruleIndex: rule.index,
          })
        }
      }
      this.rateLimiter.reconcile(rateConfigs)
    }

    if (this.spendLimiter) {
      const spendConfigs: Array<{
        limit: number
        currency: string
        windowMs: number
        ruleIndex: number
      }> = []
      for (const rule of policy.rules) {
        const maxSpend = rule.limits?.maxSpend
        if (maxSpend) {
          spendConfigs.push({
            limit: maxSpend.limit,
            currency: maxSpend.currency,
            windowMs: maxSpend.windowMs,
            // Spend bucket keys are rule-discriminated (ruleBucketKey), so
            // reconcile must match tuples at the owning rule's index.
            ruleIndex: rule.index,
          })
        }
      }
      this.spendLimiter.reconcile(spendConfigs)
    }
  }

  /**
   * Prime the annotation cache by fetching tools/list directly from upstream.
   *
   * This path is intended for startup warm-up and intentionally bypasses policy
   * and audit handling. Runtime tools/list requests still flow through forward().
   *
   * When the inner forwarder exposes `forwardInternal` (duck-typed), the prime
   * request is routed through it so session-enforcing servers (e.g. Streamable
   * HTTP upstreams) receive the request on the managed internal session rather
   * than as a sessionless call that they would reject with HTTP 400.
   */
  async primeAnnotationCache(): Promise<AnnotationCachePrimeResult> {
    const internal: McpForwarderWithInternal = this.inner

    try {
      // The list step is shared with `helio scan`; it resets the internal
      // session itself on an HTTP error or a throw (issue #299).
      const listed = await listToolsInternal(this.inner)
      if (!listed.ok) {
        return {
          success: false,
          toolsCached: this.annotationCache.size,
          reason: listed.reason,
        }
      }
      const update = this.applyToolDefinitionUpdate(listed.response.body, undefined)
      if (!update.updated) {
        if (update.persistenceError === undefined) internal.resetInternalSession?.()
        return {
          success: false,
          toolsCached: this.annotationCache.size,
          reason:
            update.persistenceError === undefined
              ? classifyPrimeFailure(listed.response)
              : `baseline persistence failed: ${update.persistenceError}`,
        }
      }
      if (!this.baselineStore) {
        return { success: true, toolsCached: this.annotationCache.size }
      }
      const tools = this.annotationCache.snapshotTools()
      return {
        success: true,
        toolsCached: this.annotationCache.size,
        persisted: true,
        restored: tools.filter((tool) => this.annotationCache.isRestored(tool.name)).length,
        baselinedNow: update.baselined.length,
        drifted: tools.filter((tool) => tool.drifted).length,
      }
    } catch (error) {
      // A prime that throws (timeout, network error, expired-session retry
      // exhausted) has already had the inner forwarder's internal session
      // dropped by the list step, so the next attempt re-probes from scratch.
      return {
        success: false,
        toolsCached: this.annotationCache.size,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * This door's primed surface for the authority report (issue #396): the
   * configured upstream name and one snapshot per tool in the cache's most
   * recent list. Empty before the first successful prime. Every entry is a
   * fresh object; nothing references the cache (see `snapshotTools`).
   */
  snapshotSurface(): {
    readonly upstream: string | undefined
    readonly tools: readonly SurfaceTool[]
  } {
    return { upstream: this.upstreamName, tools: this.annotationCache.snapshotTools() }
  }

  /**
   * This door's baselines for `helio baseline list` (issue #60): the cache's
   * flags joined to the store's rows by tool name. On a persisted door every
   * row is restored at boot and a failed insert drops its names from the
   * cache, so no row lacks a cache entry; without a store the cache lists
   * alone with null instants. `primed` is false until a live list applied.
   */
  listBaselines(): BaselineListOutcome {
    const rows = this.baselineStore?.load(this.upstreamName) ?? []
    const rowByTool = new Map(rows.map((row) => [row.tool, row]))
    const baselines = this.annotationCache.snapshotBaselines().map((entry) => {
      const row = rowByTool.get(entry.name)
      return {
        tool: entry.name,
        upstream: this.upstreamName ?? null,
        fingerprint_sha256: createHash('sha256').update(entry.fingerprint).digest('hex'),
        first_seen: row?.first_seen ?? null,
        last_confirmed: row?.last_confirmed ?? null,
        accepted_at: row?.accepted_at ?? null,
        accepted_by: row?.accepted_by ?? null,
        restored: entry.restored,
        present: entry.present,
        drifted: entry.drifted,
      }
    })
    return { primed: this.livePrimed, persisted: this.baselineStore !== undefined, baselines }
  }

  /**
   * Reload this door's persisted baselines into the cache (issue #60), before
   * the prime loop starts. Restored entries are inert until a live list names
   * them; the first list then compares against them and reports a definition
   * that changed while Helio was down as drift. Returns the number restored;
   * zero without a store.
   */
  restoreBaselines(): number {
    if (!this.baselineStore) return 0
    const rows = this.baselineStore.load(this.upstreamName)
    for (const row of rows) this.baselineFirstSeen.set(row.tool, row.first_seen)
    const stored = this.baselineStore.count?.(this.upstreamName) ?? rows.length
    const restored = this.annotationCache.restore(
      rows.map((row) => ({
        name: row.tool,
        get definition() {
          return row.definition
        },
      })),
      { omitted: stored > rows.length },
    )
    if (restored < stored) {
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `${helioLogTag(this.upstreamName)} Helio has ${String(stored)} stored tool baselines for ` +
          `${this.upstreamName ?? 'the upstream'}, more stored tool baselines than it keeps. It ` +
          `loaded the first ${String(restored)} seen, and handles calls to any other tool as ` +
          'drift (policies.on_tool_drift).',
      )
    }
    return restored
  }

  /**
   * Accept a drifted tool's current definition as its baseline (issue #60,
   * `helio baseline accept`). No `await` sits between the steps: the checks,
   * the store's replace (a throw leaves memory untouched), the cache's
   * promotion and one immediate `baseline_accepted` audit record. Two
   * operators therefore serialize, and no list can land between memory and
   * disk. Refused on a door that has never applied a live list.
   */
  acceptBaseline(tool: string, actor: string): AcceptBaselineOutcome {
    if (!this.livePrimed) return { ok: false, reason: 'door_not_primed' }
    const check = this.annotationCache.peekAccept(tool)
    if (!check.ok) return check
    const definition = check.current
    const fingerprint = canonicalize(definition)
    const at = new Date().toISOString()
    if (this.baselineStore) {
      this.baselineStore.replace(this.upstreamName, tool, {
        definition,
        fingerprint,
        acceptedBy: actor,
        at,
      })
    }
    const accepted = this.annotationCache.accept(tool)
    // peekAccept already answered ok on the same tick; the guard keeps the
    // discriminated union honest without a cast.
    if (!accepted.ok) return accepted
    const persisted = this.baselineStore !== undefined
    const firstSeen = persisted ? (this.baselineFirstSeen.get(tool) ?? at) : null
    if (persisted) this.baselineFirstSeen.set(tool, firstSeen ?? at)
    const upstream = this.upstreamName ?? null
    let auditRecordId: string | null = null
    if (this.auditWriter) {
      auditRecordId = randomUUID()
      this.auditWriter.pushImmediate(
        buildBaselineAcceptedRecord({
          tool,
          upstream,
          environment: this.environment ?? null,
          changes: accepted.changes,
          accepted: {
            by: actor,
            previous_fingerprint: accepted.previousFingerprint,
            fingerprint: accepted.fingerprint,
            first_seen: firstSeen,
            persisted,
          },
        }),
        auditRecordId,
      )
    }
    return {
      ok: true,
      tool,
      upstream,
      previous_fingerprint: accepted.previousFingerprint,
      fingerprint: accepted.fingerprint,
      persisted,
      audit_record_id: auditRecordId,
    }
  }

  async forward(request: McpRequest): Promise<ForwardResult> {
    // Only intercept tools/call — everything else passes through
    if (request.method === 'tools/call') {
      return this.handleToolsCall(request)
    }

    // Forward the request
    const result = await this.inner.forward(request)

    // Intercept tools/list responses to diff tool definitions
    if (request.method === 'tools/list') {
      // First, because the diff below walks the definitions as deep as they go.
      const serialized = serializeAnswer(result.response.body)
      this.applyToolDefinitionUpdate(result.response.body, request.session)
      const clamped = this.clampCacheHints(result.response.body)
      return clamped ? result : { ...result, serialized }
    }

    return result
  }

  /**
   * Clamp an over-long `result.ttlMs` on a `tools/list` response to
   * `policies.tool_revalidation.max_advertised_ttl` (issue #221, D7).
   *
   * Downward-only: a `ttlMs` at or below the cap is left untouched, and a
   * response with no `ttlMs` never gains one — Helio does not manufacture a
   * cache hint the upstream never advertised. Non-numeric values are left
   * alone rather than coerced. `cacheScope` passes through untouched: Helio
   * baselines and vouches for tool *definitions* only, and its own
   * `tools/list` view is not caller-varying, so it has no basis to alter a
   * scope hint the upstream set. No-op when tool revalidation is disabled
   * (including hand-built `CompiledPolicy` fixtures that omit the field).
   * Returns whether the body was changed.
   */
  private clampCacheHints(responseBody: unknown): boolean {
    const rv = this.policy.toolRevalidation
    if (!rv?.enabled) return false
    if (typeof responseBody !== 'object' || responseBody === null) return false
    const result = (responseBody as Record<string, unknown>)['result']
    if (typeof result !== 'object' || result === null) return false
    const r = result as Record<string, unknown>
    if (typeof r['ttlMs'] === 'number' && r['ttlMs'] > rv.maxAdvertisedTtlMs) {
      r['ttlMs'] = rv.maxAdvertisedTtlMs
      return true
    }
    return false
  }

  /**
   * Apply a tools/list response to the definition cache and surface any
   * drift: console warning + immediate audit record per event. Single entry
   * point for both runtime tools/list responses and startup priming, so the
   * cache is updated exactly once per response.
   */
  private applyToolDefinitionUpdate(
    responseBody: unknown,
    session: McpRequest['session'],
  ): AppliedToolDefinitionUpdate {
    const update = this.annotationCache.update(responseBody)
    if (!update.updated) return update
    this.livePrimed = true
    if (update.unbaselined > 0) {
      this.logUnbaselined(
        () =>
          `${helioLogTag(this.upstreamName)} ${String(update.unbaselined)} listed tools have no ` +
          'baseline: Helio keeps 10,000 tools and 4 MiB of definitions per upstream. Calls to ' +
          'them are handled as drift (policies.on_tool_drift).',
      )
    }

    const tag = helioLogTag(this.upstreamName)
    const acceptCommand = `helio baseline accept "%s"${this.upstreamName ? ` --upstream ${this.upstreamName}` : ''}`
    for (const drift of update.drifted) {
      const aspects = drift.changes.map((change) => change.aspect).join(', ')
      const firstSeen = this.baselineFirstSeen.get(drift.toolName)
      const since =
        this.annotationCache.isRestored(drift.toolName) && firstSeen !== undefined
          ? `since its persisted baseline (first seen ${formatUtcDay(firstSeen)})`
          : 'since its baseline'
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `${tag} Tool definition drift detected: "${drift.toolName}" changed (${aspects}) ${since}, ` +
          `calls governed by policies.on_tool_drift (${this.policy.onToolDrift ?? 'block'}); ` +
          `accept the change with: ${acceptCommand.replace('%s', drift.toolName)}`,
      )
      this.writeDriftAuditRecord(drift, session, 'tool_drift')
    }
    for (const toolName of update.reverted) {
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `${tag} Tool definition drift cleared: "${toolName}" returned to its baseline definition`,
      )
      this.writeDriftAuditRecord({ toolName, changes: [] }, session, 'tool_drift_reverted')
    }
    return this.persistToolDefinitionUpdate(update)
  }

  /**
   * Persist an applied list (issue #60): insert the first-sight baselines in
   * one transaction, then confirm the unchanged ones. A failed insert is not
   * fail-open like an audit write, because a baseline is the control every
   * later call is judged against: the new names are rolled out of the cache
   * so the door stays fail-closed on them, and the update reports failure so
   * the prime loop retries. A failed confirmation only lags `last_confirmed`.
   */
  private persistToolDefinitionUpdate(update: ToolCacheUpdateResult): AppliedToolDefinitionUpdate {
    const store = this.baselineStore
    if (!store) return update
    const door = this.upstreamName ?? 'the upstream'
    const tag = helioLogTag(this.upstreamName)
    const at = new Date().toISOString()
    if (update.baselined.length > 0) {
      try {
        store.insertNew(this.upstreamName, this.annotationCache.baselineRows(update.baselined), at)
        for (const tool of update.baselined) {
          if (!this.baselineFirstSeen.has(tool)) this.baselineFirstSeen.set(tool, at)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.annotationCache.forgetBaselines(update.baselined)
        // eslint-disable-next-line no-console -- Intentional operational warning
        console.error(
          `${tag} Tool baseline persistence failed for ${door}: ${message}; the new definitions ` +
            'were not baselined and the door stays fail-closed until the write succeeds',
        )
        return { ...update, updated: false, persistenceError: message }
      }
    }
    if (update.confirmed.length > 0) {
      try {
        store.confirm(this.upstreamName, update.confirmed, at)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // eslint-disable-next-line no-console -- Intentional operational warning
        console.error(`${tag} Tool baseline confirmation failed for ${door}: ${message}`)
      }
    }
    return update
  }

  /** Write an immediate audit record for a drift event (not a tool call). */
  private writeDriftAuditRecord(
    drift: ToolDriftEvent,
    session: McpRequest['session'],
    decision: 'tool_drift' | 'tool_drift_reverted',
  ): void {
    if (!this.auditWriter) return
    this.auditWriter.pushImmediate({
      timestamp: new Date().toISOString(),
      session_id: session?.id ?? null,
      session_source: session?.source ?? null,
      agent_id: null,
      environment: this.environment ?? null,
      tool_name: drift.toolName,
      tool_input: {},
      policy_decision: decision,
      block_reason: null,
      matched_rule: null,
      matched_rule_index: null,
      evidence_chain:
        decision === 'tool_drift'
          ? ({ tool_drift: { changes: drift.changes } } as Record<string, unknown>)
          : null,
      approval_status: null,
      approved_by: null,
      upstream_response: null,
      upstream_error: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      total_duration_ms: 0,
      approval_wait_ms: 0,
      proxy_compute_ms: 0,
      flagged_destructive: false,
      dry_run: false,
      record_kind: 'drift_event',
      origin: 'mcp',
      metadata: null,
      // Drift is a cache event, not a request: no protocol claim exists.
      protocol_version: null,
      upstream: this.upstreamName ?? null,
    })
  }

  private async handleToolsCall(original: McpRequest): Promise<ForwardResult> {
    const startTime = performance.now()
    const timestamp = new Date().toISOString()

    // Freeze the governed payload. The caller shares `params` by reference,
    // and the approval paths await between the decision and the forward: a
    // mutation during that wait could otherwise forward (and audit) a
    // different call than the one that was evaluated, approved, and charged.
    // JSON-parsed params always clone; a non-cloneable payload is a direct
    // embedder passing something that could never serialize upstream
    // faithfully — fail closed. (Signal and ids carry over untouched.)
    let request: McpRequest
    try {
      request =
        original.params === undefined
          ? original
          : { ...original, params: structuredClone(original.params) }
    } catch {
      return this.rejectUnserializableParams(original, timestamp, startTime)
    }
    const params = request.params as Record<string, unknown> | undefined
    const toolName = typeof params?.['name'] === 'string' ? params['name'] : undefined

    // Fail closed on a nameless tools/call (missing, non-string, or empty
    // params.name). Forwarding it unrecorded would let a lenient upstream act
    // on it outside both policy evaluation and the audit trail — the one-field
    // governance bypass that #132 closes. Reject with invalid-params and write
    // a distinct audit record so the trail stays complete.
    if (!toolName) {
      return this.rejectUnusableToolName(request, params, timestamp, startTime, {
        message: 'tools/call requires a string params.name',
        reason: 'missing_tool_name',
        recordedName: '<nameless>',
      })
    }
    if (toolName.length > MAX_TOOL_NAME_LENGTH) {
      return this.rejectUnusableToolName(request, params, timestamp, startTime, {
        message: `tools/call params.name is longer than ${String(MAX_TOOL_NAME_LENGTH)} characters`,
        reason: 'tool_name_too_long',
        recordedName: TOOL_NAME_TOO_LONG,
      })
    }

    const toolArguments =
      params?.['arguments'] && typeof params['arguments'] === 'object'
        ? (params['arguments'] as Record<string, unknown>)
        : undefined

    // The kill switch (issue #402): refused after the name is known (the row
    // needs it) and before any evaluation, so no rule, limiter, budget or
    // approval runs while an operator has halted the proxy.
    if (this.killSwitch?.killed) {
      return this.rejectKilledToolsCall(request, toolName, toolArguments, timestamp, startTime)
    }

    const {
      decision,
      driftEvent,
      driftMode,
      driftBlocked,
      flaggedDestructive,
      evidenceResult,
      dependencyResult,
      evidenceBlocked,
      sessionBlocked,
      isDryRun,
    } = decide({
      toolName,
      toolArguments,
      sessionId: request.session?.id,
      sessionStrategySummary: this.session.strategySummary,
      policy: this.policy,
      environment: this.environment,
      evidenceStore: this.evidenceStore,
      baselineAnnotations: this.annotationCache.get(toolName),
      currentAnnotations: this.annotationCache.getCurrent(toolName),
      driftEvent: this.annotationCache.getDrift(toolName),
      upstream: this.upstreamName,
    })

    // Pre-generated so budget ledger rows can reference the audit record
    // before it is written (the async writer accepts caller-supplied ids).
    const auditRecordId = randomUUID()

    let result: ForwardResult
    let approvalOutcome: ApprovalOutcome | undefined
    let approvalWaitMs = 0
    let approvalContext: ApprovalAuditContext | undefined
    let rateLimitResult: RateLimitResult | undefined
    let spendLimitResult: SpendLimitResult | undefined
    let forwardingError: Error | undefined
    /** Whether the request actually reached the upstream — a fact recorded at
     * the single forward site, not derived after the fact. */
    let forwarded = false
    let budgetsChain: Array<Record<string, unknown>> | undefined
    let budgetApproval: BudgetApprovalAudit | undefined
    try {
      if (isDryRun) {
        result = this.handleDryRun(request, decision, toolName, toolArguments, evidenceBlocked)
      } else {
        // Phase 1 — action gate: everything the per-action branches decide,
        // without forwarding. Rule rate/spend limits PEEK here and record at
        // the forward site. Only the approval branch may await: an `await` on
        // a fully-synchronous async function still yields to the microtask
        // queue, and that gap would let a concurrent call peek the same last
        // limiter slot before this one records it. Every other branch stays
        // synchronous so peek → record has no interleaving point.
        const gate =
          decision.action === 'require_approval' && this.approvalRouter
            ? await this.handleApproval(
                request,
                decision,
                toolName,
                toolArguments,
                driftEvent,
                driftMode,
              )
            : this.resolveActionGate(request, decision, toolName, toolArguments, {
                sessionBlocked,
                evidenceBlocked,
                driftBlocked,
                driftEvent,
                evidenceResult,
                dependencyResult,
              })
        approvalOutcome = gate.approvalOutcome
        approvalWaitMs = gate.approvalWaitMs
        approvalContext = gate.approvalContext
        rateLimitResult = gate.rateLimitResult
        spendLimitResult = gate.spendLimitResult

        if (!gate.proceed) {
          result = gate.result
        } else {
          // Phase 2 — budget gate: peek every matching budget, all-or-nothing.
          const budgetGate = this.gateBudgets(request, decision, toolName, toolArguments)
          budgetsChain = budgetGate.chain
          // Break-glass (issue #14): every breach is require_approval, so one
          // composite ticket is awaited here. This is the only await between
          // the budget peek and the commit; after approval the commit runs
          // WITHOUT re-peeking (the human decision is authoritative — a
          // re-peek could deny an approved call), same authority argument as
          // post-approval rule-limit recording.
          let budgetBlock: ForwardResult | undefined
          if (budgetGate.kind === 'approval') {
            const held = await this.handleBudgetApproval(
              request,
              decision,
              toolName,
              toolArguments,
              budgetGate,
              driftEvent,
              driftMode,
            )
            budgetApproval = held.audit
            approvalWaitMs += held.waitMs
            if (!held.proceed) budgetBlock = held.result
          }
          if (budgetGate.kind === 'blocked') {
            result = budgetGate.result
          } else if (budgetBlock) {
            result = budgetBlock
          } else {
            // Phase 3 — commit, then the single forward site. On the
            // no-approval path no await sits between the gates' peeks and
            // these commits, so two concurrent calls cannot double-spend the
            // last slot. The fallible budget ledger commits FIRST: a
            // durable-write failure must block the call WITHOUT having
            // consumed the rule counters, and it reports its own failure
            // class instead of masquerading as an upstream error.
            // INVARIANT: commitRuleLimit below must not throw (it records
            // with config-validated params) — a throw there would block the
            // call with the budget spend already durably counted.
            let ledgerBlock: ForwardResult | undefined
            try {
              budgetsChain = budgetGate.commit?.(auditRecordId) ?? budgetsChain
            } catch (ledgerError) {
              const reason =
                ledgerError instanceof Error ? ledgerError.message : String(ledgerError)
              // eslint-disable-next-line no-console -- Intentional operational warning
              console.error(
                `[helio] Budget ledger write failed for tool "${toolName}"; blocking the call: ${reason}`,
              )
              ledgerBlock = makeErrorResult(request, INTERNAL_ERROR, 'budget ledger write failed', {
                blocked: true,
                reason: 'budget_ledger_write_failed',
                failure_class: 'budget_ledger_write_failed',
                failure_reason: reason,
              })
              budgetsChain = [{ ledger_write_failed: true, reason }]
            }
            if (ledgerBlock) {
              result = ledgerBlock
            } else {
              gate.commitRuleLimit?.()
              forwarded = true
              const answer = await this.inner.forward(request)
              // Here and not in the route: an answer that cannot be relayed
              // must still leave a row, because the tool ran.
              result = { ...answer, serialized: serializeAnswer(answer.response.body) }
            }
          }
        }
      }
    } catch (error) {
      forwardingError = error instanceof Error ? error : new Error(String(error))
      result =
        forwardingError instanceof ResponseDiscardedError
          ? makeErrorResult(
              request,
              INTERNAL_ERROR,
              DISCARDED_MESSAGE,
              discardedResponseData(forwardingError),
            )
          : makeErrorResult(request, INTERNAL_ERROR, 'upstream forwarding failed', {
              failure_class: 'upstream_forward_error',
              failure_reason: forwardingError.message,
            })
    }

    // Post-forward bookkeeping is isolated: counters and the upstream call
    // already happened, so a throwing evidence store or audit writer must
    // degrade to a logged error, not reject the response (which would look
    // retryable to the caller while the money state is already committed).
    try {
      // Record tool call for dependency tracking (never in dry-run — nothing was forwarded)
      // Well-formedness is defense-in-depth here: the transports never stamp
      // a trim-empty id, but a hand-built embedder request must not write
      // dependency state under a whitespace session key.
      const dependencySessionId = request.session?.id
      if (
        forwarded &&
        !isDryRun &&
        this.evidenceStore &&
        isWellFormedSessionId(dependencySessionId) &&
        toolName
      ) {
        const succeeded = !hasJsonRpcError(result)
        this.evidenceStore.recordToolCall(dependencySessionId, toolName, succeeded)
      }
    } catch (err) {
      // eslint-disable-next-line no-console -- Bookkeeping bugs must not affect the response
      console.error('[helio] dependency tracking failed after forward:', err)
    }

    const totalDurationMs = performance.now() - startTime
    this.writeAuditRecordSafely(
      request,
      auditRecordId,
      timestamp,
      toolName,
      toolArguments,
      decision,
      result,
      totalDurationMs,
      approvalWaitMs,
      flaggedDestructive,
      forwarded,
      evidenceResult,
      dependencyResult,
      evidenceBlocked,
      sessionBlocked,
      approvalOutcome,
      approvalContext,
      rateLimitResult,
      spendLimitResult,
      budgetsChain,
      budgetApproval,
      isDryRun,
      forwardingError,
      driftEvent ? { event: driftEvent, mode: driftMode } : undefined,
    )

    return result
  }

  /**
   * Await the composite break-glass ticket for a budget overage (issue #14).
   *
   * The ticket is routed by the BUDGET's approval config (first breached
   * budget in config order), never the matched rule's. Deviation from rule
   * approvals, by design: timeout ALWAYS fails closed — `default_on_timeout:
   * allow` would forward an unapproved overage, and recording it as
   * `approved_overage` would be a lie while not recording it would corrupt
   * the pot. Money gates do not fail open.
   */
  private async handleBudgetApproval(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    gate: Extract<BudgetGateResult, { kind: 'approval' }>,
    driftEvent: ToolDriftEvent | undefined,
    driftMode: DriftMode,
  ): Promise<{
    proceed: boolean
    result?: ForwardResult
    audit: BudgetApprovalAudit
    waitMs: number
  }> {
    // gateBudgets only yields the approval variant when a router exists.
    const router = this.approvalRouter as ApprovalRouter

    const approvalStart = performance.now()
    const outcome = await router.submit(
      {
        tool_name: toolName,
        tool_input: toolArguments ?? {},
        matched_rule: decision.matchedRule,
        session_id: request.session?.id ?? null,
        session_source: request.session?.source ?? null,
        upstream: this.upstreamName ?? null,
        breached_budgets: gate.breachContexts,
        approval: gate.approval,
        ...ticketDriftContext(driftEvent, driftMode),
      },
      request.signal,
    )
    const waitMs = performance.now() - approvalStart

    // Snapshot resolution context now — the queue's resolved-ticket retention
    // may outlive a long upstream call.
    const ticket = outcome.ticketId ? router.getTicket(outcome.ticketId) : undefined
    const denialReason = outcome.status === 'denied' && outcome.reason ? outcome.reason : undefined
    const audit: BudgetApprovalAudit = {
      outcome,
      ...(denialReason ? { denialReason } : {}),
      ...(ticket?.escalated_at
        ? { escalatedAt: ticket.escalated_at, escalatedTo: [...(ticket.escalated_to ?? [])] }
        : {}),
    }

    if (outcome.status === 'approved' || outcome.status === 'break_glass') {
      if (request.signal?.aborted) {
        return {
          proceed: false,
          result: this.makeClientDisconnectedBlockResult(request, decision),
          audit,
          waitMs,
        }
      }
      return { proceed: true, audit, waitMs }
    }
    if (outcome.status === 'denied') {
      const feedback = buildBudgetApprovalDeniedFeedback(
        decision,
        gate.breaches,
        outcome.resolvedBy,
        outcome.reason,
      )
      return {
        proceed: false,
        result: makeErrorResult(
          request,
          POLICY_DENIED,
          `Budget overage denied by ${outcome.resolvedBy}`,
          { ...feedback },
        ),
        audit,
        waitMs,
      }
    }
    if (outcome.status === 'client_disconnected' || request.signal?.aborted) {
      return {
        proceed: false,
        result: this.makeClientDisconnectedBlockResult(request, decision),
        audit,
        waitMs,
      }
    }
    if (outcome.status === 'shutdown_cancelled') {
      const feedback = buildShutdownCancelledFeedback(decision)
      return {
        proceed: false,
        result: makeErrorResult(
          request,
          POLICY_DENIED,
          'Budget approval cancelled by proxy shutdown',
          { ...feedback },
        ),
        audit,
        waitMs,
      }
    }
    // timeout — fail closed unconditionally; defaultOnTimeout never applies.
    const feedback = buildBudgetApprovalTimeoutFeedback(decision, gate.breaches, outcome.timeoutMs)
    return {
      proceed: false,
      result: makeErrorResult(request, POLICY_DENIED, 'Budget approval timed out', {
        ...feedback,
      }),
      audit,
      waitMs,
    }
  }

  /** writeAuditRecord, isolated: an audit-writer bug must not reject the response. */
  private writeAuditRecordSafely(...args: Parameters<GovernedForwarder['writeAuditRecord']>): void {
    try {
      this.writeAuditRecord(...args)
    } catch (err) {
      // eslint-disable-next-line no-console -- Bookkeeping bugs must not affect the response
      console.error('[helio] audit record write failed:', err)
    }
  }

  /**
   * Everything the non-approval action branches decide, minus the forward
   * itself. Deliberately SYNCHRONOUS: the caller must reach the phase-3
   * commits without yielding to the microtask queue, or concurrent calls
   * could double-spend a peeked limiter slot. The approval branch (the only
   * one that genuinely waits) is dispatched by the caller directly.
   */
  private resolveActionGate(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    pipeline: {
      sessionBlocked: boolean
      evidenceBlocked: boolean
      driftBlocked: boolean
      driftEvent: ToolDriftEvent | undefined
      evidenceResult: EvidenceCheckResult | undefined
      dependencyResult: DependencyCheckResult | undefined
    },
  ): ActionGateResult {
    if (pipeline.sessionBlocked) {
      return blocked(this.makeSessionRequiredBlockResult(request, decision))
    }
    if (pipeline.evidenceBlocked) {
      return blocked(
        this.makeEvidenceBlockResult(
          request,
          decision,
          pipeline.evidenceResult,
          pipeline.dependencyResult,
        ),
      )
    }
    if (pipeline.driftBlocked && pipeline.driftEvent) {
      return blocked(this.makeDriftBlockResult(request, pipeline.driftEvent))
    }

    switch (decision.action) {
      case 'allow':
        return { proceed: true, approvalWaitMs: 0 }
      case 'deny':
        return blocked(this.makeDenyResult(request, decision))
      case 'require_approval':
        // Reached only when no router is configured — the caller dispatches
        // the awaiting approval path itself to keep this function synchronous.
        return blocked(this.makeUnsupportedResult(request, decision, toolName))
      case 'rate_limit':
        if (!this.rateLimiter) {
          return blocked(this.makeUnsupportedResult(request, decision, toolName))
        }
        return this.handleRateLimit(request, decision, toolName)
      case 'spend_limit':
        if (!this.spendLimiter) {
          return blocked(this.makeUnsupportedResult(request, decision, toolName))
        }
        return this.handleSpendLimit(request, decision, toolName, toolArguments)
      default:
        // Unknown action (shouldn't happen) — deny defensively
        return blocked(this.makeDenyResult(request, decision))
    }
  }

  /**
   * Phase 2: check every budget the call feeds, all-or-nothing (issue #14).
   *
   * Any `on_exceed: deny` breach (or invalid amount) denies and records
   * NOTHING on any budget — rejected calls never consume budget anywhere.
   * Breaches that are all `on_exceed: require_approval` yield the `approval`
   * variant: one composite break-glass ticket per call, and only an explicit
   * approval commits (breached budgets as `approved_overage`). On proceed,
   * the returned `commit` records every charge together (ledger rows first,
   * atomically, referencing the pre-generated audit id).
   */
  private gateBudgets(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
  ): BudgetGateResult {
    const engine = this.budgetEngine
    if (!engine) return { kind: 'proceed' }

    // Mandatory ordering (issue #218): identity gate → resolveCharges →
    // engagement check → peek. Gate once — the deferred commit below reuses
    // the same branded charges; never re-resolve after an approval wait.
    const sessionGate = gateSession(request.session?.id, this.session.onUnresolved)
    const { charges, failures } = engine.resolveCharges({
      toolName,
      toolArguments,
      sessionId: sessionGate.ok ? sessionGate.session : null,
      senderId: null, // adapter context; absent on the MCP path
      upstream: this.upstreamName ?? null,
    })

    if (charges.length === 0 && failures.length === 0) return { kind: 'proceed' }

    const gated = gateBudgetCharges({ charges, failures }, sessionGate)
    if (!gated.ok) {
      // A session-keyed budget engaged with unresolved identity denies
      // BEFORE any peek — no bucket is read or materialized (issue #218).
      warnSessionUnresolvedEngagementOnce(this.session.strategySummary)
      return {
        kind: 'blocked',
        result: this.makeSessionUnresolvedResult(request, decision, 'budget'),
        chain: [],
      }
    }

    // Peek the valid charges even when failures deny the call — the feedback
    // must show every failure AND every simultaneous breach, with real
    // bucket snapshots throughout.
    const peek = charges.length > 0 ? engine.peekAll(gated.charges) : { allowed: true, entries: [] }
    const breaches = peek.entries.filter((entry) => !entry.allowed)
    // A single deny-breach (or invalid amount) denies the call outright —
    // the money gate forbids what a break-glass approver would be asked to
    // allow, so no ticket is raised for the require_approval breaches either.
    // Nor for a pot that cannot be tracked: approving one would not make room.
    const anyHardDeny =
      failures.length > 0 ||
      breaches.some((entry) => entry.budget.onExceed === 'deny' || entry.reason === 'capacity')

    // Breach events fire here, the moment the gate's outcome is a fact:
    // every breach-carrying path below either denies the call or raises the
    // composite ticket, and this function never runs for dry-run
    // (handleDryRun peeks on its own). Invalid-amount failures never emit —
    // an unreadable amount is an input error with no truthful
    // attempted_amount, not a breach.
    const overspent = breaches.filter((entry) => entry.reason !== 'capacity')
    if (overspent.length > 0) engine.reportBreaches(overspent)

    if (anyHardDeny) {
      if (failures.length > 0) {
        // eslint-disable-next-line no-console -- Intentional operational warning
        console.error(
          `[helio] Warning: budget ${failures.map((f) => `"${f.budget.name}"`).join(', ')} could not resolve a valid amount for tool "${toolName}", denying request`,
        )
      }
      const feedback = buildBudgetExceededFeedback(decision, breaches, failures)
      // The message is budget-specific by design: a matched rule's feedback
      // describes the RULE (which may well have said allow), not the budget
      // that denied the call.
      const message =
        failures.length > 0
          ? `Budget denied: invalid amount for ${failures.map((f) => `"${f.budget.name}"`).join(', ')}`
          : overspent.length > 0
            ? `Budget exceeded: ${overspent.map((entry) => `"${entry.budget.name}"`).join(', ')}`
            : `Budget cannot track another key: ${breaches.map((entry) => `"${entry.budget.name}"`).join(', ')}`
      return {
        kind: 'blocked',
        result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
        chain: [
          ...peek.entries.map((entry) => budgetChainBlock(entry)),
          ...failures.map((failure) => ({
            name: failure.budget.name,
            bucket_key: failure.bucketKey,
            allowed: false,
            reason: failure.reason,
            spent: failure.spent,
            limit: failure.budget.limit,
            remaining: failure.remaining,
            currency: failure.budget.currency,
          })),
        ],
      }
    }

    // Evidence for STALE commits (a tuple reload landed mid-flight) keeps
    // the evaluate-time block the gate — and any approver — actually saw,
    // with only the commit markers added; the post-record snapshot would
    // describe the RESET pot (new limit, allowed: true) and make an approved
    // overage read as an ordinary allowed call.
    const peekBlockByName = new Map(
      peek.entries.map((entry) => [entry.budget.name, budgetChainBlock(entry)]),
    )
    const commit = (
      auditRecordId: string,
      kinds?: ReadonlyMap<string, 'spend' | 'approved_overage'>,
    ) =>
      engine
        .recordAll(gated.charges, {
          kind: 'spend',
          ...(kinds ? { kinds } : {}),
          auditRecordId,
          origin: 'mcp',
          toolName,
          timestampIso: new Date().toISOString(),
        })
        .map((entry) => {
          const kind = kinds?.get(entry.budget.name) ?? 'spend'
          const frozen = peekBlockByName.get(entry.budget.name)
          return entry.stale && frozen
            ? { ...frozen, kind, stale: true }
            : budgetChainBlock(entry, kind)
        })

    if (breaches.length > 0) {
      // Every breach is require_approval. Without a router the money gate
      // cannot ask anyone — fail closed exactly like a deny breach. (Config
      // validation demands approval capability for break-glass budgets, so
      // this guards direct embedders, not `helio start`.)
      if (!this.approvalRouter) {
        // eslint-disable-next-line no-console -- Intentional operational warning
        console.error(
          `[helio] Budget ${breaches.map((b) => `"${b.budget.name}"`).join(', ')} requires break-glass approval but no approval router is configured; denying request`,
        )
        const feedback = buildBudgetExceededFeedback(decision, breaches, [])
        return {
          kind: 'blocked',
          result: makeErrorResult(
            request,
            POLICY_DENIED,
            `Budget exceeded: ${breaches.map((entry) => `"${entry.budget.name}"`).join(', ')}`,
            { ...feedback },
          ),
          chain: peek.entries.map((entry) => budgetChainBlock(entry)),
        }
      }
      const kinds = new Map<string, 'spend' | 'approved_overage'>(
        breaches.map((entry) => [entry.budget.name, 'approved_overage' as const]),
      )
      return {
        kind: 'approval',
        chain: peek.entries.map((entry) => budgetChainBlock(entry)),
        commit: (auditRecordId) => commit(auditRecordId, kinds),
        breaches,
        breachContexts: breaches.map((entry) => ({
          name: entry.budget.name,
          limit: entry.budget.limit,
          spent: entry.spent,
          attempted_amount: entry.amount,
          currency: entry.budget.currency,
          window: entry.budget.windowRaw,
        })),
        approval: breaches[0]?.budget.approval ?? { channel: 'dashboard' },
      }
    }

    return {
      kind: 'proceed',
      chain: peek.entries.map((entry) => budgetChainBlock(entry)),
      commit: (auditRecordId) => commit(auditRecordId),
    }
  }

  /**
   * Reject a `tools/call` whose tool name is missing or too long, and record it.
   *
   * The rejection is its own audit shape, not a governed decision: no rule was
   * evaluated, so it is written directly (like {@link writeDriftAuditRecord})
   * rather than threaded through {@link writeAuditRecord}, whose
   * `PolicyDecision.action` union has no `rejected` member and whose
   * forwarded-upstream logic does not apply. The raw `params` are preserved in
   * `tool_input` so an investigator can see exactly what a lenient upstream
   * could have keyed off.
   */
  private rejectUnusableToolName(
    request: McpRequest,
    params: unknown,
    timestamp: string,
    startTime: number,
    refusal: {
      readonly message: string
      readonly reason: 'missing_tool_name' | 'tool_name_too_long'
      /** The reserved `tool_name` the row carries in place of a real one. */
      readonly recordedName: string
    },
  ): ForwardResult {
    const result = makeErrorResult(request, INVALID_PARAMS, refusal.message, {
      blocked: true,
      reason: refusal.reason,
    })

    // Preserve the raw params losslessly and unambiguously: always nest the
    // wire value (object, array, scalar, null, or absent) under a single
    // `raw_params` key. Storing a plain object verbatim would collide — a
    // caller sending `{ raw_params: 42 }` would be indistinguishable from a
    // caller sending the scalar `42` once wrapped — so wrap uniformly.
    // `tool_input` stays a Record<string, unknown> as its type requires.
    this.writeRejectedRecord(request, timestamp, startTime, {
      toolName: refusal.recordedName,
      toolInput: { raw_params: params ?? null },
      reason: refusal.reason,
    })

    return result
  }

  /**
   * Reject a `tools/call` whose params cannot be cloned (issue #550), and
   * record it. The clone throws on payloads a JSON round-trip could never
   * carry faithfully, such as arguments nested several thousand levels deep,
   * so the raw params cannot be stored either. The record keeps the tool name
   * when it is a usable string (the `<nameless>` sentinel otherwise, and
   * `<tool_name_too_long>` for an over-long one), no arguments, and
   * `block_reason: invalid_params` as the marker. No rule is evaluated and
   * nothing is forwarded.
   */
  private rejectUnserializableParams(
    request: McpRequest,
    timestamp: string,
    startTime: number,
  ): ForwardResult {
    const result = makeErrorResult(
      request,
      INVALID_PARAMS,
      'tools/call params must be JSON-serializable',
      { blocked: true, reason: 'invalid_params' },
    )

    const rawName = (request.params as Record<string, unknown> | undefined)?.['name']
    const toolName =
      typeof rawName !== 'string' || rawName.length === 0
        ? '<nameless>'
        : rawName.length > MAX_TOOL_NAME_LENGTH
          ? TOOL_NAME_TOO_LONG
          : rawName

    this.writeRejectedRecord(request, timestamp, startTime, {
      toolName,
      toolInput: {},
      reason: 'invalid_params',
    })

    return result
  }

  /**
   * Write the immediate `rejected` record shared by the forwarder's own
   * refusals (no rule evaluated, nothing forwarded). Skipped when no audit
   * writer is wired, as the library embedding allows.
   */
  private writeRejectedRecord(
    request: McpRequest,
    timestamp: string,
    startTime: number,
    row: {
      readonly toolName: string
      readonly toolInput: Record<string, unknown>
      readonly reason: 'missing_tool_name' | 'tool_name_too_long' | 'invalid_params'
    },
  ): void {
    if (!this.auditWriter) return

    this.auditWriter.pushImmediate({
      timestamp,
      session_id: request.session?.id ?? null,
      session_source: request.session?.source ?? null,
      agent_id: null,
      environment: this.environment ?? null,
      tool_name: row.toolName,
      tool_input: row.toolInput,
      policy_decision: 'rejected',
      block_reason: row.reason,
      matched_rule: null,
      matched_rule_index: null,
      evidence_chain: null,
      approval_status: null,
      approved_by: null,
      upstream_response: null,
      upstream_error: null,
      upstream_http_status: null,
      upstream_latency_ms: null,
      total_duration_ms: performance.now() - startTime,
      approval_wait_ms: 0,
      proxy_compute_ms: performance.now() - startTime,
      flagged_destructive: false,
      dry_run: false,
      record_kind: 'tool_call',
      origin: 'mcp',
      metadata: null,
      protocol_version: request.protocolVersion ?? null,
      upstream: this.upstreamName ?? null,
    })
  }

  /**
   * Refuse a governed call while the kill switch is active (issue #402):
   * the same HTTP 200 JSON-RPC error a policy denial answers, with the
   * `kill_switch` self-repair body, and a row under the real tool name so
   * the trail counts every refused call. `dry_run: false` whatever the
   * policy says: a kill blocks under global dry-run too.
   */
  private rejectKilledToolsCall(
    request: McpRequest,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    timestamp: string,
    startTime: number,
  ): ForwardResult {
    const feedback = buildKillSwitchFeedback()
    const result = makeErrorResult(request, POLICY_DENIED, KILL_SWITCH_MESSAGE, { ...feedback })

    if (this.auditWriter) {
      this.auditWriter.pushImmediate({
        timestamp,
        session_id: request.session?.id ?? null,
        session_source: request.session?.source ?? null,
        agent_id: null,
        environment: this.environment ?? null,
        tool_name: toolName,
        tool_input: toolArguments ?? {},
        policy_decision: 'deny',
        block_reason: 'kill_switch',
        matched_rule: null,
        matched_rule_index: null,
        evidence_chain: null,
        approval_status: null,
        approved_by: null,
        upstream_response: null,
        upstream_error: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        total_duration_ms: performance.now() - startTime,
        approval_wait_ms: 0,
        proxy_compute_ms: performance.now() - startTime,
        flagged_destructive: false,
        dry_run: false,
        record_kind: 'tool_call',
        origin: 'mcp',
        metadata: null,
        protocol_version: request.protocolVersion ?? null,
        upstream: this.upstreamName ?? null,
      })
    }

    return result
  }

  private async handleApproval(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    driftEvent: ToolDriftEvent | undefined,
    driftMode: DriftMode,
  ): Promise<ActionGateResult> {
    // Caller guarantees this.approvalRouter is defined
    const router = this.approvalRouter as ApprovalRouter

    const approvalStart = performance.now()
    const outcome = await router.submit(
      {
        tool_name: toolName,
        tool_input: toolArguments ?? {},
        matched_rule: decision.matchedRule,
        session_id: request.session?.id ?? null,
        session_source: request.session?.source ?? null,
        upstream: this.upstreamName ?? null,
        ...ticketDriftContext(driftEvent, driftMode),
      },
      request.signal,
    )
    const approvalWaitMs = performance.now() - approvalStart

    // Snapshot approval context now, before any upstream await: a forwarded
    // call can outlive the queue's resolved-ticket retention, so a later
    // ticket read-back could come up empty.
    const ticket = outcome.ticketId ? router.getTicket(outcome.ticketId) : undefined
    const denialReason = outcome.status === 'denied' && outcome.reason ? outcome.reason : undefined
    // The ticketId guard skips the synthetic ticketless denial emitted when
    // submit() races router close — its "Router is closed" reason is not an
    // approver decision and there is no ticket for the block to point at.
    const approvalContext: ApprovalAuditContext | undefined =
      outcome.ticketId && (denialReason || ticket?.escalated_at)
        ? {
            ticket_id: outcome.ticketId,
            ...(denialReason ? { denial_reason: denialReason } : {}),
            ...(ticket?.escalated_at
              ? {
                  escalated_at: ticket.escalated_at,
                  escalated_to: [...(ticket.escalated_to ?? [])],
                }
              : {}),
          }
        : undefined

    // The approval gate decides but never forwards — the single forward site
    // in handleToolsCall runs only after the budget gate also passes.
    if (outcome.status === 'approved' || outcome.status === 'break_glass') {
      if (request.signal?.aborted) {
        return {
          proceed: false,
          result: this.makeClientDisconnectedBlockResult(request, decision),
          approvalOutcome: outcome,
          approvalWaitMs,
          approvalContext,
        }
      }
      return { proceed: true, approvalOutcome: outcome, approvalWaitMs, approvalContext }
    }
    if (outcome.status === 'denied') {
      const feedback = buildApprovalDeniedFeedback(decision, outcome.resolvedBy, outcome.reason)
      const message =
        decision.matchedRule?.feedback?.message ?? `Approval denied by ${outcome.resolvedBy}`
      return {
        proceed: false,
        result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
        approvalOutcome: outcome,
        approvalWaitMs,
        approvalContext,
      }
    }
    if (outcome.status === 'client_disconnected') {
      return {
        proceed: false,
        result: this.makeClientDisconnectedBlockResult(request, decision),
        approvalOutcome: outcome,
        approvalWaitMs,
        approvalContext,
      }
    }
    if (outcome.status === 'shutdown_cancelled') {
      const feedback = buildShutdownCancelledFeedback(decision)
      const message =
        decision.matchedRule?.feedback?.message ?? 'Approval cancelled by proxy shutdown'
      return {
        proceed: false,
        result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
        approvalOutcome: outcome,
        approvalWaitMs,
        approvalContext,
      }
    }
    // timeout
    if (router.defaultOnTimeout === 'allow' && !request.signal?.aborted) {
      return { proceed: true, approvalOutcome: outcome, approvalWaitMs, approvalContext }
    }
    if (request.signal?.aborted) {
      return {
        proceed: false,
        result: this.makeClientDisconnectedBlockResult(request, decision),
        approvalOutcome: outcome,
        approvalWaitMs,
        approvalContext,
      }
    }
    const feedback = buildApprovalTimeoutFeedback(decision, outcome.timeoutMs)
    const message = decision.matchedRule?.feedback?.message ?? `Approval timed out`
    return {
      proceed: false,
      result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
      approvalOutcome: outcome,
      approvalWaitMs,
      approvalContext,
    }
  }

  private handleRateLimit(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
  ): ActionGateResult {
    // Caller guarantees this.rateLimiter is defined
    const limiter = this.rateLimiter as RateLimiter
    const matchedRule = decision.matchedRule
    const limits = matchedRule?.limits

    if (!matchedRule || !limits?.maxCalls || !limits.windowMs) {
      const result = this.makePolicyMisconfiguredResult(
        request,
        decision,
        `Policy misconfigured: rate_limit rule for "${toolName}" requires limits.max_calls and limits.window`,
      )
      return {
        proceed: false,
        result,
        approvalWaitMs: 0,
        rateLimitResult: { allowed: false, current: 0, limit: 0, windowMs: 0, resetAtMs: 0 },
      }
    }

    let baseKey: string
    if (limits.key === 'session') {
      const sessionKey = this.gateSessionLimitKey(request)
      if (sessionKey === null) {
        return {
          proceed: false,
          result: this.makeSessionUnresolvedResult(request, decision, 'rate_limit'),
          approvalWaitMs: 0,
        }
      }
      baseKey = sessionKey
    } else {
      baseKey = this.buildLimitKey(limits.key, toolName)
    }
    const key = ruleBucketKey(baseKey, matchedRule.index)
    const params = { key, maxCalls: limits.maxCalls, windowMs: limits.windowMs }
    // Peek at the gate; record at the forward site (commitRuleLimit) so a call
    // a later gate blocks never consumes the counter. Peek and record share
    // one event-loop tick only when no await sits between them — a budget
    // break-glass approval wait does, letting a concurrent call consume the
    // peeked slot; the approved call then records truthfully over the limit.
    const rateLimitResult = limiter.peek(params)

    if (!rateLimitResult.allowed) {
      const feedback = buildRateLimitedFeedback(decision, rateLimitResult)
      const message =
        rateLimitResult.reason === 'capacity'
          ? 'Rate limit cannot track another key'
          : (matchedRule.feedback?.message ?? `Rate limit exceeded for ${key}`)
      return {
        proceed: false,
        result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
        approvalWaitMs: 0,
        rateLimitResult,
      }
    }

    return {
      proceed: true,
      approvalWaitMs: 0,
      rateLimitResult,
      commitRuleLimit: () => {
        limiter.record(params)
      },
    }
  }

  private handleSpendLimit(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
  ): ActionGateResult {
    // Caller guarantees this.spendLimiter is defined
    const limiter = this.spendLimiter as SpendLimiter
    const maxSpend = decision.matchedRule?.limits?.maxSpend

    if (!maxSpend) {
      const result = this.makePolicyMisconfiguredResult(
        request,
        decision,
        `Policy misconfigured: spend_limit rule for "${toolName}" requires limits.max_spend`,
      )
      return {
        proceed: false,
        result,
        approvalWaitMs: 0,
        spendLimitResult: { allowed: false, currentSpend: 0, limit: 0, windowMs: 0, resetAtMs: 0 },
      }
    }

    let baseKey: string
    if (maxSpend.key === 'session') {
      const sessionKey = this.gateSessionLimitKey(request)
      if (sessionKey === null) {
        return {
          proceed: false,
          result: this.makeSessionUnresolvedResult(request, decision, 'spend_limit'),
          approvalWaitMs: 0,
        }
      }
      baseKey = sessionKey
    } else {
      baseKey = this.buildLimitKey(maxSpend.key, toolName)
    }
    // Extract the monetary amount from tool arguments
    const key = ruleBucketKey(baseKey, decision.matchedRule.index)
    const rawAmount = resolvePath(maxSpend.field, toolArguments ?? {})
    if (typeof rawAmount !== 'number') {
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `[helio] Warning: spend limit field "${maxSpend.field}" did not resolve to a number for tool "${toolName}" (got ${typeof rawAmount}), denying request`,
      )
      const existingState = limiter.getKeyState(key)
      const invalidAmount: SpendLimitResult = {
        allowed: false,
        currentSpend: existingState?.current_spend ?? 0,
        limit: maxSpend.limit,
        windowMs: maxSpend.windowMs,
        resetAtMs: existingState?.reset_at_ms ?? Date.now() + maxSpend.windowMs,
        reason: 'invalid_amount',
      }
      const feedback = buildSpendLimitedFeedback(decision, invalidAmount, maxSpend.currency)
      const result = makeErrorResult(
        request,
        POLICY_DENIED,
        `Spend limit denied: invalid amount for field "${maxSpend.field}"`,
        { ...feedback },
      )
      return {
        proceed: false,
        result,
        approvalWaitMs: 0,
        spendLimitResult: invalidAmount,
      }
    }

    // Delegate validation to the limiter primitive — it rejects negative and
    // non-finite amounts without mutating bucket state, and returns a result
    // carrying the real currentSpend / resetAtMs from any pre-existing
    // legitimate spend on this bucket. That gives the audit row an accurate
    // snapshot of the bucket at the time of the attack, instead of a fake-zero
    // synthetic result. Peek at the gate; record at the forward site
    // (commitRuleLimit), so a call the budget gate blocks consumes nothing —
    // peek → record stays in one event-loop tick on this path.
    const params = { key, amount: rawAmount, limit: maxSpend.limit, windowMs: maxSpend.windowMs }
    const spendLimitResult = limiter.peek(params)

    if (spendLimitResult.reason === 'invalid_amount') {
      // eslint-disable-next-line no-console -- Intentional operational warning
      console.error(
        `[helio] Warning: spend limit field "${maxSpend.field}" resolved to invalid amount (${String(rawAmount)}) for tool "${toolName}" (rule: ${decision.matchedRule.name ?? 'unnamed'}), denying request`,
      )
    }

    if (!spendLimitResult.allowed) {
      const feedback = buildSpendLimitedFeedback(decision, spendLimitResult, maxSpend.currency)
      const message =
        spendLimitResult.reason === 'invalid_amount'
          ? `Spend limit denied: invalid amount for field "${maxSpend.field}"`
          : spendLimitResult.reason === 'capacity'
            ? 'Spend limit cannot track another key'
            : (decision.matchedRule.feedback?.message ??
              `Spend limit exceeded for ${key} (${maxSpend.currency})`)
      return {
        proceed: false,
        result: makeErrorResult(request, POLICY_DENIED, message, { ...feedback }),
        approvalWaitMs: 0,
        spendLimitResult,
      }
    }

    return {
      proceed: true,
      approvalWaitMs: 0,
      spendLimitResult,
      commitRuleLimit: () => {
        limiter.record(params)
        // Label the bucket for dashboard reads once it exists.
        limiter.setCurrency(key, maxSpend.currency)
      },
    }
  }

  /**
   * Handle dry-run mode: compute what would have happened without forwarding
   * or consuming any resources. Returns an MCP-compliant synthetic response.
   */
  private handleDryRun(
    request: McpRequest,
    decision: PolicyDecision,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    evidenceBlocked: boolean,
  ): ForwardResult {
    const evidenceSatisfied = !evidenceBlocked
    let wouldForward = false
    let limitsOk = true
    /** Dry-run reports (never denies): an engaged session-keyed control with
     * unresolved identity under deny mode is a named marker (issue #218). */
    let sessionUnresolved = false

    if (!evidenceBlocked) {
      switch (decision.action) {
        case 'allow':
          wouldForward = true
          break
        case 'rate_limit':
          if (
            this.rateLimiter &&
            decision.matchedRule?.limits?.maxCalls &&
            decision.matchedRule.limits.windowMs
          ) {
            const limits = decision.matchedRule.limits
            const baseKey =
              limits.key === 'session'
                ? this.gateSessionLimitKey(request)
                : this.buildLimitKey(limits.key, toolName)
            if (baseKey === null) {
              wouldForward = false
              limitsOk = false
              sessionUnresolved = true
            } else {
              const peekResult = this.rateLimiter.peek({
                key: ruleBucketKey(baseKey, decision.matchedRule.index),
                maxCalls: decision.matchedRule.limits.maxCalls,
                windowMs: decision.matchedRule.limits.windowMs,
              })
              wouldForward = peekResult.allowed
              limitsOk = peekResult.allowed
            }
          }
          break
        case 'spend_limit':
          if (this.spendLimiter && decision.matchedRule?.limits?.maxSpend) {
            const maxSpend = decision.matchedRule.limits.maxSpend
            const rawAmount = resolvePath(maxSpend.field, toolArguments ?? {})
            if (typeof rawAmount !== 'number') {
              // eslint-disable-next-line no-console -- Intentional operational warning
              console.error(
                `[helio] Warning: spend limit field "${maxSpend.field}" did not resolve to a number for tool "${toolName}" (got ${typeof rawAmount}) in dry-run, denying`,
              )
              wouldForward = false
              limitsOk = false
            } else if (!Number.isFinite(rawAmount) || rawAmount < 0) {
              // eslint-disable-next-line no-console -- Intentional operational warning
              console.error(
                `[helio] Warning: spend limit field "${maxSpend.field}" resolved to invalid amount (${String(rawAmount)}) for tool "${toolName}" in dry-run, denying`,
              )
              wouldForward = false
              limitsOk = false
            } else {
              const baseKey =
                maxSpend.key === 'session'
                  ? this.gateSessionLimitKey(request)
                  : this.buildLimitKey(maxSpend.key, toolName)
              if (baseKey === null) {
                wouldForward = false
                limitsOk = false
                sessionUnresolved = true
              } else {
                const peekResult = this.spendLimiter.peek({
                  key: ruleBucketKey(baseKey, decision.matchedRule.index),
                  amount: rawAmount,
                  limit: maxSpend.limit,
                  windowMs: maxSpend.windowMs,
                })
                wouldForward = peekResult.allowed
                limitsOk = peekResult.allowed
              }
            }
          }
          break
        // deny, dry_run, require_approval: wouldForward stays false
      }
    }

    // Budget gate peek (issue #14): a call that would otherwise forward must
    // also clear every matching budget. Dry-run never records.
    let budgets: Array<Record<string, unknown>> | undefined
    if (wouldForward && this.budgetEngine) {
      const sessionGate = gateSession(request.session?.id, this.session.onUnresolved)
      const { charges, failures } = this.budgetEngine.resolveCharges({
        toolName,
        toolArguments,
        sessionId: sessionGate.ok ? sessionGate.session : null,
        senderId: null,
        upstream: this.upstreamName ?? null,
      })
      if (failures.length > 0 || charges.length > 0) {
        const gated = gateBudgetCharges({ charges, failures }, sessionGate)
        if (!gated.ok) {
          warnSessionUnresolvedEngagementOnce(this.session.strategySummary)
          wouldForward = false
          limitsOk = false
          sessionUnresolved = true
        } else {
          const peek =
            charges.length > 0
              ? this.budgetEngine.peekAll(gated.charges)
              : { allowed: true, entries: [] }
          const ok = failures.length === 0 && peek.allowed
          wouldForward &&= ok
          limitsOk &&= ok
          budgets = [
            ...peek.entries.map((entry) => budgetChainBlock(entry)),
            ...failures.map((failure) => ({
              name: failure.budget.name,
              bucket_key: failure.bucketKey,
              allowed: false,
              reason: failure.reason,
              spent: failure.spent,
              limit: failure.budget.limit,
              remaining: failure.remaining,
              currency: failure.budget.currency,
            })),
          ]
        }
      }
    }

    return this.makeDryRunResult(
      request,
      decision,
      wouldForward,
      evidenceSatisfied,
      limitsOk,
      budgets,
      sessionUnresolved,
    )
  }

  /**
   * Construct a non-session limit bucket key. Tool-scope keys route through
   * the shared `toolLimitKey` leaf, which prefixes them with the configured
   * upstream name when one is set (issue #295). Session keys are deliberately
   * NOT built here: they come only from the gate module's `sessionLimitKey`,
   * whose `GatedSession` parameter makes skipping the identity gate a
   * compile error (issue #218) — call sites branch on `key === 'session'`.
   */
  private buildLimitKey(
    keyType: 'tool' | 'agent' | 'sender_id' | undefined,
    toolName: string,
  ): string {
    switch (keyType) {
      case 'agent':
        // agent_id is not yet available on McpRequest — fall back to tool
        if (!this.agentKeyWarned) {
          this.agentKeyWarned = true
          // eslint-disable-next-line no-console -- Intentional operational warning
          console.error(
            '[helio] Warning: limits.key "agent" is not yet supported, falling back to "tool"',
          )
        }
        return toolLimitKey(toolName, this.upstreamName)
      case 'sender_id':
        // sender_id is an adapter (host-enforced) context field — absent on the
        // MCP path, so fall back to tool scope. Config validation rejects this
        // combination when the sideband is disabled (issue #13).
        if (!this.senderKeyWarned) {
          this.senderKeyWarned = true
          // eslint-disable-next-line no-console -- Intentional operational warning
          console.error(
            '[helio] Warning: limits.key "sender_id" has no sender on the MCP path, falling back to "tool"',
          )
        }
        return toolLimitKey(toolName, this.upstreamName)
      case 'tool':
      default:
        return toolLimitKey(toolName, this.upstreamName)
    }
  }

  /**
   * Gate a session-keyed limit at its key-build site (issue #218). Returns
   * the bucket key, or null when identity is unresolved under deny mode —
   * the caller denies (enforce) or reports the marker (dry-run).
   */
  private gateSessionLimitKey(request: McpRequest): string | null {
    const gate = gateSession(request.session?.id, this.session.onUnresolved)
    if (!gate.ok) {
      warnSessionUnresolvedEngagementOnce(this.session.strategySummary)
      return null
    }
    if (gate.anonymous) warnAnonymousPoolingOnce()
    return sessionLimitKey(gate.session)
  }

  private makeSessionUnresolvedResult(
    request: McpRequest,
    decision: PolicyDecision,
    control: 'rate_limit' | 'spend_limit' | 'budget',
  ): ForwardResult {
    const feedback = buildSessionUnresolvedFeedback(decision, control, this.session.strategySummary)
    return makeErrorResult(
      request,
      POLICY_DENIED,
      sessionUnresolvedControlMessage(this.session.strategySummary),
      { ...feedback },
    )
  }

  private writeAuditRecord(
    request: McpRequest,
    auditRecordId: string,
    timestamp: string,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    decision: PolicyDecision,
    result: ForwardResult,
    totalDurationMs: number,
    approvalWaitMs: number,
    flaggedDestructive: boolean,
    forwarded: boolean,
    evidenceResult?: EvidenceCheckResult,
    dependencyResult?: DependencyCheckResult,
    evidenceBlocked?: boolean,
    sessionBlocked?: boolean,
    approvalOutcome?: ApprovalOutcome,
    approvalContext?: ApprovalAuditContext,
    rateLimitResult?: RateLimitResult,
    spendLimitResult?: SpendLimitResult,
    budgetsChain?: Array<Record<string, unknown>>,
    budgetApproval?: BudgetApprovalAudit,
    isDryRun?: boolean,
    forwardingError?: Error,
    drift?: { event: ToolDriftEvent; mode: 'block' | 'require_approval' | 'log' },
  ): void {
    if (!this.auditWriter) return

    // `forwarded` is a fact captured at the single forward site — never a
    // derivation. Dry-run never forwards by construction.
    const actuallyForwarded = forwarded && !isDryRun
    const hadForwardingError = forwardingError !== undefined

    // Extract upstream error from JSON-RPC error response
    let upstreamError: string | null = null
    const upstreamHttpStatus =
      actuallyForwarded && !hadForwardingError ? result.response.status : null
    const upstreamLatencyMs = actuallyForwarded && !hadForwardingError ? result.durationMs : null
    const proxyComputeMs = Math.max(0, totalDurationMs - approvalWaitMs - (upstreamLatencyMs ?? 0))
    if (forwardingError) {
      upstreamError = forwardingError.message
    } else if (actuallyForwarded) {
      const body = result.response.body as Record<string, unknown> | undefined
      const error = body?.['error'] as Record<string, unknown> | undefined
      if (typeof error?.['message'] === 'string') {
        upstreamError = error['message']
      }
    } else if (spendLimitResult?.reason === 'invalid_amount') {
      upstreamError = 'invalid spend amount'
    }

    // Build evidence chain, augmenting with break-glass metadata if applicable
    let evidenceChain = buildEvidenceChain(evidenceResult, dependencyResult, evidenceBlocked)
    // The prominent break-glass flag comes from whichever gate was
    // force-approved; when both were, the rule gate wins the block and the
    // budget resolution stays fully described in `budget_approval` below.
    const breakGlassOutcome =
      approvalOutcome?.status === 'break_glass'
        ? approvalOutcome
        : budgetApproval?.outcome.status === 'break_glass'
          ? budgetApproval.outcome
          : undefined
    if (breakGlassOutcome && 'reason' in breakGlassOutcome) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        break_glass: {
          reason: breakGlassOutcome.reason,
          invoked_by: breakGlassOutcome.resolvedBy,
        },
      }
    }
    if (approvalContext) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        approval: { ...approvalContext },
      }
    }
    // Budget break-glass attribution (issue #14): unlike the rule-approval
    // block (emitted only with content), this is UNCONDITIONAL whenever a
    // composite ticket was raised — the approval_status column can only hold
    // one outcome, and on a two-decision call it keeps its rule-gate meaning,
    // so this block is where the money decision lives.
    if (budgetApproval && budgetApproval.outcome.ticketId) {
      const outcome = budgetApproval.outcome
      evidenceChain = {
        ...(evidenceChain ?? {}),
        budget_approval: {
          ticket_id: outcome.ticketId,
          status: outcome.status,
          ...('resolvedBy' in outcome ? { resolved_by: outcome.resolvedBy } : {}),
          ...(budgetApproval.denialReason ? { denial_reason: budgetApproval.denialReason } : {}),
          ...(budgetApproval.escalatedAt
            ? {
                escalated_at: budgetApproval.escalatedAt,
                escalated_to: budgetApproval.escalatedTo ?? [],
              }
            : {}),
        },
      }
    }
    if (rateLimitResult) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        rate_limit: {
          allowed: rateLimitResult.allowed,
          current: rateLimitResult.current,
          limit: rateLimitResult.limit,
          window_ms: rateLimitResult.windowMs,
          reset_at_ms: rateLimitResult.resetAtMs,
          ...(rateLimitResult.reason ? { reason: rateLimitResult.reason } : {}),
        },
      }
    }
    if (spendLimitResult) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        spend_limit: {
          allowed: spendLimitResult.allowed,
          current_spend: spendLimitResult.currentSpend,
          limit: spendLimitResult.limit,
          window_ms: spendLimitResult.windowMs,
          reset_at_ms: spendLimitResult.resetAtMs,
          ...(spendLimitResult.reason ? { reason: spendLimitResult.reason } : {}),
        },
      }
    }

    if (budgetsChain && budgetsChain.length > 0) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        budgets: budgetsChain,
      }
    }

    if (drift) {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        tool_drift: {
          mode: drift.mode,
          changes: drift.event.changes,
        },
      }
    }

    const blockReason = extractBlockReason(result)

    // Session-unresolved denies (and the grounded-rule no-session deny) name
    // the tried strategies in the record itself — non-forwarded denies carry
    // no upstream_response, so without this the strategy text would exist
    // only in agent-facing feedback (issue #218).
    if (sessionBlocked || blockReason === 'session_unresolved') {
      evidenceChain = {
        ...(evidenceChain ?? {}),
        session: { unresolved: true, tried: this.session.strategySummary },
      }
    }

    const record: AuditRecordInput = {
      timestamp,
      session_id: request.session?.id ?? null,
      session_source: request.session?.source ?? null,
      agent_id: null,
      environment: this.environment ?? null,
      tool_name: toolName,
      tool_input: toolArguments ?? {},
      policy_decision: decision.action,
      block_reason: blockReason,
      matched_rule: decision.matchedRule?.name ?? null,
      matched_rule_index: decision.matchedRule?.index ?? null,
      evidence_chain: evidenceChain,
      // The approval columns describe the rule gate when one ran; on a
      // budget-only ticket (no rule approval) they carry the break-glass
      // outcome so a human-denied overage reads as denied here too.
      approval_status: (approvalOutcome ?? budgetApproval?.outcome)?.status ?? null,
      approved_by: approvedByOf(approvalOutcome ?? budgetApproval?.outcome),
      upstream_response: actuallyForwarded && !hadForwardingError ? result.response.body : null,
      upstream_error: upstreamError,
      upstream_http_status: upstreamHttpStatus,
      upstream_latency_ms: upstreamLatencyMs,
      total_duration_ms: totalDurationMs,
      approval_wait_ms: approvalWaitMs,
      proxy_compute_ms: proxyComputeMs,
      flagged_destructive: flaggedDestructive,
      dry_run: isDryRun ?? false,
      record_kind: 'tool_call',
      origin: 'mcp',
      metadata: null,
      protocol_version: request.protocolVersion ?? null,
      upstream: this.upstreamName ?? null,
    }

    // Security-critical decisions — denies, approval resolutions, and
    // rate/spend blocks — are prioritized onto the writer's near-term async
    // flush queue. Ordinary allows stay buffered to reduce write churn.
    // Crash durability is preserved by the process-level crash-drain hook,
    // which synchronously flushes the writer before exit.
    const isEnforcementDecision =
      !isDryRun && (!forwarded || approvalOutcome !== undefined || budgetApproval !== undefined)
    if (isEnforcementDecision) {
      this.auditWriter.pushImmediate(record, auditRecordId, result.serialized)
    } else {
      this.auditWriter.push(record, auditRecordId, result.serialized)
    }
  }

  private makeDriftBlockResult(request: McpRequest, drift: ToolDriftEvent): ForwardResult {
    const feedback = buildToolDriftFeedback(drift, 'deny')
    return makeErrorResult(
      request,
      POLICY_DENIED,
      lacksBaseline(drift)
        ? `Tool "${drift.toolName}" has no baseline`
        : `Tool definition drift: "${drift.toolName}" changed after baseline`,
      { ...feedback },
    )
  }

  private makeDenyResult(request: McpRequest, decision: PolicyDecision): ForwardResult {
    const feedback = buildPolicyDeniedFeedback(decision)
    const message = decision.matchedRule?.feedback?.message ?? `Policy denied: ${decision.reason}`
    return makeErrorResult(request, POLICY_DENIED, message, { ...feedback })
  }

  private makePolicyMisconfiguredResult(
    request: McpRequest,
    decision: PolicyDecision,
    reason: string,
  ): ForwardResult {
    const denyDecision: PolicyDecision = {
      action: 'deny',
      matchedRule: decision.matchedRule,
      reason,
    }
    const feedback = buildPolicyDeniedFeedback(denyDecision)
    return makeErrorResult(request, POLICY_DENIED, reason, { ...feedback })
  }

  private makeUnsupportedResult(
    request: McpRequest,
    decision: PolicyDecision,
    toolName?: string,
  ): ForwardResult {
    const action = decision.action

    // Destructive auto-escalation has no matched rule
    const message = decision.matchedRule
      ? `Action "${action}" matched by ${decision.matchedRule.name ? `"${decision.matchedRule.name}"` : `rule[${String(decision.matchedRule.index)}]`} is not yet supported`
      : `Destructive tool "${toolName ?? 'unknown'}" requires approval (flag_destructive policy)`

    return makeErrorResult(request, POLICY_DENIED, message, {
      blocked: true,
      ...ruleInfo(decision.matchedRule),
      action,
      reason: decision.reason,
      unsupported: true,
    })
  }

  private makeDryRunResult(
    request: McpRequest,
    decision: PolicyDecision,
    wouldForward: boolean,
    evidenceSatisfied: boolean,
    limitsOk: boolean,
    budgets?: Array<Record<string, unknown>>,
    sessionUnresolved?: boolean,
  ): ForwardResult {
    const payload = {
      dry_run: true,
      would_forward: wouldForward,
      policy_decision: decision.action,
      matched_rule: decision.matchedRule?.name ?? null,
      evidence_satisfied: evidenceSatisfied,
      limits_ok: limitsOk,
      ...(budgets ? { budgets } : {}),
      ...(sessionUnresolved ? { session_unresolved: true } : {}),
    }
    const body = {
      jsonrpc: '2.0' as const,
      id: request.id ?? null,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        // `resultType` is REQUIRED on every 2026-07-28 result; earlier
        // revisions never defined it, so the field rides on the client's
        // validated wire claim — the same tokenizer the #226 door uses for
        // its tier decision, keeping the two verdicts in agreement.
        ...(isModernProtocolClaim(request.protocolVersion) ? { resultType: 'complete' } : {}),
      },
    }
    const response: McpResponse = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body,
    }
    return { response, durationMs: 0 }
  }

  private makeEvidenceBlockResult(
    request: McpRequest,
    decision: PolicyDecision,
    evidenceResult?: EvidenceCheckResult,
    dependencyResult?: DependencyCheckResult,
  ): ForwardResult {
    // Determine the primary block reason
    const reason =
      evidenceResult && !evidenceResult.satisfied
        ? evidenceResult.expired.length > 0
          ? 'evidence_expired'
          : 'evidence_missing'
        : 'dependency_missing'

    const builder =
      reason === 'evidence_expired'
        ? buildEvidenceExpiredFeedback
        : reason === 'evidence_missing'
          ? buildEvidenceMissingFeedback
          : buildDependencyMissingFeedback

    const feedback = builder(decision, evidenceResult, dependencyResult)

    return makeErrorResult(
      request,
      POLICY_DENIED,
      `Evidence grounding failed: ${decision.reason}`,
      { ...feedback },
    )
  }

  private makeSessionRequiredBlockResult(
    request: McpRequest,
    decision: PolicyDecision,
  ): ForwardResult {
    const feedback = buildPolicyDeniedFeedback(decision)
    // decision.reason is the pipeline's strategy-naming grounded-gate message
    // (sessionRequiredForGroundingMessage) — one deny string, both copies
    // collapsed (issue #218).
    return makeErrorResult(request, POLICY_DENIED, decision.reason, {
      ...feedback,
      retry_allowed: true,
    })
  }

  private makeClientDisconnectedBlockResult(
    request: McpRequest,
    decision: PolicyDecision,
  ): ForwardResult {
    const feedback = buildClientDisconnectedFeedback(decision)
    return makeErrorResult(request, POLICY_DENIED, 'Client disconnected before completion', {
      ...feedback,
    })
  }
}

function collectAllowedEvidenceKeys(policy: CompiledPolicy): string[] {
  const keys = new Set<string>()
  for (const rule of policy.rules) {
    for (const key of rule.evidence?.requires ?? []) {
      keys.add(key)
    }
  }
  return [...keys]
}

/** Build a ForwardResult containing a JSON-RPC error response. */
function makeErrorResult(
  request: McpRequest,
  code: number,
  message: string,
  data: Record<string, unknown>,
): ForwardResult {
  const body = {
    jsonrpc: '2.0' as const,
    id: request.id ?? null,
    error: { code, message, data },
  }
  const response: McpResponse = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body,
  }
  return { response, durationMs: 0 }
}

/** The resolver identity of an outcome, when it carries one. */
function approvedByOf(outcome: ApprovalOutcome | undefined): string | null {
  return outcome && 'resolvedBy' in outcome ? outcome.resolvedBy : null
}

/** Whether the tool was never baselined, rather than changed since. */
function lacksBaseline(drift: ToolDriftEvent): boolean {
  return drift.changes.some((change) => change.aspect === 'no_baseline')
}

/** A drift mode that can reach an approval ticket: `block` denies first. */
function isTicketDriftMode(mode: DriftMode): mode is ToolDriftContext['mode'] {
  return mode !== 'block'
}

/**
 * The drift context a submit site attaches to its ticket (issue #60): the
 * event the DECISION saw, never a fresh cache read, so the budget ticket
 * that follows a held rule ticket carries the same changes even when a
 * tools/list landed in between. Empty when the tool is not drifted.
 */
function ticketDriftContext(
  driftEvent: ToolDriftEvent | undefined,
  driftMode: DriftMode,
): { readonly tool_drift?: ToolDriftContext } {
  if (!driftEvent || !isTicketDriftMode(driftMode)) return {}
  return { tool_drift: { changes: driftEvent.changes, mode: driftMode } }
}

/** Check if a ForwardResult contains a JSON-RPC error response. */
function hasJsonRpcError(result: ForwardResult): boolean {
  const body = result.response.body as Record<string, unknown> | undefined
  return body?.['error'] !== undefined
}

function extractBlockReason(result: ForwardResult): string | null {
  const body = result.response.body as Record<string, unknown> | undefined
  const error = body?.['error']
  if (!error || typeof error !== 'object') return null
  const data = (error as Record<string, unknown>)['data'] as Record<string, unknown> | undefined
  if (!data || data['blocked'] !== true) return null
  return typeof data['reason'] === 'string' ? data['reason'] : null
}

/** Build the evidence_chain field for audit records. */
function buildEvidenceChain(
  evidenceResult?: EvidenceCheckResult,
  dependencyResult?: DependencyCheckResult,
  blocked?: boolean,
): Record<string, unknown> | null {
  if (!evidenceResult && !dependencyResult) return null

  const chain: Record<string, unknown> = { blocked: blocked ?? false }

  if (evidenceResult) {
    chain['evidence'] = {
      required: [...evidenceResult.found, ...evidenceResult.missing, ...evidenceResult.expired],
      found: evidenceResult.found,
      missing: evidenceResult.missing,
      expired: evidenceResult.expired,
    }
  }

  if (dependencyResult) {
    chain['dependencies'] = {
      satisfied: dependencyResult.satisfied,
      missing: dependencyResult.missing,
    }
  }

  return chain
}
