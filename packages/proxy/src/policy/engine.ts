import type { CompiledPolicy, CompiledPolicyRule, MatchContext, PolicyAction } from './types.js'
import { matchRule } from './matchers.js'
import { MATCH_STOP_REASON, withMatchDeadline } from './match-deadline.js'
import type { MatchStop } from './match-deadline.js'

// ---------------------------------------------------------------------------
// Policy decision — the result of evaluating a request against the policy.
// ---------------------------------------------------------------------------

/** The result of evaluating a tools/call request against the compiled policy. */
export interface PolicyDecision {
  /** The action dictated by the matched rule (or the default policy). */
  readonly action: PolicyAction
  /** The rule that matched, if any. Undefined when the default policy was applied. */
  readonly matchedRule?: CompiledPolicyRule
  /** Human-readable explanation of the decision. */
  readonly reason: string
  /**
   * Present only on the deny that refuses a call whose matching gave no
   * answer; no later step may loosen that deny. `rule` is the one being
   * matched, undefined when none was.
   */
  readonly stopped?: MatchStop & { readonly rule: CompiledPolicyRule | undefined }
}

/** The audit record's `evidence_chain.match_stopped` block, on both doors. */
export function matchStoppedBlock(
  stopped: MatchStop & {
    readonly rule: { readonly name?: string; readonly index: number } | undefined
  },
): Record<string, unknown> {
  return {
    cause: stopped.cause,
    ...(stopped.error !== undefined && { error: stopped.error }),
    rule: stopped.rule?.name ?? null,
    rule_index: stopped.rule?.index ?? null,
  }
}

// ---------------------------------------------------------------------------
// Policy evaluation — first-match-wins against compiled rules.
// ---------------------------------------------------------------------------

/**
 * Evaluate a tools/call request against the compiled policy.
 *
 * Iterates the policy rules in definition order and returns the decision from
 * the first matching rule (first-match-wins). If no rule matches, the policy's
 * default action is applied.
 *
 * This function is synchronous and has no side effects. It is the hot path and
 * must complete in well under 1ms for any reasonable rule count. Its result
 * depends only on its inputs, except that a call whose matching gives no answer
 * is denied (`stopped`).
 */
export function evaluatePolicy(policy: CompiledPolicy, ctx: MatchContext): PolicyDecision {
  // Nothing to match, so nothing that needs a limit.
  if (policy.rules.length === 0) return firstMatch(policy, ctx)
  let current: CompiledPolicyRule | undefined
  return withMatchDeadline(
    () =>
      firstMatch(policy, ctx, (rule) => {
        current = rule
      }),
    (stop): PolicyDecision => ({
      action: 'deny',
      matchedRule: undefined,
      reason: MATCH_STOP_REASON[stop.cause],
      stopped: { ...stop, rule: current },
    }),
  )
}

function firstMatch(
  policy: CompiledPolicy,
  ctx: MatchContext,
  onRule?: (rule: CompiledPolicyRule) => void,
): PolicyDecision {
  for (const rule of policy.rules) {
    onRule?.(rule)
    if (matchRule(rule, ctx)) {
      const ruleName = rule.name ? `"${rule.name}"` : `rule[${String(rule.index)}]`
      return {
        action: rule.action,
        matchedRule: rule,
        reason: `Matched ${ruleName} → ${rule.action}`,
      }
    }
  }

  return {
    action: policy.defaultAction,
    matchedRule: undefined,
    reason: `No matching rule; applied default policy: ${policy.defaultAction}`,
  }
}
