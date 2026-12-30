# Changelog

All notable changes to Helio are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and Helio follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The
proxy (`@gethelio/proxy`), Python SDK (`helio-client` on PyPI), and Docker image
(`ghcr.io/gethelio/helio`) are released together under a single version — the git tag.
The dashboard workspace package (`@gethelio/dashboard`) is bundled into the proxy and
not published separately.

Maintainer notes:

- Keep all not-yet-released changes under `Unreleased`.
- When cutting `vX.Y.Z`, move the relevant entries into a new
  `## [X.Y.Z] - YYYY-MM-DD` section and reset `Unreleased`.
- Keep entries user-visible and operator-relevant (new behavior, defaults,
  security posture, and breaking changes).

## [Unreleased]

### Security

- **The Docker image carries pnpm 11.29.1** instead of 11.13.0, which has known
  advisories, among them GHSA-vhr2-359g-qgjm and GHSA-288g-9q44-phgg (both high). They
  concern installing packages, which the proxy never does. The npm package is not
  affected.

## [0.18.4] - 2026-12-29

### Security

- **`*` now matches every tool name, as documented** (GHSA-3fw7-w85r-r7f3). On its own
  it skipped names with a slash, such as `github/create_issue`, in rules and budgets,
  and scoped packages such as `@scope/pkg` in install rules. A `deny` on `*` did not
  stop those calls under `default: allow`.

  **Check your rules when you upgrade.** The first matching rule wins, so a rule on `*`
  that lets calls through (`allow`, `rate_limit`, `spend_limit` or `require_approval`)
  now also decides for names with a slash. It hides a later, stricter rule, such as a
  `deny` on `github/**`, whatever the default is. Put specific rules first. Inside a
  longer glob, `*` still stops at a slash. See [tool](docs/policies.md#tool).

- **A malformed tool or package name is refused**: one with a control character, with
  whitespace at either end, or with a `.` or `..` segment. Rules could miss such a
  name, and an upstream that trims names could then run a denied tool. The call gets
  `-32602` and an audit record with `block_reason: tool_name_malformed`; the sideband
  and `GovernanceService` answer `400 invalid_name`. An adapter must block on that
  answer, and has to send a local path in `spec` instead of `name`. `helio scan`
  warns of such names. See [Malformed tool names](docs/audit.md#malformed-tool-names).

## [0.18.3] - 2026-12-29

### Fixed

- **A fractional or `NaN` limit no longer makes `AuditStore` throw** (#136).
  `list()`, `listForExport()` and `iterateForExport()` failed with SQLite's
  `datatype mismatch`. A fraction is now rounded down, and `NaN` counts as the
  smallest limit. Only code that calls the store directly was affected. Thanks to
  @ulrichheringer.

### Security

- **A slow regex or glob can no longer block the proxy** (GHSA-r2wg-jrqf-9672). In
  every release so far, one call with a value that a `regex` condition or a glob in
  `helio.yaml` is slow on, such as `^([a-z]+|\d)+$` or `*_*_*_*`, could stop the
  proxy from answering anyone until it was killed. Each evaluation of a call now
  stops after 100 ms and the call is refused; the log and the audit record name the
  rule or budget. No config that loads today is refused. See
  [Slow patterns](docs/policies.md#slow-patterns).
- **Calls are refused while the proxy has fewer than 8 free file descriptors**, if
  the config has any rule or budget: the time limit needs a few of them.
- **An install scan refuses a package `name` over 1,024 characters** with a `400`.
- **js-yaml `4.3.2` → `4.3.3`** (GHSA-2xrw-5p2q-h55j, high: a mapping key that is a
  sequence of repeated aliases could use enough memory to end the process, from a
  file of about 1 MB). js-yaml parses `helio.yaml`, which is operator-authored, so
  there is no remote input path. A file like that could still have stopped the proxy
  on a hot reload.

## [0.18.2] - 2026-12-28

### Fixed

- **An `sse` upstream keeps working after `connect_timeout`** (#555). In every
  release so far, the event stream was cut `upstream.connect_timeout` after start
  (10 seconds by default), and every later call failed with
  `SSE forwarder not connected` until the proxy was restarted. The timeout now ends
  with the upstream's `endpoint` event. The `'24d'` workaround is no longer needed.
- **A quiet `sse` upstream stays connected** (#555). Node ends a stream that
  receives nothing for 300 seconds, which cut off an upstream that sends no
  keepalives of its own. Helio now sends an `sse` upstream an MCP `ping` every 60
  seconds. The upstream's logs show it; the audit trail does not, and it uses no
  limit or budget.
- **A stream that ends during a call no longer stops the proxy.** When an `sse`
  upstream closed its event stream before it had answered the message POST of a
  call, the proxy exited with
  `Unhandled promise rejection: Error: SSE stream ended`, and the call had no audit
  row. Now only the calls in flight fail. Helio still does not open the stream
  again: an `sse` upstream that closes it needs a proxy restart.
- **A very long approval timeout no longer ends at once** (#558). A duration over
  about 24.8 days does not fit a Node timer, which then fires after 1 ms. With
  `approval.timeout: '30d'` and `default_on_timeout: allow`, a tool that needed
  approval ran without one; with `deny`, every approval was refused as timed out.
  The same overflow made every call time out (`upstream.request_timeout`), and made
  Helio send `tools/list` or dashboard heartbeats without a pause
  (`policies.tool_revalidation.interval`, `dashboard.sse_heartbeat_interval`).
  Such values are now refused, see below.
- **A malformed duration is reported by name** (#543). In
  `policies.tool_revalidation.interval`, and in the approval durations when the
  dashboard is disabled, it ended validation with a bare `Invalid duration string`.
  The message now names the setting and the format.

### Changed

- **Durations over `596h` are refused where they set a timer** (#558). Helio does
  not start, and a hot reload keeps the running policy, when one of these is
  longer: `upstream.connect_timeout`, `upstream.request_timeout`,
  `approval.timeout` (also on a rule or a budget),
  `policies.tool_revalidation.interval` and `dashboard.sse_heartbeat_interval`.
  **Check these before you upgrade:** except for `connect_timeout` on an `sse`
  upstream, such a config started before, but the setting did not do what it said.
  Retention, limit and budget windows are not affected.

## [0.18.1] - 2026-12-27

### Security

- **Clients that share a `stdio` or `sse` upstream get their own answers**
  (GHSA-5pqj-5hrx-2hgh). In every release up to 0.18.0 the answers of such an
  upstream were matched to calls by the JSON-RPC `id` that the client chose. When
  two clients used the same id at the same time, one could get the answer to the
  other's call, and the audit trail recorded it that way. A client could do this
  on purpose. `streamable-http` upstreams are not affected.
  - Every call now goes upstream under a number of Helio's own that is not used
    again, and the answer gets the client's id back. The numbers start at a random
    value. The logs of a `stdio` or `sse` server show them in place of the ids that
    clients sent.
  - A late answer to a call that timed out is dropped. Before, a new call with the
    same id could get it.
  - A client that disconnects, or a message the upstream refuses, ends only its own
    call.
  - A `notifications/cancelled` is passed on only when it names exactly one waiting
    call of the same session, also when it is sent with an `id`. Clients without a session identity count as one
    session, and a session id is not a credential. See
    [SECURITY.md](SECURITY.md#clients-that-share-an-upstream).

### Changed

- On `stdio` and `sse` upstreams, a cancellation that arrives after Helio's own
  `request_timeout` no longer reaches the server, because the call is no longer
  waiting. With `session.identity: meta`, neither does one without the
  `clientInfo` of its call.
- On `stdio` and `sse` upstreams, a message with a `method` member is a request or
  notification of the server's own and is never taken for the answer to a call. If
  a server puts a `method` on its real answers, those calls now time out.

## [0.18.0] - 2026-12-26

### Security

- **Upstream answers and the state that calls leave behind are limited**
  (GHSA-2mfw-9vrc-9gwq). In every release up to 0.17.0 a large or compressed
  answer, clients that do not read, many session ids, or a long list of tools
  could exhaust the proxy's memory and end the process, which stops governance
  on every port. A long enough list of tools ended it again at every restart.
  The session ids needed no credentials.
  - An answer over the new `upstream.max_response` is discarded (default `8mb`,
    from `64kb` to `64mb`, per upstream, needs a restart). The agent is told that
    the call was made: `failure_class: upstream_response_too_large`,
    `forwarded: true`, `retry_allowed: false`. The call keeps its audit record,
    and what it charged stays charged.
  - The answer bytes held at once are bounded. An answer that does not fit waits.
    A client that stops reading is disconnected, but only while others wait.
  - Rate limits, spend limits and budgets each track 10,000 keys for every 512 MiB
    of heap. Past that a call that needs a new key is refused and says why. No
    tracked key is dropped, so no spent limit is given back.
  - Session state is limited to 8 MiB in all and 2 MiB per session. A full session
    gets `507` from `POST /evidence` and `POST /context`; when all are full the one
    unused for longest is dropped, and rules that need what it held deny.
  - Tool baselines are limited to 10,000 tools and 4 MiB of definitions per
    upstream. Past that, calls to a tool without a baseline are handled as drift.
  - On the adapter API, pending evaluations hold 8 MiB (was 64 MiB), tool
    definitions 4 MiB over all origins, distinct senders follow the heap (was
    50,000), and the latest 50,000 finished evaluations are remembered.
- **An answer nested too deeply to relay leaves an audit record.** The tool had
  run, the client got a bare `500`, and the trail had nothing.

### Changed

- **Helio needs a heap of 640 MiB or more** at the default limits (was 512 MiB),
  and a container of at least 2 GiB (was 1.5 GiB). It warns at startup when the
  heap is too small, and starts either way. In a small container, set
  `NODE_OPTIONS=--max-old-space-size=640`.
- The audit trail stores a response over 256 KiB without its large fields and
  marks the record in `evidence_chain.upstream_response_truncated`. The client
  still gets the answer whole.
- A drift record stores a changed value over 4 KiB as its size and digest.

### Fixed

- The heap warning at startup no longer reads too small a heap in a container with
  2 GiB of memory or less, where it asked for a size that was already set.

## [0.17.0] - 2026-12-25

### Security

- **Request bodies are limited in size, and in how many are handled at once**
  (GHSA-jmw6-fhp3-5m83). In every release up to 0.16.1 a request could exhaust
  the proxy's memory and end the process, which stops governance on every port.
  No credentials were needed, and a web page the operator visits could send one
  to the dashboard login.
  - `/mcp` and `/sse` refuse a body over the new `listen.max_body` with `413`
    (default `4mb`, from `64kb` to `64mb`, needs a restart). `/slack/actions`
    takes 1 MiB and every dashboard route 64 KiB.
  - The main port also bounds the body bytes it works on at once and answers
    `503` with `Retry-After: 1` past that. Calls held on an approval count.
  - A client has 30 seconds to send a whole request, on every port.
  - A `tools/call` whose tool name is longer than 1,024 characters is refused
    and recorded as `tool_name_too_long`.
  - The audit trail stores arguments over 64 KiB without their large fields and
    marks the record in `evidence_chain.tool_input_truncated`. Policy, approvers
    and the upstream still see the whole call.
  - The feed and the audit list bound the bodies they send, so a database that
    already holds very large records can be read. The dashboard export is
    streamed and still returns every record whole, so read a record of tens of
    MiB with `helio export`, outside the proxy's process.

### Changed

- **Helio needs a heap of 512 MiB or more** at the default `listen.max_body`.
  It warns at startup when the heap is too small for the setting. In a small
  container, set the heap with `NODE_OPTIONS=--max-old-space-size=512`.
- **A list row can come without its bodies.** On `GET /api/feed`,
  `GET /api/audit` and `GET /api/audit/:id`, a record too large to send has no
  `tool_input`, `evidence_chain` or `upstream_response`, and carries
  `body_omitted_bytes`.
- **`helio policy simulate` has a seventh fidelity dimension,**
  `call arguments`, for calls whose stored arguments were truncated and whose
  candidate policy reads them. They count as unverified.
- **Resolved approval tickets keep at most 1 MiB of arguments** between them, so
  one can leave the approvals list before its hour is up.

## [0.16.1] - 2026-12-24

### Changed

- **Two config errors say more than `Invalid input`.** An entry under
  `session.identity` with a missing or unknown `source` now lists the accepted
  values
  (`Invalid discriminator value. Expected 'header' | 'meta' | 'legacy_header'`),
  and an unknown key inside a `match.metadata` condition is named. Which
  configs are accepted is unchanged.

### Fixed

- **An output path that cannot be written is refused in one line.**
  `helio init -o` and `helio report activation --out` pointed at a path that
  cannot be written (a missing directory, a directory in the file's place, a
  read-only directory) now print one line naming the path and the error code,
  the line `helio init --demo` already prints, for example
  `Error: cannot write missing/helio.yaml (ENOENT).`
  and exit 1, where they printed an unhandled-rejection stack before. Neither
  command creates the directory. `helio report activation` refuses a missing
  directory, or a file where the directory should be, before it opens the
  audit database; `helio init` prints no dashboard secret when its write is
  refused.

### Security

- **`hono` `4.13.7` → `4.13.28`, `@hono/node-server` `2.0.12` → `2.1.13`**, the
  first versions no published advisory affects. The advisories that reach Helio:
  - GHSA-mw99-gmf7-9h45 (high): a `HEAD` request to a streaming route left the
    stream open. `HEAD` on `/sse` and `/api/events` no longer holds a slot.
  - GHSA-39q9-qp46-w8xg: the request size limit did not bound the memory a
    chunked body could take.
  - GHSA-jpvv-r467-5p4w, GHSA-2qhq-466j-6xf6 and GHSA-9p9w-j23h-x3px: a request
    could pass a path rule in a reverse proxy and reach another path behind it.

  The proxy, dashboard and sideband ports now answer `400` when the path holds
  a backslash or an encoded dot segment (`%2e%2e`), or when the `Host` header
  would change the path. A backslash in the query string is still accepted. A `POST` to a
  dashboard asset gets a `404` instead of the file.

- **`zod` `4.3.6` → `4.6.6`** (GHSA-mrhx-c7xc-m3w5: validating an oversized
  collection could exhaust memory). zod validates `helio.yaml` and the request
  bodies of the sideband and dashboard APIs. zod 4.5 began running further
  checks after an unknown key, so the config schema now holds its cross-field
  checks back until the keys are clean: a typo is still reported once, as the
  typo.
- **`axios` lifted to `1.22.0`, `follow-redirects` to `1.16.2`** (eight high
  advisories in axios: GHSA-6746-99mh-37fc, GHSA-96x6-9jq2-jqcp,
  GHSA-wwgw-vggh-5g74, GHSA-g987-ghpm-49w8, GHSA-2m9r-3c99-8x45,
  GHSA-hxh7-q3v4-r388, GHSA-r7r7-378m-mqq3 and GHSA-vwp8-gcp6-rrjw; three in
  follow-redirects, which let credential headers follow a cross-origin
  redirect: GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c and
  GHSA-mrwp-f3q8-3g9p). The Slack SDK's HTTP transport is the one path, used
  only under a configured Slack channel. GHSA-5gxj-9r28-x6r4 (medium) has no
  patched axios version; it is in the fetch adapter, which that path does not
  use.
- **`react-router` `7.18.2` → `7.18.5`, `es-toolkit` refreshed to `1.54.0`**,
  both in the dashboard bundle (GHSA-2rq8-3rm6-2w8f and GHSA-qhgm-jj2j-75wj:
  faults of the router's framework mode, which the dashboard does not use;
  GHSA-x8j4-g9rr-8j87: slow route matching on a path with many trailing
  slashes; GHSA-mc5p-3gj7-h877: code injection through the options of
  es-toolkit's `template`, which the dashboard does not use).
- **Development-only packages lifted past two critical and eleven high
  advisories:** `vite` `6.4.6`, `cross-spawn` `7.1.2`,
  `@modelcontextprotocol/sdk` `1.32.0`, `undici` `7.30.4`, `body-parser`
  `2.4.0` and `parse5` `8.1.1`. None reaches the shipped proxy or the
  dashboard bundle.

## [0.16.0] - 2026-10-19

### Added

- **The policy generation model and its `policy_generation` audit record.**
  The classifier reads tool definitions alone: the name's first token, the
  description's whole words, the hints a definition presents (read with
  `pickHints()` and tested `=== true`, never an MCP default), execute-shaped
  argument paths and the running proxy's baseline state, under the frozen
  lexicons of issue #487, into three classes with one primary reason each
  (confident read, confident restrict, needs decision). Every generation run
  that classified definitions writes one `policy_generation` record into the
  audit database it read, stamped with the candidate's hash when a candidate
  was written and carrying none otherwise; the kind is excluded from the
  decision aggregates, the top-tools ranking, the status counts and the
  last-policy-write check, and the activation report's `First generation`
  stage is dated from the earliest such record and reads
  `none: no policy_generation record within retention` without one. The model
  writes a rule only for an eligible pair observed in the window that no source
  rule already matches (by name or by annotation) and that the
  `flag_destructive: require_approval` posture does not already decide: `allow`
  for a confident read, `require_approval` for a confident restrict, never
  `deny`, with no call-count gate and nothing inferred from maxima or approval
  history. The rule matches the tool by its exact name under a rule name
  that writes a dollar sign as an underscore (so the loader never reads the
  name as a `${VAR}` placeholder), is scoped to its door in multi-upstream
  mode, and is appended after the last source rule into a verbatim copy of
  the source text, so comments and `${VAR}` placeholders
  survive and no interpolated value is ever written; a shape the splice will
  not touch is refused by name and the rules are listed to write by hand. A
  `require_approval` candidate is written only when the source already carries
  `dashboard.api_secret` and has the dashboard enabled; otherwise the pair is
  reported under the failing half. The report prints `Policy coverage` for the
  source and, when a candidate was written, for the candidate, lists every
  pair by class with its reason and its call count as a column, and the
  dashboard labels the record `Generation`. The command that runs generation
  ships separately.
- **`helio policy simulate [candidate]`: replay the audit trail against a
  candidate policy and report what would change, without a running proxy.**
  The candidate is any complete `helio.yaml` (default `helio.candidate.yaml`
  when exactly one is present); the deployed `-c` config names the database,
  the retention and the environment. The report prints the decisions that
  would change, grouped by tool and rule with their instants, the three
  frozen fidelity sentences with each unverified call's instants, the
  multi-epoch notice with the flags that move it (`--across-configs`,
  `--config-sha`), and a first-policy framing when the replayed baseline
  had no rule and no budget and the candidate changes a decision (a run
  that changes nothing names the baseline on one line). `--since`,
  `--until`, `--upstream` and `--session` bound the window; `--audit-db`
  replays a copy, opened with the deployed retention (older rows are purged
  at open) and written into; `--format json` prints the same object;
  `--fail-on-change` exits 2 when any decision would change; `--demo`
  replays the `helio init --demo` corpus with the sample server's listed
  definitions as the annotation source. Every run writes one
  `record_kind: policy_simulation` provenance record, keyed by the
  candidate's hash, into the database it replayed; the record stays out of
  every decision aggregate, the observed counts and the activation report's
  last-policy-write check. The open purges with the deployed retention, as
  the other read commands do, and the report says how many rows it deleted.

- **`docs/policy-simulate.md`, the reference for `helio policy simulate`, with a
  deterministic CI example.** What the command reads and writes, the candidate
  and its default rule, the window and the config epochs, the report section by
  section with the counterfactual limitation stated first, the JSON a CI step
  may parse, the exit codes, the provenance record and what the report carries.
  The CI example seeds the sample corpus with `helio init --demo` and replays
  its current epoch against its own policy under `--demo --fail-on-change`;
  no database is checked in, no `--at` is needed, and the repository's own CI
  re-runs the same two commands on every push to main and every pull request
  from the built proxy.

- **The policy simulation harness.** `policy/simulate/` replays the audit
  trail against a candidate policy row by row on a virtual clock, with the
  limiter, budget, evidence and dependency state rebuilt in the order the
  doors applied it, and reports what it could not verify in the fidelity
  matrix's words. Read-only: it never writes the database or the ledger and
  never calls an upstream. `helio policy simulate` (issue #490) prints its
  result.

- **A fidelity matrix for policy simulation, `docs/policy-fidelity.md`.**
  Which `decide()` inputs an audit record can rebuild, per
  door; the rows a replay skips; the cumulative state it rebuilds; and
  the warnings a simulation prints when it cannot. Written ahead of
  `helio policy simulate`, as the specification its harness is built from.

- **The demo recordings: the approval card and the three-merchant budget
  demo, with the pipeline that re-records them under
  `examples/agent-budget/demo/`.** Both recordings are served from
  helio.so and linked from the READMEs; each is one live session captured
  twice, the terminal and the dashboard, with the real pointer on the
  dashboard's own controls.

### Changed

- **`helio init --demo` names `helio policy simulate --demo --fail-on-change`
  in its printed next steps and its generated README.** The printed block
  gains step 3 (no proxy needed, `0 changed` over the current epoch) and
  renumbers the proxy steps to 4 and 5; the README's no-proxy list and its
  surface list gain the command; both say it is the one command in the
  directory that takes no `-c`, because `--demo` names the file.

- **The Slack approval card shows up to 2,000 characters of tool input.**
  The cap was 200, which truncated any real command line; the fenced input
  is also clamped so the card's first section stays under Slack's
  3,000-character limit however many backticks the arguments carry.

### Fixed

- **A `regex` that does not compile is reported as invalid, not catastrophic.**
  On a rule's `match.input`, a rule's `match.metadata` and a budget
  contributor's `match.input`, a pattern the engine rejects is now reported
  as `invalid regex` with the engine's reason, where it was reported as
  catastrophic backtracking before. For `regex: '(abc'` the line is now
  `invalid regex "(abc" for input path "$.memo": Invalid regular expression: /(abc/: Unterminated group`
  instead of the ReDoS advice to bound a quantifier that is not there. The
  pattern is compiled first and analyzed second, so the set of accepted
  patterns does not change.
- **One tag push now leaves one Release run.** `release.yml` carries a
  concurrency group keyed on the tag with `cancel-in-progress: true`: when
  GitHub delivers a tag push twice, one run survives and the other is
  cancelled where it is; on `v0.15.0` the twin ran CI and Docker again,
  pushed the image a second time and waited on the environment approvals
  beside the real run.
- **The demo corpus's current epoch is now what `helio-demo.yaml` decides.**
  `helio init --demo` wrote rows under the current config that the config
  cannot produce: dry-run denies (the file has no `dry_run`), a sideband
  `send_message` row on no door, a `flagged_destructive` mark the file
  never sets, and a budget ledger of invented amounts (540 of 500) beside
  one labeled refusal. Every row of that epoch now carries the columns the
  proxy writes under the file, and the ledger is the calls' own amounts
  walked through the pot the way the engine walks it: the pot fills 2 h
  52 min before the seed, 19 contributor calls are refused, and the ledger
  holds 498 of 500 USD at the base, so the documented `create_charge` of
  60 is refused for the same reason live. A test replays the epoch through
  the real decision pipeline and budget engine and pins the six decision
  columns and the ledger rows. The command also seeds the `tool_baselines`
  rows for the ten tools the sample upstream lists, first seen at the base,
  so the first `helio start` in the directory restores them
  (`5 restored, 0 new` per door) instead of baselining the upstream anew.
- **A sideband tool result is summarized as the outcome the adapter
  reported.** Under `audit.include_responses: false` the store read every
  stored body as a JSON-RPC envelope, so an executed sideband success whose
  adapter supplied a bare `result` was stored as `success: false` with no
  content. A row whose `origin` is not `mcp` is now summarized from the row
  itself: `has_error: true` when the adapter reported `status: error`,
  `success: true` when it did not, and the content types from
  `result.content`. Nothing changes under the default `true`.

### Security

- **`@modelcontextprotocol/sdk` lifted to `1.31.0`** (GHSA-6qxp-vccf-f47h:
  the SDK's OAuth client could send credentials to an authorization server
  chosen by the MCP server). The SDK is the proxy's devDependency, the
  library of the test MCP servers and clients, and Helio runs no SDK OAuth
  client; it reaches neither the shipped proxy nor the dashboard bundle. The
  direct exact pin moved, with no override.
- **`proxy-addr` refreshed to `2.0.8`, `source-map-js` lifted to `1.2.2`**
  (GHSA-jqcg-44mw-7w3h: IP spoofing through an IPv4-mapped IPv6 trust subnet
  in proxy-addr, under `express` via the MCP SDK devDependency;
  GHSA-68fv-2mgg-jv7q: an event-loop denial of service in source-map-js, on
  the dashboard's Tailwind and Vite paths, under jsdom's css-tree and under
  tsup's postcss). Neither reaches the shipped proxy or the dashboard bundle.
  proxy-addr moved by a lockfile refresh alone; source-map-js takes a ranged
  override because the installed `postcss@8.5.26` keeps its edge on `1.2.1`
  after a refresh, and the override self-retires once natural resolution
  passes `1.2.2`.

## [0.15.0] - 2026-10-02

### Added

- **Helio is published to the official MCP registry as `so.helio/helio`.** The
  entry is `packages/proxy/server.json`: an npm package the client spawns as
  `npx @gethelio/proxy start`, reached at `http://127.0.0.1:3000/mcp`, the
  `listen` defaults (a `helio.yaml` that moves the port or lists named
  `upstreams:` changes the URL the client must use). Every tagged release
  republishes the entry from the release pipeline after the npm publish, so
  the registry's latest version follows the tag; `mcpName` in the package
  manifest is the registry's ownership proof, and the root README carries the
  registry badge.
- **The no-telemetry claim has a guard:** `pnpm check:no-telemetry`
  (`scripts/check-no-telemetry.mjs`, run by the pre-commit hook and CI) fails
  on any `http://` or `https://` literal in shipped source that is not a
  loopback or example address or a row of `scripts/no-telemetry-allowlist.txt`
  (keyed by file and literal; a stale row fails), on a network-shaped import
  outside three named files, on a `fetch(` or `new WebClient(` in a file not on
  its list, and on a tsup setting that would bundle a dependency into
  `dist/cli.js`; the build now fails if the dashboard bundle carries a URL
  literal that is not a known library string or a request sink the dashboard
  does not use; and a `cli.test.ts` suite runs every CLI command under Node's
  socket trace and asserts that the only hosts it names are the ones its
  fixture configures.
- **`docs/availability.md` publishes the availability and failure-mode
  posture:** what the agent sees at the wire and what the operator does when
  Helio is never started, refuses to start, crashes, is stopped, loses its
  upstream or its sideband, is halted, or is handed a bad config while
  running; what every gate does with the upstream down; what survives a
  restart (audit records, the budget ledger, tool baselines, held approvals,
  pending sideband evaluations, the adapter registry); and the supervisor
  guidance (exit codes, the three health probes and what none of them
  proves, the Docker HEALTHCHECK port caveat, pinned tokens, the 5 s stop
  grace). Every claim names the test that pins it or is marked "not
  currently guaranteed", and the gaps found on the way are filed as #458 to
  #461. SECURITY.md, the two tier recipes and the kill-switch page link it,
  and the configuration reference now documents the MCP port's `GET /healthz`.
- **`helio scan --upstream <url>` reports an MCP server's real tool surface
  before the proxy runs:** every tool with its `readOnlyHint` and its
  `destructiveHint`, saying whether each was set by the server or is the
  MCP default, the action an argument-less call gets and the rule that
  decides it, and the arguments a rule could match (amount-like, path,
  URL and SQL candidates read from the `inputSchema`), under a summary
  line such as `7 tools exposed, 1 destructive (0 by MCP default), 0 governed`.
  With a config (`helio scan -c helio.yaml`, an entry named
  with `--upstream <name>` on a named list) the coverage column is
  cross-checked against the live surface and a section lists the rules
  and budget contributors whose `match.tool` matches no tool the upstream
  exposes, a warning that never blocks. The JSON form is one document
  (`--format json`, `schema_version: 1`). The command opens no audit
  database and starts nothing; a target read from a config fails with a
  line that names it as written in the file plus an error code or an
  `HTTP <status>` or `timeout` token, never the transport message, so a
  `${VAR}` value never reaches the terminal.
- **`helio scan --write [path]` scaffolds a starter `helio.yaml` from the
  scanned surface:** the target as the upstream (a config entry copied as
  written, placeholders intact and headers never copied), a live
  `require_approval` rule through the dashboard for every tool the server
  annotates destructive, a live `allow` rule for every read-only tool, a
  commented rule per tool that is destructive by MCP default, a commented
  budget over the amount-like candidates, and a live dashboard block with
  a dashboard secret minted and printed once, as `helio init` does. The
  file passes `helio validate` as written; an existing file is refused
  without `--force`, and nothing is written when the list failed.
- **Drift-escalated approval tickets carry `tool_drift`: what changed in
  the tool's definition, and the call's `on_tool_drift` mode.** Every
  ticket a drifted call raises gets the field, whether the drift gate, a
  rule, a budget or `flag_destructive` escalated it. The dashboard card
  renders a Definition Drift section with both sides of every changed
  aspect and a caption naming the hold, Slack messages render a section
  with each value cut to 160 characters, and the webhook payload and
  `GET /api/approvals` carry the field verbatim.
- **`helio baseline list [--upstream <name>]` lists the tool definition
  baselines the running proxy holds, per upstream door**, through
  `GET /api/baselines`, a read that serves in open mode: each tool's state
  (`ok`, `drifted`, `absent`, with markers for restored and still-drifted
  rows), its fingerprint digest, and the persisted first-seen, last-confirmed
  and accepted instants. `--format json` prints the route body.
- **`helio baseline accept <tool> [--upstream <name>]` accepts a drifted
  tool definition as its new baseline on the running proxy**, through the
  authenticated `POST /api/baselines/accept`; the acceptance replaces the
  persisted row, lifts the block at once and lands as a `baseline_accepted`
  drift record, which the dashboard renders with a Baseline Accepted chip.
  Set `policies.persist_baselines` to `false` (restart-required) to keep
  baselines in memory only.
- **`helio kill` halts every governed call without editing policy, and
  the `helio resume` verb lifts it.** One marker file, `<config>.kill`, is
  the state: the kill verb writes it without parsing the config, the proxy
  polls it once a second, a restart under the marker starts killed, and
  the resume verb, the authenticated `POST`/`DELETE /api/kill-switch` and
  deleting the file are the same resume. Setting `HELIO_KILL_SWITCH=1`
  starts a process killed without a marker. Refused calls answer the
  self-repair body (`-32001`, `reason: kill_switch`) on the MCP door and
  a `decision: deny, reason: kill_switch` body on the sideband; pending
  approvals freeze with their remaining time and continue on resume; kill
  and resume land as `kill_switch` audit records; the report, the
  aggregates, `helio policy status` and the dashboard name them. The
  accepted limits are in `docs/kill-switch.md`.
- **`helio init --demo` writes a directory of sample traffic to try every
  surface before the first real call.** It writes a `helio-demo.yaml` with
  two named upstreams, two rules and one budget, an audit database of about
  360 governed calls over 45 days in three config epochs (a first epoch with
  no rule, a second under an approval rule, the current one under the
  written file), 19 budget ledger rows with the pot past its limit, and a
  dependency-free sample MCP upstream serving the same tools on two doors.
  Every governed call carries a `demo-` upstream name or session id, the
  config is `helio-demo.yaml` so its reload records are titled after it,
  every row carries the environment label `demo`, and the command says on
  its face that the traffic is not yours. `helio report activation`,
  `helio export`, `helio start`, `helio policy status` and the dashboard
  read the directory as they read any other, each with
  `-c helio-demo.yaml`; the report's default output stays nameless, so
  share a demo report with `--include-names`. Two runs with one `--at`
  instant write byte-identical audit rows and reports; rerun with `--force`
  after an upgrade to regenerate the file against the current schema.
- **`helio report activation` says whether the kill switch is active.**
  One header line and one JSON field (`kill_switch`, four values: state,
  since, surface and durable) read from the running proxy's status report
  and print `ACTIVE since <instant> (<surface>, durable|memory-only)`, or
  else `not active`, or `unknown` when the report got no status. The line
  never reads the audit rows: a file-backed halt stays in force across a
  crash and the line reads `ACTIVE` after the next start, while a halt that
  ended with no proxy to record it (a resume or a hand removal of the
  marker while stopped, a memory-only halt that ended with its process) is
  never reported as current; the rows stay the record of the kills and
  resumes a proxy saw.
- **`helio report activation` writes a redacted activation report a user
  can hand over.** It reads the audit database on disk for a timeline
  (first call observed, first rule, first enforcement decision, with
  generation, simulation and apply marked as not available in this
  version) and the windowed counts (calls, sessions, decision classes,
  config versions seen), and asks the running proxy for the same authority
  surface and policy coverage `helio policy status` reports; when no proxy
  answers, the report says so and prints the rest. The default output
  carries counts, dates and decision classes only; `--include-names`
  restores tool, door and rule names and the report states on its face
  that it did. `--out <file>` writes the same bytes the terminal would
  show. The command opens no socket except one loopback request to the
  configured dashboard port, and none without a proxy; whether the file
  leaves the machine is the user's decision.
- **`helio init --client` adopts an existing MCP client configuration.**
  It reads the project's `.mcp.json` (Claude Code, or VS Code's portable
  file), `.cursor/mcp.json` (Cursor) and `.vscode/mcp.json` (VS Code),
  backs each client file up to a `.helio-backup` sibling, writes a
  `helio.yaml` whose `upstreams:` list is every server found, rewrites
  every adopted server to its `http://127.0.0.1:3000/mcp/<name>` door,
  and prints what changed, the variables `helio start` needs, and the
  undo command. `helio init --client <path>` adopts one named file, the
  only way a user-level file such as `~/.claude.json` is touched;
  `helio init --client --undo` reads the `.helio-init-client.json`
  manifest the adoption wrote and restores every backup byte for byte;
  both are local files, not for version control. A second run refuses
  rather than wrapping Helio in Helio. Stdio upstream entries gain an
  `env` field, passed to the spawned server over the proxy's own
  environment, so an adopted server keeps the variables its client gave
  it.
- **Every release now attaches a second SBOM, `sbom-dashboard.json`,
  for the dashboard bundle.** The dashboard the proxy serves is built
  by Vite from `react`, `react-dom`, `react-router`, and `recharts`,
  none of which is in the proxy's own tree or in `sbom.json`. The
  release pipeline now writes a second CycloneDX 1.6 document with
  `pnpm sbom` for `@gethelio/dashboard` at the tag's version: that
  package's production dependency tree as `pnpm-lock.yaml` pins it,
  under the same checks as the proxy's document, and the release
  fails if either document is missing. CI runs both on every change.
- **Every release image now carries an SBOM attestation.** BuildKit's
  syft scanner writes an SPDX document of the image's filesystem per
  platform, the base image's packages included, and attaches it to the
  image index next to the build provenance, where
  `docker buildx imagetools inspect --format '{{ json .SBOM }}'` and
  registry scanners read it. The release pipeline asserts that the
  proxy's tree in it equals the lockfile's before signing, CI asserts
  the same on every build, and the signature covers the attestation.
  The release assets `sbom.json` and `sbom-dashboard.json` are
  unchanged.
- **`helio start` now reports the authority surface it primed and the
  policy's coverage of it, and `helio policy status` prints the full
  report.** After the annotation caches are primed and the listening
  line is out, two lines follow `Policies:`:
  `Authority surface: N tool-door pairs across M upstreams, K annotated destructive`
  (a door with no annotations reads `none annotated`; a door not
  primed gets its own line naming the reason) and
  `Policy coverage: C of N have a rule that can match them, default allow|deny`,
  computed through the same rule matcher as live calls; a hot reload
  reprints the coverage line under `[helio] Policy reloaded:`. Once
  per boot, when the policy enforces nothing and the audit store holds
  at least 100 tool calls across 3 tool-door pairs persisted in the
  last four hours, a third line states that and names
  `helio policy status`; the dashboard shows the same sentence as a
  dismissable notice. `helio policy status [--format json] [--window 4h]`
  reads the running proxy through the new `GET /api/policy/status`
  (schema version 1, documented in `docs/sideband-api.md`) with the
  secret from `HELIO_DASHBOARD_SECRET` or a plaintext
  `dashboard.api_secret`, and prints the surface, the coverage with
  each pair's effective action, and the calls persisted in the window.
  Nothing is generated or applied, `helio validate` is unchanged, and
  the request path is untouched.

### Changed

- **A tool whose definition drifted stays blocked across a restart on
  every MCP upstream door.** Tool definition baselines now persist in the
  audit database (`tool_baselines`, keyed by upstream and tool), so a
  definition that changes while Helio is down is reported as drift at the
  next start and governed by `policies.on_tool_drift` like drift seen live;
  a restart no longer re-baselines. Accept a reviewed change with
  `helio baseline accept <tool> [--upstream <name>]`, which replaces the
  baseline, writes a `baseline_accepted` drift record and lifts the block
  without a restart; the command reads the running proxy through the
  dashboard API, so it needs `dashboard.enabled: true` and a secret (open
  mode is refused, as for `POST /api/kill-switch`), and a `block`-only
  deployment running with the dashboard off turns it on, one restart,
  before the command can clear a block. Adapter-origin (sideband) baselines
  stay per-process for now. The primed line no longer says baselines are
  per-process. Set `policies.persist_baselines: false` (restart-required)
  for the previous behavior.
- **`helio export`, `helio policy status` and `helio report activation`
  name the action when a `${VAR}` placeholder in the config is unset.**
  Each prints one line naming the variable, the field that reads it and
  what to do, before any open or socket, in place of the loader's
  `Environment variable "<VAR>" is not set`; on the dashboard secret, the
  two commands that present it to the running proxy say to export the
  secret `helio init` printed (or the value exported before `helio start`)
  and rerun. `helio start`, `helio validate` and the hot reload keep the
  loader's line and now name the field under it
  (`  dashboard.api_secret: reads ${HELIO_DASHBOARD_SECRET}`), as every
  other config failure already names its path. The first unset variable
  in file order is the one named.
- **The dashboard shows every time in UTC and says so.** Audit rows, the
  detail panel, every approval ticket time and the budgets ledger print
  `2026-09-23 14:23:45 UTC`; the analytics hour axis is UTC under the
  heading `Actions Per Hour (UTC)` and its tooltip reads `14:00 UTC`.
  The tables had shipped the browser's local time with no zone label
  and the ledger a locale time of day, beside CLI lines and a readiness
  banner that already said UTC. The Audit tab's custom time range is
  still entered in the browser's local time (its `datetime-local`
  control) and converted for the query; a hint beside the inputs says
  so.
- **The audit store gains one index, `idx_audit_kind_created_at` on
  `(record_kind, created_at)`, built once on the next open of an
  existing database.** The persisted-window statements behind
  `helio policy status` filter on
  `record_kind = 'tool_call' AND created_at >= ?`; with the
  single-column indexes SQLite chose the `record_kind` index and
  visited every row (1.4 to 2.6 s per statement at one million rows,
  measured), and with the composite index a four-hour window costs
  under 2 ms. The build runs inside the store constructor, about two
  seconds per million rows, before `helio start` prints its listening
  line and before `helio export` writes its first byte; on a non-empty
  database the store prints
  `[helio] Audit DB migrated: adding index "idx_audit_kind_created_at" (once; about two seconds per million rows)`
  first. A fresh file builds it silently, and every later open finds
  it in place.
- **The README, the package README, and the npm package description
  now lead with the outcome:
  `Open-source governance for MCP agents: useful autonomy without unlimited authority.`**
  The stateless-protocol argument moves from "How Helio Compares" to
  directly under the intro, and a five-line authority example
  (`ALLOW`, `APPROVE`, `DENY`, `BUDGET`, `REQUIRE`) follows the install
  command. The `@gethelio/proxy` description and the README npm ships
  with this version now read the same; GitHub shows them from this
  commit, npm when this version is published. Nothing else in the
  READMEs changes.
- **The README Features section states dependency chains and evidence
  grounding as two claims.** Dependency chains (`requires`) are
  proxy-observed: a dependency is satisfied by a routed tool call that
  returned an upstream result rather than an error. Evidence grounding
  (`evidence.requires`) is cooperative: the proxy checks that an
  allowlisted evidence key is present for the session and not expired,
  not what it contains. The retired sentence made one claim over both.
  The section also gains a Multi-Upstream Governance subsection with
  the named `upstreams:` shape, and its evidence example now pairs the
  evidence block with `action: allow`, because the evidence block of a
  deny rule is never evaluated. The package README npm ships changes
  with it.

### Fixed

- **The drift baseline no longer aliases the caller's tool
  definition.** A library embedder of `GovernanceService` that reused
  one `tool` object across `evaluate()` calls could rewrite the
  baseline by mutating that object after the call returned:
  `tool.annotations.destructiveHint = false` disarmed
  `flag_destructive: require_approval` for every later call on the
  tool, and the drift guard stayed silent on those calls because its
  fingerprint was computed before the rewrite (only a resend of the
  rewritten object itself read as drift). The per-tool merge the
  sideband uses, `ToolAnnotationCache.updateSingle`, now snapshots the
  definition it stores, with the helper the audit records and the
  evidence store already use; the snapshot tolerates values that
  cannot be cloned by falling back to their JSON form, never mutates
  the caller's objects, and never throws. The whole-list `update()`
  the MCP door feeds is unchanged: its `tools/list` body is the
  proxy's own, and the HTTP `/evaluate` route parses a fresh body per
  request, so neither door was reachable. (#380)
- **The evidence store no longer aliases the caller's `evidence_data`
  and context values.** A library embedder of `GovernanceService` or
  `EvidenceStore` could mutate the object it had passed to `audit()`,
  `putEvidence`, or `putContext` after the call returned, and the
  stored entry changed with it, so the session-state routes and any
  direct read showed the rewrite. Both writes now snapshot the value
  at the store's boundary with the helper the audit records already
  use; the snapshot tolerates values that cannot be cloned by falling
  back to their JSON form, never mutates the caller's objects, and
  never throws. Policy decisions were never affected: evidence gates
  check presence and expiry, not content. The HTTP routes parse a
  fresh body per request, so remote clients never had this alias.
- **An empty or whitespace-only `audit.path` is now refused by the
  schema with the field named.** A blank `path` under `audit:` (or a
  `${VAR}` that interpolated to nothing) opened a private temporary
  database, so the proxy booted and recorded an audit trail and a
  budget ledger that vanished on exit; since #404 the empty string was
  refused, but as `<cwd> is a directory, not a file`, naming the
  working directory instead of the blank field, and a whitespace-only
  value still booted. The schema now trims the value and requires at
  least one character, so all three commands print
  `audit.path: Too small: expected string to have >=1 characters`
  under the usual `Invalid configuration` line and exit 1. A path with
  leading or trailing spaces is trimmed to the file SQLite opens, which
  is also what the `Audit:` startup line and the directory check now
  use (a padded `:memory:` is the in-memory store it always was to
  SQLite).
- **`helio start` and `helio export` now refuse an `audit.path` whose
  directory is missing on one line, before any upstream is touched.**
  A path whose directory did not exist, was not a directory, could not
  be searched, or could not be written by the proxy user when the
  database had to be created (or that named an existing directory)
  passed `helio validate` and crashed `helio start` and `helio export`
  as `[helio] Unhandled promise rejection: TypeError: Cannot open database because the directory does not exist`
  (or `SqliteError: unable to open database file`). On `helio start`
  the crash came after every upstream had been connected, which left a
  stdio upstream's child process running after the exit. `helio start`
  and `helio export` now print
  `Invalid config: audit.path: directory <dir> does not exist` (or the
  matching line for the other cases), naming the resolved path, and
  exit 1; `helio start` checks before it connects to any upstream and
  never creates the directory. `helio validate` prints the same
  diagnosis as a `Warning:` and still reports the file valid, since it
  is often run on a machine that will not run the proxy. An existing
  database keeps opening as before, whatever its directory's
  permissions. `helio export` now also prints the audit store's own
  refusals, such as the schema mismatch line, verbatim instead of
  inside the rejection wrapper.
- **`helio start` now refuses a config that does not compile on one
  line, before any upstream is touched.** A file whose YAML validates
  but whose policy rule or budget contributor carries a `regex` that
  is rejected as catastrophic or malformed used to be reported as
  `[helio] Unhandled promise rejection: PolicyParseError: ...` (or
  `BudgetParseError`) with a stack trace, after every upstream had
  been connected, which left a stdio upstream's child process running
  after the exit. The proxy now compiles the file right after the
  config pin check and prints `Invalid policy: ...` or
  `Invalid budget: ...` and exits 1 with nothing started, the same
  line `helio validate` prints. `helio validate` now prints
  `Invalid budget: ...` for a budget that does not compile (it printed
  `Error: ...`). Hot reload of such a file was already refused on one
  line and is unchanged.
- **A lost config watch now re-arms and reloads once the file can be
  read again.** When the config file was replaced by one the proxy
  user cannot read, chokidar's re-watch of the new inode failed, the
  loss was recorded as `watch_failed` once, and the watch was never
  re-armed, so a repaired file was not observed until a restart. The
  proxy now keeps the running policy, logs
  `Config watch failed (keeping current configuration; retrying every 1s until the file can be read again)`,
  checks once a second whether it can read the file, arms a fresh
  watch, prints the `Watching` line again, and reloads the file at
  once: a replaced file applies, or is refused as `rejected_pinned`
  under `HELIO_CONFIG_SHA256`. A replacement the proxy can read keeps
  working as before.
- **Sideband audit records no longer alias the caller's request
  objects.** A library embedder of `GovernanceService` could mutate the
  `arguments`, `metadata`, `result`, or install `package` objects it had
  passed after the call returned, and the buffered audit record changed
  with them until the flush. Every record now snapshots those fields
  before buffering; the snapshot tolerates values that cannot be cloned
  by falling back to their JSON form, never mutates the caller's
  objects, and never blocks a decision. The HTTP adapter API's route
  builds a fresh object per request, so remote clients never had this
  alias.
- **`helio start` now reports a port that is already in use as a
  startup error, before its listening line.** The three servers were
  started without waiting for their binds and nothing listened for a
  bind error, so a held `listen.port`, `dashboard.port`, or `sdk.port`
  printed `Helio proxy listening` and then crashed through the
  uncaught-exception path 4 to 8 ms later. The start command now waits
  for each server to be listening, prints one line naming the setting,
  the host, and the port when a bind fails, closes what it had started
  (a stdio upstream's child included), and exits 1; the listening lines
  print only once the servers are bound. The exported `startServer` and
  `startSidebandServer` return a promise that resolves once the server
  is listening and rejects with the bind error.
- **The test suite no longer fails on ports other processes hold.**
  Every in-process test fixture bound the IPv6 wildcard on port 0, and
  macOS hands such a bind a port another process already holds on
  `127.0.0.1`; connections to the fixture then reached that process,
  which answered with its own bytes or reset the socket. The fixtures
  now bind `127.0.0.1`, where the kernel skips every held port, and
  the CLI tests' spawned proxies pick ports below every ephemeral
  range so they cannot land on one a port-0 listener holds. The stdio
  crash-restart test waits for the restarted child through a marker
  file instead of sleeping a fixed 500 ms before it forwards a request,
  and the full end-to-end test polls the approval queue instead of
  sleeping a fixed 100 ms before it reads a pending approval.
  The governance integration test no longer asserts end-to-end latency
  percentiles that measured the box rather than the proxy (the
  benchmark script's governed-overhead gate is the latency check); it
  still requires its thousand governed calls to complete and be
  audited. The audit writer test pins that `push` never writes
  synchronously instead of timing a hundred calls, and the CLI tests
  that poll a spawned proxy's health endpoint fail at once with the
  child's stderr when it exits first.
- **The release SBOM now inventories the proxy's production
  dependency tree.** Every `sbom.json` attached to a release so far
  listed zero components: the generator ran at the workspace root,
  whose package has no runtime dependencies. The release pipeline
  now writes the CycloneDX 1.6 document with `pnpm sbom` for
  `@gethelio/proxy` at the tag's version, straight from
  `pnpm-lock.yaml`, and fails the release if the inventory is empty,
  names the wrong package or version, misses a direct dependency, or
  carries an unlicensed component. The same check runs in CI.
- **The Docker image now holds only the proxy's production dependency
  tree.** The `prod-deps` stage reinstalled over the modules tree it
  inherited from the `deps` stage, which unlinked the dev packages but
  left their directories in place, and it installed every workspace
  package's dependencies, so the runtime image carried the dashboard's
  dependency tree and the whole dev virtual store, none of it loaded.
  The stage now installs the proxy's production tree alone into an
  empty modules directory, the same packages the release `sbom.json`
  lists, and CI asserts that the image holds exactly that set.

### Security

- **SECURITY.md publishes the no-telemetry reasoning:** a `## No telemetry`
  section records the decision (2026-09-14, reconfirmed 2026-09-17), its three
  reasons, the rejected alternatives, the accepted cost (no denominator and no
  product-led growth funnel), the local report that replaces it, exactly what
  Helio connects to, and the guard that holds it. One destination is not
  written in your config and the section says so: a configured Slack approval
  channel talks to the Slack API at `slack.com`, through the official SDK, and
  only when you configure that channel.
- **`axios` lifted to `1.20.0`** (seven high advisories through
  `@slack/web-api`: GHSA-c29m-xwm3-cm6r, GHSA-mghh-pgcx-3jjj,
  GHSA-x97p-jq2g-jp4f, GHSA-3pq3-5fj3-cg6v, GHSA-542g-h47m-68v8,
  GHSA-m8m8-qj5v-23w3 and GHSA-r4gj-5m52-g5wh: two ReDoS, two prototype
  pollution gadgets, two HTTP/2 adapter faults and a fetch-adapter redirect
  SSRF). The Slack SDK's HTTP transport is the one path, used only under a
  configured Slack channel; the pin keeps the audit gate honest.
- **js-yaml `4.3.1` → `4.3.2`** (GHSA-2883-xcg3-v3hh: `maxTotalMergeKeys`
  did not bound CPU use for a sequence of empty merge sources). js-yaml
  parses `helio.yaml`, which is operator-authored, so there is no remote
  input path; the parser of a governance proxy is upgraded regardless.
  The patch ships on the maintained v4 line, so no API changes.
- **hono `4.12.34` → `4.13.7`** (GHSA-crvj-82cr-hjcx: the query parser
  read parameters after the URL fragment; GHSA-g6gw-c38x-mqfc: unbounded
  dot-notation nesting in `parseBody()`; GHSA-gqvv-2mrq-wpjv: `toSSG()`
  path normalization). The proxy reads query strings through Hono on its
  dashboard and SSE routes, the one served path the fixes reach; it does
  not use `parseBody()`, `toSSG()`, or `hono/jsx` (whose XSS 4.13.7 also
  closes). A minor release within the v4 line.
- **`brace-expansion` lifted to `1.1.20` and `5.0.11`, `undici` to `7.29.1`**
  (GHSA-6j4f-fj2g-mc7p and GHSA-qhr7-859c-m2p7: stack exhaustion through
  uncontrolled recursion in brace-expansion, on dev-only paths under eslint
  and typescript-eslint; GHSA-rfgv-xxqx-mfg5 and GHSA-w293-vg96-wgc3: a
  denial of service via an unrequested WebSocket subprotocol and a TLS
  certificate validation bypass in undici's BalancedPool, on the dashboard's
  jsdom test path only). None of the four reaches the shipped proxy or the
  dashboard bundle; the overrides keep the audit gate honest and self-retire
  once natural resolution passes the patched versions.

## [0.14.0] - 2026-09-07

### Added

- **`helio init --sandbox [dir]` writes the sidecar layout.** Three
  files (`compose.yaml`, `helio/helio.yaml`, `helio/README.md`) in a
  new directory (`helio-sandbox` by default) that the agent container
  never mounts: four services on three networks, the agent on `edge`
  only, Helio attached to no network the agent is on, the config
  mounted read-only into Helio alone, the dashboard published to the
  host's loopback (unreachable from the agent by service name or
  address; a host-published port stays reachable through Docker
  Desktop's host gateway, with the control-plane routes behind the
  secret), and a README with the hard constraints, the four checks, and
  a `devcontainer.json` snippet. Refuses to overwrite
  without `--force`.

- **Every policy reload attempt is an audit record.** A hot reload,
  applied or refused, writes a `record_kind: policy_reload` record
  through the immediate queue with the outcome (`applied`,
  `rejected_invalid`, `rejected_unroutable`, `rejected_budget_flush`,
  `rejected_pinned`, `watch_failed`), the file hash before and after, the rule and
  budget counts, the names of the rules the edit removed, and the
  error, under `evidence_chain.policy_reload`. The stderr line stays.
  Reload records are excluded from the allowed, blocked, dry-run, and
  applied totals, the decision and block-reason breakdowns, and the
  top-tools ranking, and counted in the overall total and the per-hour
  series.

- **`policy_reload` on the dashboard event stream, and a Reload chip in
  the feed.** `GET /api/events` emits `policy_reload` with the record's
  facts beside the record's own `action` event; the dashboard labels
  and filters the new record kind, and a refused reload renders as
  Rejected, never Allow.

- **`HELIO_CONFIG_SHA256` pins the config.** When set to the SHA-256 of
  the file bytes (bare hex or `sha256:`-prefixed), a start under a file
  with a different hash exits with both hashes before serving anything,
  and a reload whose bytes hash differently is refused before parsing,
  recorded as `rejected_pinned`, and leaves the running policy in
  place. A set but malformed value refuses to start. The watcher stays
  on under the pin as the tamper detector; changing policy on a pinned
  proxy is edit, re-pin, restart. The pin holds for the process the
  operator started; a same-user process can still restart the proxy
  without it.

- **`helio config hash [-c path]`** prints the SHA-256 of the config file
  bytes, the value to pin, on stdout, so
  `export HELIO_CONFIG_SHA256=$(helio config hash)` is the whole setup.

- **One enforcement-posture line at startup.** When the config file is
  writable by the user the proxy runs as, `helio start` prints
  `[helio] Enforcement posture: <path> is writable by this user` with what
  that means (live changes, the next restart, or a restart dropping the
  pin) and the two ways up a tier; silent when the file is not writable.

### Changed

- **The sidecar recipe keeps the config out of the agent's reach and
  the dashboard off its network.** `docs/deployment-sidecar.md` now
  describes a layout where Helio's config lives in a directory the
  agent container never mounts (a read-only directory bind mount into
  the `helio` service only), Helio is attached to no network the agent
  is on (a small forwarder relays the MCP port, so the dashboard on
  `:3100` is unreachable from the agent by service name or address; a
  port published to the host stays reachable through Docker Desktop's
  host gateway; control-plane routes stay behind the secret,
  `/api/health` answers without it), and the verification section runs
  four checks from inside the agent container: no route to the
  upstream, no mount holding the config, no route to the dashboard, no
  credential in the environment. The page says what a read-only bind
  mount does and does not protect. The Docker quickstart's security
  model says the same about its own mount.
- **A separate-user recipe that has been run.** New page
  `docs/deployment-separate-user.md`: the proxy as a dedicated system
  user on Ubuntu 24.04, config `root:helio 0640` under `/etc/helio`,
  audit database under `/var/lib/helio`, started under `sudo` with an
  absolute path, edited with `sudoedit`, and the four questions from
  SECURITY.md answered from a second account. The production checklist
  and SECURITY.md point at the recipes instead of at the tracking
  issue.

- **Every audit record carries `config_sha256`.** The hash of the config
  bytes in force when the record was written, stamped by the writer, so
  any decision can be attributed to the exact policy text it ran under.
  It is the trailing CSV column and a new index. A v0.13 database,
  complete except for this column, is migrated in place on first open
  with one `ALTER TABLE` and the notice
  `[helio] Audit DB migrated: added column "config_sha256"`; a v0.12.0
  database gets `upstream` and `config_sha256`, one notice each.
  Databases older than v0.12.0 still hit the clean break.
- **The README states the enforcement claims by tier.** "Why Helio?"
  now carries the two claims that hold at every tier (a rule in the
  proxy cannot be forgotten, and enforcement is in the path rather than
  in the prompt) and "cannot be weakened silently" with the mechanism
  behind it; the enforcement-grades section states that claim's one
  condition in the same-user install and names the deployments where
  it falls away. The proxy package README mirrors it.
- **The docs say where the audit database must not be opened from.**
  On Docker Desktop, a host process that opens a bind-mounted audit
  database while the container holds it leaves the container on a
  stale write-ahead log, and the container's next write and shutdown
  checkpoint corrupt the file (`docs/audit.md`, `docker/README.md`).
  The shipped recipes keep the database on a named volume and are not
  affected; export from inside the container or stop it first. The
  adapter API page states the structural grade with the co-located
  process qualifier the README carries, and the Docker quickstart says
  its single-file config mount reloads on in-place saves only.

### Fixed

- **A lost config watch no longer takes the proxy down or goes
  unrecorded.** When the file watcher fails (the config replaced by a
  file the proxy cannot read is the observed case), the proxy logs it,
  writes a `policy_reload` record with `outcome: watch_failed`, and
  keeps serving the running policy instead of exiting on an unhandled
  rejection. It does not re-arm the watch: no later edit reloads until
  a restart.
- **The stdio forwarder's death-line tests no longer race a fixed
  sleep.** Three tests in `stdio-wrapper.test.ts` waited 100 ms for a
  crashing child to exhaust its retries before asserting; on a slow or
  loaded runner the assertion ran first and `pnpm test` went red with
  nothing wrong in the proxy. They now wait for the death line itself,
  up to the test's own budget.

## [0.13.1] - 2026-09-03

### Added

- **The benchmark runs in CI and at the release gate (#333).** Every
  push and pull request runs `pnpm --filter @gethelio/proxy benchmark`
  after the test suite, and the release workflow runs it again before
  it publishes, so a tag cannot ship past a performance regression.
  Each run publishes its report to the job summary.

### Changed

- **Benchmark gate keys on governance overhead only (#333).** The
  benchmark's pass/fail status now depends on one check, the governed
  overhead p99 against the 5ms budget. The transparent and governed
  end-to-end p99s are still measured and reported, but as context:
  both are taken from the benchmark client and include the mock
  upstream, which exceeds the budget on its own on a loaded machine.
  The latency decomposition's `Proxy Total` column now reports
  `total_duration_ms` rather than repeating the overhead figure.
- **SECURITY.md states the process and filesystem boundary.** A new
  section describes what a process sharing the proxy's user or
  filesystem can do (change policy live through hot reload, read the
  config), what the audit trail shows today, the four questions that
  decide which tier a deployment is on, and the residuals. The
  sidecar, quickstart, getting-started, and README enforcement-grade
  copy scope their non-bypass claims to that boundary, the production
  checklist gains a separate-user bullet, the reload table lists
  `policies.install`, and the policy guide documents evidence
  grounding as cooperative.

### Security

- **`helio init` now stores only a SHA-256 digest of the dashboard secret
  (GHSA-5hpf-j7jh-7x44).** `dashboard.api_secret` gates the operator
  control plane, including ticket approval, and every release through
  0.13.0 wrote the secret itself into `helio.yaml`, which `init` creates
  with the process umask (usually world-readable). Any local process
  that could read the file, including the governed agent in the default
  single-user install, held the credential and could approve its own
  pending tickets. The field now accepts `sha256:<hex>` and the proxy
  verifies the presented secret against it in constant time; `init`
  writes the digest and prints the secret once; the new `helio secret`
  command prints a fresh secret and digest pair for hand-written
  configs and rotation; a plaintext value in the file still works and
  draws a startup warning naming the file, while a value supplied
  through `${VAR}` interpolation does not; session cookies are signed
  with a per-process key rather than the secret; the login card and the
  two config error messages say which value to enter. A value injected
  through `${HELIO_DASHBOARD_SECRET}` may resolve to either form.
  Upgrade, run `helio secret`, store the digest, and rotate the old
  value.

## [0.13.0] - 2026-08-31

### Breaking changes

- **BREAKING: `upstream.headers` may no longer set `Accept` (#304).**
  The value joins the reserved transport headers Helio owns on the
  wire: where Helio advertises at all it advertises its own response
  parsing (the SSE message POSTs assert none), so an operator-set
  value could only misadvertise it, never extend it. Such an override
  can break the SSE connect outright
  (HTTP 406 from a config that validated cleanly) and can make the
  era probe's reply unparseable or non-classifiable, driving a
  wrong-era legacy handshake attempt against a modern upstream. A
  config that sets it now fails validation at startup with the
  existing reserved-header message; the migration is deleting the
  line.

### Added

- Stdio ignored-`url` warning (#324): `helio validate` and `helio start`
  warn when a stdio upstream carries a `url`, naming the field's dotted
  path (`upstream.url`, or `upstreams.0.url` for a named entry). The
  stdio forwarder spawns `command` and never reads a URL, so a present
  value is a silent dead field that can mislead a reader into thinking
  the proxy talks to that address. Warning-only: the config stays
  valid, exit codes are unchanged, and removing the field silences it.

- Feed `session_source` filter (#316): `GET /api/feed` accepts a
  `session_source` query param (exact match), and the Feed view gains
  the same five-value source select as the Audit view, applied to the
  fetch window, filter refetches, and live SSE events. Completes the
  #250 remainder.
- The dashboard SSE stream now caps concurrent connections (#285):
  `GET /api/events` past 256 concurrent connections is refused with
  `503` and a plain JSON body, mints nothing, and never displaces an
  established stream — the operator-port twin of the agent-edge
  `/sse` session cap. Slots free when a client disconnects, when the
  stale-connection sweeper severs a dead connection, or on shutdown
  drain; refusal logging is time-bounded to one line per window.
  There is no configuration surface. A browser `EventSource`
  treats the refusal as terminal (no auto-reconnect): a refused
  dashboard tab shows the disconnected banner and keeps its
  last-loaded data until reloaded.
- Multi-upstream documentation and example (#298): the configuration
  reference gains a full `upstreams` section (entry shape, name rules,
  the mode XOR, per-name doors and their 404 envelope, mount
  permanence, the many-upstreams warning) and a Migrating to Named
  Upstreams guide leading with the three operator-visible
  discontinuities of the switch; the policy guide documents
  `match.upstreams` and budget contributor scoping with every
  dead-combination rejection quoted; both READMEs drop the
  single-upstream limitation line; and `examples/multi-upstream/`
  ships a runnable two-door example with a door-scoped rate limit
  and budget.
- Dashboard upstream attribution (#297): named multi-upstream data
  lights up across the pane of glass. The Audit view gains an
  upstream column, the Feed's action cards a door qualifier, and
  both views an exact-match upstream filter, with Upstream rows on
  the audit detail panel, expanded action cards, and resolved
  approval details; the Limits page
  groups door-partitioned buckets into per-door sections with the
  singular block first; Budgets ledger rows carry a door qualifier;
  Analytics labels each top_tools bar as the tool with its door.
  The Audit view also gains the session_source filter control and a
  source chip beside session-resolved identities (#250). Singular
  mode renders byte-identically everywhere.
- Analytics upstream dimension and filter (#297): `top_tools` rows in
  the `/api/analytics` response are now (tool, upstream) pairs —
  same-named tools on different upstreams no longer merge into one
  row; `upstream` is null in singular mode, leaving the rows exactly
  as before. The endpoint gains an optional `upstream` query filter
  that scopes every aggregate in the response to one named upstream.
- Audit `session_source` filter (#250): `GET /api/audit` and
  `GET /api/audit/export` accept a `session_source` query param
  (exact match on `header`, `meta`, `legacy_header`, `transport`, or
  `sideband`) so an operator can isolate the callers one session
  identity strategy produced — for example, which callers still
  resolve through the legacy header during a deprecation migration.
- Named multi-upstream configuration (#293): `helio.yaml` accepts a
  top-level `upstreams:` list of named upstream entries as an
  alternative to the singular `upstream:` section; exactly one of the
  two must be set. Each entry takes every `upstream.*` field plus a
  required `name` (letters, digits, `_`, `-`; unique within the list).
  `helio validate` fully validates named configs, and `helio start`
  serves them through the multi-upstream composition (#294, below).
  For library embedders, `HelioConfig` is
  now a union of the two modes with `isSingularConfig` /
  `isNamedConfig` guards exported, and `createApp` throws on a named
  config, pointing at `createMultiApp`. A mode switch is
  restart-required at the reload boundary. Policy rules gain
  `match.upstreams`, a non-empty list of configured upstream names
  (exact match, OR within the list, AND with the other match
  dimensions; inert on the sideband). Validation rejects the dead
  combinations up front: `match.upstreams` in singular mode, unknown
  names, combination with `match.metadata`, and combination with
  sender-keyed limits. Budget contributors gain the same optional
  `upstreams` scope: a scoped contributor only feeds its pot from the
  named doors (never from the sideband), an unscoped contributor keeps
  charging everywhere, and a `sender_id` budget must keep at least one
  unscoped contributor. Named configs combining evidence-gated rules
  with the `legacy_header` identity source are rejected with a message
  naming the remedy (upstream-minted session ids could collide across
  doors), and `helio validate` warns, without refusing, above 16
  upstream entries.
  `helio init` scaffolds a commented `# upstreams:` pointer beside the
  singular section, and the docs samples guard understands both forms
  (`upstreams` shares the canonical slot of `upstream`). Singular
  configs parse exactly as before.
- Upstream attribution substrate (#292): audit records gain a nullable
  `upstream` column (indexed, filterable, appended last in CSV
  exports), dashboard action, approval, limit-warning, and budget
  events carry an `upstream` field, approval tickets gain optional
  `upstream` and `session_source` (#251) fields rendered in Slack and
  the dashboard queue, and budget event listings read `upstream` from
  the referenced audit record. New filters: `upstream` on `/api/audit`,
  `/api/audit/export`, and `/api/feed`, plus `helio export --upstream`.
  Every upstream value is null in singular mode; named multi-upstream
  serving (#294, below) is what populates them. `session_source` on
  tickets is live in both modes.

- Multi-upstream serving (#294): `helio start` now serves named
  multi-upstream configs. Each entry gets its own `/mcp/<name>` and
  `/sse/<name>` mounts wrapping that entry's forwarder with a fresh
  governed route stack (own annotation cache, era cache, prime loop,
  header/body agreement door, and per-door `/sse` session cap);
  `/healthz` and `/slack/actions` stay global. There is no bare-path
  default: bare `/mcp`, `/sse`, and unknown names return an explicit
  HTTP 404 with an id-less JSON-RPC `-32600` envelope stating the
  path shape, never enumerating configured names. Startup is
  all-or-nothing in config order — a connect failure aborts boot
  naming the entry (`upstream "<name>": …`) after best-effort closing
  the entries that did connect — and boot waits each entry's
  annotation-prime window in turn, so a slow upstream can add up to
  1.5 seconds per entry. Hot reload fans policy updates out across
  every entry, shutdown stops every prime loop first and closes every
  forwarder last, startup prints one `Upstream[<name>]:` line per
  entry, the upstream lifecycle log lines (era detection, priming,
  the stdio max-retries death line, the protocol-pin confirmation)
  carry the entry's `[helio][<name>]` tag, the `/sse` cap-refusal
  line names the door that refused
  (`[helio] /sse/<name> at session cap ...`), and the
  more-than-16-upstreams warning now prints from start as well as
  validate. The dashboard Limits page renders an
  upstream-prefixed tool key as the tool with the door as a qualifier
  (`send_email (files)`); the full grouping and filtering UX is
  tracked separately (#297). For library embedders,
  `createMultiApp(config, forwarders)` is exported beside
  `createApp`; its forwarder record must match the configured names
  exactly (missing or extra keys throw at composition).
  Singular-mode serving is byte-identical, including its log lines
  and limiter key formats.
- Internal multi-upstream substrate (#295): the policy match context,
  the tool-scope limiter keys, budget charges and peek entries, and
  the upstream lifecycle log lines (era detection, annotation priming,
  the `/sse` cap refusal) can now carry an operator-chosen upstream
  label. Named multi-upstream serving (#294, above) is what sets the
  labels. Singular-mode behavior, key formats, and log lines are
  byte-identical.
- Type-level compatibility note for library embedders (#295): the
  `BudgetChargeContext` passed to `BudgetEngine.resolveCharges()` has
  a new required `upstream: string | null` field, so charge-context
  object literals add `upstream: null` to compile. Runtime behavior
  is unchanged.

### Changed

- `upstream.url` is now optional when `transport` is `stdio` (#313):
  the stdio forwarder spawns `command` and never reads a URL, so a
  stdio upstream (singular or any named `upstreams:` entry) no longer
  needs a placeholder. A present value is still accepted and ignored,
  so existing placeholder-carrying configs validate unchanged; it now
  draws a warning naming the field (#324). The HTTP transports still
  require the field, and a missing `url` now fails with a message
  naming the transport
  (`"url" is required when transport is "streamable-http"`). For
  library embedders, the inferred `HelioConfig` upstream shape marks
  `url` optional.
- First use of the ratified additive-migration path (#292): a v0.12.0
  audit database missing only the new `upstream` column is migrated in
  place on first open with a single `ALTER TABLE` and one stderr
  notice. This is a narrow boundary rule — additive nullable columns
  and indexes only — not a general migration promise; databases older
  than v0.12.0 still hit the documented clean break.

### Fixed

- The `/api/events` stale-connection sweeper now severs the
  connections it evicts (#327): a client that stopped reading without
  disconnecting previously had only its cap slot reclaimed — the dead
  socket, its queued chunks, and the server response survived until
  process shutdown, and a swept client that later caught up drained a
  stale backlog and then hung forever on a stream nothing would ever
  end. A swept connection is now closed: its SSE stream is aborted
  (queued chunks discarded) and the underlying socket destroyed, so
  the client observes the close on its next read. Ordinary
  disconnects are unaffected — they release their slot immediately
  with no sweeper involved — and the shutdown drain still ends
  streams gracefully.
- Rejected audit records with an unrecognized `block_reason` no longer
  render as Allow in the dashboard (#276): outcome derivation now
  classifies on `policy_decision` first, so a record whose decision is
  `rejected` shows the Rejected badge whatever its reason value, and
  future rejection classes are born rendering correctly.
- Diagnosed startup failures now exit cleanly instead of crash-dumping
  (#233): when `helio start` refuses to boot for a stated reason — an
  audit database from an older build with a mismatched schema, or an
  upstream that fails to connect — stderr carries the diagnosis alone
  and the process exits 1, without the
  `[helio] Unhandled promise rejection:` wrapper and stack trace that
  previously buried the recovery instructions. Genuine crashes keep
  the full stack and the crash-drain path.
- A configuration reload that leaves `policies.tool_revalidation`
  unchanged no longer restarts the revalidation clock, so frequent
  saves cannot keep pushing the next definition check a full interval
  out. A revalidation, retry, or startup prime attempt that rejects
  outright (instead of reporting a failure result) is now logged and
  survived with the cadence and backoff intact; previously such a
  rejection crashed the proxy, or for a prime attempt landing after
  the startup wait, vanished silently.
- The Streamable HTTP forwarder no longer forwards a caller-supplied
  `mcp-session-id` on its request sends. Merge residue from caller
  headers and constructor static headers alike is now cleared on every
  send, relayed and internal, before the wire value is stamped, so the
  id those sends carry comes only from the transport relay field
  (relayed traffic) or the session id the upstream minted for Helio's
  managed session (internal traffic). No network path could plant the
  header; the gap was reachable only through direct library use of the
  forwarder.
- Both HTTP upstream forwarders now keep the `Content-Type` on their
  sends truthful: the Streamable HTTP forwarder on its request sends
  and the SSE forwarder on the message POSTs re-stamp
  `application/json` after the header merge, so a caller-supplied or
  constructor-static value can no longer mislabel the JSON body Helio
  itself serialized. A caller-supplied `Content-Length` is dropped on
  the same sends so the computed wire length is truthful (previously
  such a request never transmitted and stalled until the request
  timeout). No network path could plant either header; the gap was
  reachable only through direct library use of the forwarders.
- Two `rate_limit` rules sharing a key scope (for example, two
  session-keyed rules) no longer pool their calls into one bucket with
  last-write-wins config: rate bucket keys now carry a `:rule:<index>`
  suffix naming the owning rule, exactly as spend bucket keys have since
  0.10.0. The suffixed keys are what `GET /api/limits`, `limit_warning`
  events, and rate-limit deny messages now show. Rate state is
  in-memory, so the relabel is automatic on upgrade — the restart
  starts fresh buckets under the new keys. Operator note: a sender that
  exercises several sender-keyed rate rules now occupies one slot in
  the 50,000-key sender registry per exercised rule bucket rather than
  one slot total.
- A caller-supplied or constructor-static `Accept` no longer reaches
  the wire on any HTTP upstream leg. The Streamable HTTP request
  sends, the era probe, and the legacy
  `initialize`/`notifications/initialized` POSTs re-stamp
  `application/json, text/event-stream` (the two response framings
  Helio parses), the SSE connect GET re-stamps `text/event-stream`,
  and the SSE message POSTs drop the supplied value — Helio asserts
  no `Accept` there, and the runtime's own default (`*/*`) remains on
  the wire. This covers the constructor and caller vectors reachable
  through direct library use; yaml config is rejected at validation
  per the breaking entry above.
- The unreachable-upstream hint now names both config forms (#320):
  the remedy reads `set upstream.url (or upstreams[].url) in helio.yaml`
  instead of naming only `upstream.url`, a field named-mode configs
  cannot contain. The message head is unchanged; the new tail appears
  in both singular and named modes.

## [0.12.0] - 2026-08-17

### Breaking changes

- **BREAKING: unresolved session identity now fails closed (#218).**
  Under the default `session.on_unresolved: deny`, a request that
  engages a session-keyed rate limit, spend limit, or budget — or an
  evidence/dependency rule — without resolvable identity is denied
  with the new `block_reason: session_unresolved` (evidence rules keep
  `policy_denied`) instead of silently pooling into a shared `unknown`
  bucket. Requests governed only by `key: tool`/`global` controls are
  unaffected, and dry-run reports a named `session_unresolved: true`
  marker instead of denying. One-line restore of the pre-0.12 pooling:
  `session.on_unresolved: anonymous` (evidence/dependency rules still
  require identity under both modes). The same policy applies to the
  adapter sideband's `session_id`. Bucket continuity is preserved for
  well-formed ids (non-empty after trimming, at most 256 chars): legacy
  ids key the same buckets byte-for-byte, so persisted budget pots
  carry over, while over-long, empty, or whitespace-only ids — which
  previously keyed buckets literally — now resolve as unresolved. The
  evidence/dependency deny message changed to name the configured
  identity strategies, and the SDK sideband's evidence and context
  writes reject whitespace-only session ids with 400 (such a write
  could never be read back).
- **BREAKING: pre-0.12 local audit databases fail fast at startup
  (#218).** The audit schema gains a `session_source` column through
  the documented pre-1.0 clean-break mechanism: Helio refuses to start
  on an old local DB and prints the delete-these-files instructions.
- **BREAKING: TypeScript API changes for direct embedders (#218).**
  `McpRequest.sessionId` splits into `session` (the proxy-resolved
  identity with its source) and `transportSessionId` (the verbatim
  wire `Mcp-Session-Id`, relayed upstream unchanged — a proxy-resolved
  id is never sent upstream, which session-enforcing upstreams would
  reject). `BudgetEngine.peekAll`/`recordAll` now accept only
  gate-branded charges obtained via `gateBudgetCharges`; runtime
  behavior is unchanged. On `/sse`, the minted stream id is no longer
  sent upstream as `Mcp-Session-Id`, and an explicit identity header
  on the POST leg now overrides the stream identity.
- **BREAKING: the supported Node.js floor is now 24 (#241).** The
  `engines` field moves from `>=22` to `>=24` across the workspace.
  Installs on Node 22 or older now surface an engine mismatch: npm and
  pnpm print an unsupported-engine warning and continue, while Yarn
  and `engine-strict` setups refuse outright. Either way, Node 22 is
  no longer tested or supported. Node 22 entered Maintenance LTS in
  October 2025 and receives security fixes only; Node 24 has been
  Active LTS since the same month. The toolchain moves with the floor:
  CI, the Docker image (now built on `node:24-slim`), and the build
  target all run Node 24, so the supported floor is the tested floor.
  Upgrade the host runtime to Node 24 before taking this release; no
  configuration or API changes are required.
- **BREAKING: `upstream.headers` may no longer set `Mcp-Method` or
  `Mcp-Name` (#216).** Both join the reserved transport headers Helio
  owns on the wire for every Streamable HTTP request it sends —
  internal and relayed alike. Static `upstream.headers` take precedence
  over Helio's own headers, so an operator-set value would have
  silently corrupted that traffic and drawn a guaranteed `-32020` from
  a strict server. A config that sets either now fails validation at
  startup with the existing reserved-header message.

### Added

- **Proxy-owned session identity (#218, closes #214/#215).** A new
  top-level `session:` config section declares how Helio resolves the
  governance identity that keys `key: session` limits and budgets,
  scopes evidence/dependency rules, and attributes audit records. The
  default chain reads the new `x-helio-session-id` caller header, then
  the legacy `Mcp-Session-Id` (kept for the MCP spec's deprecation
  window); an optional `meta` source derives an agent-level id from the
  `io.modelcontextprotocol/clientInfo` `_meta` claim, and on `/sse` the
  minted per-stream id remains an implicit final fallback. The section
  is optional — an absent `session:` validates and uses the defaults —
  and is restart-required at the hot-reload boundary. Audit records,
  the CSV export (appended), and the dashboard's new Session detail
  section carry `session_source`, the strategy that produced each
  record's id.
- **Proxy-scheduled tool definition revalidation (#221).** A new
  `policies.tool_revalidation` config section (`enabled` default
  `true`, `interval` default `5m`, 10s floor) runs Helio's own
  `tools/list` against the upstream on that cadence once the first
  annotation-cache prime succeeds, so a definition change is still
  caught even when no client re-issues `tools/list` and the upstream
  advertises a long cache lifetime. The same section clamps a
  forwarded `tools/list` response's numeric `ttlMs` down to
  `max_advertised_ttl` (default: `interval`) before it reaches the
  caller — a value at or below the cap passes through untouched, and a
  response carrying no `ttlMs` never gains one. `tool_revalidation`
  reconfigures live on hot reload: enabling, disabling, or retiming
  the cadence takes effect on the next tick without a restart.
- **MCP protocol version negotiation for relayed traffic (#219).** The
  relay leg now speaks the upstream's detected MCP era instead of
  always the legacy revision. Against a modern (`2026-07-28`) upstream,
  relayed requests carry the modern version header and the
  spec-required `_meta` mirror (a modern client's own
  `clientCapabilities`/`clientInfo` declarations pass through), the
  wire `Mcp-Session-Id` is never sent upstream, and the retired
  `initialize` handshake is bridged: Helio synthesizes the legacy
  result locally from the upstream's own `server/discover` answer and
  swallows the confirmation notification, so legacy clients keep
  working unchanged — sessionless, as the legacy spec permits. Against
  a legacy upstream the relay leg is byte-for-byte what it was. A new
  `upstream.protocol_version` setting (`auto` | `2025-06-18` |
  `2026-07-28`, default `auto`) pins the era for deployments the probe
  cannot classify, such as a modern-only upstream gated behind
  per-client credentials. The audit trail gains a nullable
  `protocol_version` column recording each inbound request's verbatim
  `MCP-Protocol-Version` claim — appended to the CSV export as the new
  trailing column, and covered by the same pre-0.12 clean break as
  `session_source`: Helio refuses to start on a local audit DB missing
  it and prints the delete-these-files instructions.

### Changed

- **Default posture:** the proxy now issues its own `tools/list` to
  the upstream every 5 minutes and clamps a forwarded `tools/list`
  response's numeric `ttlMs` down to `max_advertised_ttl` by default.
  Restore the pre-0.12 behavior — no proxy-initiated revalidation, no
  clamping — with `policies.tool_revalidation.enabled: false`.

### Fixed

- **Annotation priming and drift baselining now work against
  `2026-07-28`-only upstreams (#216).** Before its first internal
  request, Helio probes the upstream once with `server/discover` to
  learn which MCP revision it speaks. Previously, Helio's internal
  path spoke only the pre-`2026-07-28` `initialize` handshake: against
  an upstream that had already dropped it, the spec-mandated `404` +
  `-32601` was indistinguishable from a dead server, so the annotation
  cache never primed and the drift baseline was never established —
  every tool call then evaluated against the built-in annotation
  defaults (`destructiveHint: true`), so deny rules matched every tool
  and read-only allow rules matched none. The era is cached per
  upstream and re-probed after a session drop, so an in-place upstream
  upgrade is picked up with no restart. This closed the internal path
  first; relay version negotiation (#219, under Added) extends the
  same era conclusion to relayed client traffic in this release.
- **Upstream forwards of relayed client traffic now carry the spec's
  standard request headers (#217).** Every Streamable HTTP POST Helio
  sends upstream carries `Mcp-Method` mirroring the JSON-RPC method,
  aside from Helio's own legacy `initialize`/`notifications/initialized`
  handshake (performed against a legacy upstream and deliberately left
  unstamped), and `tools/call`, `prompts/get`, and `resources/read`
  requests also carry `Mcp-Name`, sentinel-encoded when the value needs
  it. Both header values are always derived from the request body Helio
  actually forwards, never from caller-supplied headers. `Mcp-Name` is
  omitted above an 8 KB best-effort cap, and `Mcp-Method` is omitted for
  method strings that cannot travel safely as a header value, rather
  than send a value that no longer matches the body. This restores
  truthful header routing for gateways and observability tooling sitting
  between Helio and the upstream. With relay version negotiation (#219,
  under Added), relays against a modern upstream carry the modern
  protocol version too, and on that leg the two omission fallbacks
  become proxy-side refusals with a clear error — against a `2026-07-28`
  upstream a missing header is a guaranteed rejection, no longer a
  harmless fallback.
- **Transport ingress rejections no longer emit `id: null` (#234).**
  Pre-parse rejections on `/mcp` and `/sse` — wrong `Content-Type`,
  malformed JSON, and a missing or unknown SSE session — and
  envelope-invalid bodies with no usable request id now omit the
  JSON-RPC `id` member entirely, matching the shape the Origin guard
  and the header/body agreement door already emit. An invalid envelope
  that does carry a usable `string` or `number` id still has it echoed.
  No MCP revision ever permitted a null id; the `2026-07-28` error
  shape sanctions omission as the no-id form, so validators built on it
  now accept these 4xx bodies. HTTP statuses, error codes, and messages
  are unchanged.
- **The synthesized dry-run result now carries `resultType` (#227).**
  MCP `2026-07-28` requires every result to declare a `resultType`,
  and the dry-run response is the one result Helio manufactures
  without an upstream round-trip. When the client's validated
  `MCP-Protocol-Version` claim is `2026-07-28`, that result now
  carries `resultType: "complete"`. Clients on `2025-06-18`, and
  clients on transports that predate the header (SSE, stdio), receive
  the same result without the field, byte-for-byte as before.
- **The deprecated SSE upstream forwarder no longer forwards
  caller-supplied `mcp-method`/`mcp-name` headers (#264).** The message
  POST sends neither header (both postdate the transport), and a
  caller-supplied `mcp-session-id` never reaches the wire — that header
  is sent only from the transport relay field. No network path could
  plant these headers; the gap was reachable only through direct
  library use of the forwarder.

### Security

- **The legacy `/sse` transport now caps concurrent sessions (#232).**
  A `GET /sse` past the fixed global cap (1024 concurrent sessions) is
  refused with HTTP `503` and a plain JSON body and mints nothing, so
  an Origin-less `GET` flood (the residual the `Origin` guard cannot
  gate) can no longer grow the session map without bound. The cap
  refuses new streams only and never drops an established stream;
  slots free when a client disconnects or an idle session is swept.
  Refusal logging is time-bounded to one line per window regardless of
  flood rate. There is no configuration surface: no realistic
  single-proxy legacy deployment runs more than 1024 concurrent SSE
  streams, and a knob that raises or disables the cap would silently
  disable a governance control.
- **The streamable-http inbound door now enforces MCP 2026-07-28
  header/body agreement (#226).** A `POST /mcp` whose standard request
  headers disagree with the JSON-RPC body is refused with HTTP 400 and
  JSON-RPC `-32020` before any policy evaluation, and every rejection
  is written to the audit trail as `policy_decision: rejected` with
  `block_reason: header_mismatch`, preserving the lying header values
  verbatim. Two request classes that Helio previously accepted are
  rejected after upgrading: (1) a request claiming
  `MCP-Protocol-Version: 2026-07-28` WITHOUT the required `Mcp-Method`
  header and `params._meta` protocol-version mirror — the bare-claim
  shape Helio itself accepted and forwarded until now; a client in this
  class should send a legacy `MCP-Protocol-Version` value or a fully
  conformant modern request, since Helio's governance reads the body
  either way; and (2) a request carrying an `Mcp-Method` or `Mcp-Name`
  header that DISAGREES with the body — rejected even with no version
  claim at all, so a client, test rig, or intermediary that already
  stamps those headers wrongly breaks regardless of version. Fully
  conformant modern clients and legacy clients (which send neither
  header) are unaffected, as are chained Helio deployments: the
  `_meta` mirror is examined only under a modern version claim, so the
  legacy relay leg's stamp-over-verbatim-body shape passes untouched.
  There is no configuration surface — the spec assigns the check as a
  MUST to whoever processes the body, and a knob that turns it off
  would silently disable a governance control.
- **The MCP transports now validate the `Origin` header (#213).** Any
  request to `/mcp` or `/sse` carrying an `Origin` not listed in the new
  `listen.allowed_origins` setting is refused with `403` and a JSON-RPC
  error before it reaches the transport. The default is an empty list,
  which refuses every `Origin`: MCP clients are non-browser processes
  and never send one, so no shipped client, adapter, or workflow is
  affected. The Streamable HTTP specification makes this validation a
  MUST, and it closes the DNS-rebinding path on both transports' message
  endpoints — a rebound page keeps the attacker's own hostname in its
  origin while that name resolves to the proxy, so the browser sees a
  same-origin request, but its POSTs carry an `Origin` regardless and
  its value still names the attacker. Stream establishment on `GET /sse`
  stays uncovered where the browser sends no `Origin` at all, which is
  the same-origin and no-cors cases; a cross-origin `EventSource` or
  cors-mode `fetch` does send one and is refused.
  This is defense-in-depth alongside the `Content-Type` essence check
  shipped in 0.11.1. Rejections are logged server-side, deduplicated and
  capped so a rotating attacker-chosen origin cannot flood the log.
  Allowlist entries must be exact serialized `http(s)` origins
  (validated at startup, with typos like a trailing slash rejected and
  the intended form suggested); the list is not CORS support — Helio
  emits no CORS response headers — and exists for deployments where a
  fronting proxy or embedding host injects an `Origin` the operator
  needs to name. Changing it requires a restart, like the rest of
  `listen`.

## [0.11.1] - 2026-08-03

### Security

- **The MCP transports now match the `Content-Type` essence rather than
  searching the header for a substring (GHSA-qm2p-4gh2-q6pm).** `/mcp` and
  `/sse` required `application/json` by testing whether the raw header
  contained that string, so a value such as
  `text/plain;x=application/json` satisfied the check. Media types in that
  family are CORS-safelisted, meaning a browser sends them cross-site with
  no preflight and no cooperation from the proxy, so a web page an operator
  visited could reach the MCP endpoint and invoke any tool their policy
  permitted. Policy evaluation was never bypassed: deny rules, budgets, and
  approvals applied to these calls exactly as to any other, and the
  responses were not readable cross-origin. Both transports now compare the
  media type essence (the part before `;`, case insensitively, per RFC
  9110), which also makes an uppercase `APPLICATION/JSON` acceptable as the
  RFC requires. Clients sending a correct `Content-Type` are unaffected;
  any client relying on a non-JSON media type now receives the 415 it
  should always have received. All releases through 0.11.0 are affected;
  upgrading is recommended.

## [0.11.0] - 2026-07-27

### Added

- **CSV export for the budget spend ledger (#155).** One budget's spend
  history is now exportable everywhere the audit trail is:
  `GET /api/budgets/:name/events/export?format=csv|json` downloads the
  ledger as an attachment (`helio-budget-<name>-events.csv`), the
  dashboard's Budgets view gains per-pot CSV/JSON export buttons, and
  `helio export --budgets <name>` produces the same artifact offline from
  the database file — with the proxy stopped or the dashboard disabled.
  Exports are capped at 10,000 rows and run newest-first (the listing's
  own order: with no time filters, a capped export keeps the most recent
  spend reachable), span config resets like the listing, and carry the
  listing's wire columns verbatim with the audit exporter's CSV escaping
  and formula-injection defense. Direct embedders of the dashboard app:
  the `budgets` dependency gains a required `listEventsForExport` method.

### Changed

- **BREAKING: budget contributors are now `{ match: { tool, input? }, field }`
  (#177).** The 0.10.0 flat shape `{ tool, field }` fails validation with a
  migration message. Everything under `match:` decides participation —
  `tool` (unchanged glob) plus optional `input` conditions with the same
  operators as rule `match.input`, so one tool's spend can be split into
  category pots ("$50/week on content distribution"). A call that matches
  the glob but not the conditions does not feed the budget; see the
  configuration guide for the trust caveat and hardening patterns.
  Migration: a contributor whose `tool` key sat beside `field` now nests that
  `tool` key inside a `match` block, with `field` left where it is.
  Contributor edits, including input conditions, still preserve accrued spend
  on hot reload.
- **Unknown top-level keys in `helio.yaml` are now hard errors (#167).** The
  top level of the config silently dropped unknown keys: a misplaced or
  misspelled section — `rules:` at the top level, `policy:`, `budget:` — was
  discarded without a word, so the proxy started healthy while enforcing none
  of it. A typo'd `budgets:` key silently disabled spend enforcement; that
  fail-open is what this closes. Now `helio validate` fails with an error
  naming the key, `helio start` refuses to boot, and a hot reload that
  introduces such a key is rejected while the proxy keeps its current
  configuration. If your proxy refuses to start after upgrading, read the
  error: fix the named key's spelling or nesting (`rules:` belongs under
  `policies:`), or delete it. Top-level keys beginning with `x-` remain
  available as holders for YAML anchors. `helio validate` now also reports
  the budgets count alongside the policy rule count, and config failures on
  every CLI surface (start, validate, export, hot reload) name the offending
  paths on schema errors.
- **Unknown keys inside `helio.yaml` sections are now hard errors
  (#182).** #167 made the top level strict; the nine section schemas it
  left lenient (`upstream`, `listen`, `dashboard`, the approval channel
  entries, `approval`, `audit`, `sdk`) still dropped unknown keys
  silently and applied defaults in their place: `upstream.request_timout`
  silently kept the 30-second default, a typo'd `approval.channel:`
  silently dropped every approval channel, a webhook channel with a
  misspelled `secret:` silently shipped unsigned, and
  `dashboard.api_secrett` with `allow_open_mode: true` silently ran the
  dashboard open. Now every section rejects unknown keys with an error
  naming the key and its path (`upstream: Unrecognized key: "request_timout"`)
  on every CLI surface — validate, start, export, and
  hot reload (which keeps the running configuration). If your config
  refuses to load after upgrading, read the error and fix or delete the
  named key. Keys beginning with `x-` remain available as YAML anchor
  holders at the top level only; an `x-` key inside a section is now
  rejected like any other unknown key (inside these nine sections it was
  silently dropped before). The policies and budgets subtrees were
  already strict and are unchanged.
- The `Watching <config> for policy changes` startup line now prints
  once the config watcher is actually armed (chokidar's `ready`), not
  merely after watching was requested — a script that waits for the
  line can trust a subsequent config edit to be observed. Same text,
  same position, still within milliseconds on startup.

### Removed

- **MCP self-repair feedback no longer emits `ruleIndex` (#144).** v0.10.0
  renamed the field to `rule_index` (#109) and kept `ruleIndex` as a
  deprecated alias carrying the same value for that one release. The window
  is closed: `error.data` on blocked calls now carries `rule_index` only.
  Agent self-repair handlers still reading `ruleIndex` must switch to
  `rule_index`. No other wire surface changes — audit records and
  `/evaluate` keep `matched_rule_index`, approval tickets keep `rule_index`,
  neither ever carried the alias.

### Fixed

- **Sideband expiry no longer discards the committed limits chain
  (#149).** When a sideband `/audit` committed its counters and budget
  ledger rows but failed post-commit (a 500 the adapter may retry), an
  evaluation that then expired unretried was finalized under a fresh
  random audit id with no limits chain: the `budget_events.audit_record_id`
  written at commit pointed at a record that never landed, and the
  committed rate/spend/budget evidence was missing from the trail even
  though the money state was correct. The `evaluation_expired` record now
  reuses the pre-allocated audit id (ledger rows always resolve), carries
  the committed `evidence_chain.budgets` blocks, and marks
  `evidence_chain.sideband.committed: true` to distinguish a lost
  finalization from a call that was never reported.
- **Dashboard-routed rule approvals now require the dashboard server
  (#152).** A rule with `action: require_approval` routed to the dashboard
  channel (explicitly, via a viable escalation delegate, or by the
  no-`approval`-block default) validated and started with
  `dashboard.enabled: false`, even though the dashboard approvals API is
  the only surface that can resolve such tickets — every one could only
  time out, or forward ungoverned under `default_on_timeout: allow`. The
  hot-reload guard already rejected these routes, so a config could boot
  into a state every reload refused. Startup validation now rejects the
  shape the same way it rejects dashboard-routed budget break-glass, and
  also covers `policies.flag_destructive: require_approval` and
  `policies.on_tool_drift: require_approval`, whose escalation tickets
  always use the dashboard channel. Previously-accepted configs in this
  shape fail validation until the dashboard is enabled or the approval is
  routed to a Slack channel; rules matching only on sideband
  `match.metadata` are exempt (their tickets are adapter-resolved).
- **Sideband dry-run now simulates rule rate and spend limits (#146).** Global
  dry-run on `POST /evaluate` skipped the matched rule's `rate_limit` /
  `spend_limit` entirely: `would_forward` came back `false` even with
  headroom, `limits_ok` reflected budgets only, and the response carried no
  `limits.rate` / `limits.spend` snapshot, so adapters could not distinguish
  a would-block from a would-pass. The sideband now peeks the same limiter
  path enforcement uses — consuming nothing and reserving nothing — and an
  unreadable spend amount simulates as a block with `reason: invalid_amount`.
  The MCP door's dry-run gains the matching alignment: a spend field that
  does not resolve to a number now reports `limits_ok: false` with the same
  operator warning enforcement logs (enforcement already denied that case as
  `invalid_amount`).

### Security

- **js-yaml `4.1.1` → `4.3.0`** (GHSA-52cp-r559-cp3m — YAML merge-key chains
  can force quadratic CPU consumption). js-yaml parses `helio.yaml`, which is
  operator-authored, so there is no remote input path; the parser of a
  governance proxy is upgraded regardless. The patch ships on the maintained
  v4 line, so no API changes.
- **axios `1.17.0` → `1.18.1`** (GHSA-gcfj-64vw-6mp9 — the Node HTTP adapter
  can use an inherited proxy after interceptor config cloning), transitive
  under `@slack/web-api` (Slack approvals); the workspace override pinning
  axios moved to the patched version.
- **brace-expansion `1.1.13`/`5.0.5` → `1.1.16`/`5.0.7`**
  (GHSA-3jxr-9vmj-r5cp — exponential-time expansion DoS), dev/build-tooling
  transitives; the workspace overrides now map the advisories' full
  vulnerable ranges to the patched versions.
- **postcss `8.5.12` → `8.5.18`** (GHSA-r28c-9q8g-f849 — path traversal in
  previous-source-map auto-loading can disclose arbitrary `.map` files),
  build-tooling transitive under vite; the workspace override pinning
  postcss moved to the patched version.
- **brace-expansion `5.0.7` → `5.0.8`** (GHSA-mh99-v99m-4gvg — memory
  exhaustion via unbounded expansion length). The 1.x line under eslint's
  `minimatch@3` has no patched release, only ever expands our own lint
  globs, and cannot take the 5.x API; it is a tracked audit ignore (#205).
- **react-router advisory GHSA-qwww-vcr4-c8h2 acknowledged** as unreachable:
  the CSRF bypass lives in the unstable RSC code paths, and the dashboard
  is a client-side SPA importing no `unstable_*`/RSC API. Tracked audit
  ignore until the react-router 8 upgrade (#204).

## [0.10.0] - 2026-07-14

### Added

- **Named budgets: cumulative cross-tool spend enforcement (#14).** A new
  top-level `budgets:` section defines depleting spend pots independent of
  policy rules: each budget aggregates spend across every tool its
  `contributors` match (e.g. Stripe and PayPal into one cap, each with its own
  amount field), scoped `global`, per `session`, or per adapter `sender_id`.
  Windows are sliding durations or `session` (a pot that never replenishes on
  a timer; idle pots are collected after `idle_ttl`, default 24h). The gate is
  all-or-nothing on both doors: every matching budget is peeked before the
  call proceeds, and one breach gates the call — denying it, or holding it
  for a break-glass approval, per that budget's `on_exceed`. A blocked call
  records nothing on any budget — nor on rule-level rate/spend counters,
  which now also commit only when the call actually forwards. Denials return structured feedback
  with `reason: budget_exceeded` and a per-budget breakdown; the sideband
  `/evaluate` gains the `budget_exceeded` decision (terminal, fail-closed for
  adapters that treat unknown decisions as deny — now a normative adapter
  requirement) and a `limits.budgets` block, with charges committed at
  `/audit` only when the call executed. Budgets hot-reload by name identity:
  contributor edits preserve accrued spend; `limit`/`currency`/`window`/`key`
  changes reset it. Breach modes are `on_exceed: deny` and
  `on_exceed: require_approval` (break-glass, below).
- **Break-glass approvals for budget overages (#14).** A budget with
  `on_exceed: require_approval` turns a breach into a human decision instead
  of a denial. One call raises one composite ticket listing every breached
  budget under a new `breached_budgets` field, rendered on the dashboard,
  webhook payloads, and Slack messages. Budget-only tickets route by the
  breached budget's own `approval` block (first breached budget wins when
  configs differ; dashboard channel and the global timeout when omitted) —
  never by the matched rule's. Channel, delegates, and escalation apply on
  the MCP door; sideband tickets are adapter-native and inherit only the
  selected timeout. On approval the overage records as
  `kind: approved_overage` on the ledger and in the audit record's
  `evidence_chain.budgets` — committed before the call forwards on the MCP
  door, and at `/audit` after the host executed it on the sideband; a denial,
  timeout, or disconnect records nothing (on the sideband, when the adapter
  honors it). Budget tickets always fail closed
  on timeout — `approval.default_on_timeout: allow` does not apply to money
  gates. A simultaneous `on_exceed: deny` breach wins outright and raises no
  ticket. Per door: the MCP proxy keeps a rule approval and a budget breach
  as two sequential decisions (the budget ticket attributed under
  `evidence_chain.budget_approval`), while the sideband merges both gates
  into the call's single native ticket in the standard `approval` block —
  a deliberate, documented interpretation of the execution order for the
  one-round-trip `/evaluate` contract, with no second approval block ever
  on the wire (verified compatible with `@gethelio/helio-openclaw` 0.1.0).
  Executed-despite-denied reports stay truthful: the spend commits as plain
  `spend` with the denied `approval_status` on the audit record. Budget
  approvals are scope-once by definition (`scope: "always"` is inert on
  budget-context tickets — issue #127), and any budget using
  `on_exceed: require_approval` now requires `dashboard.api_secret`, like
  approval rules.
- **Budget spend persists across restarts (#14).** Every budget charge is
  written to a ledger in the audit database — synchronously, in one
  transaction per call, at record time — and replayed at startup: duration
  windows resume mid-window exactly where they left off, and `session` pots
  still within their `idle_ttl` come back with their full accrued spend.
  Config identity extends across restarts: a
  `limit`/`currency`/`window`/`key` change while the proxy was down resets
  the pot instead of replaying, matching hot-reload semantics, and a removal
  the proxy observes (live, or at a startup without the budget) retires the
  spend so a later re-add starts fresh. Ledger writes fail closed per door:
  the MCP door blocks the call before forwarding, with
  `failure_class: budget_ledger_write_failed` in the error feedback and the
  same value as the audit record's `block_reason`, consuming no counters;
  the sideband door fails the `/audit` report and keeps the evaluation
  pending, so nothing is counted unless the adapter's idempotent retry
  lands the write. Ledger rows follow `audit.retention` on the audit
  store's existing sweep, and a budget window longer than the retention
  draws a startup warning. Rule-level rate/spend limit buckets remain
  in-memory and still reset on restart.
- **Budgets dashboard view and API (#14).** The dashboard gains a Budgets
  tab showing every configured pot with per-bucket depletion bars, reset
  countdowns for duration windows, and an expandable per-budget spend
  ledger where approved overages carry a distinct badge. Two new sideband
  endpoints back it: `GET /api/budgets` (every configured budget with live
  bucket states — configured pots appear at full headroom even before any
  spend) and `GET /api/budgets/:name/events` (the budget's ledger rows,
  newest first, paginated and clamped like the other list endpoints;
  history spans config resets and follows `audit.retention`). The SSE
  stream gains two events: `budget_update` fires per budget on every
  committed charge with post-record numbers and the commit `kind` (an
  approved overage is visible live; the sole exception is a charge
  committing under a stale config generation after a pot-resetting
  reload, which is ledgered without an event), and `budget_breached`
  fires once per genuinely breached budget when a peek denies a call or
  raises the break-glass ticket — dry-run simulations stay silent, and
  an invalid-amount failure emits no event of its own, though genuine
  breaches denied alongside one still do. There is no separate budget
  warning event; `budget_update.utilization` drives dashboard
  thresholds.
- **Budgets guide, runnable example, and demo (#14).** The docs gain a full
  budget guide: semantics, atomicity, and the per-door enforcement claim in
  the policy guide; the complete `budgets:` reference with hot-reload
  identity rules in the configuration reference; a consolidated budget
  section with the wire shapes in the adapter API doc; and the ledger
  narrative in the audit doc. A new `examples/budgets/` walks the whole
  flow against local demo tools — one session pot across `stripe_*` and
  `paypal_*`, live depletion in the dashboard, a break-glass approval, the
  approved overage in the ledger, and a restart that replays the spend.
  The Docker quickstart's echo server gains the same payment tools and its
  config a `demo-payments` budget, so the containerized demo covers the
  breach-and-approve flow too.

### Fixed

- **Approval channel references now validate against the runtime registry
  (#14 rider).** A channel that sets `name` is registered only under that
  name, but validation also accepted its bare `type` — so
  `approval.channel: slack` with a named Slack channel passed `helio
validate` and then never delivered a notification. Rule and budget channel
  (and delegate) references now resolve exactly the way the runtime does;
  previously-accepted configs with dangling type references are rejected at
  startup. Relatedly, a budget routing break-glass tickets to the dashboard
  channel (explicitly, via a delegate, or by fallback) now requires
  `dashboard.enabled: true` — with the dashboard off such a ticket had no
  resolution surface and could only time out.
- **Nameless `tools/call` requests are rejected and audited instead of
  forwarded unrecorded (#132).** A `tools/call` that carries no usable tool
  name (missing, non-string, or empty `params.name`) previously bypassed both
  policy evaluation and the audit trail — it was forwarded to the upstream
  untouched. Helio now rejects it at the proxy with a JSON-RPC invalid-params
  error (`-32602`) and writes a `policy_decision: rejected` audit record under
  the `<nameless>` sentinel, with `block_reason: missing_tool_name` and the raw
  `params` preserved in `tool_input`. The record is distinguishable from a
  rule-matched deny and renders as its own Rejected outcome in the dashboard.
  This restores the audit trail's completeness guarantee for every
  `tools/call`.
- **Sideband `/evaluate` returns configured rule feedback on gating decisions
  (#78).** A `require_approval` or `dry_run` decision now carries the matched
  rule's `feedback` block (`message`, optional `suggestion`) when the rule
  configures one, so adapter-built approval prompts and shadow-mode reports
  can show the operator's rationale instead of the internal rule-match
  reason. Blocking decisions are unchanged and still always include
  `feedback`; gating decisions without configured feedback omit it, and a
  plain `allow` rule's feedback is never surfaced (a global dry-run that
  shadows an allowed call stays feedback-free).
- **Each `spend_limit` rule now tracks its own bucket (#14 groundwork).**
  Spend bucket keys carry a `:rule:<index>` suffix (for example
  `session:abc:rule:2`), fixing a silent collision where two spend rules
  sharing a scope — such as two session-keyed rules — pooled their spend in
  one bucket with last-write-wins config and no currency guard. Hot-reload
  reconciliation matches suffixed buckets at their own rule index, so a
  config edit that shifts a spend rule's position evicts its bucket and the
  rule starts a fresh window rather than stranding accrued spend under a
  label no rule reads. Operator notes: bucket labels change in
  `GET /api/limits`, `limit_warning` events, and denial messages; accrued
  spend resets whenever a spend rule's position in the rules list changes;
  and the sideband's sender-key registry counts distinct live
  sender-scoped KEYS (capped at 50,000), so a sender that exercises several
  sender-keyed spend rules occupies one slot per exercised rule bucket
  rather than one slot total. Rate bucket keys are unchanged.

### Changed

- **MCP self-repair feedback renames `ruleIndex` to `rule_index` (#109).**
  The `error.data` field carrying the matched rule's index now uses
  `rule_index`, aligning the last camelCase holdout with the snake_case wire
  convention used everywhere else (`matched_rule_index` on audit records and
  `/evaluate`, `rule_index` on approval tickets). `ruleIndex` is still
  emitted as a deprecated alias for this release and will be removed in the
  next; migrate any agent self-repair handlers that read it.

## [0.9.0] - 2026-07-05

### Security

- **Operator-provided sideband tokens are no longer echoed to stderr (#128).**
  When `HELIO_SDK_TOKEN` or `HELIO_ADAPTER_TOKEN` is pre-set in the
  environment, `helio start` now acknowledges the source without printing the
  value, so long-lived secrets stay out of process logs. Generated per-boot
  tokens are still printed; stderr is their only handoff.

### Added

- **Adapter liveness on the dashboard: `GET /api/adapters` (#126).** The SDK
  sideband now records, per adapter origin, when it was first and last seen
  and the `adapter_version` it most recently reported on `POST /evaluate` —
  the per-origin liveness the field was designed for. The dashboard sideband
  serves it at `GET /api/adapters` (empty list when the SDK sideband is
  disabled). State is in-memory, bounded by the existing 32-origin budget,
  and version changes are logged to stderr escaped and capped per origin.

### Fixed

- **Bulk audit exports honor the documented 10,000-record cap (#131).** The
  dashboard export endpoint (`GET /api/audit/export`) and `helio export`
  previously returned at most 1,000 records regardless of the requested
  limit, because the bulk path shared the dashboard's page-query cap.
  Exports now use a dedicated read path capped at 10,000 records,
  oldest-first with a deterministic tiebreak for records sharing a
  timestamp; the paginated `/api/audit` keeps its 1,000-row page cap.
  `helio export --limit` accepts integers up to 10,000 and rejects
  malformed values with an error instead of exporting a truncated result.
- **CSV audit exports include every record field, matching JSON (#66).** CSV
  exports gain `record_kind`, `origin`, and `metadata` columns, appended
  after the existing columns so positions stay stable for consumers that
  parse by index. Dashboard API exports serialize `metadata` as a JSON
  string, like the other object-valued fields; `helio export -f csv` keeps
  its lightweight serializer and leaves object-valued fields empty.

## [0.8.0] - 2026-07-03

### Added

- **Audit records keep denial reasons and escalation history (#110).** Approval
  resolutions with context worth keeping now write an `evidence_chain.approval`
  block onto the call's audit record: `ticket_id`, `denial_reason` when the
  denier supplied one, and `escalated_at` / `escalated_to` when the approval
  escalated before resolution. Previously this context lived only on the
  in-memory ticket and was lost an hour after resolution. Applies to both the
  MCP path and sideband-governed calls; the dashboard's audit detail panel
  renders the new block. Plain approvals are unchanged (`evidence_chain` stays
  null).

### Changed

- **Sidecar deployment guide clarified and corrected (#105).** Reframed
  `docs/deployment-sidecar.md` around its purpose (a deployment pattern, not a
  tutorial), aligned the sample config with the canonical section order, and
  removed a dead `flag_destructive` setting that implied an approval flow the
  policy never triggered.
- **Dashboard login prompt is deployment-neutral (#94).** The lock screen no
  longer assumes the dashboard secret is a literal in `helio.yaml`. It now points
  to the `dashboard.api_secret` value in your Helio config and explains the
  `${HELIO_DASHBOARD_SECRET}` env-placeholder case used by the Docker quickstart
  and hand-authored configs.
- **Docker quickstart hardened (#93).** The `docker/README.md` walkthrough now
  covers cloning and `cd docker`, writing the dashboard secret into `.env`, and
  states up front that the stack is a self-contained demo, with a pointer to the
  sidecar guide for governing your own server. Added an "Exercise it" section
  with allow and deny tool-call examples and a "Reset the demo" note, and aligned
  `helio.docker.yaml` with the canonical config section order.

### Fixed

- **Sideband servers return JSON for unhandled errors (#115).** Dashboard
  sideband and SDK sideband routes used to fall through to a `text/plain` 500
  for unhandled server exceptions. Both servers now normalize unhandled
  `Error` exceptions to `500 {"error": "Internal server error"}` and log the
  underlying error to stderr; the error message itself is never sent to the
  client.
- **Docker demo approvals now fire (#104).** The demo config configured an
  approval channel but nothing ever reached it — `flag_destructive` was dead
  because the `block-destructive` rule matched first. `send_email` now requires
  approval, so calling it populates the dashboard Approvals page as the README
  promised; the "Exercise it" section walks through it.

### Security

- **Harden dashboard CORS origin validation (GHSA-2c3r-q7gv-hp2m).** The dashboard
  sideband's private-network origin allowlist matched request origins by
  hostname prefix, so a public DNS name beginning with a private-range label
  (for example `192.168.attacker.com`) was admitted. When the dashboard ran in
  open mode (`dashboard.allow_open_mode: true`, no `dashboard.api_secret`), a
  browser page on such an origin could read the sideband cross-origin. Origins
  are now validated as real private IPv4 literals, so hostnames no longer match.
  Secure mode (`dashboard.api_secret` set) was not affected: cross-origin reads
  still require a credential the attacker page cannot supply. Affects versions
  through 0.7.0.

## [0.7.0] - 2026-06-30

### Added

- **Audit-only default surfaced at startup and in the docs (#80, #81).** When
  Helio starts with zero policy rules and `default: allow`, it now prints a
  startup line noting that it is recording a full audit trail but not blocking
  anything, so the audit-only posture is not missed. The line is suppressed when
  at least one rule is loaded, when `default: deny`, or in dry-run. The README
  and getting-started guides now also state that `helio init` scaffolds the
  `policies` section commented out (audit-only) until you add rules.

### Changed

- **Quick-start onboarding hardened (#82, #83, #84, #85).** Reconciled the config
  sample order across the README, getting-started, the `init` scaffold, and the
  Configuration Reference into one request-lifecycle order; added a
  zero-dependency echo server and an agent-free Step 4 (MCP Inspector plus a
  copy-paste curl) so npm-only users can complete the quick start without a repo
  clone or an existing agent; and clarified the dashboard login and SDK-token
  notes.

## [0.6.0] - 2026-06-19

### Added

- **Optional `evidence` payload on `POST /audit` (#11).** Hook-based adapters can
  now populate evidence-grounding facts on their single adapter-scoped token by
  attaching an optional `evidence` array to `/audit`, instead of the SDK-scoped
  `POST /evidence`. Writes are **success-only** and **first-finalize-only**, bound
  to the pending evaluation's own `session_id` / `tool_name` (an adapter cannot
  target another session), and still gated by the `evidence.requires` policy
  allowlist. Every per-entry failure is **soft** — over-cap (`too_many` past 16,
  `too_large` over 64 KiB), a disallowed key, or a shutting-down store are
  reported per entry and never fail the audit, so the record for a call that
  already ran is preserved. Part of the experimental adapter contract (#11); see
  `docs/adapter-api.md`.

### Security

- **hono `4.12.14` → `4.12.26`** (GHSA-88fw-hqm2-52qc — CORS middleware reflects
  any `Origin` with credentials on the wildcard default). Helio's sideband rejects
  `Origin` headers and does not use the permissive default, so it was not
  exploitable in practice, but the dependency is upgraded regardless.
- **undici** dev-only advisory (GHSA-vmh5-mc38-953g) acknowledged as a test-only
  transitive (`dashboard > jsdom`), not present in the published artifacts; no
  patched version is compatible with `jsdom@29`'s internal layout, so it is scoped
  to the dev-only audit ignore list.

## [0.5.0] - 2026-06-16

### Added

- **Sideband governance API for hook-based adapters (#12).** A new
  bearer-protected sideband lets a non-MCP host (e.g. a chat adapter) run the
  same policy engine as the MCP path: `POST /evaluate` (peek-only decision),
  `POST /audit` (idempotent record-on-consume), `POST /install-scan`
  (observational install evaluation), and `POST /approval/:id/resolve`. Governed
  calls are recorded with new `record_kind` / `origin` / `metadata` audit
  columns, and a sideband evaluation whose `/audit` never arrives is recorded as
  `evaluation_expired` (a bypass/tamper signal). **The adapter contract is
  experimental** — it may change in a breaking way until a second adapter
  validates its neutrality (the OpenClaw adapter, #11, is the first). Pin
  adapters to a Helio minor version. See `docs/adapter-api.md`.
- **Context-aware policy primitives (#13).** Policies can now match on
  adapter-supplied context: `match.metadata.*` (plus a virtual `agent_id` key,
  inert on the MCP path), an install-time `deny_install` action under
  `policies.install`, and per-sender rate/spend scoping via
  `scope: { by: sender_id }`.
- **Dashboard renders adapter-origin tool calls (#16).** The Feed and Audit
  pages show an **Origin** column (MCP / adapter, e.g. OpenClaw) and a
  record-kind chip (Install Scan / Drift / Expired) shown alongside — and
  distinct from — the allow/deny decision. The Audit page adds
  `metadata.channel_id` / `metadata.sender_id` as columns and filters (with
  Origin and Record Kind controls and an "Install Denied" block-reason filter),
  and feed cards gain an Adapter Context detail section. Free-text filters
  (tool, origin, channel, sender) match by substring.

### Security

- **Patched `form-data` to >= 4.0.6 (GHSA-hmw2-7cc7-3qxx).** The vulnerable
  version (CRLF injection via unescaped multipart field names) reached the
  runtime transitively through `@slack/web-api`; forced to the patched release
  via a pnpm override.

## [0.4.0] - 2026-06-11

### Added

- **Tool definition drift detection (#25).** Every tool's full definition
  (annotations, input/output schema, description, title) is baselined on first
  sight and diffed on every `tools/list`. Drift is audited (`tool_drift` /
  `tool_drift_reverted` records) and calls to drifted tools are gated by the
  new `policies.on_tool_drift` option (`block` | `require_approval` | `log`).

### Changed

- **Conservative default:** `on_tool_drift` defaults to `block` — a tool whose
  definition changes mid-session is denied until the proxy restarts or the
  upstream reverts. Set `policies.on_tool_drift: log` for observe-mode, which
  still evaluates rules against both the baseline and current annotations and
  applies the stricter decision. Policy evaluation now uses baseline annotations
  rather than the most recent `tools/list` claim.
- Dashboard aggregates (`allowed_total`, `top_tools`) exclude drift-event
  records so they keep representing tool-call outcomes.

## [0.3.0] - 2026-06-10

### Deprecated

- **`UpstreamForwarder` is deprecated.** It is now a compatibility alias of
  `StreamableHttpForwarder` and behaves identically (including SSE response
  parsing and managed internal session support), so older imports keep
  working with the fixed behavior. Library consumers should construct
  `StreamableHttpForwarder` directly; the alias will be removed in a future
  release.

### Fixed

- **`streamable-http` upstream is now a real session-aware MCP client.**
  Previously the proxy forwarded upstream requests as stateless JSON-RPC POSTs,
  so spec-compliant session-enforcing servers (e.g. stock FastMCP, the official
  MCP SDK servers) rejected Helio's startup prime with HTTP 400 and the proxy
  looped fail-closed; upstream `text/event-stream` responses were also rejected
  outright. The proxy now forwards each downstream client's `initialize`
  handshake and session id transparently, establishes its own managed upstream
  session for Helio-internal traffic (the startup annotation prime), sends
  `MCP-Protocol-Version` on upstream requests, and parses both
  `application/json` and `text/event-stream` POST responses. No upstream server
  configuration changes are required.
- **Annotation-prime failures are now classified.** Startup prime retry logs
  distinguish upstream HTTP errors, JSON-RPC error payloads, non-JSON bodies,
  and missing `result.tools`, instead of always reporting "unexpected shape".
- **`streamable-http` handshake and parser behavior are hardened.** Helio now
  validates JSON-RPC envelopes for internal `initialize` and
  `notifications/initialized` handshakes (including HTTP 200 responses) and
  fails closed on JSON-RPC errors instead of caching a poisoned internal
  session. The managed internal session now uses the upstream-negotiated
  protocol version, and direct forwarder/library usage preserves an
  already-present `mcp-protocol-version` request header. SSE parsing now
  accepts field lines with and without a space after `:` (for example
  `data:<json>` and `data: <json>`).
- **Internal handshake SSE error scanning now streams with guardrails.**
  `notifications/initialized` SSE responses are scanned incrementally instead
  of buffering whole bodies, with an explicit read timeout and byte cap. This
  prevents pathological never-closing/oversized streams from stalling startup
  handshake error classification.

## [0.2.0] - 2026-06-09

### Added

- **Static upstream headers.** A new `upstream.headers` map attaches
  operator-defined static headers (e.g.
  `Authorization: Bearer ${UPSTREAM_TOKEN}`) to every upstream request, so Helio
  can front an authenticated MCP server without the caller supplying
  credentials. Values support `${VAR}` interpolation, keeping secrets out of
  `helio.yaml`. Applies to the HTTP transports (`streamable-http`, `sse`);
  `stdio` has no request headers. Header names are matched case-insensitively.

### Security

- Configured `upstream.headers` take precedence over any caller-supplied header
  on a name conflict, so a downstream caller cannot override an operator-provided
  credential such as `Authorization`. Reserved transport/protocol headers (`mcp-session-id`, `mcp-protocol-version`,
  `content-type`, `content-length`, `host`) are rejected by config validation.

## [0.1.1] - 2026-06-04

### Changed

- **Clearer upstream-unreachable errors.** When the upstream MCP server cannot
  be reached (connection refused, DNS failure, or timeout), Helio now returns a
  diagnostic message naming the likely cause and remediation instead of an
  opaque fetch error.

## [0.1.0] - 2026-05-19

Helio's first public release.

### Added

- **Governance proxy.** Sits transparently in front of an MCP server: intercepts
  the `tools/call` method for policy evaluation and passes every other JSON-RPC
  method through unchanged. Streamable HTTP, SSE, and stdio upstream transports.
  Forwarding failures and non-JSON-RPC upstream payloads are normalized to a
  proper JSON-RPC error envelope; only ingress-level errors (bad JSON, wrong
  `Content-Type`) surface as transport HTTP errors.
- **Policy engine.** First-match-wins rules over tool-name globs, MCP annotations
  (`destructiveHint`, `readOnlyHint`, `idempotentHint`, `openWorldHint`), input
  conditions (`$.field` with `eq` / `neq` / `gt` / `gte` / `lt` / `lte` /
  `contains` / `regex`), and an environment label. Actions: `allow`, `deny`,
  `require_approval`, `rate_limit`, `spend_limit`, `dry_run`, plus a global
  `flag_destructive` mode (`log` or `require_approval`). Config hot-reloads
  atomically (a failed reload keeps the previous policy); reload can be disabled
  with `--no-hot-reload`.
- **Approvals.** In-memory queue with a Promise-based hold and configurable
  timeout (default-deny on timeout), break-glass override (reason recorded in the
  audit trail and surfaced as a distinct decision), and delegate + escalation
  support. Channels: dashboard, webhook (POST the ticket to a URL), and Slack
  (interactive Approve / Deny buttons). Timed-out, client-disconnected, and
  shutdown-cancelled approvals are recorded as distinct outcomes.
- **Evidence grounding.** Per-session, TTL'd evidence cache. Rules can require
  evidence keys (`evidence.requires`) or prior tool calls (`requires`, with
  optional `requires_success`).
- **Rate & spend limits.** Sliding-window rate limiting, and spend limiting with
  the amount extracted from a configurable tool-input field — each keyed by tool,
  agent, or session. Current limit state is readable from the dashboard sideband
  (`GET /api/limits`), not the MCP port.
- **Audit trail.** Append-only SQLite store written by an async buffered writer
  (batched flushes; zero added latency on the request path), with retention-based
  cleanup and JSON/CSV export via `helio export` or the dashboard. Each record
  captures the tool call, policy decision, evidence, approval, upstream response
  (full body or a summary, per `audit.include_responses`), and a latency
  breakdown.
- **Self-repair feedback.** Blocked calls return a structured
  `{ blocked, reason, rule, suggestion, … }` payload (discriminated on `reason`:
  `policy_denied`, `evidence_missing` / `evidence_expired`, `dependency_missing`,
  `rate_limited` / `spend_limited`, `approval_denied` / `approval_timeout`,
  `client_disconnected`, `shutdown_cancelled`) so agents can recover instead of
  failing blind.
- **Dashboard.** React SPA bundled into the proxy and served from it: live action
  feed (Server-Sent Events), approvals queue with live countdowns, a
  searchable / filterable / paginated audit log, rate & spend limit gauges, and
  analytics charts.
- **Sideband API + Python SDK.** `helio-client` on PyPI — a thin client (under 500 lines)
  that reports evidence and context to the proxy over a localhost-only,
  bearer-protected sideband. The SDK never makes governance decisions.
- **CLI.** `helio init` (scaffold a commented `helio.yaml`), `helio start`,
  `helio validate`, and `helio export`.
- **Examples & container image.** Runnable `basic`, `slack-approvals`, and
  `spend-limits` examples, plus a published GHCR Docker image.

### Changed

- **Repository safety checks.** Added gitleaks-based secret scanning in both
  local and CI workflows: staged-file blocking in Husky pre-commit
  (`pnpm secrets:scan:staged`) and full repository blocking in CI
  (`pnpm secrets:scan`, job `Secret Scan`).
- **Contributor workflow docs.** Updated maintainer/contributor docs and PR
  checklist so required checks match the enforced CI gate.

### Security

- The sideband (SDK) API binds to `127.0.0.1` and requires a per-boot
  `HELIO_SDK_TOKEN` bearer token (32 random bytes, printed to stderr on
  `helio start`, or operator-supplied via the environment); it rejects any
  request carrying an `Origin` header and blocks `OPTIONS` preflights, defending
  against browser-driven access to the loopback port. `GET /healthz` stays open.
- The dashboard and approvals APIs bind to `127.0.0.1` by default. When
  `dashboard.api_secret` is set they require a session (a cookie plus an
  `x-helio-csrf` header on mutating routes) or the secret as a bearer token.
  `dashboard.api_secret` is mandatory whenever any rule uses `require_approval`
  (or the dashboard is enabled) unless `dashboard.allow_open_mode: true` is set
  explicitly — and open mode is permitted only on a loopback `dashboard.host`.
- All configuration and HTTP input is validated with Zod; all SQLite access uses
  prepared statements; audit database files are created with `0600` permissions.
- Caller headers are forwarded to the upstream server only via an explicit
  allowlist (`upstream.forward_headers`, restricted to `x-*` names); the
  `Authorization` header is always forwarded.
- No telemetry, no phone-home, no analytics; audit data stays on local disk.
- Secret scanning is now part of the default quality gate (pre-commit + CI),
  designed to prevent accidental credential commits before merge.

[Unreleased]: https://github.com/gethelio/helio/compare/v0.18.4...HEAD
[0.18.4]: https://github.com/gethelio/helio/compare/v0.18.3...v0.18.4
[0.18.3]: https://github.com/gethelio/helio/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/gethelio/helio/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/gethelio/helio/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/gethelio/helio/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/gethelio/helio/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/gethelio/helio/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/gethelio/helio/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/gethelio/helio/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/gethelio/helio/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/gethelio/helio/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/gethelio/helio/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/gethelio/helio/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/gethelio/helio/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/gethelio/helio/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/gethelio/helio/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/gethelio/helio/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/gethelio/helio/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/gethelio/helio/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/gethelio/helio/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/gethelio/helio/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/gethelio/helio/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/gethelio/helio/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/gethelio/helio/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/gethelio/helio/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/gethelio/helio/releases/tag/v0.1.0
