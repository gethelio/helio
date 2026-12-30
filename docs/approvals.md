# Approval Workflows

When a policy rule has `action: require_approval`, Helio holds the HTTP request open and waits for a human to approve or deny the tool call. This gives you a human-in-the-loop checkpoint for sensitive operations.

Rule-level `approval` config is optional. If a `require_approval` rule omits it, Helio falls back to channel `dashboard` and the global timeout from top-level `approval.timeout`.

## How Approvals Work

1. A `tools/call` request matches a rule with `action: require_approval`.
2. The proxy creates an **approval ticket** containing the tool name, arguments, matched rule, and session ID — plus, when attributed, the session's identity-strategy source (`session_source`, issue #251) and the upstream name (`upstream`, issue #292; named-upstream configurations only).
3. The ticket is sent to the configured **approval channel** (dashboard, webhook, or Slack).
4. The HTTP request is held open while waiting for a decision.
5. A human approves, denies, the timeout fires, the client disconnects, or the proxy shuts down.
6. The proxy either forwards the request upstream (approved, break-glass, or timed out with `default_on_timeout: allow`) or returns a structured error (`denied`, `timeout` with `default_on_timeout: deny`, `client_disconnected`, or `shutdown_cancelled`).

The payload on the ticket is the payload that runs. The proxy freezes
`tools/call` params with a deep copy at entry, so a caller that rewrites
its arguments while a ticket is pending changes nothing: the call the
approver sees is the call that was evaluated, the call that forwards on
approval, and the call the audit record preserves. Params that cannot be
deep-copied are rejected outright with an invalid-params error whose
message reads `tools/call params must be JSON-serializable`.

The resolution is recorded in the [audit trail](./audit.md) on the tool call's audit record (`approval_status`, `approved_by`, `approval_wait_ms`, and — when there is a denial reason or an escalation — an `evidence_chain.approval` block with those details). The ticket itself is held in memory only — it stays queryable through the approvals REST API and dashboard for up to an hour after resolution, then it is cleaned up. Resolved tickets keep at most 1 MiB of arguments between them: past that the earliest resolved are dropped first, and one whose own arguments are larger is dropped as soon as it resolves. Pending tickets are never dropped, and the audit record is unaffected.

## Channels

Helio supports three approval channel types. You can configure multiple channels — each rule specifies which channel to use via the `approval.channel` field. A channel can also set an optional `name`; `approval.channel` (and escalation `delegates`) reference a channel by its `name` when one is set, or by its `type` otherwise — which is what lets two channels of the same type coexist. A channel that sets `name` is reachable ONLY by that name (referencing its bare type is rejected at validation, since no channel would answer to it at runtime).

### Dashboard

The dashboard channel requires no additional configuration. Approval tickets appear in the dashboard's Approvals tab and can be resolved via the UI or REST API.

```yaml
approval:
  channels:
    - type: dashboard
```

The dashboard channel is always available as a fallback, even if other channels are configured.

Because the dashboard's approvals API is the only surface that can resolve
dashboard-routed tickets, dashboard-routed approvals require the dashboard
server. Startup validation rejects `dashboard.enabled: false` combined with
any dashboard-routed rule or budget approval — explicit
`approval.channel`, a viable escalation delegate, or the
no-`approval`-block fallback — and with
`policies.flag_destructive: require_approval` or
`policies.on_tool_drift: require_approval`, whose escalation tickets always
use the dashboard channel. Route the approval to a Slack channel to run
without the dashboard. Rules matching only on sideband `match.metadata` are
exempt: their tickets are adapter-resolved and never notify a channel.

### Webhook

The webhook channel sends an HTTP POST notification to an external URL when an approval is requested. The external system is expected to call back to the proxy's REST API to resolve the ticket.

```yaml
approval:
  channels:
    - type: webhook
      url: 'https://your-system.example.com/helio-approvals'
      secret: 'your-hmac-secret' # Optional
```

**Notification payload:**

```json
{
  "event": "approval_requested",
  "ticket": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "tool_name": "delete_record",
    "tool_input": { "id": "123" },
    "matched_rule": "approve-deletes",
    "rule_index": 0,
    "channel_name": "webhook",
    "session_id": "session-abc",
    "session_source": "header",
    "requested_at": "2026-04-09T12:00:00.000Z",
    "timeout_at": "2026-04-09T12:05:00.000Z",
    "timeout_ms": 300000,
    "status": "pending",
    "notification_failures": []
  }
}
```

The attribution fields and the context fields are optional-absent: `session_source` appears whenever a session identity resolved, `upstream` appears only once named upstreams are configured, `breached_budgets` only on a budget ticket, and `tool_drift` only when the tool was drifted (see [Drift-Escalated Tickets](#drift-escalated-tickets)). An unattributed ticket omits the keys rather than sending null.

**HMAC signing:** When `secret` is configured, the request includes an `x-helio-signature` header with the format `sha256=<hex_digest>`. The signature is computed as HMAC-SHA256 over the JSON request body using the configured secret.

**Callback:** The external system resolves the ticket by calling the proxy's REST API on the dashboard sideband port (default `127.0.0.1:3100`), with an `Authorization: Bearer <secret>` header:

- `POST /api/approvals/:id/approve` with `{ "approved_by": "alice" }`
- `POST /api/approvals/:id/deny` with `{ "denied_by": "bob", "reason": "Too risky" }`

> **Note:** Webhook notification errors are logged but never block the approval flow. The ticket remains resolvable via the REST API regardless of whether the webhook delivery succeeds.

> **Note:** The sideband binds to `127.0.0.1` by default, which an external system cannot reach. If the callback comes from another host, set `dashboard.host` to a reachable interface — Helio warns at startup when a webhook channel is configured against a loopback-bound sideband. The dashboard must also stay enabled while a webhook channel is configured (`dashboard.enabled: false` plus a webhook channel is a startup error).

#### Email approvals via webhook relay

Helio does not include a native email approval channel. To deliver approvals by email, point a `webhook` channel at a small relay that you operate, which sends the email and calls Helio back.

A typical relay flow is:

1. Receive the webhook `approval_requested` payload and check its `x-helio-signature` header (see **HMAC signing** above).
2. Send an email with the ticket summary and a link to a page on the relay. Put a random, single-use token in the link that expires at the ticket's `timeout_at`, never the API secret.
3. When the recipient opens the link, show the ticket with **Approve** and **Deny** buttons. Opening the link must not decide anything: mail scanners and link previews open links on their own, and would approve the call.
4. When the recipient presses a button, have the relay call the dashboard callback API with `Authorization: Bearer <secret>`, naming the person who decided:
   - `POST /api/approvals/:id/approve` with `{ "approved_by": "alice@example.com" }`
   - `POST /api/approvals/:id/deny` with `{ "denied_by": "alice@example.com", "reason": "Denied from email" }`
5. Show the result that Helio returned. A `200` means the decision was recorded. A `409` means it was not, for example because the ticket was already resolved or had timed out.

Keep the API secret on the relay only. It is the full operator credential, which also covers break-glass and the kill switch. The audit trail records the name the relay sends, so the relay must check who is acting.

Approvals time out after 300 seconds by default, which is short for email. Set a longer `approval.timeout` on the rules that use this channel, and make sure the MCP client waits that long. The arguments in `tool_input` can hold sensitive data, so choose what the email includes.

### Slack

The Slack channel sends a Block Kit message with interactive Approve and Deny buttons to a Slack channel. When a user clicks a button, Helio resolves the ticket and updates the message with the result. The card shows the arguments as JSON up to 2,000 characters; a longer value ends with an ellipsis, and the section is kept under Slack's 3,000-character limit.

> **Slack deny does not capture a denial reason.** The router supports optional denial reasons (`denial_reason` in the JSON-RPC error response; a supplied reason is also stored on the ticket and in the audit record's `evidence_chain.approval`), but Slack button clicks have no free-text input, so Slack-resolved denials always return `denial_reason: null` to the caller. The dashboard's deny modal does capture a reason. A future Slack modal flow could capture reasons too — tracked as a follow-up.

```yaml
approval:
  channels:
    - type: slack
      bot_token: '${HELIO_SLACK_BOT_TOKEN}'
      signing_secret: '${HELIO_SLACK_SIGNING_SECRET}'
      channel: '${HELIO_SLACK_CHANNEL}'
```

See [Slack App Setup](#slack-app-setup) below for a step-by-step guide.

## Slack App Setup

### 1. Create the Slack App

Go to [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App** > **From scratch**.

- **App Name:** `Helio Approvals` (or any name you prefer)
- **Workspace:** Select the workspace where approvals should be routed

### 2. Configure Bot Permissions

Navigate to **OAuth & Permissions** and add these **Bot Token Scopes**:

| Scope        | Purpose                                                                          |
| ------------ | -------------------------------------------------------------------------------- |
| `chat:write` | Post approval messages and update them after approve/deny (covers `chat.update`) |

### 3. Install to Workspace

Click **Install to Workspace** and authorize the app. Copy the **Bot User OAuth Token** — it starts with `xoxb-`.

### 4. Get the Signing Secret

Go to **Basic Information** and copy the **Signing Secret**. This is used to verify that incoming action callbacks are genuinely from Slack.

### 5. Set Up the Approval Channel

1. Create a channel (e.g. `#agent-approvals`) or use an existing one.
2. Invite the bot: type `/invite @Helio Approvals` in the channel.
3. Get the channel ID: right-click the channel name > **View channel details** > copy the ID at the bottom (starts with `C`).

### 6. Enable Interactivity

Navigate to **Interactivity & Shortcuts** and toggle **Interactivity** on.

Set the **Request URL** to:

```
http://<your-host>:3000/slack/actions
```

This is the endpoint where Slack sends button click callbacks. The proxy verifies each callback using the signing secret and constant-time comparison to prevent timing attacks.

Security behavior on callback verification failures:

- Helio returns `401 { "error": "Unauthorized" }` for all failed Slack callback auth checks (missing headers, malformed timestamp, stale timestamp, or invalid signature).
- Helio logs an operator-facing warning line to stderr with normalized rejection metadata (`reason=...`, source hint, and timestamp/signature presence flags).
- The response body is intentionally opaque so external callers cannot distinguish which auth gate failed.

> **Note:** For local development, you need a tunnel to expose the proxy to Slack. Use [ngrok](https://ngrok.com) or a similar tool:
>
> ```bash
> ngrok http 3000
> # Use the https URL as the Request URL: https://abc123.ngrok.io/slack/actions
> ```

### 7. Configure helio.yaml

Add the Slack channel to your configuration using environment variables for secrets:

```yaml
approval:
  timeout: '300s'
  default_on_timeout: deny
  channels:
    - type: slack
      bot_token: '${HELIO_SLACK_BOT_TOKEN}'
      signing_secret: '${HELIO_SLACK_SIGNING_SECRET}'
      channel: '${HELIO_SLACK_CHANNEL}'
    - type: dashboard # Fallback
```

Set the environment variables before starting the proxy:

```bash
export HELIO_SLACK_BOT_TOKEN="xoxb-your-bot-token"
export HELIO_SLACK_SIGNING_SECRET="your-signing-secret"
export HELIO_SLACK_CHANNEL="C0123456789"
# Required because any `require_approval` rule also needs `dashboard.api_secret`.
# Generate fresh with `openssl rand -hex 32` and reference it from helio.yaml as
# `dashboard.api_secret: '${HELIO_DASHBOARD_SECRET}'`. See "Authentication" below.
export HELIO_DASHBOARD_SECRET="$(openssl rand -hex 32)"
```

Or use a `.env` file with your preferred env loading tool. The `examples/slack-approvals/` bundle is a complete, runnable reference for this layout — `.env.example` lists all four variables, `helio.yaml` interpolates each one, and `pnpm start` validates that they are set before launching.

## Timeout Behavior

Every approval request has a timeout. When the timeout fires naturally, the ticket status becomes `timeout`, and then `default_on_timeout` decides whether Helio forwards or blocks:

```yaml
approval:
  timeout: '300s' # 5 minutes (default)
  default_on_timeout: deny # deny (default) or allow
```

- `default_on_timeout: deny` returns `approval_timeout` self-repair feedback to the caller.
- `default_on_timeout: allow` forwards the original `tools/call` upstream after the timeout elapses.
- In both modes, the approval ticket status remains `timeout` (for audit/SSE consistency).
- Exception: [budget break-glass tickets](#budget-break-glass-tickets) always fail closed on timeout — `default_on_timeout: allow` never applies to money gates.

You can override the timeout per rule:

```yaml
- name: approve-payments
  match:
    tool: 'create_payment'
  action: require_approval
  approval:
    channel: slack
    timeout: '600s' # 10 minutes for payment approvals
```

When `default_on_timeout: deny`, the agent receives self-repair feedback:

```json
{
  "error": {
    "data": {
      "reason": "approval_timeout",
      "timeout_seconds": 300,
      "suggestion": "Approval request timed out after 300s. Try again or contact an approver directly.",
      "retry_allowed": true
    }
  }
}
```

The `data` object also carries `blocked`, `rule`, `rule_index`, and `action`; the fields above are the ones agents typically act on.

If the downstream client disconnects while a request is pending approval, Helio resolves the ticket as `client_disconnected` and does not forward the request upstream.

If the proxy receives SIGTERM while requests are still waiting for approval, Helio resolves those held requests as `shutdown_cancelled` with a deterministic blocked response:

```json
{
  "error": {
    "data": {
      "reason": "shutdown_cancelled",
      "suggestion": "The proxy was shut down while this request was awaiting approval (for example during deploy/restart). Retry once the proxy is healthy.",
      "retry_allowed": true
    }
  }
}
```

As with the timeout example, the `data` object also carries `blocked`, `rule`, `rule_index`, and `action`.

This shutdown path is intentionally fail-closed and does not use `default_on_timeout`.

An operator's [kill switch](./kill-switch.md) freezes every pending ticket instead of resolving it: the timeout and escalation timers stop with the time they have left, `approve`, `deny` and `break-glass` answer `409 kill_switch_active` (a Slack button press updates the message to say so and keeps its buttons), and on resume every clock continues with its remaining time. A kill never turns a pending ticket into a timeout denial, and it never produces `client_disconnected` or `shutdown_cancelled` itself: a real client abort still settles at once while killed, and a real shutdown still cancels. The approvals list shows the pre-kill `timeout_at` while killed and the shifted deadline after the resume.

## Escalation

If an approval hasn't been resolved within a specified time, Helio can escalate by re-notifying the channel or notifying additional channels:

```yaml
- name: approve-high-value
  match:
    tool: 'create_payment'
    input:
      '$.amount':
        gt: 1000
  action: require_approval
  approval:
    channel: slack
    timeout: '600s'
    escalation_after: '300s' # Escalate after 5 minutes
    delegates: ['webhook'] # Notify webhook channel on escalation
```

- `escalation_after` must be shorter than `timeout` to fire before the ticket times out.
- `delegates` is an array of channel names to notify on escalation. If omitted, the primary channel is re-notified.
- Delegate values must reference configured approval channel `name`s (or channel `type`s such as `webhook` / `slack` / `dashboard`). Unknown delegate references are startup-fatal validation errors.
- Escalation updates the ticket with `escalated_at` and `escalated_to` fields, visible in the dashboard and on `GET /api/approvals/:id` while the ticket is retained. Both fields are also recorded durably on the call's audit record under `evidence_chain.approval`.

Timeouts also emit the same `approval_resolved` dashboard SSE event path used by manual approve/deny/break-glass resolution, so operator dashboards stay state-consistent across all resolution outcomes.

## Break-Glass Override

For emergency situations, a break-glass override force-approves a ticket regardless of normal approval flow. This is designed for urgent production incidents where waiting for standard approval isn't feasible.

```bash
curl -s -X POST http://localhost:3100/api/approvals/<ticket-id>/break-glass \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <secret>' \
  -d '{"approved_by": "admin", "reason": "Emergency: production incident P1-2345"}' | jq
```

Break-glass overrides:

- Require a **reason** (mandatory, cannot be empty).
- Are prominently **flagged in the audit trail** with the reason.
- Are available via the REST API and the dashboard.

### Why Break-Glass Is Dashboard-Only

Break-glass is intentionally not exposed as a button on chat-channel approval messages (Slack, etc.). The omission is a deliberate trade-off, not an oversight:

- **Authentication boundary.** Dashboard break-glass requires the `dashboard.api_secret` bearer credential, which is held by operators. Chat-channel membership is granted casually (observers, contractors, on-call rotations), and Slack's HMAC signature only proves a callback came from Slack — not that the clicker is authorized to bypass approval flow. Putting break-glass behind an explicit operator credential keeps the privilege boundary aligned with credential issuance, not channel membership.
- **Friction-by-design for privileged actions.** Approve and Deny are many-eyes review actions where chat is the right surface. Break-glass _force-approves_ — bypassing the entire flow — and is meant to be a deliberate, visible act. Login → navigate → confirm modal → type reason is friction by design, not a UX flaw.
- **Reason quality.** Break-glass requires a substantive reason, which is the audit record's most valuable field. Forcing the reason through a dashboard form (rather than a chat-side modal under incident pressure) tends to produce more useful audit text.

This is a defensible default for early deployments, but it does have real cost during 24/7 incident workflows where the on-call engineer is in chat (often on mobile) rather than at a dashboard. A future Slack break-glass surface would need: an operator-allowlist of Slack user IDs, a forced reason modal, and a confirmation step before submission. None of that exists today; track this as a known trade-off, not a missing feature.

## Budget Break-Glass Tickets

A [budget](./policies.md#cross-tool-spend-budgets) with `on_exceed: require_approval` turns a breach into an approval instead of a denial. (This is a different mechanism from the break-glass _override_ above, which force-approves an existing ticket; a budget break-glass ticket is an ordinary ticket that happens to gate money.)

One call raises **one composite ticket** no matter how many budgets it breached. The ticket carries a `breached_budgets` array — one entry per breached budget with `name`, `limit`, `spent`, `attempted_amount`, `currency`, and `window` — which every surface shows: the dashboard and webhook payloads serialize it verbatim, and Slack messages render a "Breached budgets" section. Approving the ticket approves every listed overage at once; there is never a per-budget decision.

Ticket routing is deterministic:

- A **budget-only ticket** (the matched rule allowed the call; only the money gate objected) takes the breached budget's `approval` config. When several breached budgets carry different configs, the **first breached budget in config order** wins: one ticket means one channel. A budget without an `approval` block falls back to the dashboard channel and the global `approval.timeout`. The matched rule's `approval` config never applies to a budget ticket. Scope per door: on the MCP door the full config applies (channel, timeout, delegates, escalation); on the sideband the ticket is native (`channel_name: native:<origin>`, resolved by the adapter's own UI, never notified through Helio channels), so only the selected config's **timeout** takes effect there.
- On the **MCP door**, a rule-level approval plus a budget breach are **two sequential human decisions**: the rule ticket resolves first (per the execution order), and only then does the budget gate raise its own ticket. Both are attributed on the one audit record — the `approval_status`/`approved_by` columns keep their rule-gate meaning, and the budget decision is recorded unconditionally under `evidence_chain.budget_approval` (`ticket_id`, `status`, `resolved_by`, plus `denial_reason`/escalation fields when present). On a budget-only ticket the columns carry the budget decision itself.
- On the **sideband**, the two gates merge into the call's single native ticket — see [the adapter API](./adapter-api.md#approvals) for that contract; the merged ticket takes the RULE's approval timeout.

Semantics that deviate from rule approvals, by design:

- **Timeout always fails closed.** `approval.default_on_timeout: allow` never applies to a ticket carrying `breached_budgets` — a timeout-allow would forward an unapproved overage. Money gates do not fail open.
- **Scope-once.** Approval covers exactly this call's overage. No standing grant exists (`scope: "always"` on a sideband resolve is inert for budget-context tickets — the next identical call breaches again). This pins the issue #127 interaction.
- **Deny wins.** If one call simultaneously breaches an `on_exceed: deny` budget and a `require_approval` budget, the call is denied outright and no ticket is raised.

On approval, the overage is recorded on every breached budget as `kind: approved_overage` (ledger row and the audit record's `evidence_chain.budgets[].kind`) — unbreached budgets the same call matched record plain `spend` in the same atomic batch — and only then does the call forward. The approval is authoritative: nothing is re-checked after the human decides, so a rule-level rate/spend counter peeked before the wait also records unconditionally on approval — it can go past its limit for that one approved call (the counter stays truthful, and the next unapproved call is blocked by the exhausted counter). A denial, timeout, disconnect, or shutdown records nothing on any budget or rule counter — on the MCP door unconditionally, and on the sideband whenever the adapter honors the decision (`not_executed`); a sideband host that executes anyway commits the spend as plain `spend` with the denied/timeout status on the record (the documented TOCTOU caveat). The blocked response reuses the budget feedback shape: `reason: budget_exceeded` with a `budgets` array listing every breach, plus `denied_by`/`denial_reason` or `timeout_seconds`.

## Drift-Escalated Tickets

A ticket raised for a call whose tool definition changed since Helio baselined it (see [tool definition drift](./policies.md#tool-definition-drift)) carries a `tool_drift` field, so the approver sees what changed before saying yes. The field appears on every ticket a drifted call raises, whatever escalated the call:

- the drift gate itself, under `on_tool_drift: require_approval`;
- a `require_approval` rule matching a drifted tool, under `on_tool_drift: log`;
- a budget break-glass ticket on a drifted tool, including the second ticket a drifted call raises on the MCP door after the gate's or the rule's ticket resolves;
- a `flag_destructive: require_approval` escalation on a drifted tool under `log`.

**Shape.** `tool_drift` is `{ "changes": [...], "mode": "require_approval" | "log" }`. Each entry of `changes` names an `aspect` from the closed list `annotations`, `inputSchema`, `description`, `outputSchema`, `title`, `duplicate`, `other`, with the `baseline` value Helio holds and the `current` value the upstream now serves. A side the tool gained or dropped is absent from the entry on the wire (a tool that gained an `inputSchema` has no `baseline` key on that entry); a JSON `null` side is present. The changes are a snapshot taken when the ticket was created: a later `tools/list` never rewrites a held ticket, and a second ticket of the same call carries the changes the decision saw, not those of a list that landed while the first ticket was held. `mode` is the CALL's `on_tool_drift` mode and is identical on every ticket the call raises. A `block` mode never reaches a ticket, since the gate denies the call first.

**Reading the hold.** `mode` alone cannot say which gate holds a given ticket: a drift gate ticket and the budget ticket that follows it both carry `require_approval`, and a `flag_destructive` escalation is stored nowhere on the ticket. Read the ticket's own fields instead. On the MCP door every ticket is one sequential decision, read budget-first: a ticket with `breached_budgets` is the budget's hold (any rule or gate ticket of the call already resolved, even when a `matched_rule` sits beside the budget); otherwise a `matched_rule` is the rule's hold; otherwise `mode: require_approval` is the drift gate's hold; otherwise the hold is `flag_destructive` and the drift is context. On a native (sideband) ticket one approval covers every gate present: with `breached_budgets` and a `matched_rule`, the approval covers the overage and the rule name is the rule that matched (it may be an allow rule the budget alone overrode); with `breached_budgets` and `mode: require_approval`, the approval covers the drift and the overage; without a budget, the rule and drift readings match the MCP door. Under `mode: log` the drift is always context.

**What each channel shows.** The dashboard card renders a "Definition Drift" section with the changed aspects as chips, one collapsible entry per aspect showing both sides with their byte lengths, and a caption stating the hold as read above; when both sides share their first 4,096 characters, the card opens both panes at the first difference and says where it is. Slack messages render one "Definition drift" section with the hold in its header and one line per aspect, each value cut to 160 characters, closing with a pointer to the ticket's full values. The webhook payload and `GET /api/approvals` carry the field verbatim, with no cap: a large schema that changed puts kilobytes of JSON on the ticket.

Approving a drift ticket never accepts the changed definition as the new baseline; only [`helio baseline accept`](./policies.md#baselines-across-restarts) does, so the next call to the tool is drifted again. On the MCP door the tool runs after an approved drift ticket only when no budget ticket follows it; a denied budget ticket blocks the call.

## REST API Reference

The approval REST API is served exclusively on the dashboard sideband
port (default `127.0.0.1:3100`). It is **not** mounted on the main MCP
port — that separation is what prevents an agent speaking `/mcp` from
self-approving its own pending tickets.

| Method | Endpoint                         | Description                          |
| ------ | -------------------------------- | ------------------------------------ |
| GET    | `/api/approvals`                 | List tickets. Paginated — see below. |
| GET    | `/api/approvals/:id`             | Get a single ticket.                 |
| POST   | `/api/approvals/:id/approve`     | Approve a ticket.                    |
| POST   | `/api/approvals/:id/deny`        | Deny a ticket.                       |
| POST   | `/api/approvals/:id/break-glass` | Force-approve with audit flag.       |

### GET /api/approvals

Query parameters (all optional):

- `status` — filter by `pending` / `approved` / `denied` / `timeout` / `break_glass` / `client_disconnected` / `shutdown_cancelled` / `cancelled`.
- `limit` — page size. Defaults to `50`. Clamped to `[1, 1000]`.
- `offset` — number of tickets to skip. Defaults to `0`.

Invalid `status` values are treated as unset (no status filter), not as a `400`.

Tickets are returned newest-first by `requested_at`, so `offset=0` always points at the most recent page regardless of queue depth. The response envelope is:

```json
{
  "data": [
    /* ApprovalTicket[] */
  ],
  "total": 42,
  "limit": 50,
  "offset": 0
}
```

`total` reflects the full count after the `status` filter is applied, before pagination — use it to drive "showing N of M" affordances in operator tooling. The `data` key is the canonical list envelope shared by every paginated sideband endpoint; see [Sideband API reference](./sideband-api.md) for the full convention.

### POST /api/approvals/:id/approve

```json
{ "approved_by": "alice" }
```

### POST /api/approvals/:id/deny

```json
{ "denied_by": "bob", "reason": "Suspicious activity" }
```

The `reason` field is optional.

### POST /api/approvals/:id/break-glass

```json
{ "approved_by": "admin", "reason": "Emergency override needed" }
```

Both `approved_by` and `reason` are required.

**Error responses:**

- `400` — Invalid JSON body or failed validation (for example a missing `approved_by`).
- `404` — Ticket not found.
- `409` — Ticket already resolved (returns current status).
- `409` — Adapter-owned ticket: `{ "error": "native_ticket", "resolve_in": "<origin>" }`.
- `409`: the [kill switch](./kill-switch.md) is active, `{ "error": "kill_switch_active", "suggestion": "resume Helio first; the ticket keeps its remaining time" }`, answered before the ticket lookup.

Tickets created by a host adapter through the [sideband](./sideband-api.md) governance flow appear in the same listings with a `native:<origin>` channel name. The `/api/approvals/*` endpoints cannot resolve them — the decision belongs to the adapter's own approval UI, which reports it back through the sideband — so `approve` / `deny` / `break-glass` return the `native_ticket` error above, and a dismissed adapter dialog resolves the ticket as `cancelled`.

Unknown paths under `/api/*` (e.g. a typo in the endpoint name) return a JSON `404` with an `error` field — never HTML. A typo on the sideband always surfaces as a parseable error payload rather than an HTML blob that could trick a client into thinking the endpoint silently succeeded.

### Authentication

Helio requires `dashboard.api_secret` whenever any rule uses `require_approval`,
or `policies.flag_destructive: require_approval` or
`policies.on_tool_drift: require_approval` is set. The proxy refuses to start
(or hot-reload) if the secret is missing.

Generate a secret and its digest with:

```
helio secret
```

It prints two lines, `secret: <64 hex characters>` and
`digest: sha256:<64 hex characters>`. Store the `digest:` value under
`dashboard.api_secret` in your `helio.yaml` and keep the `secret:` value in
your password manager; it is the value you present. A plaintext value in the
file still works and draws a startup warning. The secret supports two
authenticated access modes on protected `/api/*` endpoints (everything except
`/api/health`, `/api/auth/session`, and `/api/auth/logout`):

- browser operator flow: unlock dashboard via `POST /api/auth/session`, then use HttpOnly session cookie auth
- machine/client flow: send `Authorization: Bearer <secret>`

Both modes cover approval mutations (`approve`, `deny`, `break-glass`) and
operator reads (list tickets, get ticket, audit feed, evidence state, limits, analytics).
Bearer example:

```
Authorization: Bearer <secret>
```

`helio init` generates a secret automatically on the first run, prints it
once to stderr, and writes only its digest into the scaffolded `helio.yaml`.

## See Also

- [Sideband API Reference](./sideband-api.md) — Complete reference for every `/api/*` endpoint exposed on the dashboard sideband, including the approval subset documented above
- [Slack Approvals Example](../examples/slack-approvals/) — Runnable example with Slack integration
- [Policy Guide](./policies.md) — `require_approval` action and rule configuration
- [Audit Trail](./audit.md) — How approval decisions are recorded
- [Configuration Reference](./configuration.md#approval) — Approval config fields and defaults
