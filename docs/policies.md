# Policy Guide

Helio's policy engine evaluates every `tools/call` request against an ordered list of rules before deciding whether to forward, block, or escalate the call. Policies are defined in `helio.yaml` and hot-reload without restarting the proxy — rate and spend limit buckets survive a benign reload as long as the underlying rule config is unchanged (see [Hot Reload](./configuration.md#hot-reload)). Operators who want zero live-state movement on config writes can pin the policy with `helio start --no-hot-reload` or `policies.hot_reload: false`.

## How Policies Work

1. When a `tools/call` request arrives, the proxy builds a context from the tool name, MCP annotations, input arguments, and configured environment.
2. Rules are evaluated **in order**. The first rule whose match conditions are satisfied determines the action.
3. If no rule matches, the `policies.default` action applies (`allow` or `deny`).

This is a **first-match-wins** model. Rule order matters — put more specific rules before general ones.

Policy evaluation is synchronous and typically completes in under 1ms.

## Rule Structure

Each rule in the `policies.rules` array has this structure:

```yaml
policies:
  rules:
    - name: rule-name # Optional label for audit and error messages
      match: # Conditions (all must be true)
        tool: 'send_*' # Glob pattern on tool name
        annotations: # MCP annotation hints
          destructiveHint: true
        input: # Conditions on tool arguments
          '$.amount':
            gt: 1000
        environment: production # Match environment label
      action: deny # What to do: allow | deny | require_approval | rate_limit | spend_limit | dry_run
      approval: # Optional; if omitted, falls back to dashboard + global timeout
        channel: slack
        timeout: '600s'
      evidence: # Require evidence before allowing
        requires: ['order_lookup']
      requires: ['verify_customer'] # Require prior tool calls
      limits: # Rate or spend limit config
        max_calls: 100
        window: '1h'
      feedback: # Custom message for blocked and gated actions
        message: 'This action is blocked.'
        suggestion: 'Try a different approach.'
```

## Match Conditions

All conditions within a `match` block are **AND-combined** — every specified condition must be true for the rule to match. Omitted conditions are ignored (they don't constrain the match).

### tool

Match by tool name using glob patterns (powered by [picomatch](https://github.com/micromatch/picomatch)):

```yaml
match:
  tool: 'send_email' # Exact match
```

```yaml
match:
  tool: 'send_*' # Wildcard suffix
```

```yaml
match:
  tool: 'stripe.*' # Dot-separated namespace
```

```yaml
match:
  tool: '*' # Match any tool
```

`*` or `**` on its own matches every tool. Inside a longer glob, `*` stops at a slash, and `**` crosses slashes only when it stands alone between them:

| Glob          | Matches                                       | Does not match             |
| ------------- | --------------------------------------------- | -------------------------- |
| `delete_*`    | `delete_user`                                 | `team/delete_user`         |
| `**/delete_*` | `delete_user`, `team/delete_user`             | `team/undelete_user`       |
| `**delete_*`  | `delete_user`, `undelete_user`                | `team/delete_user`         |
| `github/*`    | `github/create_issue`                         | `github/issues/create`     |
| `github/**`   | `github/create_issue`, `github/issues/create` | `team/github/create_issue` |

Names are matched exactly as they are sent. A name with an extra slash, such as `/delete_user` or `team//delete_user`, is a different name, and so is one in another case. If an upstream might treat such names as the same tool, use `default: deny`. The same holds for the package `name` in install rules and the `tool` in budget contributors.

### annotations

Match by [MCP tool annotations](https://spec.modelcontextprotocol.io/specification/2025-03-26/server/tools/#annotations) — metadata hints that describe a tool's behavior:

```yaml
match:
  annotations:
    destructiveHint: true
```

Four annotation hints are available:

| Hint              | Description                              | MCP Default |
| ----------------- | ---------------------------------------- | ----------- |
| `readOnlyHint`    | Tool only reads data, no side effects    | `false`     |
| `destructiveHint` | Tool can destructively modify state      | **`true`**  |
| `idempotentHint`  | Safe to call repeatedly with same args   | `false`     |
| `openWorldHint`   | Tool can affect systems beyond its scope | `true`      |

> **Important:** The MCP spec defaults `destructiveHint` to `true` when a tool does not explicitly set it. This means a rule matching `destructiveHint: true` will match _most_ tools unless they explicitly opt out with `destructiveHint: false`. A present `readOnlyHint: true` does not cancel an omitted `destructiveHint`: Helio reads each hint on its own, so a tool that sets only `readOnlyHint: true` still matches `destructiveHint: true`. Always set annotations explicitly on your MCP server tools. `helio scan` prints, per tool, whether each hint was set by the server or is this default ([Scanning an upstream](#scanning-an-upstream-helio-scan)).
>
> Helio startup now auto-primes annotations with a synthetic upstream `tools/list`. If upstream is temporarily unavailable, Helio retries priming in the background. Until priming succeeds, annotation checks intentionally remain fail-closed using these MCP defaults.

Only specify the annotations you want to match on. Omitted annotations are not checked:

```yaml
# Matches tools that are read-only, regardless of other annotations
match:
  annotations:
    readOnlyHint: true
```

### input

Match on tool call arguments using dot-path notation and comparison operators:

```yaml
match:
  input:
    '$.amount':
      gt: 1000
```

**Path syntax:** Use `$.field` or just `field` to reference top-level arguments. Nested paths work with dots: `$.user.name`, `$.payment.currency`.

**Operators:**

| Operator   | Type   | Description              | Example                    |
| ---------- | ------ | ------------------------ | -------------------------- |
| `eq`       | any    | Strict equality          | `eq: "GBP"`                |
| `neq`      | any    | Strict inequality        | `neq: "internal"`          |
| `gt`       | number | Greater than             | `gt: 1000`                 |
| `gte`      | number | Greater than or equal    | `gte: 0`                   |
| `lt`       | number | Less than                | `lt: 10000`                |
| `lte`      | number | Less than or equal       | `lte: 500`                 |
| `contains` | string | Substring match          | `contains: "@example.com"` |
| `regex`    | string | Regular expression match | `regex: "^admin_"`         |

A `neq` condition matches only when the field is present; an absent field does not satisfy `neq`.

#### Slow patterns

Some regexes and globs take far longer on some values than on others. Helio refuses a config whose `regex` has nested quantifiers, such as `(a+)+$`, but that check does not find every slow pattern and does not look at globs. So matching also has a time limit: when evaluating a call against the rules, or against the budgets, takes more than 100 ms, the call is refused, whatever the rules or `policies.default` say. A call is refused the same way when a pattern fails on its value, or when Helio has too few free file descriptors to keep the time limit. The proxy's log says which of these happened and, for the first two, names the rule or budget to fix. So does the audit record: `evidence_chain.match_stopped` for a rule, or `reason: "match_stopped"` with a `cause` in a budget's block.

To keep a pattern fast:

- Write a repeated choice as one character class: `^[a-z\d]+$`, not `^([a-z]+|\d)+$`.
- Anchor a regex at the start with `^`, or use `contains` to look for a fixed text.
- Use at most one `.*` in a regex. With two, a regex anchored at the start is still slow.
- Use one `*` in a glob, and list other tools in rules of their own.

Multiple conditions on the same or different fields are AND-combined:

```yaml
# Amount between 100 and 10,000 (inclusive) in GBP
match:
  input:
    '$.amount':
      gte: 100
      lte: 10000
    '$.currency':
      eq: 'GBP'
```

### environment

Match against the `environment` label set in the top-level config. This is an exact, case-sensitive string match:

```yaml
# Only match in production
environment: production

policies:
  rules:
    - name: prod-deny-destructive
      match:
        annotations:
          destructiveHint: true
        environment: production
      action: deny
```

`match.environment` is only valid when top-level `environment` is configured. If you define env-scoped rules without setting top-level `environment`, Helio rejects the config at startup, on `helio validate`, and during hot-reload.

Changing top-level `environment` on a running process is restart-required. Hot-reload keeps the startup environment label and logs a restart warning.

### upstreams

Match calls routed through specific named upstreams. The value is a non-empty list of exact upstream names — no globs. The rule matches when the call arrived through any door named in the list (OR within the list), AND-combined with the rest of the `match` block. Like `match.environment` above, the condition is only valid when the top-level context exists — here the named [`upstreams:`](./configuration.md#upstreams) list, which the fragment carries:

```yaml
upstreams:
  - name: files
    url: 'http://localhost:8081/mcp'
  - name: payments
    url: 'http://localhost:8082/mcp'

policies:
  rules:
    - name: deny-payments-writes
      match:
        upstreams: [payments]
        annotations:
          destructiveHint: true
      action: deny
```

Upstream attribution exists only on the MCP path — a call that came through `/mcp/<name>` or `/sse/<name>` — so a rule with `match.upstreams` is **inert on the sideband path**: it never matches there and is skipped, not denied (the mirror image of `match.metadata`, below, which is inert on the MCP path).

Validation enforces these semantics instead of letting a dead rule sit silently. Each rejection below fires at startup, on `helio validate`, and during hot-reload.

A `match.upstreams` rule in a singular-mode config:

```
  policies.rules.0.match.upstreams: Rule sets match.upstreams but the config declares a single "upstream:", which has no name on purpose. Upstream-scoped rules require the named "upstreams:" list.
```

A name no configured upstream carries:

```
  policies.rules.0.match.upstreams.0: Rule names upstream "search" in match.upstreams but no configured upstream has that name. Every entry must name an upstream from the upstreams: list.
```

An empty list (`match.upstreams: []`) is rejected with `match.upstreams must name at least one upstream — an empty list matches nothing.`

Combining `match.upstreams` with `match.metadata` — the two conditions live on different paths, so the rule could never match:

```
  policies.rules.0.match.upstreams: match.upstreams cannot be combined with match.metadata — metadata rules only match on the sideband (host) path and upstream-scoped rules only on the MCP path, so the combination can never match. Split it into two rules.
```

Keying an upstream-scoped rule's limits by `sender_id` — senders exist only on the sideband, upstream scoping only on the MCP path. This rejection co-fires with the pre-existing rule that `sender_id` keys require the SDK sideband, so a config without `sdk.enabled: true` reports both:

```
  policies.rules.0.limits.key: limits.key "sender_id" requires the SDK sideband (sdk.enabled: true) — sender_id is supplied by hook adapters and is absent on the MCP path.
  policies.rules.0.limits.key: limits.key "sender_id" cannot be combined with match.upstreams — an upstream-scoped rule only matches on the MCP path, where sender_id is absent and the key would silently collapse to tool scope.
```

Budget contributors accept the same `upstreams` list in their `match` blocks, with the same validation — see [Scoping contributors by upstream](./configuration.md#scoping-contributors-by-upstream).

### metadata

Match against the adapter-supplied **context** of a call — who sent it, in which channel, and so on. This is populated only on the **host-enforced (sideband) path** (see the [Adapter Governance API](./adapter-api.md)); MCP requests carry no metadata, so a rule with `match.metadata` is **inert on the MCP path** (it never matches there, and is skipped — not denied).

Well-known keys: `channel_id`, `sender_id`, `sender_name`, `conversation_id`, and the virtual `agent_id` (read from the request's `agent_id` field, not the metadata object). Any other adapter-supplied key can be matched too.

Each key takes either a bare string (exact match) or an operator object using the string operators `eq`, `neq`, `contains`, `regex`:

```yaml
policies:
  rules:
    # Block one Slack channel outright
    - name: no-prod-channel
      match:
        metadata:
          channel_id: 'C_PROD'
      action: deny

    # Require approval for a specific sender pattern, agent-scoped
    - name: external-senders
      match:
        metadata:
          sender_id: { regex: '^EXT-' }
          agent_id: 'support-bot'
      action: require_approval
      approval:
        channel: slack
```

All metadata conditions are AND-combined with each other and with the rest of the `match` block. A `regex` is compiled first (a malformed pattern is reported as invalid with the engine's reason) and then checked for nested quantifiers at load time, exactly like `match.input` regexes, and the same [time limit](#slow-patterns) applies. Because metadata is absent on the MCP path, prefer pairing a metadata `deny` rule with a separate MCP-path control if you need both doors covered.

## Actions

| Action             | Description                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `allow`            | Forward the request to the upstream MCP server and record in audit.                                             |
| `deny`             | Block the request and return structured feedback. No upstream request is made.                                  |
| `require_approval` | Hold the request and wait for human approval. See [Approval Workflows](./approvals.md).                         |
| `rate_limit`       | Allow until the call limit is exceeded, then block. Requires `limits.max_calls` and `limits.window`.            |
| `spend_limit`      | Track cumulative monetary spend and block when the rule's spend limit is exceeded. Requires `limits.max_spend`. |
| `dry_run`          | Simulate the full pipeline without forwarding to upstream. Returns what _would_ have happened.                  |

### allow

The request is forwarded to the upstream MCP server. The response is passed back to the client. An audit record is created with the policy decision, latency, and response.

### deny

The request is blocked immediately. No upstream request is made. The response is a JSON-RPC error with structured self-repair feedback:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": {
    "code": -32001,
    "message": "Destructive operations are blocked by policy.",
    "data": {
      "blocked": true,
      "reason": "policy_denied",
      "rule": "block-destructive",
      "action": "deny",
      "suggestion": "Use a non-destructive alternative.",
      "retry_allowed": false
    }
  }
}
```

The `data` object also carries `rule_index` and `policy_reason`; the fields shown above are the ones an agent typically acts on. Detect a denial by keying on `data.blocked` and `data.reason`, not on the numeric error code: `-32001` predates the MCP `2026-07-28` error-code allocation policy and is retained as grandfathered, and receivers must not assume meaning for this code.

### require_approval

The proxy holds the HTTP connection open and creates an approval ticket. The ticket is sent to the configured approval channel (dashboard, webhook, or Slack). The request waits until a human approves, denies, the timeout fires, or the client disconnects (`client_disconnected`).

Rule-level `approval` is optional. If omitted, Helio falls back to channel `dashboard` and the global timeout from top-level `approval.timeout`:

```yaml
- name: approve-writes
  match:
    annotations:
      readOnlyHint: false
  action: require_approval
  approval:
    channel: slack
    timeout: '600s'
```

See [Approval Workflows](./approvals.md) for full documentation.

### rate_limit

Allows requests up to a configured call limit within a sliding window, then blocks:

```yaml
- name: rate-limit-search
  match:
    tool: 'search_*'
  action: rate_limit
  limits:
    max_calls: 100
    window: '1h'
    key: tool
```

See [Rate Limits](#rate-limits) below.

`rate_limit` rules without `limits.max_calls` or `limits.window` are rejected at config-validate/startup time.

### spend_limit

Tracks cumulative monetary amounts extracted from tool arguments and blocks when the rule's spend limit is exceeded:

```yaml
- name: payment-spend-cap
  match:
    tool: 'create_payment'
  action: spend_limit
  limits:
    max_spend:
      field: '$.amount'
      limit: 500
      currency: USD
      window: '1h'
      key: tool
```

See [Spend Limits](#spend-limits) below.

`spend_limit` rules without `limits.max_spend` are rejected at config-validate/startup time.

### dry_run

Runs the full policy evaluation pipeline — including evidence checks, rate limit checks, and spend limit checks — but does not forward the request to the upstream server and does not consume rate limit slots or charge spend buckets.

Returns a synthetic response showing what would have happened:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"dry_run\":true,\"would_forward\":true,\"policy_decision\":\"allow\",\"matched_rule\":null,\"evidence_satisfied\":true,\"limits_ok\":true}"
      }
    ],
    "resultType": "complete"
  }
}
```

Clients on MCP `2025-06-18`, and clients on transports that predate the `MCP-Protocol-Version` header (SSE, stdio), receive the same result without the `resultType` field.

## Install-Time Policy (`deny_install`)

Hook-based adapters can scan a package/skill **before it is installed** via the sideband [`POST /install-scan`](./adapter-api.md) endpoint. Install-time rules live in their own `policies.install` block — separate from `policies.rules`, because a package has no tool name, annotations, or arguments to match on:

```yaml
policies:
  install:
    default: allow # or deny — applied when no rule matches
    rules:
      - name: block-unverified-npm
        match:
          name: 'evil-*' # glob on the package name (same engine as match.tool)
          source: npm # exact ecosystem match (npm | pip | …)
        action: deny_install
        feedback:
          message: 'This package is blocked by policy.'
      - name: gate-by-sender
        match:
          metadata: # install rules support match.metadata too
            sender_id: { regex: '^EXT-' }
        action: deny_install
```

- Rules are first-match-wins; if none match, `install.default` applies (defaults to `allow`).
- `action` is `deny_install` or `allow`. A `deny_install` outcome returns `decision: "deny"` to the adapter and records an audit row with `record_kind: install_scan` and `block_reason: install_denied`.
- When no `policies.install` block is configured, `/install-scan` stays **observational** (allows every valid request) so adapters can call it safely before any rules exist.
- Install-time policy is only reachable through the sideband; it has no effect on the MCP path.

## Rate Limits

Rate limits use a **sliding window** algorithm to track calls per key. Configure them with the `limits` block on a `rate_limit` rule:

| Field       | Type     | Required | Description                                                                                                         |
| ----------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `max_calls` | integer  | Yes      | Maximum number of calls allowed in the window.                                                                      |
| `window`    | duration | Yes      | Sliding window size (e.g. `1h`, `5m`, `30s`).                                                                       |
| `key`       | string   | No       | Aggregation scope: `tool` (default), `session`, `sender_id`, or `agent` (unsupported on MCP; falls back to `tool`). |

**Key scoping:**

- `tool` (default) — One shared limit per tool name, across all sessions. With named [`upstreams`](./configuration.md#upstreams), MCP-path buckets are keyed `upstream:<name>:tool:<t>` — one limit per (upstream, tool), so a same-named tool on two upstreams tracks two buckets — while sideband calls keep the unprefixed `tool:<t>` key. `session` keys never carry the upstream prefix.
- `session` — Each resolved [session identity](./configuration.md#session) has its own independent limit.
- `sender_id` — One limit per adapter-supplied `sender_id` (host-enforced path). Requires the SDK sideband (`sdk.enabled: true`) — Helio **rejects** the config otherwise, since a sender-keyed limit is meaningless without a sender. On the MCP path (which has no sender) it falls back to `tool` with a one-time warning.
- `agent` — Currently unsupported on MCP requests; Helio logs a warning and falls back to `tool`.

Scopes are per rule: each `rate_limit` rule tracks its own bucket within its scope (bucket keys carry a `:rule:<index>` suffix), so two rules sharing `key: session` never pool their counts — the same discrimination spend limits use.

**Important behaviors:**

- Blocked calls **do not consume** a rate limit slot. Any call that passes the limiter check consumes a slot, even if the later upstream call fails.
- Rate limit state is **in-memory** and resets when the proxy restarts.
- The sliding window is continuous, not calendar-aligned.

```yaml
- name: rate-limit-expensive-tool
  match:
    tool: 'run_query'
  action: rate_limit
  limits:
    max_calls: 10
    window: '1m'
    key: session
  feedback:
    message: 'Query rate limit exceeded.'
    suggestion: 'Wait a moment before retrying.'
```

When the limit is hit, the denied call returns structured self-repair feedback. This is the eleventh call against the rule above, captured live:

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "error": {
    "code": -32001,
    "message": "Query rate limit exceeded.",
    "data": {
      "blocked": true,
      "reason": "rate_limited",
      "rule": "rate-limit-expensive-tool",
      "rule_index": 0,
      "action": "rate_limit",
      "current_calls": 10,
      "max_calls": 10,
      "window_seconds": 60,
      "reset_at": "2026-07-21T08:44:50.970Z",
      "suggestion": "Wait a moment before retrying.",
      "retry_allowed": true
    }
  }
}
```

`reset_at` (ISO 8601) is when the oldest call ages out of the sliding window, freeing the next slot.

### When a limit cannot track another key

Callers choose their session ids, so Helio bounds how many it tracks: 10,000 keys
for every 512 MiB of heap, counted separately for rate limits, spend limits and
budget pots. A 640 MiB heap tracks 12,500 of each.

At that bound a call that needs a **new** key is refused, since a call that cannot
be counted cannot be limited. Keys already tracked go on as before, and none is
ever dropped to make room, because that would hand a caller back a limit it had
spent. The refusal is the ordinary one (`rate_limited`, `spend_limited` or
`budget_exceeded`) with `retry_allowed: true`, a `suggestion` that names the cause,
and `reason: "capacity"` in the audit record's `evidence_chain`. It raises no
break-glass ticket. Helio logs it at most once every 10 seconds, with a count.

Room returns when a key's window passes. A caller without credentials can fill the
table and so keep new sessions out for that long: keep the agent edge on loopback
or a private network, prefer short windows on `key: session`, and give Helio a
larger heap if you serve that many sessions.

## Spend Limits

Spend limits track cumulative monetary amounts extracted from tool call arguments. Configure them with `limits.max_spend`:

| Field      | Type     | Required | Description                                                                                                         |
| ---------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `field`    | string   | Yes      | JSONPath-style dot path to the amount field in tool arguments (e.g. `$.amount`).                                    |
| `limit`    | number   | Yes      | Maximum cumulative spend in the window.                                                                             |
| `currency` | string   | Yes      | Currency label for display (e.g. `USD`, `EUR`).                                                                     |
| `window`   | duration | Yes      | Sliding window size.                                                                                                |
| `key`      | string   | No       | Aggregation scope: `tool` (default), `session`, `sender_id`, or `agent` (unsupported on MCP; falls back to `tool`). |

`key: sender_id` keys the spend bucket per adapter-supplied sender (host-enforced path) and, like rate limits, requires `sdk.enabled: true` or the config is rejected.

**Important behaviors:**

- Blocked calls **do not count against** the spend bucket. Any call that passes the limiter check and is forwarded counts against the bucket, even if the later upstream call fails.
- If the configured amount field is missing or non-numeric, the call is denied with structured feedback (`reason: spend_limited`) and nothing is counted against the bucket.
- Spend limit state is **in-memory** and resets when the proxy restarts.

```yaml
- name: refund-spend-cap
  match:
    tool: 'create_refund'
  action: spend_limit
  limits:
    max_spend:
      field: '$.amount'
      limit: 200
      currency: USD
      window: '1h'
      key: session
  feedback:
    message: 'Refund spend limit exceeded for this session.'
    suggestion: 'Wait for the current window to reset or escalate to a human.'
```

A denied call returns structured self-repair feedback. This is the third $200 payment against the `limit-payments` rule ($500/1h, `key: tool`) in the [runnable spend-limits example](../examples/spend-limits/), captured live:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "error": {
    "code": -32001,
    "message": "Payment spend limit exceeded.",
    "data": {
      "blocked": true,
      "reason": "spend_limited",
      "rule": "limit-payments",
      "rule_index": 1,
      "action": "spend_limit",
      "current_spend": 400,
      "max_spend": 500,
      "currency": "USD",
      "window_seconds": 3600,
      "reset_at": "2026-07-21T09:41:55.786Z",
      "suggestion": "Wait for the current window to reset or reduce the payment amount.",
      "retry_allowed": true
    }
  }
}
```

The rule's configured `feedback.message` surfaces as the JSON-RPC `error.message`, while `suggestion` travels inside `error.data` — see [Feedback Messages](#feedback-messages). On a limit-exceeded denial, `reset_at` (ISO 8601) is when the oldest recorded spend ages out of the sliding window. An invalid-amount denial instead sets `reset_at` to the current time and uses a fixed `error.message` naming the bad field: the retry needs a corrected amount, not an expired window.

## Cross-Tool Spend Budgets

`spend_limit` rules cap what one rule's matched tools spend. **Budgets** are the cross-tool layer: a first-class `budgets:` section, independent of rules, where one depleting pot aggregates spend across every tool its contributors match — Stripe and PayPal into one cap, each exposing the amount under its own field name.

```yaml
budgets:
  - name: daily-cap
    limit: 50
    currency: USD
    window: 24h
    contributors:
      - match:
          tool: 'stripe_*'
        field: '$.amount'
      - match:
          tool: 'paypal_*'
        field: '$.total'
```

The [configuration reference](./configuration.md#budgets) has the full schema and validation rules; a [runnable example](../examples/budgets/) walks the whole flow, break-glass included. This section is the semantics.

### How a budget depletes

A call participates in a budget when a contributor's `match.tool` glob matches the tool name, every `match.input` condition holds, and — if the contributor is scoped with `upstreams` — the call arrived through a listed door (absent `input` and `upstreams`, the glob alone decides; see [Scoping contributors by upstream](./configuration.md#scoping-contributors-by-upstream)); the amount comes from the first matching contributor's `field` dot-path, in config order (first match wins over the combined predicate, like rules). One call depletes **every** budget whose contributors match, so overlapping caps compose: a $50 session pot and a $500 daily pot both charge, and whichever runs out first stops the call.

A matched contributor whose amount field is missing, non-numeric, negative, or non-finite fails closed — the call is denied regardless of `on_exceed`, and nothing is consumed. This is the honest boundary of the feature: budgets govern tools that expose what they are spending in an argument field. Fixed-cost tools without an amount field are `rate_limit` territory, and costs metered downstream after the call are a stated gap.

### Scope and windows

`key` picks the pot structure: one shared pot (`global`, the default), one per resolved [session identity](./configuration.md#session) (`session`), or one per adapter-supplied sender (`sender_id`, host-enforced path only — requires `sdk.enabled: true`). Under the default `session.on_unresolved: deny`, a call that feeds a session-keyed budget without resolvable identity is denied with `block_reason: session_unresolved` instead of pooling; under `anonymous` it pools into the shared literal `unknown` pot with a one-time warning — worth knowing when curl-testing a session-keyed budget (send `-H 'x-helio-session-id: demo'`).

`window` is either a sliding duration (`1h`, `24h` — spend ages out continuously, like spend limits) or `session`: the pot depletes for the lifetime of a session key and never replenishes on a timer; idle pots are collected after `idle_ttl` (default 24h), because neither door has an authoritative session-end signal.

### The budget gate

Budgets gate **after** the policy decision, and only on calls that would actually forward. On both doors a deny rule denies before budgets are consulted, and dry-run peeks budgets without ever recording. The budget gate is all-or-nothing: every matching budget is peeked first, the call forwards only if all allow, and a denied call records nothing on any budget — including the rule-level rate/spend counters, which are only consumed when the call actually forwards.

The ordering differs per door because only one of them can sequence gates in time. On the **MCP door** a call flows: policy decision → approval resolution (rule-level, if required) → budget gate → forward — a human can approve a call that the budget gate then checks with fresh numbers. The **sideband door** decides everything in one `/evaluate` round-trip, so budgets are checked at evaluate time: an `on_exceed: deny` breach is terminal there and preempts any approval ticket (the money gate forbids what the approver would have been asked to allow), while an allowed call's budget charges commit at `/audit` once the call actually executed.

**The enforcement claim, precisely:** budget enforcement is deterministic at the MCP gate — on the proxy path the last-slot check and the charge happen synchronously in one step, so two concurrent calls cannot both squeeze through the same remaining headroom. The host-enforced adapter tier inherits the [documented TOCTOU caveat](./adapter-api.md#the-crash-ttl-and-toctou-caveats): because decision and execution are separate calls, two concurrent `/evaluate`s can both peek the last limit slot and both execute. Counters stay truthful after the fact (both `/audit`s record), but the host-enforced tier cannot close this window from the proxy side.

### Denial feedback

A denial returns structured feedback with `reason: budget_exceeded` and a `budgets` array listing every breached budget:

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "error": {
    "code": -32001,
    "message": "Budget exceeded: \"daily-cap\"",
    "data": {
      "blocked": true,
      "reason": "budget_exceeded",
      "rule": null,
      "rule_index": null,
      "action": "budget",
      "suggestion": "Budget \"daily-cap\" would be exceeded by this call. Wait for the window to reset or reduce the amount.",
      "retry_allowed": true,
      "budgets": [
        {
          "name": "daily-cap",
          "limit": 50,
          "spent": 40,
          "remaining": 10,
          "attempted_amount": 20,
          "currency": "USD",
          "window": "24h",
          "on_exceed": "deny",
          "reset_at": "2026-07-14T12:00:00.000Z"
        }
      ]
    }
  }
}
```

`rule`/`rule_index` name the matched policy rule when one matched — a budget denial can shadow an `allow` rule, since budgets gate after the decision. `retry_allowed` is `true` only when every breached budget has a duration window (session pots never replenish, so retrying cannot help). `reset_at` is `null` for session windows; an invalid-amount failure carries `reason: "invalid_amount"` inside its block with `attempted_amount: null`, and so does a call whose budget match was [stopped](#slow-patterns), with `reason: "match_stopped"`. A budget that [cannot track another pot](#when-a-limit-cannot-track-another-key) carries `reason: "capacity"` and is retryable whatever its window. On the MCP door the reset field is ISO-8601 `reset_at`; the sideband's `limits.budgets` blocks and `GET /api/budgets` use epoch `reset_at_ms` instead — a deliberate per-surface idiom (each door keeps its existing reset-field convention), not drift.

### Break-glass overages

**Break-glass overages** (`on_exceed: require_approval`): a breach raises one composite approval ticket per call listing every breached budget, and the call proceeds only on an explicit approval — the overage is then recorded as `approved_overage` on the ledger and the audit trail. A denial or timeout records nothing (on the MCP door unconditionally; on the sideband when the adapter honors it — an executed-anyway report commits plain `spend` with the denied status on the record), and budget tickets always fail closed on timeout, even under `approval.default_on_timeout: allow`. When one call breaches a mix of `deny` and `require_approval` budgets, deny wins and no ticket is raised. On the MCP door a rule-level approval and a budget breach are two sequential human decisions (rule ticket first); the sideband merges both gates into its single native ticket. Budget approvals are scope-once: the approval covers exactly that call's overage, never a standing grant. See [Budget break-glass tickets](./approvals.md#budget-break-glass-tickets) for the ticket mechanics.

### Persistence and observability

Unlike rule-level limits, budget spend **persists across restarts**: every charge is written to a durable ledger in the audit database and replayed at startup — see [budgets](./configuration.md#budgets) for the persistence and hot-reload identity rules (what survives a config edit, what resets the pot) and [Budget Ledger Tables](./audit.md#budget-ledger-tables) for the storage details. The dashboard's **Budgets** view shows every configured pot with live depletion and its spend ledger; `GET /api/budgets` and `GET /api/budgets/:name/events` serve the same state over the [sideband API](./sideband-api.md#budgets), and the SSE stream carries `budget_update`/`budget_breached` events.

`action: spend_limit` keeps working as the per-rule quick path; budgets are the cross-tool layer on top.

## Evidence Requirements

Evidence grounding lets you require that certain information has been gathered before a tool call is allowed. Evidence is submitted by the [Python SDK](../packages/python-sdk/) via the sideband API.

Evidence is a cooperative control. The proxy verifies that an evidence key from the policy allowlist was posted for the session and has not expired; it does not verify what the SDK observed. The SDK token lives in the agent's process, so treat an evidence gate as a guard against a step being skipped by mistake, not against an agent that intends to skip it. See [SECURITY.md](../SECURITY.md#process-and-filesystem-boundaries).

```yaml
- name: require-order-before-refund
  match:
    tool: 'process_refund'
  action: allow
  evidence:
    requires:
      - order_lookup
```

When evidence is missing, the proxy returns self-repair feedback telling the agent what it needs to do:

```json
{
  "error": {
    "code": -32001,
    "message": "Missing required evidence: order_lookup",
    "data": {
      "blocked": true,
      "reason": "evidence_missing",
      "missing_evidence": ["order_lookup"],
      "suggestion": "Call the order_lookup tool first to provide the required evidence, then retry this action.",
      "retry_allowed": true
    }
  }
}
```

The `data` object also carries `rule`, `rule_index`, `action`, `expired_evidence`, and `missing_dependencies`.

Evidence entries have a configurable TTL (default: 300 seconds). If evidence has expired, the response includes `"reason": "evidence_expired"` with a suggestion to refresh it.

Rules using `evidence.requires` or `requires` are session-bound. If no [session identity](./configuration.md#session) resolves on a matching request, Helio denies the call fail-closed under **both** `on_unresolved` modes — a shared anonymous evidence session would let any caller satisfy any other caller's gates — and the deny message names the identity strategies that were tried. The recommended identity carrier is the `x-helio-session-id` header; the legacy `Mcp-Session-Id` keeps working through the `legacy_header` source for the deprecation window. `key: session` rate and spend limits follow `on_unresolved` like session-keyed budgets: denied when unresolved under `deny`, pooled into the shared `unknown` bucket under `anonymous`.

SDK evidence keys are validated against policy: `POST /evidence` accepts keys that appear in at least one rule's `evidence.requires` list. If an SDK client sends an unknown key, the sideband returns `400` with `code: "evidence_key_not_in_policy_allowlist"` plus a capped preview of configured keys so operators can quickly align policy and SDK call sites. Whitespace-only `session_id` values are rejected with `400` on the evidence and context routes: the governance doors treat a trim-empty id as no identity, so such a write could never be read back.

**The SDK correlation contract:** the Python SDK's `session_id` is the canonical correlation key. Give the SDK an explicit `session_id` and send the same value as the `x-helio-session-id` header on every MCP request — the default [session identity](./configuration.md#session) chain resolves it with zero extra configuration. The SDK's auto-generated UUID default cannot satisfy gates on its own, because the proxy never sees it on the MCP side.

### How much session state Helio keeps

Evidence, context and the record of which tools a session called are kept in
memory, up to 8 MiB for all sessions and 2 MiB for one, counted as JSON text plus a
fixed cost per entry.

- **One session is full:** `POST /evidence` and `POST /context` answer `507` with
  `{ "error": "session_state_full" }`. Expired evidence is cleared first, and
  replacing a key gives back what it held.
- **All sessions together are full:** the session unused for longest is dropped
  whole. What it held reads as missing, so a rule that needs it denies until the
  evidence is written, or the tool called, again. Helio logs that at most once every
  10 seconds, with a count.
- **Tool names:** at most 1,000 per session are recorded. A name that some rule
  `requires` is always recorded, so using many tools can never push a prerequisite
  out. A rule added by a reload may need its prerequisite to be called again.

## Dependency Chains

A lighter-weight alternative to evidence: require that specific tools have been called **and succeeded** in the current session before a gated tool is allowed:

```yaml
- name: verify-before-delete
  match:
    tool: 'delete_account'
  action: allow
  requires:
    - verify_customer
    - get_account_details
```

Both `verify_customer` and `get_account_details` must have been called and returned a successful upstream response in the same session before `delete_account` is allowed. An upstream error does not satisfy the dependency — otherwise an agent could invoke the dependency with a deliberately bad argument, let the upstream fail, and proceed to the gated tool without real evidence.

If you explicitly want the legacy "any attempted call satisfies the dependency" behavior (rare — most deployments want the outcome check), set `requires_success: false` on the rule:

```yaml
- name: any-prior-lookup-ok
  match:
    tool: 'process_refund'
  action: allow
  requires: ['orders.lookup']
  requires_success: false # attempted calls count even if upstream errored
```

A gated call made before its dependencies have succeeded is denied with `reason: dependency_missing`. The `data` object carries the same field set as `evidence_missing` (see [Evidence Requirements](#evidence-requirements)); only the `reason`, the populated arrays, and the generated message and suggestion differ. This denial was captured live against the `verify-before-delete` rule above:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": {
    "code": -32001,
    "message": "Evidence grounding failed: Required tool calls not completed: verify_customer, get_account_details",
    "data": {
      "blocked": true,
      "reason": "dependency_missing",
      "rule": "verify-before-delete",
      "rule_index": 0,
      "action": "deny",
      "missing_evidence": [],
      "expired_evidence": [],
      "missing_dependencies": ["verify_customer", "get_account_details"],
      "suggestion": "Call the following tools first: verify_customer, get_account_details. Then retry this action.",
      "retry_allowed": true
    }
  }
}
```

`action` reports the effective decision: the dependency gate denies the call before the rule's `allow` applies.

## Stateless Protocol, Stateful Governance

The `2026-07-28` MCP revision removed protocol-level sessions: no `initialize`
handshake, no `Mcp-Session-Id` header, no server-held conversation state. It is
tempting to read that as "stateful governance is obsolete." The opposite is true, and
the reason matters when you evaluate what a governance layer can actually enforce.

The spec did not abolish cross-call state. It relocated it: servers that need state
across calls are told to use explicit, server-minted handles passed as ordinary tool
arguments. That is a sound pattern for application state. The model can see the handle
and thread it between tools, which is exactly what makes multi-step workflows
composable.

It is an unsound pattern for governance state. A budget key the model can see is a
budget key the model can change. If a cumulative spend limit were keyed by a handle the
agent carries in its own context, the agent could drop it, swap it, or start over with
a fresh one, and the limit would reset to zero each time. The same applies to
[evidence requirements](#evidence-requirements) and
[dependency chains](#dependency-chains): a prerequisite the model attests to itself is
no prerequisite at all.

Helio holds governance state in the proxy, outside the protocol and outside the
agent's context. [Session identity](./configuration.md#session) is resolved by the
proxy, never from tool arguments the model can rewrite, and it keys the session-scoped
[rate limits](#rate-limits), [spend limits](#spend-limits),
[budgets](#cross-tool-spend-budgets), evidence, and dependency state described above.
None of that depends on the protocol's session machinery, so the `2026-07-28`
revision changes how Helio talks to upstream servers (see
[era detection](./configuration.md#upstream-mcp-era-detection)) without changing what
it can enforce.

The distinction is structural. A governance layer that holds no state of its own
cannot make a cumulative cross-call constraint mean anything: no running budget, no
dependency chain, no evidence grounding. The protocol shed its state so servers can
scale. The governor keeps its own so that limits keep meaning something.

## Feedback Messages

When a tool call is blocked, the proxy returns structured feedback as a JSON-RPC error. You can customize the message and suggestion per rule:

```yaml
- name: block-production-writes
  match:
    tool: 'db_write'
    environment: production
  action: deny
  feedback:
    message: 'Direct database writes are not allowed in production.'
    suggestion: 'Submit a migration request through the change management system.'
```

The `feedback.message` appears as the error message. The `feedback.suggestion` is included in the error `data` for agents to use for self-correction. If no feedback is configured, the proxy generates a default message based on the block reason.

On the [sideband adapter API](./adapter-api.md), `feedback` also accompanies `require_approval` and `dry_run` decisions when the gating rule configures it, so adapter-built approval prompts and shadow-mode reports can show the operator's rationale. Feedback on a plain `allow` rule is never surfaced.

## Flag Destructive

The `flag_destructive` option provides a safety net for tools that don't match any explicit rule but have `destructiveHint: true` in their MCP annotations:

```yaml
policies:
  default: allow
  flag_destructive: log # or: require_approval
```

- **`log`** — The call is allowed but flagged in the audit trail as `flagged_destructive: true`.
- **`require_approval`** — The call is automatically escalated to the approval workflow, even though no explicit rule matched.

> **Note:** Remember that the MCP spec defaults `destructiveHint` to `true` for tools that don't set it. With `flag_destructive: require_approval`, any tool that hasn't explicitly set `destructiveHint: false` will trigger an approval request. Both modes apply only when the decision still has no matched rule, after rule evaluation and, for a drifted tool under `on_tool_drift: log`, after the stricter of the baseline and current decisions is kept. A tool that set `readOnlyHint: true` and omitted `destructiveHint` counts as destructive there too, so when that decision has no matched rule, `log` flags the call and `require_approval` escalates it. On a drifted tool the [drift gate](#tool-definition-drift) runs after the flag: `on_tool_drift: block` denies the call, and `on_tool_drift: require_approval` escalates it.
> Because the escalation ticket always routes to the dashboard channel,
> `flag_destructive: require_approval` requires `dashboard.enabled: true`
> (startup-checked).

## Dry-Run Mode

Dry-run mode lets you test policy rules without affecting the upstream server, consuming rate limit slots, or charging spend buckets.

**Global dry-run** — all rules simulate:

```yaml
policies:
  dry_run: true
  rules:
    - name: block-destructive
      match:
        annotations:
          destructiveHint: true
      action: deny
```

**Per-rule dry-run** — only specific rules simulate:

```yaml
- name: test-new-rate-limit
  match:
    tool: 'search_*'
  action: dry_run
```

In dry-run mode:

- No requests are forwarded to the upstream server
- Rate limit slots are not consumed (uses `peek` instead of `check`)
- Spend buckets are not charged
- The matched rule's rate or spend limit is still simulated on both doors (evidence permitting — an evidence-blocked call is a simulated deny and peeks nothing): the non-consuming peek decides `would_forward`/`limits_ok` together with budgets, and the sideband dry-run response reports the snapshot in `limits.rate` / `limits.spend`. An unreadable spend amount simulates as a block — with `reason: invalid_amount` on the sideband; the MCP door reports it via `limits_ok: false` and an operator warning
- [Budgets](#cross-tool-spend-budgets) are peeked but never charged — the dry-run payload reports their state in a `budgets` array, and no breach events fire
- Tool calls are not recorded for dependency chain tracking
- Audit records are created with `dry_run: true`

## Rule Ordering

Since Helio uses first-match-wins, the order of rules determines behavior. Consider this example:

```yaml
policies:
  rules:
    # Rule 1: Deny destructive tools
    - name: block-destructive
      match:
        annotations:
          destructiveHint: true
      action: deny

    # Rule 2: Allow all tools
    - name: allow-all
      match:
        tool: '*'
      action: allow
```

A destructive tool like `delete_record` matches **Rule 1** first and is denied. A non-destructive tool like `send_email` does not match Rule 1, falls through to **Rule 2**, and is allowed.

If you reversed the order, `allow-all` would match everything first and no tool would ever be denied. **Put specific rules before general ones.**

## Common Patterns

### Block destructive, allow reads

```yaml
policies:
  default: allow
  rules:
    - name: block-destructive
      match:
        annotations:
          destructiveHint: true
      action: deny

    - name: allow-reads
      match:
        annotations:
          readOnlyHint: true
      action: allow
```

Under this order a tool that sets `readOnlyHint: true` and omits `destructiveHint` is destructive by MCP default, so it matches `block-destructive` first and is denied; `allow-reads` only reaches tools that also set `destructiveHint: false`. To allow every read-only tool, put `allow-reads` first, as the demo config written by `helio init --demo` does.

### Default deny with explicit allows

```yaml
policies:
  default: deny
  rules:
    - name: allow-weather
      match:
        tool: 'get_weather'
      action: allow

    - name: allow-search
      match:
        tool: 'search_*'
      action: allow
```

### Approve writes via Slack

```yaml
policies:
  default: allow
  rules:
    - name: block-destructive
      match:
        annotations:
          destructiveHint: true
      action: deny

    - name: approve-writes
      match:
        annotations:
          readOnlyHint: false
      action: require_approval
      approval:
        channel: slack
        timeout: '300s'
```

### Rate limit expensive tools

```yaml
- name: rate-limit-queries
  match:
    tool: 'run_*_query'
  action: rate_limit
  limits:
    max_calls: 50
    window: '1h'
    key: session
```

### Spend limit payment tools

```yaml
- name: payment-spend-cap
  match:
    tool: 'create_payment'
  action: spend_limit
  limits:
    max_spend:
      field: '$.amount'
      limit: 500
      currency: USD
      window: '1h'
      key: tool

- name: refund-spend-cap
  match:
    tool: 'create_refund'
  action: spend_limit
  limits:
    max_spend:
      field: '$.amount'
      limit: 200
      currency: USD
      window: '1h'
      key: session
```

### Environment-specific rules

```yaml
environment: production

policies:
  rules:
    - name: prod-no-destructive
      match:
        annotations:
          destructiveHint: true
        environment: production
      action: deny

    - name: prod-approve-writes
      match:
        annotations:
          readOnlyHint: false
        environment: production
      action: require_approval
      approval:
        channel: slack
```

## Scanning an upstream: `helio scan`

`helio scan` connects to one MCP server, reads `tools/list` once and prints its real tool surface: every tool, its two hints with their provenance, the action an argument-less call gets under the loaded policy, the rule that decides it, and the arguments a rule could match. It runs without the proxy, opens no audit database, starts no dashboard and reaches nothing but the upstream. Two readers: before a config exists, `helio scan --upstream <url>` says in ten seconds what an agent can do ungoverned; with a config, `helio scan -c helio.yaml` cross-checks the rules against the live surface.

```bash
helio scan --upstream http://localhost:8080/mcp [--transport streamable-http|sse] [--format text|json]
helio scan -c helio.yaml [--upstream <name>] [--format text|json]
```

`--upstream` takes an http(s) URL, or the name of an entry in a named `upstreams:` list; a value with no scheme is refused before anything is read (`Error: "localhost:8080/mcp" is not an http(s) URL or an upstream name. A URL needs a scheme, for example http://localhost:8080/mcp.`). A config is read only when `-c` is passed, or when the target is an entry name or the config itself, so a bare URL scan in a directory that holds a `helio.yaml` never turns that file into a coverage claim. A stdio upstream is scanned from its config (`transport: stdio` with `command`); `--transport stdio` with a URL is refused. Against a named config the entry must be named (`helio scan -c helio.yaml --upstream crm`), and a URL is scanned against a config only when the config is singular, because a bare URL has no door name for `match.upstreams` rules to apply to. The URL a scan prints and `--write` stores is the normalized form: the scheme and host lowercased, a default port dropped, the path percent-encoded, and any username and password removed before connecting (`fetch` never sends them; one warning names `upstream.headers` as the place for a credential). A URL read from a config is labeled as written in the file, `${VAR}` placeholders intact.

The report against the echo server, with no config:

```
[helio] Upstream MCP era detected: legacy (initialize handshake)
Scan of http://localhost:8080/mcp (streamable-http), 2026-09-29 08:11 UTC
Authority surface: 7 tool-door pairs across 1 upstream, 1 annotated destructive
Policy coverage: 0 of 7 have a rule that can match them, default allow
  no config loaded: pass -c helio.yaml to cross-check coverage

Tools
  get_weather     read-only (server)      not destructive (server)  allow  no rule, default allow
  send_email      not read-only (server)  not destructive (server)  allow  no rule, default allow
  delete_record   not read-only (server)  destructive (server)      allow  no rule, default allow
  create_payment  not read-only (server)  not destructive (server)  allow  no rule, default allow  candidate: amount $.amount
  create_refund   not read-only (server)  not destructive (server)  allow  no rule, default allow  candidate: amount $.amount
  stripe_charge   not read-only (server)  not destructive (server)  allow  no rule, default allow  candidate: amount $.amount
  paypal_payout   not read-only (server)  not destructive (server)  allow  no rule, default allow  candidate: amount $.total

Summary: 7 tools exposed, 1 destructive (0 by MCP default), 0 governed
```

- **Provenance.** Each hint cell says where its value came from: `(server)` when the tool's `annotations` set the key, `(MCP default)` when it did not. An unset `readOnlyHint` reads **not read-only** and an unset `destructiveHint` reads **destructive**, the MCP defaults from the table above. The two cells are read independently: a tool whose server set `readOnlyHint: true` and left `destructiveHint` unset prints `read-only (server)` and `destructive (MCP default)`, and the summary counts it among the destructive by MCP default. The `Authority surface` and `Policy coverage` lines are the two `helio start` prints, with the config path in parentheses when one was loaded; without a config the coverage line classifies against no rule and `default allow`, and the summary says `0 governed`.
- **Action and rule.** The action column is the effective action of an argument-less call, and the rule column names what decided it in the words `helio policy status` uses: `rule "name"`, `no rule, default allow`, `no rule, flag_destructive`, followed by `; "name" only when arguments match` for a rule ahead of it that fires only for some calls.
- **Candidates.** `candidate: amount $.amount` names an argument a `budgets` contributor, a `spend_limit` or an `input` matcher could read, found by deterministic name-and-type rules over the tool's `inputSchema`:

| Candidate                              | Property name matches (whole word, `_`-delimited, case-insensitive)                              | And `type` includes                                       | Extra door                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------ |
| amount-like (`budgets`, `spend_limit`) | `amount, amt, total, subtotal, price, cost, fee, fees, sum, budget, quantity, qty, cents`        | `number`, `integer`                                       | none                                                         |
| path (`input` matcher)                 | `path, paths, file, files, filename, filepath, dir, directory, folder, cwd, source, destination` | `string`; or `array` whose `items.type` includes `string` | none                                                         |
| URL (`input` matcher)                  | `url, urls, uri, href, endpoint, link, webhook, callback`                                        | `string`                                                  | `format: uri` or `format: url` on any string                 |
| SQL string (`input` matcher)           | `sql, statement, raw_query`                                                                      | `string`                                                  | a `query` string whose `description` contains the word `sql` |

Nested objects are walked three levels deep and rendered as the `$.a.b` dot-path the `input` matcher resolves; array elements are never walked, so an array of objects yields nothing (the GitHub MCP server's `push_files`, whose `files` is a list of `{ path, content }` objects, is a known miss). A candidate is a hint to look at, not a certainty: `quantity` on a non-money tool or `link` on a text field will show up too, and the `--write` scaffold writes candidates commented.

- **Rules that match no tool.** With a config, a section headed `Rules that match no tool on this upstream (N)` lists every rule, and every budget contributor, whose `match.tool` matches no tool the upstream exposes, respecting `match.upstreams`: a rule scoped to a door not in the run is skipped, and nothing is reported while any door in scope is unavailable, because a door that did not answer is no evidence about its tools. A gateway that prefixes tool names (`github-search_issues` against a `github_*` rule) shows up here; so does a rule written ahead of a tool the upstream has not shipped yet, which is fine. This section never blocks anything.
- **Duplicates.** A name the list repeats prints `Warning: "<name>" appears N times in tools/list; its annotations are read as unset`, the same fail-closed reading the proxy applies.
- **Summary.** `Summary: 7 tools exposed, 1 destructive (0 by MCP default), 0 governed` counts every tool, the annotated plus MCP-default destructive ones, and the pairs a rule can match (the coverage line's first number); `, K only when arguments match` is appended when conditional pairs exist.

`--format json` prints one document for scripts: `schema_version` (1; scan's own document, separate from the policy status report's version), `generated_at`, `target` (`label`, `transport`, `upstream`, `config`), `policy` (null with no config), `surface` and `coverage` as the status report carries them, `tools[]` with `hints` (`{ value, source: "server" | "default" }`) and `candidates`, `duplicates`, `malformed` (listed names that Helio [refuses to call](./audit.md#malformed-tool-names); they get a warning in the text report, and no row, count or rule), `unmatched_rules` and `summary`. Everything the proxy prints while connecting (the era line, a protocol pin) goes to stderr, so stdout is the document alone. A failed list prints the document with `surface.unavailable` filled and exits 1, so a CI job keeps the artifact and still fails.

When the upstream cannot be listed, the text report ends on one line and the process exits 1. A bare URL prints the transport's message: `Error: cannot list tools on http://localhost:8080/mcp: Upstream MCP server at http://localhost:8080/mcp is unreachable (ECONNREFUSED) ...`. A target read from a config prints the target as written in the file plus one token, never the transport message, because that sentence carries the resolved URL or command, where a `${VAR}` has already been replaced by its value: `Error: cannot list tools on http://host/mcp?key=${API_KEY} (ECONNREFUSED)`. The token is the error's code when it has one (`ECONNREFUSED`, `ENOENT`, `EACCES`), else `HTTP <status>` or `timeout` taken from Helio's own phrases, else nothing; a message the server wrote is never quoted.

`--write [path]` (default `helio.yaml`) writes a starter config generated from the real surface, refusing an existing file unless `--force` is passed (`Error: helio.yaml already exists. Use --force to overwrite.`) and writing nothing when the list failed. The file carries the scanned target as its `upstream:` (a config target is copied as written in the file, `${VAR}` placeholders intact, without its `headers`; a bare URL is the normalized URL), `default: allow` with a comment naming the production posture, a live `require_approval` rule through the dashboard channel for every tool the server annotates destructive (`approve-<tool>`), a live `allow` rule for every tool it annotates read-only (`allow-<tool>`), each matching that one exact name (glob characters in a tool name are escaped, so a tool called `*` never becomes a catch-all rule; a backslash is written as the bracket class `[\\]`; a dollar sign in a tool name is written as an underscore in the rule's name, never in its `match.tool`, so the config loader cannot read the name as a `${VAR}` placeholder; an empty tool name, or one the glob engine refuses because its pattern would pass 65,536 characters, is skipped with a note where its rule would sit), a commented rule per tool that is destructive by MCP default (so the trap is named per tool without holding every call), a commented budget with one contributor per amount-like candidate, a live `approval.channels: [{ type: dashboard }]`, and a live dashboard block. Because a `require_approval` rule cannot validate without `dashboard.api_secret`, the command mints a dashboard secret exactly as `helio init` does, prints it once and writes only its digest; if you already ran `helio init`, you now hold two secrets and the header comment says which file this one belongs to. The written file passes `helio validate` as is. Every top-level section of `helio init` is present as a live block or a commented stub, in the same order.

A stdio server that requires `initialize` before `tools/list` (the Python SDK and FastMCP servers do; the TypeScript SDK answers without it) fails this command with one `Error:` line until issue #256 lands, because scan sends the same single `tools/list` the proxy's startup prime sends.

Run this against your own setup: `helio scan --upstream <your server>` before you write a rule, and `helio scan -c helio.yaml` after each rule you add.

## Policy coverage: `helio policy status`

After the annotation caches are primed and the listening line is out, `helio start` prints two lines beside the `Policies:` line:

```
Authority surface: 7 tool-door pairs across 1 upstream, 1 annotated destructive
Policy coverage: 2 of 7 have a rule that can match them, default allow
```

The same vocabulary carries through the startup lines, the `helio policy status` report and [`GET /api/policy/status`](./sideband-api.md#get-apipolicystatus):

- **Tool-door pair**: one tool name on one door. A door is an upstream (one per `upstream` or `upstreams` entry) or a sideband adapter origin. The same tool name on two upstreams is two pairs; adapter tools are on no MCP door and are counted as their own origins.
- **Annotated destructive**: the tool's baseline definition sets `destructiveHint: true` explicitly. **Destructive by MCP default**: the definition has no `annotations` object or no `destructiveHint` key, so the MCP default applies and an `annotations: { destructiveHint: true }` rule and `flag_destructive` both reach it. A door whose tools carry no annotations prints `none annotated` instead of a count; the report says how many tools are destructive by default.
- **Have a rule that can match them** (a `matched` pair): some rule's full match fires for the pair with the door's baseline annotations, the configured `environment` and the upstream name filled in, and no arguments. Coverage goes through the same `matchRule` as live calls, first-match-wins, so the deciding rule is the first that matches.
- **Covered only when arguments match** (a `conditional` pair): every present dimension of a rule matches except `match.input`, which exists only per call. On an adapter origin the same holds for `match.metadata`; on the MCP path a `match.metadata` rule is inert, never conditional. The report lists such rules ahead of the deciding rule with their action, because an argument-less evaluation skips them.
- **Uncovered**: no rule can match; the pair falls through to `policies.default`.
- **Effective action**: what an argument-less call to the pair gets, folded the way the decision pipeline folds it: the matched rule or the default; the stricter of the baseline and current annotations for a drifted tool under `on_tool_drift: log`; `flag_destructive: require_approval` for a destructive tool with no matching rule; then the drift gate under `block` or `require_approval` over everything before it. Global `dry_run` is reported at policy level and does not rewrite a pair's action. A grounded rule (`evidence.requires`, `requires`) shows its own action: coverage describes rules, not one caller's session.
- **Persisted** and **called**: `record_kind: tool_call` rows in the audit store, counted by `created_at` (insert time), so the window is "persisted in the last 4h", not "occurred". Denied, dry-run and sideband calls are included. A persisted row with `origin: mcp` belongs to the MCP door named by its `upstream` column (null is the singular door); a row with any other origin belongs to that adapter's door. An adapter that declares `origin: mcp` therefore shares the singular MCP door's persisted counts, while its cache stays a separate door on the surface side.

A door whose prime has not succeeded when the lines print gets its own line instead, `Authority surface: not primed on <name> (<reason>). helio policy status reports coverage once priming succeeds.`, and the counts cover the primed doors; with no primed door the coverage line is omitted. A hot reload that changes the rules prints `[helio] Policy coverage: ...` right after `[helio] Policy reloaded: ...`, against the same primed surface, so a saved rule visibly changes the count.

### The report

```bash
helio policy status [-c helio.yaml] [--format text|json] [--window 4h]
```

The command reads the running proxy through its dashboard API (the primed surface lives only in that process), so `dashboard.enabled` must be true and the command presents the secret: `HELIO_DASHBOARD_SECRET` from the environment, else a plaintext `dashboard.api_secret` from the file. A resolved value that is a `sha256:` digest is refused with one line before any request. An unreachable API, a disabled dashboard, a refused secret and an unset `${VAR}` placeholder in the file each get one line and exit 1. `--format json` prints the endpoint's body verbatim; `--window` accepts the config duration grammar from `1m` to `30d` (default `4h`) and is named on every persisted line. Against an empty audit store the surface and coverage blocks are complete and the persisted block reads zero, with `no tool calls persisted yet`.

### The readiness line

Once per boot, when the loaded policy enforces nothing (zero rules, `default: allow`, no dry-run: the predicate behind the no-enforcement warning, so any rule, an allow-only rule set included, ends it) and the store holds at least 100 tool calls across 3 tool-door pairs persisted in the last 4 hours, `helio start` prints one more line after the coverage line:

```
Persisted: 1,851 calls across 600 tool-door pairs in the last 4h (audit rows since 2026-06-23). helio policy status lists which tools are called and which have no rule.
```

The date is the earliest persisted tool call within retention. The dashboard shows the same sentence as a dismissable notice. Nothing is generated or applied.

## Tool definition drift

Helio baselines every tool's definition — annotations, input/output schema,
description, title — the first time it sees it. Definitions reach the cache
three ways: the startup prime, any `tools/list` that passes through from a
client, and the [scheduled revalidation](#proactive-revalidation) Helio runs
on its own clock. Against a modern upstream, the `tools/list` requests Helio sends to baseline and re-check these definitions conform to the `2026-07-28` wire shape (headers and `_meta`), and relayed traffic takes the same shape — the relay leg is version-tagged by the detected (or pinned) upstream era. The fingerprint covers the entire tool definition object, including non-standard fields. If a later `tools/list` reports a different definition
for the same tool — for example a tool that was `readOnlyHint: true` when you
wrote your policy turning destructive, or a description gaining injected
instructions, Helio marks the tool as **drifted**, writes an audit record
(`policy_decision: tool_drift`) on the MCP door; adapter-origin drift is
reported as the `tool_drift` field of the `/evaluate` response instead, and
gates subsequent calls to it:

```yaml
policies:
  on_tool_drift: block # block (default) | require_approval | log
```

- `block` (default): calls to a drifted tool are denied with
  `tool_definition_drift` feedback until an operator accepts the change with
  `helio baseline accept <tool>` or the upstream reverts it.
- `require_approval`: each call to a drifted tool is escalated through the
  approval channel.
- `log`: drift is audited and calls proceed, but policy rules are evaluated
  against **both** the baseline annotations (the definition you reviewed) and
  the current upstream claim — the stricter decision wins, so a drifted tool
  can never weaken enforcement in either direction. When stricter-of-both
  compares actions, `dry_run` outranks the limit actions (`rate_limit`,
  `spend_limit`) because it never forwards, and a conflict between `rate_limit`
  and `spend_limit` resolves to `spend_limit`. Logged calls carry the
  drift detail in the audit record's `evidence_chain.tool_drift` field (the
  active `mode` plus the per-aspect `changes`). The recorded `mode` is
  snapshotted when the call is gated, so it reflects the mode that was active
  at gate time even if the policy is hot-reloaded before the audit record is
  written.

Because the escalation ticket always routes to the dashboard channel,
`on_tool_drift: require_approval` requires `dashboard.enabled: true`
(startup-checked).

With `block` (the default), a call to a drifted tool is denied with structured self-repair feedback — captured live after an upstream changed a tool's description mid-session:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "error": {
    "code": -32001,
    "message": "Tool definition drift: \"get_weather\" changed after baseline",
    "data": {
      "blocked": true,
      "reason": "tool_definition_drift",
      "rule": null,
      "rule_index": null,
      "action": "deny",
      "drifted_aspects": ["description"],
      "suggestion": "The definition of \"get_weather\" changed upstream (description) after Helio baselined it. An operator must review the change and accept it with \"helio baseline accept get_weather\" (add --upstream <name> on a named upstream), or the upstream can revert the change.",
      "retry_allowed": false
    }
  }
}
```

`rule` and `rule_index` are `null` because drift gating is a pipeline guard, not a policy rule. `drifted_aspects` names each part of the definition that changed: `annotations`, `inputSchema`, `outputSchema`, `description`, `title`, `duplicate` (repeated tool name), `other` (non-standard fields), or `no_baseline` (see [How many tools are baselined](#how-many-tools-are-baselined)).

Policy rules always see the baseline annotations for non-drifted tools.
Reverting the upstream definition to its baseline clears the drift state
(audited as `tool_drift_reverted`).

**Precedence:** drift gating overrides explicit `allow` rules and per-rule
`action: dry_run`. Global `policies.dry_run: true` still simulates everything
— a drifted call in global dry-run is reported with `would_forward: false`
and never forwarded.

**Duplicate names:** a `tools/list` that repeats a tool name is treated as
drift for that tool (aspect `duplicate`) — the definition is ambiguous, so
Helio fails closed until the upstream returns a unique definition. Without
this, a payload that lists the same name twice (one malicious entry, one
matching the baseline) could otherwise suppress drift detection while clients
bind to the malicious duplicate.

This closes the MCP "rug-pull" class of attack, where a tool definition
changes _after_ review so a one-time approval gives no lasting protection.

### How many tools are baselined

Helio keeps baselines for 10,000 tools and 4 MiB of definitions per upstream. Tools
it knows are always kept and compared. A tool that appears past that limit gets no
baseline, so a change to it could not be seen. From then on every call to a tool
without a baseline on that upstream is handled as drift under `on_tool_drift`, with
the aspect `no_baseline`: denied under `block`, held under `require_approval`, and
recorded under `log`. Otherwise an upstream could list its way past drift detection.
A listed name longer than 1,024 characters is ignored, because no call may carry one.
So is a [malformed name](./audit.md#malformed-tool-names).

At startup the stored baselines seen first are loaded, up to the same limit. If some
were left out, Helio says so and baselines nothing new on that upstream, because an
unknown tool may be one that changed. To start over, stop Helio and delete that
upstream's rows from the [`tool_baselines` table](./audit.md#tool-baselines-table);
every tool is then baselined as it is at the next start.

### Baselines across restarts

Baselines persist in the audit database, in a `tool_baselines` table keyed by
upstream name and tool name (the [Tool Baselines Table](./audit.md#tool-baselines-table)),
so a restart does not re-baseline. At startup each MCP upstream door reloads
its rows before its first `tools/list` and prints `[helio] Tool baselines
restored: <n> for <door> from <audit file>`. A restored baseline is inert until
a live list names the tool: before that first list, calls are judged on MCP
defaults exactly as on a door that has not primed. The first list is then
compared against the restored definitions, so a tool whose definition changed
while Helio was down is reported as drift at boot (a `tool_drift` record and
the detection line, which names the baseline's first-seen day) and governed by
`on_tool_drift` like drift seen live. The primed line says what happened:

```
[helio] Annotation cache primed: 7 tool definitions baselined for drift detection (5 restored, 2 new; 1 drifted since its baseline)
```

To accept a reviewed change, run `helio baseline accept <tool>` (add
`--upstream <name>` on a config with named upstreams). The command reads the
running proxy through the dashboard API, so it needs `dashboard.enabled: true`
and a `dashboard.api_secret`; in open mode the API refuses (`403
baseline_accept_requires_secret`), and a `block`-only deployment that runs
with the dashboard off enables it, one restart, before the command can clear a
block. An acceptance replaces the stored baseline with the tool's current
definition (keeping its first-seen instant, recording who accepted it and
when), drops the drift state, writes a
[`baseline_accepted` audit record](./audit.md#tool-definition-drift-records)
and lifts the block at once, no restart. A tool the upstream lists more than
once is never accepted (`ambiguous_definition`): fix the upstream first. Nor is a
definition that would not fit the 4 MiB (`baseline_limit`).

To see what a door holds, run `helio baseline list` (add `--upstream <name>`
to narrow a config with named upstreams to one door; without it every door
prints). It reads the running proxy through the same dashboard API
(`GET /api/baselines`), which serves in open mode, and prints one table per
door under a header such as `Baselines of mail (persisted, 5; primed)`. The
`STATE` column reads `ok` (present and unchanged), `drifted` (present and
changed) or `absent` (not in the door's latest list: a restored row the
upstream has not listed since the restart, or a tool the upstream removed),
followed by the markers `d` when an absent tool is still drifted (the upstream
must list it again before `accept` can clear it) and `r` when the baseline was
restored from disk and not since accepted; a door that has not primed yet
reads `restored` on every row. `FINGERPRINT` is the first eight hex characters
of the definition's SHA-256, instants print as `2026-09-28 12:50 UTC`, and
`ACCEPTED` shows the minute and the actor of an acceptance. `--format json`
prints the route body verbatim. Under `persist_baselines: false` the header
reads `(memory only, persist_baselines: false; ...)` and the instant columns
are `-`. The accept body and the `baseline_accepted` record carry the
canonical JSON of the definition under `fingerprint`; the list's
`fingerprint_sha256` is the hex SHA-256 of that string, and the accept command
prints its first eight characters.

Set `policies.persist_baselines: false` to keep baselines in memory only, as
before: no table is created, a restart re-baselines every tool, and the primed
line reads as it did (`baselines are per-process; a restart re-baselines`).
The field is restart-required. Under `false`, `helio baseline accept` still
clears the drift in the running process and writes its record, but the next
restart re-baselines the tool. Baselines are keyed by the configured upstream
name, so renaming an upstream starts its baselines fresh. Two proxies sharing
one audit database and one upstream name are not supported. Adapter-origin
([sideband](./adapter-api.md)) baselines stay per-process for now.

### Proactive revalidation

Drift is only caught when Helio sees the definition again. Under the MCP
`2026-07-28` revision an upstream can advertise a cache lifetime for its tool
list, so a well-behaved client may not re-issue `tools/list` for minutes or
hours — a definition that changes right after a client caches it would go
unnoticed until that cache expires. Helio therefore re-checks on its own
clock instead of waiting for downstream traffic:

```yaml
policies:
  on_tool_drift: block
  tool_revalidation:
    enabled: true
    interval: 5m
    max_advertised_ttl: 5m
```

This is on by default (`interval: 5m`) — omitting the section gives you the
same behavior. The first tick lands one interval after the startup prime
first succeeds; a proxy that has never primed successfully keeps retrying
with startup backoff instead. Revalidation reuses the same synthetic
`tools/list` the prime uses, so drift it finds is fingerprinted, audited
(`policy_decision: tool_drift`), and gated exactly like drift seen on a
pass-through call. The section is hot-reloadable: enabling, disabling, or
retiming it takes effect on the next tick, without a restart.

A failed revalidation is a single stderr line, and nothing else changes —
the last known-good baselines stay in place and the cadence is preserved (no
backoff, no re-priming storm):

```
[helio] Tool revalidation failed: upstream unreachable — keeping the last baselines; next attempt in 300000ms
```

A successful revalidation is silent unless it finds drift, which logs and
audits through the normal drift path.

**Advertised cache lifetime:** when `policies.tool_revalidation.enabled` is
true (the default), Helio clamps `result.ttlMs` on outgoing `tools/list`
responses down to `max_advertised_ttl` before relaying them to the caller —
downward-only: a `ttlMs` already at or below the cap is left untouched, and
a response that carries no `ttlMs` never gains one. The clamp applies to
`tools/list` responses only; nothing else touches the wire body. `cacheScope`
passes through untouched, on purpose — Helio baselines and vouches for tool
_definitions_, not for who may see them, and its own `tools/list` view is
not caller-varying, so it has no basis to alter a scope hint the upstream
set. This keeps a caller from trusting an upstream-advertised cache TTL for
longer than Helio itself re-checks that definition for drift. See
[Configuration Reference](./configuration.md#policies) for the
`tool_revalidation` schema.

## See Also

- [Configuration Reference](./configuration.md) — Full `helio.yaml` schema
- [Policy Recipes](./policy-recipes.md): copy-paste snippets for common governance policies
- [Approval Workflows](./approvals.md) — `require_approval` action details
- [Audit Trail](./audit.md) — How policy decisions are recorded
- [Simulation fidelity](./policy-fidelity.md): which policy inputs an audit record can replay, per door, and what a simulation reports when it cannot
- [Policy simulation](./policy-simulate.md): `helio policy simulate`, the candidate, the window, the report, the exit codes and a CI example
- [Examples](../examples/) — Runnable configurations demonstrating these patterns
