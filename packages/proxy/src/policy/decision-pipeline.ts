// ---------------------------------------------------------------------------
// Decision pipeline — the side-effect-free policy decision half shared by the
// MCP forwarder and the sideband governance API (issue #12, D2).
//
// `decide()` is the portion of the old GovernedForwarder.handleToolsCall that
// turns a tool call into a PolicyDecision: rule evaluation, drift gating,
// flag_destructive escalation, and evidence/dependency grounding. It computes
// what should happen but **never touches limiter state** — each caller applies
// the limiter step itself (the MCP path consumes via check() at execution
// time; the sideband peeks at /evaluate and records at /audit). Keeping this
// here means both paths share one engine instead of forking security-critical
// orchestration.
// ---------------------------------------------------------------------------

import type { CompiledPolicy, PolicyAction, ToolAnnotationHints } from './types.js'
import { evaluatePolicy } from './engine.js'
import type { PolicyDecision } from './engine.js'
import { matchStopWarning } from './match-deadline.js'
import type { ToolDriftEvent } from './annotation-cache.js'
import { isWellFormedSessionId, sessionRequiredForGroundingMessage } from './session-gate.js'
import type { EvidenceStore } from '../evidence/store.js'
import { checkEvidence, checkDependencies } from '../evidence/grounding.js'
import type { EvidenceCheckResult, DependencyCheckResult } from '../evidence/grounding.js'

/** Drift response mode resolved from `policies.on_tool_drift` (default block). */
export type DriftMode = 'block' | 'require_approval' | 'log'

/**
 * Everything `decide()` needs about one tool call. Annotation lookups are
 * passed in resolved (the MCP path reads them from its single cache; the
 * sideband from a per-origin cache) so the pipeline does not depend on any
 * particular cache instance.
 */
export interface DecideInput {
  readonly toolName: string
  readonly toolArguments: Record<string, unknown> | undefined
  readonly sessionId: string | undefined
  /**
   * The configured identity strategies, pre-summarized (issue #218) — the
   * grounded-rule deny names what was tried. Absent falls back to a generic
   * phrase; both doors thread their compiled summary in.
   */
  readonly sessionStrategySummary?: string
  readonly policy: CompiledPolicy
  readonly environment: string | undefined
  readonly evidenceStore: EvidenceStore | undefined
  /** Baseline annotations — the definition the operator reviewed. */
  readonly baselineAnnotations: ToolAnnotationHints | undefined
  /** Latest-claim annotations — used for stricter-of-both in drift log mode. */
  readonly currentAnnotations: ToolAnnotationHints | undefined
  /** Active drift event for this tool, if its definition moved off baseline. */
  readonly driftEvent: ToolDriftEvent | undefined
  /**
   * Adapter-supplied context for `match.metadata.*` (issue #13). Present only on
   * the sideband path; undefined on the MCP path (metadata rules inert there).
   */
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  /**
   * The request's `agent_id`, merged into the metadata view as the virtual
   * `agent_id` match key — it shadows any literal `metadata.agent_id`.
   */
  readonly agentId?: string | undefined
  /**
   * The governed door's configured upstream name (issue #295). A string only
   * on the MCP path when a name is configured; undefined on the sideband and
   * in singular mode (upstream-scoped rules inert there).
   */
  readonly upstream?: string | undefined
  /**
   * Where the operational lines `decide()` can print go: the
   * `flag_destructive: log` notice and the match stop warning. Absent,
   * they print to `console.error` as both doors expect; a policy simulation
   * passes a collector so a replay emits no operational output.
   */
  readonly warn?: (message: string) => void
}

/** The decision plus all the metadata the execution/audit steps consume. */
export interface PipelineDecision {
  /** Final decision after drift gate, flag_destructive, and evidence checks. */
  readonly decision: PolicyDecision
  /** The action before evidence checks may have overridden it to `deny`. */
  readonly originalAction: PolicyAction
  readonly driftEvent: ToolDriftEvent | undefined
  readonly driftMode: DriftMode
  readonly driftBlocked: boolean
  readonly flaggedDestructive: boolean
  readonly evidenceResult: EvidenceCheckResult | undefined
  readonly dependencyResult: DependencyCheckResult | undefined
  readonly evidenceBlocked: boolean
  readonly sessionBlocked: boolean
  readonly isDryRun: boolean
}

/**
 * Run the policy decision pipeline for one tool call.
 *
 * Pure with respect to limiter and audit state. The only side effects are
 * operational lines: one when `flag_destructive: log` matches an unguarded
 * destructive tool, preserved verbatim from the original forwarder so MCP
 * behavior is bit-identical, and one when matching gives no answer. They
 * go through `input.warn` when a caller supplies one and to `console.error`
 * otherwise.
 */
export function decide(input: DecideInput): PipelineDecision {
  const { toolName, toolArguments, policy, environment, evidenceStore } = input
  // Trim-empty ids are not identity (issue #218): the MCP resolver never
  // stamps one, but the sideband passes adapter-supplied ids through raw —
  // without this a whitespace-only session_id would act as a shared
  // anonymous evidence session for every caller that sends one.
  const sessionId = isWellFormedSessionId(input.sessionId) ? input.sessionId : undefined

  const annotations = input.baselineAnnotations
  const driftEvent = input.driftEvent
  const driftMode: DriftMode = policy.onToolDrift ?? 'block'

  // Merge the virtual `agent_id` key (from the request column) into the
  // adapter-supplied metadata for `match.metadata.*`. The virtual key shadows any
  // literal `metadata.agent_id`; absent on the MCP path → undefined.
  const metadata = buildMetadataView(input.metadata, input.agentId)

  let decision = evaluatePolicy(policy, {
    toolName,
    annotations,
    toolArguments,
    environment,
    metadata,
    upstream: input.upstream,
  })

  // In log mode a drifted tool is evaluated against BOTH the baseline
  // annotations (what the operator reviewed) and the current upstream claim —
  // the stricter decision wins, so a definition flip cannot weaken enforcement
  // in either direction.
  if (driftEvent && driftMode === 'log' && !decision.stopped) {
    const currentDecision = evaluatePolicy(policy, {
      toolName,
      annotations: input.currentAnnotations,
      toolArguments,
      environment,
      metadata,
      upstream: input.upstream,
    })
    decision = stricterDecision(decision, currentDecision)
  }

  // A call that could not be evaluated is refused. The steps below may replace
  // a deny that has no matched rule with an approval, so they leave this one.
  const stopped = decision.stopped
  if (stopped) {
    const { rule } = stopped
    const label = rule?.name ? `"${rule.name}"` : `[${String(rule?.index ?? 0)}]`
    const warn = input.warn ?? defaultWarn
    warn(matchStopWarning(`policy rule ${label}`, stopped))
  }

  // Irreversible action detection: when no explicit rule matched, check if the
  // tool is destructive and apply flag_destructive behavior.
  const baselineDestructive = annotations?.destructiveHint ?? true // MCP default
  const currentDestructive =
    driftEvent && driftMode === 'log' ? (input.currentAnnotations?.destructiveHint ?? true) : false
  const isDestructive = baselineDestructive || currentDestructive
  let flaggedDestructive = false

  if (isDestructive && !decision.matchedRule && !stopped && policy.flagDestructive) {
    flaggedDestructive = true

    if (policy.flagDestructive === 'log') {
      const warn = input.warn ?? defaultWarn
      warn(`[helio] Destructive tool detected: ${toolName} (no matching rule)`)
    } else {
      // require_approval — override the decision to escalate
      decision = {
        action: 'require_approval',
        matchedRule: undefined,
        reason: `Destructive tool "${toolName}" auto-escalated by flag_destructive policy`,
      }
    }
  }

  // Tool definition drift gate: a drifted tool no longer matches the definition
  // the operator reviewed, so on_tool_drift overrides whatever rule evaluation
  // produced ("log" leaves the decision untouched).
  let driftBlocked = false
  if (driftEvent && (driftMode === 'block' || (driftMode === 'require_approval' && !stopped))) {
    driftBlocked = driftMode === 'block'
    decision = {
      action: driftMode === 'block' ? 'deny' : 'require_approval',
      matchedRule: undefined,
      reason: driftEvent.changes.some((change) => change.aspect === 'no_baseline')
        ? `Tool "${toolName}" has no baseline: the upstream lists more than Helio keeps`
        : `Tool "${toolName}" definition drifted from baseline (${driftEvent.changes
            .map((change) => change.aspect)
            .join(', ')})`,
    }
  }

  // Capture original action before evidence checks may override to 'deny'
  const originalAction = decision.action

  // Evidence grounding + dependency chain checks. Gate all non-deny actions
  // (allow, require_approval, dry_run, etc.)
  let evidenceResult: EvidenceCheckResult | undefined
  let dependencyResult: DependencyCheckResult | undefined
  let evidenceBlocked = false
  let sessionBlocked = false

  const requiresGroundedSession =
    decision.action !== 'deny' &&
    !!decision.matchedRule &&
    ((decision.matchedRule.evidence?.requires.length ?? 0) > 0 ||
      (decision.matchedRule.requires?.length ?? 0) > 0)

  if (requiresGroundedSession && !sessionId) {
    sessionBlocked = true
    evidenceBlocked = true
    decision = {
      action: 'deny',
      matchedRule: decision.matchedRule,
      reason: sessionRequiredForGroundingMessage(
        input.sessionStrategySummary ?? 'the configured session.identity chain',
      ),
    }
  }

  if (decision.action !== 'deny' && evidenceStore && sessionId && decision.matchedRule) {
    const rule = decision.matchedRule

    // Check evidence.requires
    if (rule.evidence?.requires.length) {
      evidenceResult = checkEvidence(evidenceStore, sessionId, rule.evidence.requires)
      if (!evidenceResult.satisfied) {
        evidenceBlocked = true
        const problemKeys = [...evidenceResult.missing, ...evidenceResult.expired]
        decision = {
          action: 'deny',
          matchedRule: rule,
          reason: `Required evidence not satisfied: ${problemKeys.join(', ')}`,
        }
      }
    }

    // Check requires (dependency chains) — only if evidence check passed
    if (!evidenceBlocked && rule.requires?.length) {
      dependencyResult = checkDependencies(evidenceStore, sessionId, rule.requires, {
        requireSuccess: rule.requiresSuccess ?? true,
      })
      if (!dependencyResult.satisfied) {
        evidenceBlocked = true
        decision = {
          action: 'deny',
          matchedRule: rule,
          reason: `Required tool calls not completed: ${dependencyResult.missing.join(', ')}`,
        }
      }
    }
  }

  // Dry-run detection: per-rule (action: dry_run) or global (policies.dry_run)
  const isPerRuleDryRun = originalAction === 'dry_run'
  const isGlobalDryRun = policy.dryRun === true
  const isDryRun = (isPerRuleDryRun || isGlobalDryRun) && !sessionBlocked

  return {
    decision,
    originalAction,
    driftEvent,
    driftMode,
    driftBlocked,
    flaggedDestructive,
    evidenceResult,
    dependencyResult,
    evidenceBlocked,
    sessionBlocked,
    isDryRun,
  }
}

/**
 * Strictness ranking for policy actions — higher wins in stricter-of-both
 * (log-mode drift evaluation). The ranking encodes whether an action can reach
 * upstream and how strongly the operator constrained it:
 * - deny and require_approval dominate everything (require_approval may
 *   forward, but only through an explicit human gate);
 * - dry_run outranks the limit actions and allow because it never forwards;
 * - between the two limit actions, cross-conflicts (baseline matches one,
 *   current matches the other) deterministically pick spend_limit. Log mode is
 *   advisory by operator choice; operators needing hard guarantees use the
 *   default "block".
 */
const ACTION_SEVERITY: Record<PolicyAction, number> = {
  deny: 5,
  require_approval: 4,
  dry_run: 3,
  spend_limit: 2,
  rate_limit: 1,
  allow: 0,
}

/** The doors' outlet for the operational lines. */
function defaultWarn(message: string): void {
  // eslint-disable-next-line no-console -- Intentional operational warning
  console.error(message)
}

/**
 * Pick the stricter of two policy decisions. Ties keep the first, except that
 * a deny from a stopped evaluation always wins: another deny may still be
 * loosened by a later step, and that one may not.
 */
export function stricterDecision(a: PolicyDecision, b: PolicyDecision): PolicyDecision {
  if (a.stopped) return a
  if (b.stopped) return b
  return ACTION_SEVERITY[b.action] > ACTION_SEVERITY[a.action] ? b : a
}

/**
 * Build the metadata match view for `match.metadata.*` (issue #13).
 *
 * Merges the request's `agent_id` in as a virtual `agent_id` key that shadows any
 * literal `metadata.agent_id` (the adapter-supplied object is rejected for that key
 * at the service boundary, but the shadow keeps match semantics deterministic even
 * if it slips through an embedder). Returns undefined when neither source is present
 * so a `match.metadata` rule stays inert (MCP path). Exported so a replay that
 * re-tests one rule against a call builds the view `decide()` built.
 */
export function buildMetadataView(
  metadata: Readonly<Record<string, unknown>> | undefined,
  agentId: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (agentId === undefined) return metadata
  return { ...(metadata ?? {}), agent_id: agentId }
}
