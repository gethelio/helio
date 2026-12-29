# Audit Trail

Every `tools/call` request that passes through Helio is recorded in an audit trail — including the tool name, arguments, policy decision, approval outcome, upstream response, and timing. A `tools/call` that carries no usable tool name (missing, non-string, or empty `params.name`) is rejected at the proxy with a JSON-RPC invalid-params error and recorded as a `rejected` decision under the `<nameless>` sentinel, rather than forwarded — see [Nameless Call Rejections](#nameless-call-rejections). Audit records are written asynchronously so they never slow down the request path.

## What's Recorded

Each audit record contains the following fields:

| Field                  | Type           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | string         | Unique record identifier (UUID v4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `timestamp`            | string         | ISO 8601 timestamp of when the proxy received the tool call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `session_id`           | string \| null | The resolved [session identity](./configuration.md#session), or the adapter-supplied session identifier on sideband records.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `session_source`       | string \| null | Which identity strategy produced `session_id` (issue #218): `header`, `meta`, `legacy_header`, or `transport` on the MCP door; `sideband` for adapter-supplied ids. Null when no session resolved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `agent_id`             | string \| null | Agent identifier, if available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `environment`          | string \| null | Runtime environment label configured at proxy startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tool_name`            | string         | The name of the tool that was called.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tool_input`           | object         | The arguments passed to the tool call: whole up to 64 KiB, and without their large fields past that (see [Large arguments](#large-arguments)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `policy_decision`      | string         | The policy engine's decision: `allow`, `deny`, `require_approval`, `rate_limit`, `spend_limit`, or `dry_run`. A nameless `tools/call` is recorded as `rejected` (see [Nameless Call Rejections](#nameless-call-rejections)). Drift records store `tool_drift`, `tool_drift_reverted` or `baseline_accepted` here instead (see [Tool Definition Drift Records](#tool-definition-drift-records)). Policy reload records store `policy_reload` (see [Policy Reload Records](#policy-reload-records)); simulation records store `policy_simulation` (see [Policy Simulation Records](#policy-simulation-records)); generation records store `policy_generation` (see [Policy Generation Records](#policy-generation-records)). |
| `block_reason`         | string \| null | Structured deny/block reason — see [Block Reasons](#block-reasons) for the full vocabulary. Null when not blocked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `matched_rule`         | string \| null | Name of the policy rule that matched, or null if the default action applied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `matched_rule_index`   | number \| null | Rule index in config order that matched, or null when no rule matched.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `evidence_chain`       | object \| null | Evidence and dependency state from the evidence grounding system, plus decision-context sub-objects when present (`approval`, `budget_approval`, `break_glass`, `rate_limit`, `spend_limit`, `rate`, `spend`, `budgets`, `tool_drift`, `match_stopped`, `baseline_accepted`, `sideband`, `policy_reload`, `policy_simulation`, `tool_input_truncated`, `upstream_response_truncated`; `rate`/`spend` appear on sideband records finalized at `/evaluate`, which carry the response's `limits` block verbatim).                                                                                                                                                                                                             |
| `approval_status`      | string \| null | Approval outcome: `approved`, `denied`, `timeout`, `break_glass`, `client_disconnected`, or `shutdown_cancelled`; tickets resolved through the sideband can also record `cancelled`. Null if no approval was required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `approved_by`          | string \| null | Identity of the human who resolved approval (`approved`, `denied`, or `break_glass`), when applicable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `upstream_response`    | any \| null    | The stored tool outcome: on a row the MCP door wrote, the upstream MCP server's JSON-RPC response; on a sideband row, the bare `result` the adapter reported at `/audit`. Null for a call the MCP door denied (no upstream request was made); the sideband causes are under [Response Recording](#response-recording).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `upstream_error`       | string \| null | Error message from the upstream server, if the call failed. Under `failure_class: 'upstream_forward_error'` this can also carry a Helio-side refusal (a message starting `helio refused to forward:`) — a request the proxy declined to send because a modern upstream was guaranteed to reject it. A message starting `upstream response discarded:` means the tool answered and Helio discarded the answer, for its size or its nesting (see [Discarded answers](#discarded-answers)).                                                                                                                                                                                                                                   |
| `upstream_http_status` | number \| null | Upstream HTTP status code when an upstream response was received. Null on denied or connection-level forwarding failures.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `upstream_latency_ms`  | number \| null | Time in milliseconds the upstream request took. Null for denied calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `total_duration_ms`    | number         | End-to-end duration from request receipt to final response.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `approval_wait_ms`     | number         | Time spent waiting in the approval queue/timer. Zero when no approval hold occurred.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `proxy_compute_ms`     | number         | Proxy compute time excluding approval wait and upstream processing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `flagged_destructive`  | boolean        | Whether the tool was flagged as potentially destructive (`destructiveHint: true`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dry_run`              | boolean        | Whether this record was produced in dry-run mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `record_kind`          | string         | Record category: `tool_call` (default), `drift_event`, `install_scan`, `evaluation_expired` (see [Expired Sideband Evaluations](#expired-sideband-evaluations)), `policy_reload` (see [Policy Reload Records](#policy-reload-records)), `kill_switch` (see [Kill Switch Records](#kill-switch-records)), `policy_simulation` (see [Policy Simulation Records](#policy-simulation-records)), or `policy_generation` (see [Policy Generation Records](#policy-generation-records)).                                                                                                                                                                                                                                          |
| `origin`               | string         | Enforcement origin: `mcp` for the proxy path, or an adapter origin string (e.g. `openclaw`) for [sideband-governed](./adapter-api.md) calls, or `config` on policy reload records.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `metadata`             | object \| null | Adapter-supplied context (reserved keys `channel_id`, `sender_id`, `sender_name`, `conversation_id`). Null for MCP-origin records.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `protocol_version`     | string \| null | The client's verbatim `MCP-Protocol-Version` wire claim on the inbound request (issue #219). This is the CLIENT'S claim, not the upstream era — recorded uncapped, exactly as sent, untouched by the agreement door's tier normalization. As of issue #226 a FORWARDED request claiming `2026-07-28` has passed [header/body agreement](#header-mismatch-rejections); tier-2 claims (legacy, unknown, malformed) and notification claims remain unvalidated as recorded. Null when the request carried no header and on records with no MCP wire (drift events, all sideband records).                                                                                                                                     |
| `upstream`             | string \| null | Name of the upstream MCP server the record is attributed to (issue #292). Null in singular mode (no named upstreams configured), on sideband records (no MCP door), and on rows written before the column existed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `config_sha256`        | string \| null | SHA-256 (lowercase hex) of the config file bytes in force when the record was written (issue #341); the value `helio config hash` prints for that file, stamped by the writer on every record. On a `policy_simulation` record it is the candidate's hash instead (see [Policy Simulation Records](#policy-simulation-records)); on a `policy_generation` record it is the written candidate's hash, or null when the run wrote none (see [Policy Generation Records](#policy-generation-records)). Null on rows written before the column existed.                                                                                                                                                                        |
| `created_at`           | string         | ISO 8601 timestamp of when the record was persisted to the database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Large arguments

Arguments over 64 KiB, measured as JSON, are stored without their large fields. This changes the stored copy only. Policy rules, approvers and the upstream server see the call whole, and the call is never refused for it.

A truncated record keeps the top-level fields of up to 4 KiB each, at most 64 of them and 32 KiB in all, so a path or an amount survives beside a large `content`. `evidence_chain.tool_input_truncated` says what is missing:

```json
{
  "tool_input": { "path": "/srv/report.txt" },
  "evidence_chain": {
    "tool_input_truncated": {
      "bytes": 100034,
      "sha256": "5f0c…",
      "omitted_fields": 1
    }
  }
}
```

`bytes` is the size of the whole arguments and `sha256` is the digest of that JSON, serialized compactly, so a copy kept elsewhere can be matched to the record. The marker sits in `evidence_chain`, which callers do not write; a field of the same name inside `tool_input` is something the caller sent. Records written before this limit existed keep their full arguments.

### Large responses

Under `include_responses: true` a response over 256 KiB, measured as JSON, is stored without its large fields. This changes the stored copy only: the client got the answer whole. A truncated JSON-RPC response keeps its envelope and the small top-level fields of its `result` or `error`; a bare sideband result keeps its own small fields. Small means the same as for [arguments](#large-arguments): up to 4 KiB each, at most 64 fields and 32 KiB in all. `evidence_chain.upstream_response_truncated` says what the whole response was:

```json
{
  "upstream_response": { "jsonrpc": "2.0", "id": 7, "result": { "isError": false } },
  "evidence_chain": {
    "upstream_response_truncated": {
      "bytes": 1893442,
      "sha256": "91be…"
    }
  }
}
```

`bytes` and `sha256` are the size and the digest of the response as compact JSON. A sideband result nested too deeply to write as JSON is not stored at all, and the marker reads `{ "unserializable": true }`. Records written before this limit existed keep their full responses.

### Discarded answers

When the upstream answered and Helio could not pass the answer on, the call still has its record. `policy_decision` is the decision as it was made, `block_reason` is null because nothing blocked the call, `upstream_response` is null, and `upstream_error` says why:

| `upstream_error`                                                                      | Cause                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `upstream response discarded: larger than the <n>-byte limit (upstream.max_response)` | The answer was over [`upstream.max_response`](./configuration.md#response-size-and-memory). |
| `upstream response discarded: nested too deeply to relay`                             | The answer was JSON nested several thousand levels deep, which cannot be written again.     |

The tool ran, so a rate-limit slot and a budget charge stay used. The call does not satisfy a `requires` with `requires_success: true`.

### Block Reasons

`block_reason` is the column to alert on: it is non-null exactly when Helio blocked the call, or refused a policy reload (see [Policy Reload Records](#policy-reload-records)). The vocabulary:

| Reason                                                                                                | Set when                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy_denied`                                                                                       | A `deny` rule (or the default deny) matched, or a session-required evidence gate had no session.                                                                                                                                                                                                           |
| `session_unresolved`                                                                                  | A `key: session` rate limit, spend limit, or budget was engaged while no session identity resolved, under `session.on_unresolved: deny` (issue #218). The record's `evidence_chain.session` block names the identity strategies that were tried.                                                           |
| `evidence_missing`                                                                                    | A required evidence key was never stored for the session.                                                                                                                                                                                                                                                  |
| `evidence_expired`                                                                                    | A required evidence key was stored but its TTL lapsed.                                                                                                                                                                                                                                                     |
| `dependency_missing`                                                                                  | A `requires` / `requires_success` dependency was not satisfied.                                                                                                                                                                                                                                            |
| `approval_denied`                                                                                     | An approver denied the call.                                                                                                                                                                                                                                                                               |
| `approval_timeout`                                                                                    | The approval window elapsed (with `default_on_timeout: deny`).                                                                                                                                                                                                                                             |
| `client_disconnected`                                                                                 | The MCP client disconnected before request completion (while awaiting approval, or after approval resolved but before completion).                                                                                                                                                                         |
| `shutdown_cancelled`                                                                                  | Proxy shutdown cancelled a pending approval.                                                                                                                                                                                                                                                               |
| `cancelled`                                                                                           | A sideband-resolved ticket was cancelled by the adapter.                                                                                                                                                                                                                                                   |
| `rate_limited`                                                                                        | A `rate_limit` rule's window was exhausted.                                                                                                                                                                                                                                                                |
| `spend_limited`                                                                                       | A `spend_limit` rule's spend bucket was exhausted (or the amount was invalid).                                                                                                                                                                                                                             |
| `budget_exceeded`                                                                                     | A budget blocked the call: an `on_exceed: deny` breach, or a break-glass ticket that was denied or timed out (`approval_status` carries that outcome; budget tickets always fail closed on timeout). The policy decision itself may be `allow`. `evidence_chain.budgets` carries the per-budget snapshots. |
| `budget_ledger_write_failed`                                                                          | The budget ledger's durable write failed, so the call was blocked without consuming any counters. The failure detail is in `evidence_chain.budgets`.                                                                                                                                                       |
| `tool_definition_drift`                                                                               | The call hit a drifted tool under `on_tool_drift: block`.                                                                                                                                                                                                                                                  |
| `kill_switch`                                                                                         | An operator's [kill switch](./kill-switch.md) refused the call (on `tool_call` and `install_scan` records, `policy_decision: deny`), or, on a `kill_switch` record, the halt itself began (see [Kill Switch Records](#kill-switch-records)).                                                               |
| `install_denied`                                                                                      | An install scan matched a `deny_install` rule.                                                                                                                                                                                                                                                             |
| `missing_tool_name`                                                                                   | A `tools/call` carried no usable tool name (missing, non-string, or empty `params.name`) and was rejected (see [Nameless Call Rejections](#nameless-call-rejections)).                                                                                                                                     |
| `tool_name_too_long`                                                                                  | A `tools/call` carried a `params.name` longer than 1,024 characters and was rejected (see [Over-long tool names](#over-long-tool-names)).                                                                                                                                                                  |
| `tool_name_malformed`                                                                                 | A `tools/call` carried a malformed `params.name` and was rejected (see [Malformed tool names](#malformed-tool-names)).                                                                                                                                                                                     |
| `header_mismatch`                                                                                     | A present `Mcp-Method` or `Mcp-Name` disagreed with the body, or a request claiming protocol version `2026-07-28` was missing a required `Mcp-Method`, `Mcp-Name`, or `_meta` protocol-version mirror; rejected at the inbound door (see [Header Mismatch Rejections](#header-mismatch-rejections)).       |
| `rejected_invalid`, `rejected_unroutable`, `rejected_budget_flush`, `rejected_pinned`, `watch_failed` | On `policy_reload` records only: the reload attempt was refused for that reason, or the watch was lost (see [Policy Reload Records](#policy-reload-records)).                                                                                                                                              |

`evaluation_expired` records keep `block_reason` null: an expired evaluation is a reporting failure, not an enforcement block. One caveat for library embedders: when Helio's forwarder is embedded without an approval router or rate/spend limiter, a rule requiring the missing handler blocks with the free-text policy reason instead of a fixed value. This cannot happen under `helio start`, which always wires all three.

### Approval Context

When a `require_approval` decision resolves with context worth keeping — a denial reason or an escalation — the record's `evidence_chain.approval` carries it:

- `ticket_id` — the approval ticket this record corresponds to.
- `denial_reason` — present when the denier supplied a reason (Slack denials never carry one).
- `escalated_at` / `escalated_to` — present when the escalation timer fired before resolution.

The `approval` block is omitted when neither applies, so a plain approved call records no approval context at all — its `evidence_chain` stays null unless other context (evidence grounding, rate or spend limit state) populates it. Break-glass reasons are recorded separately under `evidence_chain.break_glass` (`reason`, `invoked_by`).

On the MCP door, a [budget break-glass ticket](./approvals.md#budget-break-glass-tickets) (issue #14) is attributed unconditionally under `evidence_chain.budget_approval` — `ticket_id`, `status`, `resolved_by`, plus `denial_reason` / `escalated_at` / `escalated_to` when present. On a call that needed both a rule approval and a budget ticket, the `approval_status`/`approved_by` columns keep their rule-gate meaning and this block carries the money decision; on a budget-only ticket the columns carry the budget decision itself. Charges an approved ticket sanctioned appear in `evidence_chain.budgets[]` with `kind: "approved_overage"` — the same marking as their ledger rows — while everything else records `kind: "spend"`. The sideband's single merged ticket uses the ordinary `approval_status` column — its `evidence_chain.approval` block appears only under the same conditions as any rule approval (a denial reason or an escalation) — with the overage kinds in `evidence_chain.budgets[]` all the same.

### Budget Context

When a call matched one or more [budgets](./policies.md#cross-tool-spend-budgets), the record's `evidence_chain.budgets` array carries the money-gate evidence — one block per budget, with the budget's `name`, the call's charge, the pot state the gate saw (`spent`, `limit`, `remaining`, `currency`), and `allowed`. Blocks for committed charges carry `kind` — `spend`, or `approved_overage` for a charge a break-glass approval sanctioned past the limit — mirroring the budget's ledger row; blocks on uncommitted calls carry no `kind`, because nothing was recorded. A contributor that could not read a valid amount records its block with `reason: "invalid_amount"` (or `"match_stopped"`, when matching [could not be completed](./policies.md#slow-patterns)) and no usable amount (the MCP block omits the field; the sideband block carries `attempted_amount: null`). The block shape follows the door that wrote the record: MCP records identify the pot directly (`bucket_key`, plus the attempted `amount` on valid charges), while sideband records reuse the `limits.budgets` wire shape from [`/evaluate`](./adapter-api.md#cross-tool-spend-budgets-on-this-api) (`attempted_amount`, `window`, `on_exceed`, `reset_at_ms`).

Two rare markers: `stale: true` flags a charge that committed under a config generation a pot-resetting reload had replaced mid-flight — the block preserves the evaluate-time numbers the decision (and any approver) actually saw, not the reset pot. And when the MCP door blocks a call because the ledger write itself failed (`block_reason: budget_ledger_write_failed`), `evidence_chain.budgets` carries `ledger_write_failed: true` with the failure reason instead of per-budget blocks.

When a call was refused because [matching a rule could not be completed](./policies.md#slow-patterns), `evidence_chain.match_stopped` carries the `cause` (`timeout`: it passed the time limit; `error`: the pattern failed on the value, with the error's name in `error`; `no_descriptors`: too few file descriptors were free) and the `rule` and `rule_index` it stopped at, null when no rule was reached. `policy_decision` is `deny` and `matched_rule` is null. A budget's block carries the same `cause`. A pattern that fails on a very long value can pass the time limit first on a slow machine, so the same call can be recorded as `error` or as `timeout`.

### Expired Sideband Evaluations

When a [sideband-governed](./adapter-api.md) call is decided via `/evaluate` but the adapter's `/audit` report never arrives within `sdk.evaluation_ttl` (default 10 minutes), Helio finalizes the evaluation as a `record_kind: evaluation_expired` record. This is a bypass/tamper signal — the adapter was told the decision but never reported the outcome — not an enforcement block, so `block_reason` stays null and the record does not count toward blocked totals. The record carries `evidence_chain.sideband.unreported: true` and is placed on the priority flush queue. It preserves what IS known at expiry: a native ticket the adapter resolved but never audited keeps its outcome in `approval_status`/`approved_by` (an unresolved ticket is force-timed-out and records `timeout`), a denial reason or escalation lands in `evidence_chain.approval`, and an uncommitted evaluation with budget plans keeps the frozen evaluate-time `evidence_chain.budgets` blocks. A **committed** evaluation — `/audit` consumed the counters and wrote the budget ledger rows, then failed post-commit and was never retried — finalizes under the same pre-allocated audit id its ledger rows reference, so `budget_events.audit_record_id` always resolves; the record carries the committed `evidence_chain.budgets` blocks (with their `kind` markers, exactly what a successful retry would have recorded) and marks `evidence_chain.sideband` as `{ unreported: true, committed: true }`. The outcome fields (`upstream_response`, `upstream_error`, `upstream_latency_ms`) stay null — the report that would have carried them is what was lost. Treat a nonzero count of these as an adapter reliability problem or something worse; the Expired chip in the dashboard surfaces them.

## Tool Definition Drift Records

In addition to tool-call records, Helio writes immediate audit records when a tool's definition changes after its baseline was captured at startup. These records describe changes to the upstream definition, not tool calls.

**`policy_decision: tool_drift`** — A tool's definition changed after baseline. `evidence_chain.tool_drift.changes` is an array of per-aspect before/after diffs: each entry has `aspect` (e.g. `annotations`, `inputSchema`, `description`), `baseline`, and `current`. A side over 4 KiB is replaced by `{ "omitted_bytes": <n>, "sha256": "<hex>" }`, its size and digest as canonical JSON. Because no tool call occurred, `tool_input` is empty and all upstream fields (`upstream_response`, `upstream_error`, `upstream_http_status`, `upstream_latency_ms`) are null.

**`policy_decision: tool_drift_reverted`** — A previously drifted tool's definition returned to its baseline. `evidence_chain` is null; `tool_input` is empty and upstream fields are null.

**`policy_decision: baseline_accepted`**: an operator accepted a drifted tool's current definition as its baseline (`helio baseline accept`, or `POST /api/baselines/accept`). `tool_name` is the tool, `approved_by` the operator (the command sends the local username; the API takes the body's `actor`, else the credential's mode), `upstream` the door (null on a single-upstream config) and `origin` is `mcp`. `evidence_chain.tool_drift.changes` carries the drift the operator reviewed, and `evidence_chain.baseline_accepted` carries `by`, `previous_fingerprint`, `fingerprint`, `first_seen` (when the replaced baseline was first seen; null when it was never persisted) and `persisted` (false under `policies.persist_baselines: false`, where the acceptance lives in memory only). `block_reason` is null; the dashboard renders the row as Allow with a **Baseline Accepted** chip.

All three record types are written via `pushImmediate` so they appear in the audit trail before any subsequent tool call that may be gated on the drift state.

Drift events are excluded from the dashboard's allowed-call totals and top-tools rankings; they remain visible in the feed, overall totals, and the by-decision breakdown. Nameless-call rejections (`policy_decision: rejected`, below) are excluded from top-tools rankings for the same reason — they carry the `<nameless>` sentinel and name no real tool — while still counting toward blocked totals and the by-decision breakdown.

> **Note:** Baselines persist in the audit database (see [Tool Baselines Table](#tool-baselines-table)); a definition that changed while Helio was down is reported as drift at the next start, with `tool_drift` records like drift seen live. Under `policies.persist_baselines: false` a restart re-baselines every tool.

## Nameless Call Rejections

A `tools/call` must carry a string `params.name`. When it does not — the field is missing, non-string, or an empty string — Helio rejects the request at the proxy with a JSON-RPC invalid-params error (code `-32602`) instead of forwarding it, and writes an immediate audit record so the trail stays complete. This closes a bypass: a lenient or colluding upstream could otherwise act on a nameless call (keying behavior off `params.arguments` or a custom field) with no rule able to match and no record written.

**`policy_decision: rejected`** — The record uses `block_reason: missing_tool_name` and the reserved `tool_name: <nameless>` sentinel, so it is distinguishable from a rule-matched `deny`. The raw `params` are preserved under `tool_input.raw_params`, whole up to 64 KiB ([Large arguments](#large-arguments)) — whatever their JSON type (object, array, scalar, or null) — so you can see exactly what a lenient upstream could have keyed off, with no ambiguity between a wrapped scalar and an object that happens to contain a `raw_params` key. `matched_rule` is null and all upstream fields are null — nothing was forwarded. The record is written via `pushImmediate` (enforcement priority) and counts toward blocked totals. In the dashboard it renders as its own **Rejected** outcome, separate from **Deny**, and is filterable by that outcome or by the `missing_tool_name` reason.

### Over-long tool names

A `tools/call` whose `params.name` is longer than 1,024 characters is refused the same way, with `-32602` and nothing forwarded. Its record uses `block_reason: tool_name_too_long` and the reserved `tool_name: <tool_name_too_long>`, with the params under `tool_input.raw_params`. No rule is evaluated.

### Malformed tool names

A `tools/call` is refused the same way when its `params.name`:

- contains a control character, such as a line break or a tab, or a Unicode line or paragraph separator,
- starts or ends with whitespace, or
- has a `.` or `..` segment, as in `github/../delete`.

A rule can miss such a name, and an upstream that trims or resolves names could then run a tool that the rule denies. The record uses `block_reason: tool_name_malformed` and the reserved `tool_name: <tool_name_malformed>`, with the params under `tool_input.raw_params`. Any other name is matched exactly as it was sent.

> Note: on the notification path (a `tools/call` with no JSON-RPC `id`), the rejection response is not delivered — notifications receive no response per JSON-RPC — but the audit record is still written.

## Header Mismatch Rejections

MCP 2026-07-28 requires the standard request headers to agree with the JSON-RPC body. Helio enforces this on the streamable-http inbound boundary (issue #226): a request claiming `MCP-Protocol-Version: 2026-07-28` must carry an `Mcp-Method` equal to the body's `method`, an `Mcp-Name` matching the body's name-bearing field (`params.name` on `tools/call`/`prompts/get`, `params.uri` on `resources/read`) when that field is a string (a `tools/call` with a missing or non-string name passes this door and is [Nameless Call Rejections](#nameless-call-rejections)' job; an empty-string name is a string, so the door still requires `Mcp-Name` for it), and a `params._meta` protocol-version mirror equal to `2026-07-28` — the constant, never the raw header value, so a duplicated all-modern claim still expects the canonical mirror. A present `Mcp-Method` or `Mcp-Name` must agree with the body under any version claim at all. A disagreement is rejected with HTTP 400 and JSON-RPC `-32020` before any policy evaluation — including a MISSING mirror, a stated deviation from the spec's own `-32602` for a missing required `_meta` field, chosen because `-32602` predates the revision and is ambiguous as a dual-era signal — and an immediate audit record is written: a header that lies about the body is a deception attempt, the strongest prior of any rejection class, and the trail must not be blind to exactly the requests that tried to lie. Helio's own policy engine never trusted these headers (it evaluates the parsed body); the enforcement protects header-routing components in front of Helio and the completeness of this trail.

**`policy_decision: rejected`** — The record uses `block_reason: header_mismatch`. `tool_name` is the body's name-bearing string field when the method carries one (the body truth an investigator filtering this reason wants to see), else the reserved `<header_mismatch>` sentinel, distinct from `<nameless>`; a body name longer than 1,024 characters is recorded as `<tool_name_too_long>`. `tool_input` carries `raw_params` (the wire params, wrapped exactly as nameless-call records wrap them), `body_method`, `mismatch_reason`, and `headers` — the `Mcp-Method`/`Mcp-Name`/`MCP-Protocol-Version` values that were present, verbatim as received. `protocol_version` is the raw claim. `matched_rule` and all upstream fields are null — nothing was forwarded. `record_kind` stays `tool_call` for the whole class, non-tool methods (`tools/list`, `ping`, notifications) included: it is the MCP-door request bucket, and `block_reason` is the query key for this class. One record is written per rejected request, with no deduplication or cap — the same one-for-one posture as policy denials — via `pushImmediate` (next-tick flush plus the crash-drain hook on `helio start`, exactly the nameless-call durability; library embeddings without an audit writer still enforce but write no record). Rejections count toward blocked totals and are excluded from top-tools rankings, so a real `tool_name` here never pollutes them. In the dashboard the record renders as the **Rejected** outcome and is filterable by the `header_mismatch` reason. Enforcement is independent of `policies.dry_run` — this is protocol conformance, not policy.

> Note: `audit.include_responses` does not cap or summarize `tool_input` — it governs `upstream_response` only — so the raw params of a rejected request are stored like any other call's arguments: whole up to 64 KiB, truncated and marked past that (see [Large arguments](#large-arguments)).

## Policy Reload Records

Every attempt to hot-reload the config file (see [Hot Reload](./configuration.md#hot-reload)) writes an immediate audit record, whether the reload applied or was refused, so a policy change is durable, queryable, exportable, and visible in the dashboard rather than a stderr line that scrolls past.

**`record_kind: policy_reload`, `policy_decision: policy_reload`, `origin: config`.** The decision column holds the constant `policy_reload`, never the outcome; the outcome is in `block_reason` (null when the reload applied, else the outcome name) and in `evidence_chain.policy_reload.outcome`. `tool_name` is the config file's basename, `tool_input` is `{}`, the duration columns are `0`, and the session, approval, and upstream fields are null, the same sentinels drift records use. The record is written through `pushImmediate`, so its row precedes the first call recorded under the new policy.

`evidence_chain.policy_reload` carries `outcome`, `config_path`, `sha256_before` and `sha256_after` (the hash of the file the proxy was running and the hash of the bytes it read; `sha256_after` is null only when the file could not be read), `rule_count_before` and `rule_count_after`, `default_action_before` and `default_action_after`, `budget_count_before` and `budget_count_after` (the `_after` values are null when the file did not parse or was refused before parsing), `rules_removed` (names of named rules present before and absent after), `restart_required_paths` (the [reload boundary](./configuration.md#reload-boundary) diff against the startup configuration), and `error` (the message on a refusal, null when applied).

| Outcome                 | Meaning                                                                                                                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `applied`               | The new policy and budgets are in force. `sha256_after` is the hash every later record the proxy writes carries in `config_sha256` (a simulation record carries its candidate's hash).                                                                                |
| `rejected_invalid`      | The file did not parse, failed schema validation, or a rule or budget did not compile. The running configuration is kept.                                                                                                                                             |
| `rejected_unroutable`   | The file references approval routing (a channel or the dashboard) that the running process does not have; restart to apply it. The running configuration is kept.                                                                                                     |
| `rejected_budget_flush` | The budget epoch changes the edit implies could not be durably recorded, so the whole reload was refused. The running configuration is kept.                                                                                                                          |
| `rejected_pinned`       | `HELIO_CONFIG_SHA256` is set and the file's hash differs. The bytes are compared before parsing, so a tampered file that does not even parse is recorded here, not as `rejected_invalid`. See [Pinning the config](./configuration.md#pinning-the-config).            |
| `watch_failed`          | The proxy lost its watch on the file (for example, the file was replaced by one it cannot read). Nothing was read; it keeps serving the running policy and retries until it can read the file again; the record that follows is the resume (`applied`, or a refusal). |

The "before" side of a record is the last configuration that applied, not the startup file, so a chain of edits reads as a chain; `restart_required_paths` alone is diffed against the startup configuration, because those fields are what the process still runs with. Reload records are excluded from the dashboard's allowed, blocked, dry-run, and applied totals, the by-decision and by-block-reason breakdowns, and the top-tools ranking; they count in the overall total and in the per-hour series, so "Total Actions" and "Actions Per Hour" agree, and they appear in the feed with a **Reload** chip. Filter for them with `record_kind=policy_reload` on the API, or `--decision policy_reload` and `--reason rejected_invalid` with `helio export`.

Where the agent can write the audit file, a reload record is deletable after the fact; the `policy_reload` event on the [event stream](./sideband-api.md#get-apievents) and the stderr line are the channels that leave the box before that. See [SECURITY.md](../SECURITY.md#process-and-filesystem-boundaries) for what that means per deployment tier.

## Kill Switch Records

An operator's kill and resume (see [Kill Switch](./kill-switch.md)) land in the same record stream as decisions, on the reload-record precedent, so the trail shows when nothing could execute and who lifted it.

**`record_kind: kill_switch`, `policy_decision: kill_switch`, `origin: operator`, `tool_name: <kill_switch>`.** The decision column holds the constant `kill_switch`, never the outcome; the outcome is in `block_reason` (`kill_switch` for a kill, null for a resume). `evidence_chain.kill_switch` carries `action` (`kill` or `resume`), `surface` (`file`, `env` or `api`), `actor` (the endpoint's actor or credential mode; null for the file and the variable), `durable` (whether the marker file backed the halt), `at_boot` (a restart under a halt is recorded as a kill at boot) and `pending_approvals` (tickets pending at the transition).

Every call refused while killed is an ordinary `tool_call` record with `policy_decision: deny` and `block_reason: kill_switch`, under the real tool name, on the MCP door and the sideband alike; `helio export --reason kill_switch` lists the kill record and every refused call. Like reload records, the two operator records stay in the raw total and the per-hour series and out of every decision aggregate; a kill refusal is never the activation report's first enforcement decision.

## Policy Simulation Records

Every `helio policy simulate` run (see [Policy simulation fidelity](./policy-fidelity.md)) writes one record into the audit database it replayed, on the reload-record precedent, so the trail shows which candidate was simulated over which traffic and what the run found. The record is the provenance of the candidate: it is keyed by the candidate file's hash, never written into the candidate (that would change the hash it is keyed on) and never into a sidecar file. Renaming the candidate changes nothing; editing it yields a new hash and a new record.

**`record_kind: policy_simulation`, `policy_decision: policy_simulation`, `origin: operator`, `tool_name: <the candidate's basename>`.** The decision column holds the constant `policy_simulation`; `block_reason` is null (a simulation refuses nothing), `tool_input` is `{}`, the duration columns are `0`, and the session, approval, and upstream fields are null, the sentinels reload records use. `config_sha256` is the candidate's hash, so `helio export --decision policy_simulation` groups runs by candidate. `evidence_chain.policy_simulation` carries `candidate_sha256`, `helio_version`, `baseline_config_sha256` (the hash of the config epoch that was replayed; null under `--across-configs` and for rows that carry no hash), `epoch_selector` (`latest`, `all` or `config_sha`), `epochs_simulated`, `traffic_start` and `traffic_end` (the first and last replayed row's `timestamp`; null on an empty window), `call_count`, `delta_count` and its five parts `deltas_deny`, `deltas_approval`, `deltas_limited`, `deltas_dry_run` and `deltas_allow`, `fidelity_warning_count`, `skipped_rows`, `unreported` and `annotation_source` (`trail` or `demo`). The row's `timestamp` is the run's instant.

Like reload and kill-switch records, a simulation record stays in the raw total and the per-hour series and out of every decision aggregate, the top-tools ranking, the `helio policy status` observed counts and the activation report's window and timeline; a simulation is not a call, a reload or a block. The activation report's last-policy-write check (the config file's hash against the newest record's `config_sha256`) steps over simulation records too: the record carries the candidate's hash and writes no policy, so one simulation never turns a later report into "this config file is NOT the one that last wrote policy". The rows a later simulation replays are the tool calls and the expired sideband evaluations, so a run over a database that holds earlier runs replays the same calls.

The command opens the database the way `helio export` and `helio report activation` open it: every open applies the retention purge with the deployed config's `audit.retention`, by insert time, before anything is read, and the run's record is then written into the same file. `--audit-db <path>` replaces only the path, so a copy of a database is opened the same way: rows older than the deployed retention are deleted from the copy at open, and the copy receives the run's record. The report's header says how many rows the open deleted whenever it deleted any. Filter for the records with `record_kind=policy_simulation` on the API, or `--decision policy_simulation` with `helio export`.

## Policy Generation Records

Every policy generation run that classified tool definitions writes one record into the audit database it read for the observed set, on the simulation-record precedent, whether or not it wrote a candidate file. The command that runs generation ships separately; the record kind, its exclusions and the activation report's `First generation` stage are in this release.

**`record_kind: policy_generation`, `policy_decision: policy_generation`, `origin: operator`, `tool_name: <the candidate's basename>` or `<policy_generation>` when no candidate was written.** The decision column holds the constant `policy_generation`; `block_reason` is null (a generation refuses nothing), `tool_input` is `{}`, the duration columns are `0`, and the session, approval, and upstream fields are null, the sentinels simulation records use. `config_sha256` is the written candidate's hash, so `helio export --decision policy_generation` groups runs by candidate; a run that wrote no file carries null there (the source config's hash is in the evidence, never in the column). `evidence_chain.policy_generation` carries `candidate_sha256` (null when no file was written), `source_config_sha256`, `helio_version`, `traffic_start` and `traffic_end` (the first and last observed row's `created_at` within the window; null on an empty window), `call_count`, `pairs_observed` (tool-door pairs with a row in the window, on a listed door or not), `pairs_exposed` (definition pairs classified), `rules_generated`, `rules_kept`, `needs_decision`, `eligible_unobserved`, `needs_dashboard`, `default_action` (`source` always; `candidate` null when no file was written) and `annotation_source` (`proxy` or `demo`). The row's `timestamp` is the run's instant.

The counts partition the exposed pairs: a pair a source rule already matches, by name or by annotation, or that the `flag_destructive: require_approval` posture decides, is kept and never written; a pair the drift gate decides is not kept, because that gate overrides after the rules, so a drifted observed restrict tool is written and the report says the drift mode still decides it until its baseline is accepted.

Like simulation records, a generation record stays in the raw total and the per-hour series and out of every decision aggregate, the top-tools ranking, the `helio policy status` observed counts and the activation report's window; a generation is not a call, a reload or a block. The activation report's last-policy-write check steps over generation records too, hash-bearing or not: a generation writes no policy. The one place the record dates is the timeline's `First generation` stage, the earliest `policy_generation` record within retention. Filter for the records with `record_kind=policy_generation` on the API, or `--decision policy_generation` with `helio export`.

## Storage Backend

Audit records are stored in a local SQLite database using WAL (Write-Ahead Logging) mode for optimal concurrent read/write performance.

WAL mode needs coherent shared memory between every connection to the file, and a Docker Desktop bind mount does not provide it across the VM boundary. So when the proxy runs in a container on Docker Desktop with the database on a host directory bind-mounted into the container, do not open the file from the host (`sqlite3`, or `helio export` run on the host) while the container holds it. The host connection checkpoints and truncates the write-ahead log under the container's open connection, the container's next audit write lands on its stale view of the log, and its shutdown checkpoint then writes a main file that is no longer a SQLite database: the next start fails in the audit store with `SQLITE_NOTADB`, and the audit trail and the budget ledger in that file are gone. Keep the database on a named volume, as the shipped Docker recipes do, and export from inside the container (`docker compose exec -T helio node packages/proxy/dist/cli.js export -c /config/helio.yaml > audit.json`, run from the compose directory), or stop the container before opening the file from the host. Docker on Linux, where the host and the container share one kernel, is expected to be unaffected; it is untested.

**Database configuration:**

```yaml
audit:
  storage: sqlite
  path: ./helio-audit.db # Default path
  retention: 90d # Auto-delete after 90 days
  include_responses: true # Store the full outcome: the MCP response body or the adapter's result
```

**Indexes** are created on `created_at`, `tool_name`, `policy_decision`, `block_reason`, `session_id`, `record_kind`, `origin`, `upstream`, and `config_sha256` for fast queries, plus a composite `(upstream_http_status, created_at)` index for upstream status rollups and status-over-time alert queries.

### Budget Ledger Tables

Budgets ([configuration reference](./configuration.md#budgets)) persist their spend in the same database file, in three tables the budget ledger owns:

- **`budget_events`** — one row per committed charge. Columns: `id` (UUID, primary key), `budget_name`, `epoch`, `bucket_key`, `kind` (`spend`, or `approved_overage` for a charge a [break-glass approval](./approvals.md#budget-break-glass-tickets) sanctioned past its limit), `amount`, `currency`, `tool_name`, `origin` (`mcp` or the adapter origin), `audit_record_id` (the pre-generated id of the call's audit record; no foreign key — the id resolves even when a sideband evaluation expires after a post-commit `/audit` failure, because the expiry record reuses it), `timestamp` (ISO 8601 event time), `timestamp_ms` (the same instant in epoch milliseconds — the axis every replay and retention query uses), and `created_at` (insert time). Every charge of one call is written in a single synchronous transaction at record time, so the ledger can never disagree with the in-memory pots about money. Record time differs per door: the MCP proxy commits before forwarding, so a failed ledger write there blocks the call itself (`block_reason: budget_ledger_write_failed`) without consuming any counters; the sideband commits at `/audit`, after the host already executed the call, so a failed write there fails the `/audit` report and the adapter's idempotent retry re-attempts the commit — again with nothing counted until the write lands.
- **`budget_meta`** — one small row per budget name: the config identity tuple (`limit_amount`, `currency`, `window`, `key`), the `epoch` counter, and `updated_at`. A change the proxy observes — a tuple edit or a removal, live via hot-reload or discovered at startup — bumps the epoch and resets the pot; rows from older epochs stay queryable as history but are never replayed.
- **`budget_bucket_gc`** — idle-collection watermarks for session pots (`budget_name` + `bucket_key` primary key, `gc_after_ms`), so a session key that reappears after its pot was collected does not re-absorb pre-collection spend on the next restart.

Two indexes serve the hot paths: `idx_budget_events_replay` on `(budget_name, epoch, bucket_key, timestamp_ms)` for startup replay, and `idx_budget_events_timestamp_ms` for the retention sweep. The schema is validated at startup against the canonical definition — names, types, constraints, and keys — under the same clean-break policy as the audit table.

At startup the engine replays the ledger: duration windows rebuild from the rows inside the window (equivalent to never having restarted), and `window: session` pots rebuild from their lifetime sums if their last activity is within `idle_ttl`. Ledger rows may reference an audit record that is still in the async writer buffer (or was lost to a crash): the ledger is the source of truth for spend, the audit table for calls.

The ledger is also the "where did the money go" surface: the dashboard's Budgets view lists it under each pot (approved overages carry a distinct badge), and [`GET /api/budgets/:name/events`](./sideband-api.md#get-apibudgetsnameevents) serves it newest-first, paginated — history spans config resets, so rows from before a pot-resetting edit stay listed. For a spreadsheet artifact, [`GET /api/budgets/:name/events/export`](./sideband-api.md#get-apibudgetsnameeventsexport) downloads the ledger as CSV or JSON (also one click per pot in the Budgets view), and `helio export --budgets <name>` produces the same export offline from the database file.

### Tool Baselines Table

Tool definition baselines ([drift detection](./policies.md#baselines-across-restarts)) persist in the same database file, in one table the proxy owns:

- **`tool_baselines`**: one row per upstream door and tool. Columns: `upstream` (the configured upstream name; stored as an empty string on a single-upstream config and read back as null everywhere), `tool`, `fingerprint` (the canonical JSON of the definition, the same key the in-memory cache compares), `definition_json` (the definition as first seen or as accepted), `first_seen`, `last_confirmed` (the last `tools/list` whose definition matched), `accepted_at` and `accepted_by` (set by `helio baseline accept`). The primary key is `(upstream, tool)`.

Rows are written when a tool is first baselined (one transaction per list), confirmed on every list that matches, and replaced by an acceptance. Nothing is written on a `tools/call`. The table is created on first start under `policies.persist_baselines` (the default), never under `false`, and the retention sweep does not touch it: a baseline is state, not an event, and a tool the upstream removed keeps its row. At startup the table's shape is validated against the canonical definition (names, types, constraints and keys; extra columns are tolerated). A mismatch refuses the boot with a message naming the table only:

```
[helio] Tool baselines schema mismatch in <audit path>: <table.column detail>. This table was created by a different Helio build. Drop it (sqlite3 <audit path> 'DROP TABLE tool_baselines'; every tool re-baselines at the next start) or run the build that created it; audit records and budget ledger rows are untouched.
```

Helio never drops or recreates the table itself: a silent reset followed by the next prime would re-baseline every tool, which is what persistence exists to prevent. Dropping it is the operator's decision, and only the table goes; the audit records and the budget ledger in the same file stay.

### Local Schema Resets (Pre-1.0)

Helio currently uses a clean-break local schema policy for the audit SQLite file, covering the audit table and the budget ledger tables alike; the `tool_baselines` table has its own table-only recovery (above), so a baseline mismatch never asks for the file. If startup reports an audit or ledger schema mismatch (for example after pulling a new build that introduces a required column), reset local audit files and restart:

```bash
rm helio-audit.db helio-audit.db-wal helio-audit.db-shm
```

If your `audit.path` points elsewhere, delete that path and its `-wal` / `-shm` sidecars instead.

**Additive migrations (v0.13, v0.14).** Two columns are the ratified exception to the clean break: `upstream` (v0.13) and `config_sha256` (v0.14). A database that is complete except for one or both of them is migrated in place on first open with one `ALTER TABLE` per missing column. Every open path migrates, `helio start` and `helio export` alike, and the process that performed a migration prints one notice per column to stderr: `[helio] Audit DB migrated: added column "upstream"` and `[helio] Audit DB migrated: added column "config_sha256"`. Pre-existing rows read back with a null value; nothing is backfilled. When two processes race to migrate the same file, the loser detects the winner's column and continues silently, so each notice appears at most once per migration. The exception covers additive nullable columns and indexes only. Databases older than v0.12.0 still hit the clean break above, and their schema-mismatch error names `upstream` and `config_sha256` among the missing columns.

## Response Recording

The `include_responses` setting controls how much of the stored tool outcome is kept in `upstream_response`. On a row the MCP door wrote (`GovernedForwarder`, whose origin is `mcp`), that outcome is the upstream JSON-RPC response:

- **`true` (default):** the JSON-RPC response body is stored, whole up to 256 KiB and without its large fields past that (see [Large responses](#large-responses)).
- **`false`:** only a summary is stored (success/error status and content types). Use this for privacy-sensitive deployments or to reduce database size.

A call the MCP door denied always has a null `upstream_response`, since no upstream request was made.

On a sideband row the stored outcome is the bare `result` the adapter reported at `/audit`, with no JSON-RPC envelope around it. Under `true` it is stored as sent, up to the same 256 KiB. Under `false` it is summarized as well: `has_error: true` means the adapter reported `status: error`, and `success: true` means it did not, nothing more (a `not_executed` report that carried a result also reads `success: true`); `error_code` is null, because a bare result carries no JSON-RPC code; `content_types` and `content_count` come from `result.content`. The store picks the reading by the row's `origin`, and `mcp` is also a legal adapter origin: an adapter that declares `origin: mcp` has its bare result summarized as a JSON-RPC envelope under `false`, the same collision the [sideband API](./sideband-api.md) records for the per-origin counts, while under `true` the stored body is still the bare result. A sideband row's `upstream_response` is null when the `/audit` report carried no `result`, when the evaluation ended at `/evaluate` (a block or a dry run takes no report), when it expired unreported (`record_kind: evaluation_expired`), or when the row is an install scan, which never takes one.

## Dashboard

The dashboard provides two views for audit data:

- **Feed tab** — A real-time stream of tool calls as they happen, powered by Server-Sent Events. Each action card shows the tool name, policy decision, timing, and matched rule. An **Origin** badge (MCP or the adapter slug) identifies where the call originated. For non-`tool_call` records, a **record-kind chip** (Install Scan, Drift, Expired, Reload, Kill Switch, Simulation or Generation) appears alongside the badge. Adapter-origin cards also surface context such as `channel_id` and `sender_id` from the record's metadata. In named multi-upstream mode, attributed cards carry the upstream name beside the tool, an **Upstream** row in the expanded detail, and the feed gains an upstream filter (exact match, applied to both the fetch window and live events). A **Session Source** select narrows the stream to one identity source (exact match, applied to both the fetch window and live events) — for example, watching which callers still resolve through `legacy_header` during a deprecation migration.
- **Audit tab** — A searchable, filterable, paginated log of all recorded actions. An **Origin** column shows the enforcement origin (MCP or adapter) with a record-kind chip for non-`tool_call` entries. **Channel ID** and **Sender ID** columns show adapter metadata and are visible at wider viewports. When the current page contains attributed records, an **Upstream** column appears after Tool. The **Session / Agent** column marks session-resolved identities with a small source chip (`header`, `legacy_header`, …). Click any record to see full details including tool arguments, upstream response, and evidence chain; attributed records add an **Upstream** row above Session.

![Dashboard Audit](./images/dashboard-audit.png)

**Available filters in the Audit tab:**

- Tool name (substring match)
- Outcome (Allow, Deny, Rejected, Approval Denied, Approval Timeout, Client Disconnected, Shutdown Cancelled, Rate Limited, Spend Limited, Dry Run)
- Block reason (`policy_denied`, `evidence_missing`, etc. — see [Block Reasons](#block-reasons))
- Origin (`mcp`, `openclaw`, or any adapter slug)
- Record kind (`tool_call`, `install_scan`, `drift_event`, `evaluation_expired`, `policy_reload`, `kill_switch`, `policy_simulation`, `policy_generation`; the last four show as **Reload**, **Kill Switch**, **Simulation** and **Generation**)
- Time range (presets or a custom from/to)
- Session ID
- Session source (`header`, `meta`, `legacy_header`, `transport`, `sideband`)
- Channel ID (`metadata.channel_id`)
- Sender ID (`metadata.sender_id`)
- Upstream HTTP status range (min/max)
- Upstream name (exact match; the input appears when the current page has attributed records or the filter is set)

The outcome pills filter by what actually happened to the call, not the raw `policy_decision` value — an approved `require_approval` call shows under Allow. Filtering by agent ID or the destructive flag is not exposed in the UI; both are available as `/api/audit` query parameters (`agent`, `destructive`).

## CLI Export

Export audit records from the command line using `helio export`:

```bash
helio export
```

**Options:**

| Flag                    | Type   | Default      | Description                                                |
| ----------------------- | ------ | ------------ | ---------------------------------------------------------- |
| `-c, --config <path>`   | string | `helio.yaml` | Path to the config file (used to locate the database).     |
| `-f, --format <format>` | string | `json`       | Output format: `json` or `csv`.                            |
| `--budgets <name>`      | string | —            | Export the named budget ledger instead of the audit trail. |
| `--tool <name>`         | string | —            | Filter by tool name.                                       |
| `--decision <decision>` | string | —            | Filter by policy decision.                                 |
| `--reason <reason>`     | string | —            | Filter by block reason.                                    |
| `--session <id>`        | string | —            | Filter by session ID.                                      |
| `--upstream <name>`     | string | —            | Filter by upstream name (issue #292).                      |
| `--from <iso>`          | string | —            | Start time (ISO 8601).                                     |
| `--to <iso>`            | string | —            | End time (ISO 8601).                                       |
| `--limit <n>`           | number | `1000`       | Maximum number of records to export (up to 10,000).        |

**Examples:**

```bash
# Export all records as JSON
helio export

# Export denied actions as CSV
helio export -f csv --decision deny

# Export the last hour for a specific tool
helio export --tool create_payment --from "2026-04-09T11:00:00Z" --to "2026-04-09T12:00:00Z"

# Export to a file
helio export -f csv > audit-report.csv

# Export one budget's spend ledger as CSV
helio export --budgets daily-cap -f csv > daily-cap.csv
```

Audit data is written to stdout; status messages go to stderr. This means you can pipe or redirect the output without capturing log messages.

`--budgets <name>` switches the export target to the named budget's spend ledger, read from the same database file — it works offline, with the proxy stopped and the dashboard disabled. Ledger rows export newest-first with the same thirteen columns as the [ledger export endpoint](./sideband-api.md#get-apibudgetsnameeventsexport); `--format` and `--limit` apply unchanged, an unknown name exports an empty artifact, and combining `--budgets` with the audit filter flags (`--tool`, `--decision`, `--reason`, `--session`, `--upstream`, `--from`, `--to`) is an error.

## Activation report: `helio report activation`

`helio report activation` writes a redacted activation report you can hand to someone who has never seen the machine: a team lead, the Helio maintainers, a forum. It reads two sources, builds one object and renders it once, as text or as JSON:

```bash
helio report activation [-c helio.yaml] [--window 7d] [--format text|json] [--out <file>] [--include-names]
```

**Options:**

| Flag                  | Type    | Default      | Description                                                                                       |
| --------------------- | ------- | ------------ | ------------------------------------------------------------------------------------------------- |
| `-c, --config <path>` | string  | `helio.yaml` | Path to the config file (used to locate the database and the dashboard).                          |
| `--window <duration>` | string  | `7d`         | Window for the counts, `1m` to `30d` (the `helio policy status` grammar, named on every count).   |
| `--format <format>`   | string  | `text`       | Output format: `text` or `json`. Both render the same object.                                     |
| `--out <file>`        | string  | (stdout)     | Write the report to a file instead of stdout; the file holds the terminal's bytes plus a newline. |
| `--force`             | boolean | `false`      | Overwrite an existing `--out` file.                                                               |
| `--include-names`     | boolean | `false`      | Include tool, door and rule names (the default excludes them).                                    |

A bad `--window` or `--format`, `--force` without `--out`, an existing `--out` file without `--force`, an `--out` file whose directory does not exist, is not a directory, or sits under a directory that cannot be searched, an unset `${VAR}` placeholder in the config file and a missing database are each refused with one line, before any open or socket. A write that fails once the report is built (a directory at the `--out` path under `--force`, a directory that cannot be written, a path ending in a separator) is one `Error: cannot write <file> (<code>).` line, exit 1. The exit code is 1 only for a refusal that leaves nothing to print.

**Two sources.** The audit database on disk is always read. It is opened the way `helio export` opens it, so every open applies the additive column migration (with its stderr notice), the schema check, the one-time composite index build and the retention purge; the command writes no row of its own. A file that does not exist is refused with `Error: no audit database at <path>. helio start writes it on the first governed call; nothing has been recorded on this machine.` and is never created (`:memory:` gets the same line). A file that is not a SQLite database is one line, `Error: audit.path: cannot open <path> (SQLITE_NOTADB: file is not a database)`; a database from an older build prints the store's own clean-break line. The running proxy is asked for the same `GET /api/policy/status` read `helio policy status` makes (the dashboard must be enabled and the secret is resolved the same way), and its answer is projected into the `snapshot` section. When no proxy answers, the report says so in one fixed sentence and prints the rest; the six reasons are `no_proxy_answered`, `dashboard_disabled`, `secret_is_digest`, `secret_refused`, `status_unavailable` (a process answered but serves no policy status) and `api_error`. The host, port and config path go to one stderr line, `Snapshot: <reason> (dashboard http://host:port, config <path>)`, never into the artifact.

**The kill switch line.** The header line under `Sources:` says whether the [kill switch](./kill-switch.md) is active, and the top-level `kill_switch` field carries the same four values: `state` (`active`, `inactive` or `unknown`), `since` (ISO 8601), `surface` (`file`, `env` or `api`) and `durable`, the last three null unless active. Both read exactly one source, the running proxy's status field, copied by name. While the answering process is halted the line reads `Kill switch: ACTIVE since <instant> (<surface>, durable|memory-only), from the proxy.`; when it answered and is not halted, `Kill switch: not active, from the proxy.` (a status report from a proxy older than the switch has no field and reads the same); and on every absent-snapshot reason one fixed sentence, `Kill switch: unknown; this report got no kill-switch status (see Sources), and the audit rows record kills and resumes as they happened, not whether a halt is in force now.` The line never reads the audit rows: a halt that ended while no proxy ran (a `helio resume` or a hand removal of the marker while stopped, a memory-only halt that ended with its process) left no resume record, and a file-backed halt survives a crash and reads `ACTIVE` after the next start.

**The standing limit of the snapshot.** The snapshot describes whatever process answered on the configured dashboard port; the command does not verify that it wrote this database, and the `Sources:` line says so on every face. Beside it sits one fact the command can check: the config file's hash against the `config_sha256` of the newest audit record of any kind but `policy_simulation` and `policy_generation` (every record is stamped with the hash in force when it was written, so a call, a drift row, an install scan and a refused or applied reload all count; a simulation record is stamped with the candidate's hash and writes no policy, so the check steps over it; a generation record is stamped with the candidate's hash when a candidate was written, carries none otherwise, and writes no policy either). `sources.config_file_vs_last_policy_write` is `match`, `mismatch` (the newest record was written under another file), `no_hash` (the newest record carries no hash; the history predates v0.14) or `no_record` (the table is empty). The two join counts inside the snapshot (`reachable and permitted, never called` and `called on no primed door`) are computed by the proxy over its own database and are labeled `(from the proxy)`.

**What the default output carries, and what `--include-names` restores.** The default output holds counts, ratios, dates, decision classes and enum values only. The projection is a whitelist: every field is copied by name, never spread. Nothing in the artifact, with or without names, carries the audit path, the config path, a dashboard host or port, a `config_sha256`, the secret's source, the environment label, a session id, `tool_input`, `upstream_response`, `upstream_error` or `evidence_chain` (a reload row's evidence holds the config file's absolute path, both hashes and the refusal text). Block reasons are mapped through the closed set the proxy writes (`policy_denied`, `evidence_missing`, `evidence_expired`, `dependency_missing`, `rate_limited`, `spend_limited`, `approval_denied`, `approval_timeout`, `client_disconnected`, `shutdown_cancelled`, `tool_definition_drift`, `budget_exceeded`, `session_unresolved`, `kill_switch`, `cancelled`, `install_denied`); any other value renders as `other`. The kill switch line and field carry four values, a state, an instant, a surface name and a boolean, and never the actor of an API kill, which lives only in the kill record's evidence. `--include-names` sets `names_included: true`, says so on the header line, and restores tool, door and rule names: the per-pair coverage table with each pair's deciding and conditional rules, the called pairs, door names and adapter origins, the not-primed doors' failure text, the annotation-free door labels (for a singular upstream the label is its URL or stdio command), the first rule's name and the first blocked call's tool. It never restores session ids, hashes, paths, hosts or the environment label.

**The timeline.** Six stages, each dated from `created_at` (insert time) within retention, with its source on the line:

- `First call observed`: the earliest persisted tool call (the `first_seen` of `helio policy status`).
- `First rule`: the earlier of the first call a rule decided (the first `tool_call` row with a `matched_rule`) and the first applied config reload (the first `policy_reload` row with a null `block_reason`), named as `first call a rule decided` or `first applied config reload`. The database holds no "rule written" event, so one caveat prints under the stage on every face: rules present at the first start, or edited between runs, leave no reload record; a rule is visible here only once it decides a call or arrives by a live reload. With neither fact the line reads `none: no call decided by a rule and no applied reload within retention (a rule may be in the file and never have matched)`.
- `First generation`: the first `policy_generation` record within retention (a policy generation run writes one into the audit database it read, whether or not it wrote a candidate; see [Policy Generation Records](#policy-generation-records)), named as `first policy_generation record`. With none the line reads `none: no policy_generation record within retention`.
- `First simulation`, `First apply`: `not available in this version`. These stages do not exist in this build; the line never reads as something you did not do.
- `First enforcement decision`: the first blocked call, with its block class: a `tool_call` row with a `block_reason`, not dry-run, and not a `rejected` decision (a dry-run deny and a nameless or header-mismatch rejection are never the first enforcement decision).

The `Persisted` block counts the window: calls, tool-door pairs, sessions and calls without a session id (a window with calls and no session ids reads `no session ids recorded`), the three disjoint decision classes `permitted`, `blocked` (broken down by reason) and `dry-run` (a dry-run row counts as dry-run whatever its `block_reason`; the three sum to the calls), the approvals requested, the distinct config hashes seen, and the reload records persisted in the window with the applied subset.

**Cost.** Every windowed statement is one range on `idx_audit_kind_created_at`: about 40 ms at 7d and 160 ms at 30d over one million rows, measured. The retention-wide reads are seeks except two walks, each bounded by the rows before its first match: the first rule-decided call (nothing indexes `matched_rule`) and the first blocked call. A walk that finds nothing reads every row, 2 to 2.6 s per million rows, so a history with no rule-decided call and no policy block pays both, about 5 s per million rows, once per run. An existence check on the `block_reason` index removes the second walk's empty face for a history whose only reasons are non-block ones (nameless and header-mismatch rejections, refused reload outcomes, install-scan denials): it is one covering range seek per gap between those keys and costs 0 ms on every face, a million such rows ahead of one real block included. A history whose only reason-bearing rows are dry-run denies, or a real block behind them, still pays that walk once. No index is added for the report; it is a command a human runs, never boot and never the request path.

**Determinism.** The builder is pure: the same database, the same version and the same clock give byte-identical JSON. Through the CLI the moving fields are the report's own `generated_at` and `since` (and `persisted.since`, the same instant), and with a proxy the snapshot's `generated_at` and `since` on the proxy's clock; the open's retention purge can also move `first_seen` when two runs straddle the expiry of the oldest row.

**Sharing is a user action.** The command opens at most one socket, a loopback request to the configured `dashboard.host:port` (one connection attempt when the dashboard is enabled, none when it is disabled or the resolved secret is a digest), and Helio transmits nothing anywhere else. The file is the artifact; whether it leaves the machine is your decision, and the header line states which Helio version wrote it, over which window, and whether names are in it, so two reports from two teams compare without a conversation.

## Dashboard API Export

The dashboard API provides a bulk export endpoint:

```
GET /api/audit/export
```

**Query parameters:**

| Parameter             | Default | Description                                        |
| --------------------- | ------- | -------------------------------------------------- |
| `format`              | `json`  | Output format: `json` or `csv`.                    |
| `limit`               | `10000` | Maximum records (up to 10,000).                    |
| `tool`                | —       | Filter by tool name.                               |
| `decision`            | —       | Filter by policy decision.                         |
| `reason`              | —       | Filter by block reason.                            |
| `session`             | —       | Filter by session ID.                              |
| `agent`               | —       | Filter by agent ID.                                |
| `from`                | —       | Start time (ISO 8601).                             |
| `to`                  | —       | End time (ISO 8601).                               |
| `upstream_status_min` | —       | Minimum upstream HTTP status (inclusive).          |
| `upstream_status_max` | —       | Maximum upstream HTTP status (inclusive).          |
| `blocked`             | —       | Filter by blocked vs. allowed (`true`/`false`).    |
| `dry_run`             | —       | Filter by dry-run mode (`true`/`false`).           |
| `origin`              | —       | Filter by enforcement origin (substring match).    |
| `record_kind`         | —       | Filter by record kind (exact match).               |
| `channel_id`          | —       | Filter by `metadata.channel_id` (substring match). |
| `sender_id`           | —       | Filter by `metadata.sender_id` (substring match).  |
| `upstream`            | —       | Filter by upstream name (exact match).             |

**Examples:**

```bash
# Export as JSON via the dashboard API
curl -s -H "Authorization: Bearer $HELIO_DASHBOARD_SECRET" \
  http://localhost:3100/api/audit/export > audit.json

# Export as CSV with filters
curl -s -H "Authorization: Bearer $HELIO_DASHBOARD_SECRET" \
  "http://localhost:3100/api/audit/export?format=csv&decision=deny&limit=500" > denied.csv
```

With `dashboard.api_secret` set, browser dashboard sessions authenticate via
`POST /api/auth/session` + HttpOnly cookie. Non-browser clients may continue to
use `Authorization: Bearer <secret>` (the secret itself, even when the config stores
its `sha256:` digest) for protected `/api/*` calls (everything except `/api/health`,
`/api/auth/session`, and `/api/auth/logout`).
The export response includes a `Content-Disposition` header for browser downloads.

### Very large records

The dashboard API sends an export one record at a time, so the length of the trail does not matter. Each record is sent whole, and loading a single very large one can still exhaust the proxy's heap: at 512 MiB, one record of 32 MiB made of many small values, or one of about 175 MiB of plain text, ended the process. Only records written by older releases are that big. The feed and the audit list show the size of such a record as `body_omitted_bytes`. To read one, use `helio export`, which runs in its own process and does not use the proxy's memory, with filters that select it and a larger heap:

```bash
NODE_OPTIONS=--max-old-space-size=4096 helio export -c helio.yaml -f json --tool write_file > large.json
```

## CSV Format

CSV exports include all 31 of the record's fields:

`id`, `timestamp`, `session_id`, `agent_id`, `tool_name`, `tool_input`, `policy_decision`, `block_reason`, `matched_rule`, `evidence_chain`, `approval_status`, `approved_by`, `upstream_response`, `upstream_error`, `upstream_http_status`, `upstream_latency_ms`, `total_duration_ms`, `approval_wait_ms`, `proxy_compute_ms`, `flagged_destructive`, `dry_run`, `created_at`, `environment`, `matched_rule_index`, `record_kind`, `origin`, `metadata`, `session_source`, `protocol_version`, `upstream`, `config_sha256`

New columns are only ever appended, so positional consumers of the existing columns keep working: `config_sha256` is the trailing column as of 0.14, after `upstream` (0.13).

Dashboard API CSV exports (`GET /api/audit/export?format=csv`) serialize object fields (`tool_input`, `evidence_chain`, `upstream_response`, `metadata`) as JSON strings. Fields containing commas, newlines, or quotes are properly escaped per RFC 4180. Boolean values are exported as `true` or `false`. Null values are exported as empty strings.

`helio export -f csv` currently uses a lightweight serializer: it prints the same CSV headers and scalar fields, including `record_kind` and `origin`, but leaves the object-valued fields (`tool_input`, `evidence_chain`, `upstream_response`, `metadata`) empty. Use the dashboard API export if you need `metadata` in CSV.

**Formula injection defense.** Any cell that would otherwise begin with `=`, `+`, `-`, `@`, a tab, or a carriage return is prefixed with a single quote (`'`) before being quoted. This prevents CSV-opened spreadsheet applications from interpreting audit data as a formula (CWE-1236).

## Retention

Audit records are automatically cleaned up based on the `audit.retention` setting:

```yaml
audit:
  retention: 90d # Default: 90 days
```

- Records older than the retention period are permanently deleted.
- Cleanup runs automatically every 24 hours and at proxy startup.
- Set a larger value (e.g. `365d`) if you need longer retention.
- The same sweep purges budget ledger events older than the retention cutoff and prunes idle-collection watermarks that no longer guard any surviving row, so `budget_events` and `budget_bucket_gc` stay bounded by the retention window. `budget_meta` is not swept: it keeps one small row per budget name the proxy has ever seen configured, because the epoch history is what keeps retired spend retired.

> **Note:** Retention cleanup is irreversible. If you need permanent audit records, export them before they expire or set retention to a very large value.

> **Bound:** a `window: session` budget pot that stays continuously active for longer than the retention period loses its oldest ledger rows to the sweep, so a restart after that point under-counts its lifetime spend. With the 90-day default this is a theoretical bound, not an expected operating mode. The same bound applies to a duration window (or a session `idle_ttl`) configured **longer** than `audit.retention` — that combination can forget in-window spend on every restart, so Helio logs a startup warning for it.

## Performance

The audit system is designed to add zero latency to the request path:

- **Async buffered writes** — Records are pushed to an in-memory buffer immediately (non-blocking). The buffer is flushed to SQLite in batches. Buffered records own their contents: the sideband snapshots the adapter-supplied `arguments`, `metadata`, `result`, and install `package` before buffering, so a library embedder that mutates its request objects after the call cannot change a buffered or persisted row. Enforcement records (deny/approval/rate/spend blocks) are scheduled for a prioritized next-tick flush, while process crash handlers still synchronously drain buffered records before exit. Dashboard `action` SSE events are emitted on successful persistence, so live views do not race ahead of durable storage.
- **Flush triggers** — a flush is scheduled once 50 records are buffered, or every 100ms, whichever comes first; each flush writes everything buffered in one batch.
- **Single-transaction batches** — Each flush uses a single SQLite transaction, so WAL mode syncs once per batch rather than once per record.
- **Window queries on a composite index.** `idx_audit_kind_created_at` on `(record_kind, created_at)` serves the persisted-window statements behind `helio policy status`, `GET /api/policy/status` and the startup readiness line (`record_kind = 'tool_call' AND created_at >= ?`, grouped by `tool_name, upstream, origin`). Without it SQLite picks the single-column `record_kind` index and visits every row: 1.4 to 2.6 s per statement at one million rows, measured; with it the four-hour window costs under 2 ms and the retention-wide `first_seen` is one seek. The index is created on the next open of an existing database, once, inside the store constructor: about two seconds per million rows, before `helio start` prints its listening line and before `helio export` writes its first byte. On a non-empty database the store first prints `[helio] Audit DB migrated: adding index "idx_audit_kind_created_at" (once; about two seconds per million rows)`; a fresh file builds its indexes silently. No retention-wide COUNT runs at startup.
- **Throughput and overhead** — Validate on your hardware with the benchmark script: `pnpm --filter @gethelio/proxy benchmark`. The script generates a local report at `docs/benchmark-results.md` with environment-specific numbers. Its gate is the governed overhead p99 (< 5ms, `proxy_compute_ms` from the audit records — the pipeline inside the forwarder net of the upstream call). The transparent and governed end-to-end numbers include the mock upstream, so the report carries them as context rather than gating on them. The same benchmark runs in CI and in the release gate.
- **Read-after-write window** — Because writes are batched, a query against `/api/audit?limit=1` fired immediately after a request can briefly see the previous "latest" row instead of the just-completed one. Allow records take up to 100ms to materialize; enforcement records (denies, approvals, rate/spend blocks) take roughly one event-loop tick. Live debugging tools should pause ~200ms between a request and an audit query that expects to see it, or use the SSE `action` feed (which is emitted on persistence, not on push).

For detailed numbers, run the benchmark script and inspect the generated local report at `docs/benchmark-results.md`.

## See Also

- [Sideband API Reference](./sideband-api.md) — Complete reference for every `/api/*` endpoint, including `/api/feed`, `/api/audit`, `/api/audit/:id`, and `/api/audit/export`
- [Configuration Reference](./configuration.md#audit) — Audit config fields and defaults
- [Policy Guide](./policies.md) — What generates audit records
- [Approval Workflows](./approvals.md) — How approval decisions appear in the audit trail
- [Kill Switch](./kill-switch.md): the operator halt, its two records and the refused calls
- [Simulation fidelity](./policy-fidelity.md): which columns rebuild a policy decision, the rows a replay skips, and the state it rebuilds from the trail
- [Policy simulation](./policy-simulate.md): the command that writes the simulation record, and what its report carries
- `pnpm --filter @gethelio/proxy benchmark` — Generates local performance report at `docs/benchmark-results.md`
