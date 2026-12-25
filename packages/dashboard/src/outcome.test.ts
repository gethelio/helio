import { describe, it, expect } from 'vitest'
import {
  deriveDisplayOutcome,
  deriveOutcomeContext,
  outcomeFilterToAuditParams,
  formatDisplayOutcome,
} from './outcome'
import { DECISION_FILTERS } from './constants'

describe('outcome helpers', () => {
  it('derives allow for non-blocked rate/spend/approval actions', () => {
    expect(
      deriveDisplayOutcome({ policy_decision: 'rate_limit', block_reason: null, dry_run: false }),
    ).toBe('allow')
    expect(
      deriveDisplayOutcome({ policy_decision: 'spend_limit', block_reason: null, dry_run: false }),
    ).toBe('allow')
    expect(
      deriveDisplayOutcome({
        policy_decision: 'require_approval',
        approval_status: 'approved',
        block_reason: null,
        dry_run: false,
      }),
    ).toBe('allow')
  })

  it('derives explicit blocked outcomes from block_reason', () => {
    expect(deriveDisplayOutcome({ block_reason: 'rate_limited' })).toBe('rate_limited')
    expect(deriveDisplayOutcome({ block_reason: 'spend_limited' })).toBe('spend_limited')
    expect(deriveDisplayOutcome({ block_reason: 'approval_denied' })).toBe('approval_denied')
    expect(deriveDisplayOutcome({ block_reason: 'approval_timeout' })).toBe('approval_timeout')
    expect(deriveDisplayOutcome({ block_reason: 'client_disconnected' })).toBe(
      'client_disconnected',
    )
    expect(deriveDisplayOutcome({ block_reason: 'shutdown_cancelled' })).toBe('shutdown_cancelled')
  })

  it('renders a kill_switch block_reason as deny on every decision, and the resume record as allow (#402)', () => {
    // A refused call rides policy_decision 'deny'; the operator kill record
    // rides the constant 'kill_switch'. Neither may render Allow.
    expect(deriveDisplayOutcome({ block_reason: 'kill_switch', policy_decision: 'deny' })).toBe(
      'deny',
    )
    expect(deriveDisplayOutcome({ block_reason: 'kill_switch', policy_decision: 'allow' })).toBe(
      'deny',
    )
    expect(
      deriveDisplayOutcome({ block_reason: 'kill_switch', policy_decision: 'kill_switch' }),
    ).toBe('deny')
    // The resume record (block_reason null) reads Allow beside its chip.
    expect(deriveDisplayOutcome({ block_reason: null, policy_decision: 'kill_switch' })).toBe(
      'allow',
    )
  })

  it('renders an install_denied block_reason as deny independent of policy_decision', () => {
    // Belt-and-braces: even if policy_decision is not 'deny', a blocked install
    // must never render as "allow".
    expect(deriveDisplayOutcome({ block_reason: 'install_denied' })).toBe('deny')
  })

  it('renders a nameless-call rejection as its own outcome, distinct from allow and deny', () => {
    expect(
      deriveDisplayOutcome({ policy_decision: 'rejected', block_reason: 'missing_tool_name' }),
    ).toBe('rejected')
  })

  it('renders an over-long tool name as rejected', () => {
    expect(
      deriveDisplayOutcome({ policy_decision: 'rejected', block_reason: 'tool_name_too_long' }),
    ).toBe('rejected')
  })

  it('renders a header-mismatch rejection as rejected, never falling through to allow', () => {
    // Regression: an unpinned block_reason with policy_decision 'rejected'
    // hits the fallthrough and renders as Allow — the exact hazard #226 pins.
    expect(
      deriveDisplayOutcome({ policy_decision: 'rejected', block_reason: 'header_mismatch' }),
    ).toBe('rejected')
  })

  it('derives dry_run with highest priority', () => {
    expect(
      deriveDisplayOutcome({
        policy_decision: 'deny',
        block_reason: 'policy_denied',
        dry_run: true,
      }),
    ).toBe('dry_run')
  })

  it('formats display labels', () => {
    expect(formatDisplayOutcome('approval_timeout')).toBe('Approval Timeout')
    expect(formatDisplayOutcome('client_disconnected')).toBe('Client Disconnected')
    expect(formatDisplayOutcome('shutdown_cancelled')).toBe('Shutdown Cancelled')
    expect(formatDisplayOutcome('rate_limited')).toBe('Rate Limited')
    expect(formatDisplayOutcome('rejected')).toBe('Rejected')
  })

  it('derives context chips for allow-path governance actions', () => {
    expect(deriveOutcomeContext({ policy_decision: 'rate_limit' })).toBe('Rate Limit Rule')
    expect(deriveOutcomeContext({ policy_decision: 'spend_limit' })).toBe('Spend Limit Rule')
    expect(
      deriveOutcomeContext({ policy_decision: 'require_approval', approval_status: 'approved' }),
    ).toBe('Via Approval')
  })

  it('pins a Baseline Accepted chip on an acceptance record, which otherwise reads Allow (#60)', () => {
    const accepted = { policy_decision: 'baseline_accepted', block_reason: null }
    expect(deriveDisplayOutcome(accepted)).toBe('allow')
    expect(deriveOutcomeContext(accepted)).toBe('Baseline Accepted')
    expect(deriveOutcomeContext({ policy_decision: 'tool_drift', block_reason: null })).toBeNull()
  })

  it('maps outcome filters to audit API params', () => {
    expect(outcomeFilterToAuditParams('allow')).toEqual({ blocked: false, dry_run: false })
    expect(outcomeFilterToAuditParams('deny')).toEqual({ decision: 'deny' })
    expect(outcomeFilterToAuditParams('approval_denied')).toEqual({ reason: 'approval_denied' })
    expect(outcomeFilterToAuditParams('client_disconnected')).toEqual({
      reason: 'client_disconnected',
    })
    expect(outcomeFilterToAuditParams('shutdown_cancelled')).toEqual({
      reason: 'shutdown_cancelled',
    })
    expect(outcomeFilterToAuditParams('dry_run')).toEqual({ dry_run: true })
    expect(outcomeFilterToAuditParams('rejected')).toEqual({ decision: 'rejected' })
  })
})

// ---------------------------------------------------------------------------
// budget_exceeded (issue #14)
// ---------------------------------------------------------------------------

describe('budget_exceeded outcome', () => {
  it('renders a budget denial as Budget Exceeded, never Allow', () => {
    // A budget denial rides policy_decision "allow" (the rule allowed; the
    // budget gate blocked) — the block_reason must win over the fallthrough.
    const outcome = deriveDisplayOutcome({
      policy_decision: 'allow',
      block_reason: 'budget_exceeded',
    })
    expect(outcome).toBe('budget_exceeded')
    expect(formatDisplayOutcome(outcome)).toBe('Budget Exceeded')
  })

  it('maps the budget_exceeded filter to the block-reason query param', () => {
    expect(outcomeFilterToAuditParams('budget_exceeded')).toEqual({
      reason: 'budget_exceeded',
    })
  })

  it('offers Budget Exceeded in the decision filter list', () => {
    expect(DECISION_FILTERS.some((f) => f.value === 'budget_exceeded')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// rejected decision fallback (issue #276)
// ---------------------------------------------------------------------------

describe('rejected decision fallback', () => {
  it('renders a rejected record with an unrecognized block_reason as Rejected, never Allow', () => {
    // The hazard class #276 closes: every future rejection reason was born
    // rendering as Allow until someone remembered to pin it. The decision-first
    // fallback makes the invariant structural, whatever the reason value.
    const outcome = deriveDisplayOutcome({
      policy_decision: 'rejected',
      block_reason: 'some_future_rejection_class',
    })
    expect(outcome).toBe('rejected')
    expect(formatDisplayOutcome(outcome)).toBe('Rejected')
  })
})

// ---------------------------------------------------------------------------
// session_unresolved (issue #218)
// ---------------------------------------------------------------------------

describe('session_unresolved outcome', () => {
  it('renders a session-unresolved denial as Session Unresolved, never Allow', () => {
    // These denies ride policy_decision "rate_limit" | "spend_limit" |
    // "allow" — the same render-as-Allow hazard as budget_exceeded: the
    // block_reason pin must win over the policy_decision fallthrough.
    for (const decision of ['allow', 'rate_limit', 'spend_limit']) {
      const outcome = deriveDisplayOutcome({
        policy_decision: decision,
        block_reason: 'session_unresolved',
      })
      expect(outcome).toBe('session_unresolved')
    }
    expect(formatDisplayOutcome('session_unresolved')).toBe('Session Unresolved')
  })

  it('maps the session_unresolved filter to the block-reason query param', () => {
    expect(outcomeFilterToAuditParams('session_unresolved')).toEqual({
      reason: 'session_unresolved',
    })
  })

  it('offers Session Unresolved in the decision filter list', () => {
    expect(DECISION_FILTERS.some((f) => f.value === 'session_unresolved')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// policy_reload outcome (issue #341)
// ---------------------------------------------------------------------------

describe('policy_simulation outcome (issue #490)', () => {
  it('renders a simulation record as Allow beside its chip, the applied-reload precedent', () => {
    // A simulation refuses nothing, so block_reason is null and the badge
    // reads Allow, as an applied reload's does. The row title and the
    // label-aware tool filters for every non-tool_call kind are #442's.
    expect(deriveDisplayOutcome({ policy_decision: 'policy_simulation', block_reason: null })).toBe(
      'allow',
    )
  })
})

describe('policy_generation outcome (issue #522)', () => {
  it('renders a generation record as Allow beside its chip, the simulation precedent', () => {
    // A generation refuses nothing, so block_reason is null and the badge
    // reads Allow. The row title and the label-aware tool filters are #442's.
    expect(deriveDisplayOutcome({ policy_decision: 'policy_generation', block_reason: null })).toBe(
      'allow',
    )
  })
})

describe('policy_reload outcome (issue #341)', () => {
  it('renders a refused reload as Rejected, never Allow, and an applied one as Allow beside the Reload chip', () => {
    const refused = deriveDisplayOutcome({
      policy_decision: 'policy_reload',
      block_reason: 'rejected_pinned',
    })
    expect(refused).toBe('rejected')
    expect(formatDisplayOutcome(refused)).toBe('Rejected')
    expect(deriveDisplayOutcome({ policy_decision: 'policy_reload', block_reason: null })).toBe(
      'allow',
    )
  })
})
