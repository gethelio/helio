# Policy Recipes

Copy these snippets into `helio.yaml` as starting points for common governance policies. Helio uses the first rule that matches, so keep specific rules before broad ones. Run `helio validate` after each edit.

Each recipe shows only the sections it needs. If your file already has a `policies:` section, merge the rules into it instead of adding a second one.

## Auto-Allow Read-Only Tools

Use this when your MCP servers set `readOnlyHint: true` on tools that only fetch or summarize data. Pair it with `default: deny` so unknown tools fail closed until they are reviewed.

```yaml
policies:
  default: deny
  rules:
    - name: allow-read-only-tools
      match:
        annotations:
          readOnlyHint: true
      action: allow
```

> MCP defaults `readOnlyHint` to `false`, so upstream tools must explicitly opt in before this rule matches. The hint is the server's own claim: use this recipe with servers you trust, and run [`helio scan`](./policies.md#scanning-an-upstream-helio-scan) to see what each tool declares.

## Route Destructive Tools to Approval

Use this when destructive actions should wait for a human. Tickets appear in the dashboard; to use Slack or a webhook instead, configure the channel first (see [Approval Workflows](./approvals.md#channels)). Any approval rule needs `dashboard.api_secret`, or Helio refuses to start.

```yaml
policies:
  default: allow
  rules:
    - name: allow-read-only-tools
      match:
        annotations:
          readOnlyHint: true
      action: allow

    - name: approve-destructive-tools
      match:
        annotations:
          destructiveHint: true
      action: require_approval
      approval:
        channel: dashboard
        timeout: '10m'

dashboard:
  enabled: true
  api_secret: '${HELIO_DASHBOARD_SECRET}'
```

> MCP defaults `destructiveHint` to `true`, so a tool that does not set it is held for approval. Set `destructiveHint: false` on safe upstream tools to avoid that. The first rule lets read-only tools through even when they leave `destructiveHint` unset.

## Set a Session Spend Cap

Use this to cap what one session can spend in total. The pot does not refill on a timer, and it survives a restart of Helio. Only calls that are forwarded upstream count against it.

```yaml
budgets:
  - name: session-payments
    limit: 500
    currency: USD
    window: session
    key: session
    on_exceed: deny
    contributors:
      - match:
          tool: 'create_payment'
        field: '$.amount'
```

Add a contributor for each tool that spends, and they all draw down the same pot. A call with a missing or non-numeric amount is denied. See [Cross-Tool Spend Budgets](./policies.md#cross-tool-spend-budgets).

> The client must send an `x-helio-session-id` header with each request. By default, a call without a [session identity](./configuration.md#session) is denied.

## Require Evidence Before a Refund

Use this when a refund should only proceed after the agent has looked up the relevant order in the same session. The evidence arrives through the SDK sideband, which is off by default.

```yaml
policies:
  default: allow
  rules:
    - name: require-order-lookup-before-refund
      match:
        tool: 'process_refund'
      action: allow
      evidence:
        requires:
          - order_lookup

sdk:
  enabled: true
```

The Python SDK can mark the evidence after the lookup succeeds:

```python
from helio import HelioContext

with HelioContext(session_id=session_id) as ctx:
    order = orders.lookup(order_id)
    ctx.mark_evidence("orders.lookup", "order_lookup", order)
```

- The second argument is the evidence key. It must match an entry in `evidence.requires`, or the sideband rejects it.
- `session_id` must be the value your MCP client sends as `x-helio-session-id`. Without it, the SDK generates an id of its own and the refund stays blocked.
- Set `HELIO_SDK_TOKEN` in the agent's environment to the token that Helio prints at startup.

If the agent calls `process_refund` without fresh `order_lookup` evidence, Helio blocks the call with self-repair feedback telling the agent what evidence to gather before retrying. Evidence expires after 300 seconds by default.

> Evidence guards against a skipped step, not against an agent that intends to skip it. See [Evidence Requirements](./policies.md#evidence-requirements).

## See Also

- [Policy Guide](./policies.md): every match condition and action, with more patterns
- [Configuration Reference](./configuration.md): the full `helio.yaml` schema
- [Policy simulation](./policy-simulate.md): replay past traffic against a new policy before you use it
