# Sideband API Reference

The dashboard sideband is a read/write REST + SSE surface served on a separate port from the MCP proxy itself (default `127.0.0.1:3100`). It is the canonical way for operators, custom dashboards, and monitoring tooling to inspect the proxy's in-memory and on-disk state.

> **Why a separate port?** The sideband is deliberately isolated from the `/mcp` port. This is what prevents an agent speaking `/mcp` from self-approving its own pending tickets — the approval REST API is mounted exclusively on this sideband, not on the MCP port.

> **Not the same as the SDK sideband.** This document covers the **dashboard sideband** (`:3100`), the operator read/write surface. There is a second, separate **SDK sideband** (`:3200`, `sdk.*`) that serves the Python SDK's evidence routes and the [adapter governance API](./adapter-api.md) (`/evaluate`, `/audit`, `/install-scan`, `/approval/:id/resolve`) for hook-based adapters like OpenClaw. Different server, different port, different token.

## Overview

- **Default port:** `127.0.0.1:3100` (configurable via `dashboard.port`).
- **Bind address:** localhost-only by default. Bind publicly only behind a TLS-terminating reverse proxy you control.
- **Auth:** By default, `dashboard.enabled: true` requires `dashboard.api_secret`. Browser clients unlock with `POST /api/auth/session` + HttpOnly cookie; non-browser clients can use `Authorization: Bearer <secret>`. The value presented is always the secret itself; the config may hold either that secret or its `sha256:` digest (see [Authentication](#authentication) below). Running without `api_secret` is only allowed with explicit `dashboard.allow_open_mode: true` on loopback hosts. Open mode disables all sideband authentication and is a local/demo posture only: the CORS allowlist above does not make it safe, since an unauthenticated loopback service is still reachable by a determined local attacker (for example via DNS rebinding).
- **CORS:** Allows same-origin, `localhost` / `127.0.0.1` / `0.0.0.0`, and validated private-network IPv4 literals (`10.x`, `172.16-31.x`, `192.168.x`) for Docker bridge and LAN access. Origins are matched as real IP addresses, not by hostname prefix; every other origin, including hostnames, receives no CORS headers. (CORS is a browser-enforced control, not a server-side auth boundary.)
- **Content type:** JSON for everything except `/api/audit/export` and `/api/budgets/:name/events/export` (JSON or CSV attachments) and `/api/events` (SSE stream).
- **Non-200 errors:** Always JSON in the shape `{ "error": "<message>" }`. Unknown `/api/*` paths return `404` with this shape (never HTML).

## Response shape conventions

The sideband uses three principled response shapes, chosen by endpoint category. Knowing which category an endpoint belongs to tells you exactly how to parse its response.

### 1. Resource singletons → `{ "data": <Resource> }`

Endpoints that return one resource by ID always wrap the resource in a `data` key, so clients can destructure `const { data } = await res.json()` without branching on field name.

Endpoints in this category: `GET /api/audit/:id`, `GET /api/approvals/:id`, `GET /api/evidence/:session_id`.

### 2. Paginated lists → `{ "data": [...], "total": N, "limit": N, "offset": N }`

Endpoints that return a filtered collection wrap the array in `data` and flatten pagination metadata at the top level.

- `data` — the current page of results.
- `total` — the full count **after filters are applied** but **before pagination**. Use it to drive "showing N of M" affordances.
- `limit` — the page size the server actually applied. May differ from what the client requested if clamping kicked in (all paginated endpoints clamp to endpoint-specific ranges).
- `offset` — the offset the server actually applied.

For pagination and boolean query fields, the sideband uses tolerant parsing at the boundary: empty or non-numeric `limit` / `offset` values fall back to endpoint defaults, and invalid boolean filter strings are treated as unset rather than causing a 400.

Endpoints in this category: `GET /api/feed`, `GET /api/audit`, `GET /api/approvals`, `GET /api/budgets/:name/events`.

**Large audit records.** `GET /api/feed` and `GET /api/audit` send at most 4 MiB of bodies per page and 1 MiB per record. Every record of the page is still returned, in order. One that does not fit comes without `tool_input`, `evidence_chain` and `upstream_response`, and with `body_omitted_bytes`, their stored size. Read it whole from `GET /api/audit/:id`, or from the export. Tool names over 4 KiB, which only records written by older releases can hold, are shortened in lists and aggregates.

Clients that need a page number compute it as `Math.floor(offset / limit) + 1`.

### 3. RPC / aggregate endpoints → raw object, unwrapped

Endpoints that return a computed view of in-memory state are not "resources" in the REST sense, and wrapping them in `{ data }` adds ceremony without signal. They return their computed view directly, with shapes specific to each endpoint.

Endpoints in this category: `GET /api/health`, `GET /api/analytics`, `GET /api/policy/status`, `GET /api/limits`, `GET /api/adapters`, `GET /api/budgets`, `POST /api/kill-switch`, `DELETE /api/kill-switch`.

Envelope category does not imply authentication policy: when dashboard auth is enabled, `GET /api/analytics`, `GET /api/policy/status`, `GET /api/limits`, `GET /api/adapters`, and `GET /api/budgets` still require auth. `GET /api/health` remains the only intentionally unauthenticated probe endpoint.

`GET /api/health` in particular is preserved in this form so that container orchestrators (Kubernetes, Docker Compose, Nomad) can point healthcheck probes at it without a custom JSON parser: probes only evaluate the HTTP status code, and the flat `status`, `version`, and `uptime` keys stay easy to read for the humans and scripts that hit the same URL.

The auth endpoints (`/api/auth/*`) and the approval action POSTs sit outside these three categories: they return small purpose-built objects (`{ "ok": true }`, the session state) documented inline in their endpoint sections.

### Non-JSON responses

Three endpoints fall outside the envelope model entirely:

- `GET /api/audit/export` — binary download with `Content-Disposition: attachment` and a `text/csv` or `application/json` body. The body is a bare `AuditRecord[]` array (no envelope) or a CSV document, intended for `curl -o audit.json` and spreadsheet pipelines.
- `GET /api/budgets/:name/events/export` — the same attachment contract for one budget's spend ledger: a bare ledger-row array or a CSV document.
- `GET /api/events` — Server-Sent Events stream. Each frame is an `event: <name>\ndata: <json>\n\n` block. Not a single response body.

### Error shape

Every 4xx and 5xx response across every endpoint (with the three non-JSON exceptions above) returns:

```json
{ "error": "Human-readable error message" }
```

A request refused before it reaches an endpoint, because its path holds a backslash or an encoded dot segment (`%2e%2e`) or its `Host` header is malformed, gets a `400` with an empty body instead.

Some validation errors on POST endpoints additionally include a `details` array; see the individual endpoint sections for specifics.

### Field casing

Every type that crosses a JSON boundary — REST response bodies, webhook payloads, SSE event payloads, audit records — uses **snake_case** field names throughout, including inside its TypeScript `interface` definition. There is no camelCase/snake_case mapping layer: `JSON.stringify(obj)` on an internal DTO produces the wire exactly. POST request bodies follow the same convention (`approved_by`, `denied_by`, `reason`).

Strictly-internal TypeScript types (e.g. `ApprovalOutcome`, `RateLimitResult`, constructor option interfaces) remain idiomatic camelCase; they are not serialized. When an internal value needs to flow into a DTO field — for example, copying `outcome.resolvedBy` into an `AuditRecord.approved_by` column — that is a single-line value copy at the boundary, not a shape conversion.

---

## Authentication

When `dashboard.api_secret` is set in `helio.yaml` (default secure mode), authenticated access works in two modes. The value a client presents is always the secret itself. The config may store either that secret or its SHA-256 digest in the form `sha256:<64 hex>`: `helio init` writes the digest and prints the secret once, `helio secret` prints a fresh secret and digest pair, and a `${VAR}` placeholder may resolve to either form.

1. **Browser dashboard flow (recommended for operators)**
   - `POST /api/auth/session` with `{ "secret": "<secret>" }`
   - Server returns an HttpOnly `helio_session` cookie, signed with a key the proxy generates at startup, and a CSRF token in JSON (sessions last 8 hours and never survive a proxy restart)
   - Browser then calls `/api/*` with cookie credentials (no secret exposed in JS runtime)
2. **Machine client flow (backward compatible)**
   - Send `Authorization: Bearer <secret>` on protected `/api/*` calls

Bearer verification is constant time: `verifyBearer` hashes the presented value with SHA-256 and compares it with `timingSafeEqual` against the stored digest, or against the hash of a stored plaintext, so neither the header length nor the stored form changes timing behavior.

Machine-client auth header:

```
Authorization: Bearer <secret>
```

Protected routes reject unauthenticated requests with `401`. Cookie-authenticated mutating routes additionally require `x-helio-csrf`; a missing or mismatched token gets `403` — `{ "error": "Invalid CSRF token" }`.

When `dashboard.api_secret` is unset and the dashboard is enabled, config validation requires `dashboard.allow_open_mode: true` and a loopback `dashboard.host` (`127.0.0.1`, `localhost`, or `::1`) — otherwise the proxy refuses to start. Open mode is also unavailable whenever the secret is mandatory: any rule using `require_approval`, or `policies.flag_destructive: require_approval` or `policies.on_tool_drift: require_approval`, requires `dashboard.api_secret` regardless of `allow_open_mode` (see [Approval Workflows](./approvals.md#authentication)). In the open-mode posture, middleware is a no-op and endpoints are unauthenticated. Do not run this mode behind any shared or non-local endpoint.

`helio init` generates a fresh 256-bit secret on first run, prints it once to stderr, and writes only its `sha256:` digest into the scaffolded `helio.yaml`. Keep that secret unless you are intentionally opting into local open mode.

If an operator loses the secret, recover by running `helio secret`, storing the printed `digest:` value under `dashboard.api_secret` in `helio.yaml`, and restarting the proxy; `dashboard.*` changes are not applied by a hot reload. Existing sessions are invalidated and all browser clients must sign in again.

---

## Endpoints

### Health and diagnostics

#### GET /api/health

Liveness and version probe. **Does not require authentication** — it stays open (alongside the `/api/auth/*` login endpoints) so that container healthchecks can hit it without bearer plumbing.

**Response (200):**

```json
{
  "status": "ok",
  "version": "0.0.0",
  "uptime": 3601.42
}
```

- `status` — always `"ok"` when the process is responsive.
- `version` — the Helio proxy version string, read from `package.json` at runtime. Set automatically by the release workflow from the git tag.
- `uptime` — seconds since the proxy process started, as reported by `process.uptime()`.

**Raw-shape endpoint:** stays unwrapped for Kubernetes/Docker liveness probe compatibility.

#### GET /api/auth/session

Returns the current dashboard auth state for browser bootstrapping and session refresh checks.

**Response (200):**

```json
{
  "auth_required": true,
  "authenticated": true,
  "expires_at": "2026-04-20T12:34:56.000Z",
  "csrf_token": "optional-when-authenticated"
}
```

- `auth_required` — `true` when `dashboard.api_secret` is configured.
- `authenticated` — `true` when the current request is authenticated (session cookie or bearer).
- `expires_at` — present for authenticated cookie sessions.
- `csrf_token` — present for authenticated cookie sessions; include as `x-helio-csrf` on mutating cookie-auth calls.

#### POST /api/auth/session

Creates a browser session from the dashboard secret (the secret itself, never a stored `sha256:` digest).

**Request body:**

```json
{ "secret": "<secret>" }
```

**Behavior:**

- On success: sets `Set-Cookie: helio_session=...; HttpOnly; SameSite=Lax; Path=/; ...` and returns `{ auth_required: true, authenticated: true, expires_at, csrf_token }`.
- On invalid secret: returns `401 { "error": "Unauthorized" }`.
- On a malformed or invalid body: returns `400` — `{ "error": "Invalid JSON" }` or `{ "error": "Validation error", "details": [...] }`.

#### POST /api/auth/logout

Revokes the current session (if present), clears `helio_session`, and returns:

```json
{ "ok": true }
```

#### GET /api/analytics

Aggregated statistics for the dashboard charts. Computed from the audit store for the supplied time range.

**Query parameters:**

| Parameter  | Default                | Description                                                           |
| ---------- | ---------------------- | --------------------------------------------------------------------- |
| `from`     | `now - 24h` (ISO 8601) | Start of the aggregation window (inclusive).                          |
| `to`       | `now` (ISO 8601)       | End of the aggregation window (inclusive).                            |
| `upstream` | —                      | Scope every aggregate to one upstream name (exact match, issue #297). |

**Response (200):**

```json
{
  "total": 1247,
  "allowed_total": 1100,
  "blocked_total": 147,
  "dry_run_total": 94,
  "applied_total": 1153,
  "by_decision": [
    { "decision": "allow", "count": 1100 },
    { "decision": "deny", "count": 89 },
    { "decision": "require_approval", "count": 58 }
  ],
  "by_block_reason": [
    { "reason": "policy_denied", "count": 89 },
    { "reason": "approval_denied", "count": 31 },
    { "reason": "approval_timeout", "count": 27 },
    { "reason": "client_disconnected", "count": 12 },
    { "reason": "shutdown_cancelled", "count": 4 }
  ],
  "top_tools": [
    { "tool_name": "get_weather", "upstream": null, "count": 412 },
    { "tool_name": "send_email", "upstream": null, "count": 301 }
  ],
  "approval_rate": 0.87,
  "per_hour": [
    { "bucket": "2026-04-15T10:00:00Z", "count": 52 },
    { "bucket": "2026-04-15T11:00:00Z", "count": 60 }
  ]
}
```

- `total` — total number of audit records in the window.
- `allowed_total`: records that resolved without a block (`block_reason IS NULL`), excluding drift events (`tool_drift`, `tool_drift_reverted` and `baseline_accepted` decisions) and policy reload records (`record_kind: policy_reload`). When drift events or reload records fall inside the window, `allowed_total + blocked_total` adds up to less than `total`.
- `blocked_total` — records that resolved with a block (`block_reason IS NOT NULL`), excluding policy reload records (a refused reload carries its outcome in `block_reason` but is not a blocked call).
- `dry_run_total` — records produced in dry-run mode (`dry_run = true`). Policy reload records are excluded.
- `applied_total` — records produced in applied mode (`dry_run = false`). Policy reload records are excluded.
- `by_decision` — counts grouped by `policy_decision`, sorted descending. Policy reload records are excluded.
- `by_block_reason` — blocked counts grouped by `block_reason`, sorted descending. Policy reload records are excluded.
- `client_disconnected` and `shutdown_cancelled` are counted in `blocked_total` and `by_block_reason`, and remain distinct from human denials (`approval_denied`) and natural timeouts (`approval_timeout`).
- `top_tools` — top 10 rows by call count, sorted descending. Each row is a (tool, upstream) pair (issue #297): same-named tools on different upstreams stay distinct, and `upstream` is null in singular mode — where the rows reduce to exactly the per-tool shape. Drift events, nameless-call rejections (`policy_decision: rejected`), and policy reload records are excluded — none names a real tool.
- `approval_rate` — `approved / total_require_approval` in the window, or `null` when no approvals were requested.
- `per_hour` — hourly buckets of record counts over the window.

**Raw-shape endpoint:** this is an RPC-style view, not a resource lookup.

#### GET /api/policy/status

The authority report (issue #396): the tool surface the running proxy primed, the loaded policy's coverage of it, what the audit store holds for a window, and the readiness block. This is what `helio policy status` prints (`--format json` is this body verbatim) and what the dashboard's readiness notice reads. The vocabulary is defined in the [Policy Guide](./policies.md#policy-coverage-helio-policy-status).

**Query parameters:**

| Parameter | Default | Description                                                                                                                      |
| --------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `window`  | `4h`    | The persisted window, in the config duration grammar, from `1m` to `30d`. Echoed as sent (`240m` stays `240m`); otherwise `400`. |

**Response (200):**

```json
{
  "schema_version": 1,
  "generated_at": "2026-09-21T13:08:43.335Z",
  "window": "4h",
  "kill_switch": { "active": false, "since": null, "surface": null, "durable": false },
  "policy": {
    "rule_count": 1,
    "default_action": "allow",
    "dry_run": false,
    "flag_destructive": null,
    "on_tool_drift": "block",
    "enforces_nothing": false
  },
  "surface": {
    "pairs": 2,
    "upstream_count": 1,
    "adapter_origin_count": 0,
    "annotated_destructive": 1,
    "default_destructive": 0,
    "annotation_free_doors": [],
    "doors": [
      {
        "kind": "upstream",
        "name": null,
        "available": true,
        "unavailable_reason": null,
        "tool_count": 2,
        "annotated_count": 2,
        "annotated_destructive": 1
      }
    ],
    "unavailable": []
  },
  "coverage": {
    "matched": 1,
    "conditional": 0,
    "uncovered": 1,
    "default_action": "allow",
    "by_effective_action": {
      "allow": 1,
      "deny": 1,
      "require_approval": 0,
      "rate_limit": 0,
      "spend_limit": 0,
      "dry_run": 0
    },
    "pairs": [
      {
        "door": { "kind": "upstream", "name": null },
        "tool": "send_email",
        "destructive": "no",
        "drifted": false,
        "flagged_destructive": false,
        "status": "uncovered",
        "matched_rule": null,
        "conditional_rules": [],
        "effective_action": "allow",
        "effective_source": "default"
      },
      {
        "door": { "kind": "upstream", "name": null },
        "tool": "delete_record",
        "destructive": "annotated",
        "drifted": false,
        "flagged_destructive": false,
        "status": "matched",
        "matched_rule": { "name": "block-destructive", "index": 0, "action": "deny" },
        "conditional_rules": [],
        "effective_action": "deny",
        "effective_source": "rule"
      }
    ]
  },
  "persisted": {
    "window": "4h",
    "since": "2026-09-21T09:08:43.335Z",
    "calls_in_window": 4,
    "sessions_in_window": 2,
    "tool_doors_called_in_window": 2,
    "pairs_called_in_window": [
      { "door": { "kind": "upstream", "name": null }, "tool": "delete_record", "calls": 1 },
      { "door": { "kind": "upstream", "name": null }, "tool": "send_email", "calls": 3 }
    ],
    "reachable_permitted_never_called_in_window": 0,
    "called_not_reachable_in_window": 0,
    "first_seen": "2026-09-21T13:08:42.133Z"
  },
  "readiness": {
    "ready": false,
    "suppressed": true,
    "calls_in_window": 4,
    "tool_doors_called_in_window": 2,
    "first_seen": "2026-09-21T13:08:42.133Z",
    "thresholds": { "min_calls": 100, "min_tool_doors": 3 }
  }
}
```

Top level:

| Field            | Description                                                                                                                                                                                                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema_version` | `1`. Bumped only for a breaking change to this shape; additive fields do not bump it.                                                                                                                                                                                                              |
| `generated_at`   | When the report was assembled (ISO 8601).                                                                                                                                                                                                                                                          |
| `window`         | The `window` query parameter as sent, or `4h`.                                                                                                                                                                                                                                                     |
| `kill_switch`    | The [kill switch](./kill-switch.md) as the answering process sees it: `active`, `since` (ISO 8601, null when inactive), `surface` (`file`, `env`, `api` or null) and `durable` (whether the marker file backs the halt). Additive; `helio policy status` prints it as its first line while active. |
| `policy`         | `rule_count`, `default_action`, `dry_run`, `flag_destructive` (`log`, `require_approval` or null), `on_tool_drift` (the effective mode, `block` when unset), and `enforces_nothing` (zero rules, default allow, no dry-run: the no-enforcement predicate).                                         |

`surface`, the doors the proxy primed:

| Field                   | Description                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pairs`                 | Tool-door pairs on every available door, adapter origins included.                                                                                                                                                                                    |
| `upstream_count`        | Primed upstream doors.                                                                                                                                                                                                                                |
| `adapter_origin_count`  | Sideband origins whose `/evaluate` calls carried a tool definition.                                                                                                                                                                                   |
| `annotated_destructive` | Pairs whose baseline sets `destructiveHint: true` explicitly.                                                                                                                                                                                         |
| `default_destructive`   | Pairs destructive by MCP default: no `annotations` object, or no `destructiveHint` key.                                                                                                                                                               |
| `annotation_free_doors` | Names of doors with tools where no tool carries an annotations object.                                                                                                                                                                                |
| `doors[]`               | One entry per door: `kind` (`upstream` or `adapter`), `name` (the upstream name, null in singular mode) or `origin`, `available`, `unavailable_reason` (the prime failure reason, or null), `tool_count`, `annotated_count`, `annotated_destructive`. |
| `unavailable[]`         | The doors not primed when the report was assembled, `{ name, reason }`; `name` is the upstream URL or command in singular mode.                                                                                                                       |

`coverage`, the loaded policy against those pairs:

| Field                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matched`             | Pairs some rule's full match fires for (with the door's baseline annotations, the configured environment and the upstream name, and no arguments).                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `conditional`         | Pairs no rule fully matches but some rule matches once `match.input` (or `match.metadata`, on an adapter origin) is set aside.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `uncovered`           | Pairs no rule can match; they fall through to `default_action`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `default_action`      | `policies.default`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `by_effective_action` | Pairs by `effective_action`, one key per action.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pairs[]`             | One entry per pair: `door` (`{ kind, name }` or `{ kind, origin }`), `tool`, `destructive` (`annotated`, `default` or `no`), `drifted`, `flagged_destructive` (true when `flag_destructive` would fire for an argument-less call), `status` (`matched`, `conditional` or `uncovered`), `matched_rule` (`{ name, index, action }` or null), `conditional_rules[]` (`{ name, index, action, on }` with `on` `arguments` or `metadata`, the rules ahead of the deciding one that fire only for some calls), `effective_action`, and `effective_source` (`rule`, `default`, `flag_destructive` or `drift`). |

`persisted`, what the audit store holds for the window (`record_kind: tool_call` rows, non-tool decisions excluded, denied and dry-run calls included; `created_at` is insert time, so "persisted in", not "occurred in"):

| Field                                        | Description                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window`, `since`                            | The window and its start (ISO 8601).                                                                                                                                                                                                                                                                                                          |
| `calls_in_window`                            | Tool calls persisted in the window.                                                                                                                                                                                                                                                                                                           |
| `sessions_in_window`                         | Distinct session ids among them.                                                                                                                                                                                                                                                                                                              |
| `tool_doors_called_in_window`                | Distinct `(tool_name, upstream, origin)` groups among them.                                                                                                                                                                                                                                                                                   |
| `pairs_called_in_window[]`                   | Those groups as `{ door, tool, calls }`. A row with `origin: mcp` belongs to the MCP door named by its `upstream` (null is the singular door); any other origin is that adapter's door. An adapter that declares `origin: mcp` therefore shares the singular MCP door's persisted counts, while its cache stays a separate door in `surface`. |
| `reachable_permitted_never_called_in_window` | Surface pairs whose `effective_action` is `allow` that no persisted call in the window names.                                                                                                                                                                                                                                                 |
| `called_not_reachable_in_window`             | Called pairs on no primed door: a door not primed, a tool that left the list, or an adapter origin the surface does not list.                                                                                                                                                                                                                 |
| `first_seen`                                 | The earliest persisted tool call within retention (not the install date), or null on an empty store.                                                                                                                                                                                                                                          |

`readiness`, the startup nudge's inputs: `ready` (the window holds at least `thresholds.min_calls` calls across `thresholds.min_tool_doors` pairs: 100 across 3), `suppressed` (the policy enforces something, the negation of `policy.enforces_nothing`), `calls_in_window`, `tool_doors_called_in_window`, `first_seen` and `thresholds`. The dashboard shows its notice when `ready` and not `suppressed`.

**Errors:** `400` `{ "error": "window must be a duration between 1m and 30d (for example 4h, 240m or 7d)" }`; `503` `{ "error": "policy status is not available in this process" }` when the app was created without a report source (a direct embedder), because the surface lives only in the running proxy.

**Raw-shape endpoint:** an RPC-style view computed at request time from the primed caches, the loaded policy and the audit store.

#### GET /api/limits

Current state of every active rate-limit and spend-limit bucket. Returns empty arrays when no buckets exist yet.

**Response (200):**

```json
{
  "rate_limits": [
    {
      "key": "tool:send_email:rule:0",
      "current": 12,
      "limit": 50,
      "window_ms": 60000,
      "reset_at_ms": 1744718400000
    }
  ],
  "spend_limits": [
    {
      "key": "session:abc-123:rule:2",
      "current_spend": 4.75,
      "limit": 20.0,
      "currency": "USD",
      "window_ms": 86400000,
      "reset_at_ms": 1744804800000
    }
  ]
}
```

- `rate_limits[].current` — calls consumed in the current window.
- `rate_limits[].reset_at_ms` — epoch ms at which the oldest recorded call ages out of the sliding window and `current` drops. The bucket does not reset wholesale.
- `spend_limits[].current_spend` — total spend in the current window in `currency`.
- `rate_limits[].key` and `spend_limits[].key` — both carry a `:rule:<index>` suffix naming the rule that owns the bucket; two rules sharing a scope track separately.

**Raw-shape endpoint:** this is an RPC-style view.

#### GET /api/adapters

Per-origin liveness of the adapters driving the [SDK sideband's governance API](./adapter-api.md): when each origin was first and last seen, and the `adapter_version` it most recently reported on `POST /evaluate`. State is in-memory (reset on restart) and bounded by the sideband's 32-origin budget. Returns an empty list when the SDK sideband is disabled, so dashboards need no capability probe.

**Response (200):**

```json
{
  "adapters": [
    {
      "origin": "openclaw",
      "adapter_version": "0.1.0",
      "first_seen": "2026-07-04T12:00:00.000Z",
      "last_seen": "2026-07-04T12:34:56.789Z"
    }
  ]
}
```

- An entry is **created by the origin's first `POST /evaluate`** (the path that enforces the origin budget). `/install-scan` and `/audit` only refresh existing entries, so an origin whose sole traffic is install scans does not appear here.
- `adapter_version` — the last value the origin supplied on `/evaluate`; `null` until one is supplied.
- `last_seen` — the most recent `/evaluate`, `/install-scan`, or successfully finalized `/audit` from the origin. Entries are sorted most recently seen first.

**Raw-shape endpoint:** this is an RPC-style view.

---

### Budgets

Named cross-tool spend budgets (the `budgets:` config section). See the [Policy Guide](./policies.md) for budget semantics.

#### GET /api/budgets

Every configured budget with its live bucket states. Unlike `GET /api/limits`, which lists only live keys, configured budgets appear even with zero live buckets (`"buckets": []`) — the dashboard shows every pot at full headroom. Zero budgets configured returns `{ "budgets": [] }`.

**Response (200):**

```json
{
  "budgets": [
    {
      "name": "session-cap",
      "limit": 50,
      "currency": "USD",
      "window": "session",
      "key": "session",
      "on_exceed": "require_approval",
      "buckets": [
        {
          "bucket_key": "budget:session-cap:session:abc123",
          "spent": 12.5,
          "remaining": 37.5,
          "reset_at_ms": null,
          "last_activity_ms": 1783944000000
        }
      ]
    }
  ]
}
```

- `window` — the raw config string: a duration like `"24h"`, or `"session"`.
- `buckets[].reset_at_ms` — epoch ms at which the bucket's oldest recorded charge ages out of the sliding window; `null` for session windows (the pot never replenishes; idle pots are collected instead).
- `buckets[].remaining` — headroom before the next charge: `max(0, limit - spent)`. An approved overage can push `spent` past `limit`; `remaining` floors at 0.

**Raw-shape endpoint:** this is an RPC-style view.

#### GET /api/budgets/:name/events

One budget's spend history — the durable ledger rows behind the pot, newest first. This is the "where did the money go" surface: rows survive restarts and config changes (history spans config resets; a `limit`/`currency`/`window`/`key` change resets the live pot but not the listing), and are bounded by the audit `retention` window.

**Query parameters:**

| Param    | Default | Notes                       |
| -------- | ------- | --------------------------- |
| `limit`  | 50      | Page size, clamped to 1000. |
| `offset` | 0       | Pagination offset.          |

An unknown budget name returns `200` with an empty page (budget names are configuration, not secrets, and 404 semantics would race hot-reloads).

**Response (200):**

```json
{
  "data": [
    {
      "id": "0d9e7c3a-9be2-4de1-a2fc-6f0f4bfae1a2",
      "budget_name": "session-cap",
      "bucket_key": "budget:session-cap:session:abc123",
      "kind": "approved_overage",
      "amount": 5,
      "currency": "USD",
      "tool_name": "stripe_charge",
      "origin": "mcp",
      "audit_record_id": "b53a2f8e-6a3d-4a56-8a3c-2f1f9df1c001",
      "timestamp": "2026-07-13T12:00:00.000Z",
      "timestamp_ms": 1783944000000,
      "created_at": "2026-07-13T12:00:00.012Z",
      "upstream": null
    }
  ],
  "total": 137,
  "limit": 50,
  "offset": 0
}
```

- `kind` — `spend`, or `approved_overage` for charges committed through a break-glass approval.
- `upstream` — upstream attribution read from the charge's audit record (issue #292). Null in singular mode, on rows whose `audit_record_id` is null or unresolved, and on rows predating the audit column.
- `audit_record_id` — the audit record of the call that produced the charge. The ledger is the source of truth for spend; the audit trail for calls — the referenced audit row may lag briefly (async audit writer) or be missing after a crash.
- `origin` — `mcp`, or the adapter origin for sideband-committed charges.

#### GET /api/budgets/:name/events/export

Bulk export of one budget's ledger rows as a downloadable attachment. **Not a JSON envelope** — the body is a bare array of the listing's wire rows (or a CSV document with the same thirteen columns, in the same order). Returned with `Content-Disposition: attachment; filename="helio-budget-<name>-events.<ext>"`, where `<name>` is the budget name stripped to the config-name character set (`A-Z a-z 0-9 _ -`), so browsers download a file identifiable per pot.

Rows are exported newest-first — the listing's own order, and the deliberate opposite of the audit export's oldest-first: this endpoint takes no time filters, so a capped export keeps the most recent spend reachable, while older rows age out through the audit `retention` window. Like the listing, history spans config resets, and an unknown budget name returns `200` with an empty artifact.

**Query parameters:**

| Parameter | Default | Description                     |
| --------- | ------- | ------------------------------- |
| `format`  | `json`  | `json` or `csv`.                |
| `limit`   | `10000` | Maximum records. Capped at 10k. |

**Example:**

```bash
curl -s -H "Authorization: Bearer $HELIO_DASHBOARD_SECRET" \
  "http://localhost:3100/api/budgets/daily-cap/events/export?format=csv" > daily-cap.csv
```

CSV cells follow the audit export's serialization rules: RFC 4180 escaping, null `audit_record_id` as an empty cell, and the formula-injection defense described in [Audit Trail → CSV Format](./audit.md#csv-format). The dashboard's Budgets view offers the same download per pot, and `helio export --budgets <name>` produces it offline from the database file.

**Non-JSON endpoint** — attachment download, no envelope.

---

### Audit

See [Audit Trail](./audit.md) for the full audit record field reference and CLI export documentation.

#### GET /api/feed

Most recent audit records, newest-first. Designed for a live "activity feed" view; its server-side filters are `upstream` (issue #292) and `session_source` (issue #316) — every other dimension stays client-side.

**Query parameters:**

| Parameter        | Default | Range      | Description                                                                                                  |
| ---------------- | ------- | ---------- | ------------------------------------------------------------------------------------------------------------ |
| `limit`          | `50`    | `[1, 200]` | Maximum records per response.                                                                                |
| `offset`         | `0`     | `[0, ∞)`   | Number of records to skip.                                                                                   |
| `upstream`       | —       | —          | Filter by upstream name (exact match).                                                                       |
| `session_source` | —       | —          | Filter by session identity source (`header`, `meta`, `legacy_header`, `transport`, `sideband`; exact match). |

**Response (200):**

```json
{
  "data": [
    /* AuditRecord[] */
  ],
  "total": 1247,
  "limit": 50,
  "offset": 0
}
```

See [Audit Trail → What's Recorded](./audit.md#whats-recorded) for the full `AuditRecord` field list.

**Paginated-list envelope.**

#### GET /api/audit

Searchable, filtered, paginated audit log.

**Query parameters:**

| Parameter             | Default | Range          | Description                                                                                                    |
| --------------------- | ------- | -------------- | -------------------------------------------------------------------------------------------------------------- |
| `limit`               | `50`    | `[1, 1000]`    | Page size.                                                                                                     |
| `offset`              | `0`     | `[0, ∞)`       | Number of records to skip.                                                                                     |
| `tool`                | —       | —              | Tool name substring filter (`LIKE %tool%`).                                                                    |
| `decision`            | —       | —              | Filter by `policy_decision`.                                                                                   |
| `reason`              | —       | —              | Filter by `block_reason`.                                                                                      |
| `blocked`             | —       | `true`/`false` | Filter by whether `block_reason` is non-null.                                                                  |
| `session`             | —       | —              | Filter by session ID.                                                                                          |
| `agent`               | —       | —              | Filter by agent ID.                                                                                            |
| `from`                | —       | ISO 8601       | Lower bound on `created_at` (inclusive).                                                                       |
| `to`                  | —       | ISO 8601       | Upper bound on `created_at` (inclusive).                                                                       |
| `upstream_status_min` | —       | integer        | Minimum upstream HTTP status (inclusive).                                                                      |
| `upstream_status_max` | —       | integer        | Maximum upstream HTTP status (inclusive).                                                                      |
| `destructive`         | —       | `true`/`false` | Filter by the `flagged_destructive` column.                                                                    |
| `dry_run`             | —       | `true`/`false` | Filter by the `dry_run` column.                                                                                |
| `origin`              | —       | —              | Filter by enforcement origin (`mcp`, or an adapter slug like `openclaw`).                                      |
| `record_kind`         | —       | —              | Filter by record category (`tool_call`, `drift_event`, `install_scan`, `evaluation_expired`, `policy_reload`). |
| `channel_id`          | —       | —              | Filter by `metadata.channel_id` (adapter-supplied).                                                            |
| `sender_id`           | —       | —              | Filter by `metadata.sender_id` (adapter-supplied).                                                             |
| `upstream`            | —       | —              | Filter by upstream name (issue #292).                                                                          |
| `session_source`      | —       | —              | Filter by session identity source (`header`, `meta`, `legacy_header`, `transport`, `sideband`; issue #250).    |

`tool`, `origin`, `channel_id`, and `sender_id` use substring matching (`LIKE %value%`). `decision`, `reason`, `session`, `agent`, `record_kind`, `upstream`, and `session_source` use exact equality matching (rows with a null `upstream` or `session_source` never match a filter value).

**Response (200):**

```json
{
  "data": [
    /* AuditRecord[] */
  ],
  "total": 1247,
  "limit": 50,
  "offset": 0
}
```

**Paginated-list envelope.**

#### GET /api/audit/:id

Look up a single audit record by ID. A record whose bodies are over 8 MiB comes in the reduced form described under [Paginated lists](#2-paginated-lists---data--total-n-limit-n-offset-n-), with `body_omitted_bytes`; the export returns it whole.

**Response (200):**

```json
{
  "data": {
    /* AuditRecord */
  }
}
```

**Error responses:**

- `404` — `{ "error": "Record not found" }`

**Resource-singleton envelope.**

#### GET /api/audit/export

Bulk export of audit records as a downloadable attachment. **Not a JSON envelope** — the body is a bare `AuditRecord[]` array (or a CSV document). Returned with `Content-Disposition: attachment; filename="helio-audit-export.<ext>"` so browsers trigger a download.

The response is streamed one record at a time and has no `Content-Length`. Records are never reduced here, so one very large record can exhaust the proxy's heap; see [Very large records](./audit.md#very-large-records). A read failure partway ends the download early, so a JSON export that does not end in `]` is incomplete.

Records are exported oldest-first (ascending `created_at`) — the opposite of the newest-first list endpoints. Combined with the `limit` cap, an export whose filters match more than 10k records returns the oldest 10k.

**Query parameters:**

| Parameter             | Default | Description                                                                                                    |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| `format`              | `json`  | `json` or `csv`.                                                                                               |
| `limit`               | `10000` | Maximum records. Capped at 10k.                                                                                |
| `tool`                | —       | Filter by tool name substring.                                                                                 |
| `decision`            | —       | Filter by policy decision.                                                                                     |
| `reason`              | —       | Filter by block reason.                                                                                        |
| `blocked`             | —       | Filter by whether `block_reason` is non-null.                                                                  |
| `dry_run`             | —       | Filter by dry-run records (`true`/`false`).                                                                    |
| `session`             | —       | Filter by session ID.                                                                                          |
| `agent`               | —       | Filter by agent ID.                                                                                            |
| `from`                | —       | Start time (ISO 8601).                                                                                         |
| `to`                  | —       | End time (ISO 8601).                                                                                           |
| `upstream_status_min` | —       | Minimum upstream HTTP status (inclusive).                                                                      |
| `upstream_status_max` | —       | Maximum upstream HTTP status (inclusive).                                                                      |
| `origin`              | —       | Filter by enforcement origin (`mcp`, or an adapter slug like `openclaw`).                                      |
| `record_kind`         | —       | Filter by record category (`tool_call`, `drift_event`, `install_scan`, `evaluation_expired`, `policy_reload`). |
| `channel_id`          | —       | Filter by `metadata.channel_id` (adapter-supplied).                                                            |
| `sender_id`           | —       | Filter by `metadata.sender_id` (adapter-supplied).                                                             |
| `upstream`            | —       | Filter by upstream name (exact match, issue #292).                                                             |
| `session_source`      | —       | Filter by session identity source (`header`, `meta`, `legacy_header`, `transport`, `sideband`; issue #250).    |

See [Audit Trail → Dashboard API Export](./audit.md#dashboard-api-export) for full context and examples.

**Non-JSON endpoint** — attachment download, no envelope.

---

### Approvals

See [Approval Workflows](./approvals.md) for the full approval model, channel configuration, timeout semantics, and break-glass policy.

#### GET /api/approvals

List approval tickets. Resolved tickets stay listed for up to an hour, within a shared 1 MiB of arguments (see [Approvals](./approvals.md)). Tickets are sorted newest-first by `requested_at` before pagination, so `offset=0` always points at the most recent page regardless of queue depth.

**Query parameters:**

| Parameter | Default | Range       | Description                                                                                                                           |
| --------- | ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `status`  | —       | see below   | Filter by `pending` / `approved` / `denied` / `timeout` / `break_glass` / `client_disconnected` / `shutdown_cancelled` / `cancelled`. |
| `limit`   | `50`    | `[1, 1000]` | Page size.                                                                                                                            |
| `offset`  | `0`     | `[0, ∞)`    | Number of tickets to skip.                                                                                                            |

**Response (200):**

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

`total` reflects the full count **after** the `status` filter but **before** pagination.

**Paginated-list envelope.**

#### GET /api/approvals/:id

Look up a single approval ticket by ID.

**Response (200):**

```json
{
  "data": {
    "id": "ticket-abc",
    "tool_name": "delete_record",
    "tool_input": { "id": "rec-1" },
    "matched_rule": "rule-destructive",
    "rule_index": 0,
    "channel_name": "dashboard",
    "session_id": "session-abc",
    "session_source": "header",
    "requested_at": "2026-04-15T10:00:00.000Z",
    "timeout_at": "2026-04-15T10:05:00.000Z",
    "timeout_ms": 300000,
    "status": "pending",
    "notification_failures": []
  }
}
```

`session_source` (issue #251) appears when a session identity resolved (`sideband` on adapter-owned tickets), and `upstream` (issue #292) appears only on tickets from a named upstream — both are omitted entirely when unattributed. Resolved tickets additionally include `resolved_at`, plus — depending on resolution — `resolved_by`, `denial_reason`, or `break_glass_reason` (`resolved_by` appears only when a resolver identity was supplied; the proxy's own `timeout`, `client_disconnected`, and `shutdown_cancelled` resolutions never include one). Resolution statuses include `approved`, `denied`, `timeout`, `break_glass`, `client_disconnected`, `shutdown_cancelled`, and — for adapter-owned tickets — `cancelled`. Escalated tickets include `escalated_at` and `escalated_to`; `notification_failures` records failed notification deliveries. Tickets live in memory, and resolved tickets are dropped about an hour after resolution — see [Approval Workflows](./approvals.md) for the retention model.

**Error responses:**

- `404` — `{ "error": "Ticket not found" }`

**Resource-singleton envelope.**

#### POST /api/approvals/:id/approve

Approve a pending ticket.

**Request body:**

```json
{ "approved_by": "alice" }
```

**Response (200):**

```json
{ "ok": true }
```

**Error responses:**

- `400` — `{ "error": "Invalid JSON" }` or `{ "error": "Validation error", "details": [...] }`
- `404` — `{ "error": "Ticket not found" }`
- `409` — `{ "error": "Ticket already resolved", "status": "<current-status>" }`
- `409`: `{ "error": "kill_switch_active", "suggestion": "resume Helio first; the ticket keeps its remaining time" }` while the [kill switch](./kill-switch.md) is active, answered before the ticket lookup
- `409` — `{ "error": "native_ticket", "resolve_in": "<origin>" }` for adapter-owned tickets (`channel_name` of `native:<origin>`): their approval UI lives in the adapter, so the `/api/approvals/*` endpoints refuse to resolve them. See the [adapter governance API](./adapter-api.md).

#### POST /api/approvals/:id/deny

Deny a pending ticket.

**Request body:**

```json
{ "denied_by": "bob", "reason": "Suspicious activity" }
```

`reason` is optional.

**Response (200):**

```json
{ "ok": true }
```

**Error responses:** same as `/approve`.

#### POST /api/approvals/:id/break-glass

Emergency force-approval. Both `approved_by` and `reason` are required. The resolution is flagged in the audit trail.

**Request body:**

```json
{ "approved_by": "admin", "reason": "Emergency override needed" }
```

**Response (200):**

```json
{ "ok": true }
```

**Error responses:** same as `/approve`.

---

### Kill switch

See [Kill Switch](./kill-switch.md) for the operator halt: the marker file, `helio kill` and `helio resume`, the frozen approvals and the accepted limits. Both verbs answer raw objects and sit under the `/api/*` authentication above (a cookie session also needs `x-helio-csrf`). In open mode (no secret) both answer `403` before any write or unlink:

```json
{
  "error": "kill_switch_requires_secret",
  "marker": "helio.yaml.kill",
  "suggestion": "run helio kill -c <config> or helio resume -c <config>, or create and delete the marker file by hand"
}
```

A process with no kill switch (a direct embedder) answers `503 { "error": "kill switch is not available in this process" }`.

#### POST /api/kill-switch

Halt every governed call. The endpoint writes the same `<config>.kill` marker `helio kill` writes, where this process can write the config directory; otherwise the halt is memory-only and the response says so.

**Request body (optional):**

```json
{ "actor": "alice" }
```

`actor` (1 to 200 characters) is recorded on the audit record; when omitted, the credential's mode (`bearer` or `session`) stands in.

**Response (200):**

```json
{ "killed": true, "changed": true, "durable": true, "since": "2026-09-26T12:27:03.000Z" }
```

- `durable: false` carries a `note`: `this process cannot write the marker beside the config (EACCES), so this halt is memory-only and ends with the process; run helio kill -c <config> where the config directory is writable`. The marker path is not in the body.
- Already killed: `{ "killed": true, "changed": false, "durable": <bool>, "since": "<ISO 8601>" }`.

**Error responses:** `400` invalid JSON or a malformed `actor`; `401` / `403` as for every mutating route.

#### DELETE /api/kill-switch

Resume. The endpoint resumes only by unlinking the marker (or by clearing a memory-only halt that has no file); if the unlink fails the process stays killed.

**Response (200):**

```json
{ "killed": false, "changed": true }
```

- Not killed: `{ "killed": false, "changed": false }`.

**Error responses:**

- `409`: `{ "error": "marker_unlink_failed", "killed": true, "code": "EACCES", "suggestion": "run helio resume -c <config> where the config directory is writable, or delete the marker by hand" }`; nothing changed.

---

### Tool baselines

See [Baselines across restarts](./policies.md#baselines-across-restarts) for the persisted drift baselines these endpoints read and replace. Both sit under the `/api/*` authentication above. A process without the dependency (a direct embedder) answers `503 { "error": "baselines are not available in this process" }` on either.

#### GET /api/baselines

List the baselines every upstream door holds right now, joined from the running proxy's memory (present, drifted, restored) and the persisted rows (the instants and the acceptor). `helio baseline list [--upstream <name>]` is this request. A read: it serves in open mode like `GET /api/policy/status`, and a cookie session needs no `x-helio-csrf` header.

**Query:** `upstream` (optional) names one door on a config with named upstreams; omitted, every door is listed. An empty value is a `400`.

**Response (200):**

```json
{
  "persist_baselines": true,
  "doors": [
    {
      "upstream": "mail",
      "primed": true,
      "baselines": [
        {
          "tool": "get_weather",
          "upstream": "mail",
          "fingerprint_sha256": "9f2c…",
          "first_seen": "2026-09-28T12:50:11.039Z",
          "last_confirmed": "2026-09-28T12:50:11.041Z",
          "accepted_at": null,
          "accepted_by": null,
          "restored": true,
          "present": true,
          "drifted": false
        }
      ]
    }
  ]
}
```

`persist_baselines` is the process-wide `policies.persist_baselines` value; under `false` the instants and the acceptor are null, since no row exists, while `present` and `drifted` still come from memory. `primed` is false until the door has applied a live `tools/list`; before that every entry is a restored row the proxy has not yet compared (`present: false`). `restored` means reloaded from disk and not since accepted; `present` means named by the door's most recent list; `drifted` means the current definition differs from the baseline, which stays true for a tool a later list omitted. `upstream` is null on a single-upstream config, on the door and on every entry. The accept body and the `baseline_accepted` record carry the canonical JSON of the definition under `fingerprint`; `fingerprint_sha256` is the hex SHA-256 of that string, and the accept command prints its first eight characters.

**Error responses:** `400` a malformed query; `401` as for every route under a secret; `404 unknown_upstream` with the accept route's suggestion when no door matches (a name that is not configured, or any name on a single-upstream config).

#### POST /api/baselines/accept

Accept a drifted tool's current definition as its baseline on one upstream door: the stored row is replaced, the drift state is dropped, a `baseline_accepted` [audit record](./audit.md#tool-definition-drift-records) is written and the block lifts at once. `helio baseline accept <tool> [--upstream <name>]` is this request. A cookie session also needs `x-helio-csrf`. In open mode (no secret) it answers `403` before anything else:

```json
{
  "error": "baseline_accept_requires_secret",
  "suggestion": "set dashboard.api_secret and restart, then run helio baseline accept <tool> -c <config>"
}
```

**Request body:**

```json
{ "tool": "get_weather", "upstream": "mail", "actor": "alice" }
```

`tool` is required. `upstream` names the door on a config with named upstreams and must be omitted on a single-upstream config. `actor` (1 to 200 characters) is recorded as `approved_by`; when omitted, the credential's mode (`bearer` or `session`) stands in.

**Response (200):**

```json
{
  "accepted": true,
  "tool": "get_weather",
  "upstream": "mail",
  "previous_fingerprint": "{\"annotations\":…}",
  "fingerprint": "{\"annotations\":…}",
  "persisted": true,
  "audit_record_id": "6a1f…"
}
```

`upstream` is null on a single-upstream config; `persisted` is false under `policies.persist_baselines: false` (the acceptance lives in memory only until the next restart).

**Error responses**, each `{ "error": "<code>", "suggestion": "<one sentence>" }`:

- `400` invalid JSON or a malformed body; `401` / `403` as for every mutating route.
- `404 unknown_upstream`: no door matches (a name that is not configured, or any name on a single-upstream config).
- `404 unknown_tool`: the tool is not in the door's current `tools/list`.
- `409 door_not_primed`: the door has not applied a live `tools/list` yet.
- `409 not_drifted`: the tool is not drifted; nothing to accept.
- `409 ambiguous_definition`: the upstream lists the tool more than once; fix the upstream.
- `409 baseline_limit`: the current definition does not fit the 4 MiB of definitions Helio baselines per upstream; shorten it on the upstream.

---

### Evidence

#### GET /api/evidence/:session_id

Get the full evidence + context + completed-tools state for a single resolved [session identity](./configuration.md#session). Unknown session IDs return an empty state (not a 404) so that dashboard pages can render cleanly on first load.

**Response (200):**

```json
{
  "data": {
    "session_id": "session-abc",
    "evidence": {
      "orders.lookup": {
        "evidence_key": "orders.lookup",
        "data": { "id": 123, "status": "shipped" },
        "tool_name": "lookup_order",
        "timestamp": "2026-04-15T10:00:00.000Z",
        "expires_at": 1744720800000
      }
    },
    "context": {},
    "completed_tools": [
      {
        "tool_name": "lookup_order",
        "timestamp": "2026-04-15T10:00:00.000Z",
        "succeeded": true
      }
    ]
  }
}
```

Expired evidence entries are omitted from the `evidence` map in this response. Helio may still keep session-level "seen key" metadata internally so evidence checks can distinguish `evidence_missing` from `evidence_expired` within the same session. Session state is bounded: a session that has not been used for a while can be dropped to make room, and then reads as empty (see [How much session state Helio keeps](./policies.md#how-much-session-state-helio-keeps)).

**Resource-singleton envelope.**

---

### Events (SSE)

#### GET /api/events

Server-Sent Events stream of dashboard events. The stream stays open indefinitely; the server sends a heartbeat every 30 seconds (configurable via `dashboard.sse_heartbeat_interval`) so network-level idle timers do not close the connection. A client that disconnects releases its connection slot immediately, and a `HEAD` request holds none. A background sweeper additionally handles clients that stop reading without disconnecting: once such a connection's transport buffers fill, writes to it stop completing, and after three heartbeat intervals without a completed write the sweeper closes the connection — the socket is severed, not merely dropped from the connection count — and frees its slot. On proxy shutdown, active `/api/events` connections are drained and closed before process exit. At most 256 concurrent connections are served per proxy; a `GET` past the bound is refused with `503` and a JSON body (`{"error":"connection capacity reached"}`) and never displaces an established stream. The bound is not configurable. A browser `EventSource` treats the refusal as terminal and does not reconnect, so a refused dashboard tab keeps its last-loaded data until reloaded.

**Authentication:** requires either a valid session cookie or `Authorization: Bearer <secret>`. Query-string token auth is intentionally not supported.

**Event types:**

| Event                          | Payload fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heartbeat`                    | empty `data`. Sent on connect and every `dashboard.sse_heartbeat_interval`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `action`                       | `id`, `tool_name`, `policy_decision`, `block_reason`, `approval_status`, `session_id`, `session_source` (which identity strategy produced `session_id`, issue #218), `protocol_version` (the client's verbatim MCP-Protocol-Version wire claim, issue #219 — the client's claim, not the upstream era; always null for sideband-origin records, which have no MCP wire), `agent_id`, `environment`, `timestamp`, `total_duration_ms`, `approval_wait_ms`, `proxy_compute_ms`, `flagged_destructive`, `dry_run`, `matched_rule`, `matched_rule_index`, `origin` (enforcement origin: `mcp` or adapter slug), `record_kind` (`tool_call` / `drift_event` / `install_scan` / `evaluation_expired` / `policy_reload`), `upstream` (upstream attribution, issue #292 — null in singular mode and on sideband records) |
| `approval_requested`           | `ticket_id`, `tool_name`, `channel`, `requested_at`, `upstream` (null when the ticket carries no upstream attribution)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `approval_resolved`            | `ticket_id`, `status`, `resolved_by` (optional), `resolved_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `approval_notification_failed` | `ticket_id`, `channel`, `phase` (`initial`/`escalation`), `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `limit_warning`                | `key`, `type` (`rate`/`spend`), `current`, `limit`, `utilization`, `upstream` (parsed from an upstream-partitioned bucket key; null for session, singular, and sideband keys)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `budget_update`                | `name`, `bucket_key`, `kind` (`spend`/`approved_overage`), `amount`, `spent`, `remaining`, `limit`, `currency`, `utilization`, `upstream` (the charging door's upstream attribution; null in singular mode and on deferred sideband commits). One event per budget per committed charge — `utilization` drives dashboard thresholds; there is no separate budget warning event. The one exception: a charge that commits under a stale config generation (an in-flight call outliving a pot-resetting reload) is ledgered but fires no event, since the pot it would describe no longer exists.                                                                                                                                                                                                                  |
| `budget_breached`              | `name`, `bucket_key`, `on_exceed` (`deny`/`require_approval`), `attempted_amount`, `spent`, `limit`, `currency`, `upstream` (as on `budget_update`). Fired once per genuinely breached budget when a peek denies a call or raises the break-glass ticket. Dry-run peeks never fire it, and an invalid-amount failure emits nothing for itself — though when such a denial also carries genuine breaches on other budgets, those still fire.                                                                                                                                                                                                                                                                                                                                                                      |
| `policy_reload`                | `id` (the audit record's id), `at` (its timestamp), `outcome` (`applied`, `rejected_invalid`, `rejected_unroutable`, `rejected_budget_flush`, `rejected_pinned`, `watch_failed`), `config_path`, `sha256_before`, `sha256_after`, `rule_count_before`, `rule_count_after`, `default_action_before`, `default_action_after`, `budget_count_before`, `budget_count_after`, `rules_removed`, `restart_required_paths`, `error`. Emitted beside the record's own `action` event when a policy reload attempt is recorded (issue #341; see [Policy Reload Records](./audit.md#policy-reload-records)).                                                                                                                                                                                                                |

For `approval_resolved`, `status` is one of `approved`, `denied`, `timeout`, `break_glass`, `client_disconnected`, `shutdown_cancelled`, or — for adapter-owned tickets — `cancelled`.

Every non-heartbeat event carries a unique `id:` line for client-side de-duplication and debugging. The SSE stream is **live-only** (no replay endpoint): reconnecting clients should backfill from REST endpoints (`/api/feed`, `/api/approvals`, `/api/limits`, `/api/budgets`) before resuming live consumption.

**Non-JSON endpoint** — SSE stream, not a single response.

---

## Error responses

Every `4xx` and `5xx` JSON response follows this shape:

```json
{ "error": "Human-readable error message" }
```

Some POST validation errors include a `details` array of `{ path, message }` entries from Zod; some 409 responses include a `status` field with the current ticket status (the native-ticket 409 carries `resolve_in` instead). The `error` field is always present.

**Request bodies over 64 KiB** are refused on every route with `413` and `{ "error": "request_body_too_large" }`, before authentication and before the body is read.

**Unknown `/api/*` paths** are caught by a dedicated 404 guard and return `{ "error": "Not found" }` with `404`. Unknown paths never fall through to the SPA catch-all (which would otherwise return HTML), so an API client probing the sideband always gets a parseable JSON error.

---

## See also

- [Approval Workflows](./approvals.md) — approval model, channels, timeouts, escalation, break-glass policy
- [Kill Switch](./kill-switch.md): the operator halt behind `POST` and `DELETE /api/kill-switch`
- [Audit Trail](./audit.md) — audit record field reference, storage, CLI export, CSV format
- [Policy Guide](./policies.md) — how policy decisions drive `/api/feed`, `/api/audit`, and `/api/approvals` population
- [Getting Started → Production Checklist](./getting-started.md#production-checklist) — security-hardening checklist for running the sideband in production
