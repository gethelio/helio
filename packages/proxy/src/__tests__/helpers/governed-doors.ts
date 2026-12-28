import type { Hono } from 'hono'
import { createApp, createMultiApp } from '../../server.js'
import { AuditStore, AuditWriter } from '../../audit/index.js'
import type { ListedAuditRecord } from '../../audit/types.js'
import type { McpForwarder } from '../../mcp/types.js'
import { compilePolicies } from '../../policy/index.js'
import { GovernedForwarder } from '../../policy/governed-forwarder.js'
import { makeConfig, makeNamedConfig, startOnDynamicPort } from './test-utils.js'

/** A proxy with governed, audited doors in front of already started forwarders. */
export interface GovernedDoors {
  readonly port: number
  /** The audit rows so far, oldest first. */
  readonly rows: () => readonly ListedAuditRecord[]
  readonly close: () => Promise<void>
}

/**
 * Serve one forwarder at `/mcp` and `/sse`, or several by name at
 * `/mcp/<name>` and `/sse/<name>`. The caller closes the forwarders.
 */
export async function startGovernedDoors(
  upstream: McpForwarder | Record<string, McpForwarder>,
): Promise<GovernedDoors> {
  const store = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const auditWriter = new AuditWriter({ store, flushIntervalMs: 0 })
  const { policy } = compilePolicies(makeConfig().policies)
  const govern = (forwarder: McpForwarder, upstreamName?: string): GovernedForwarder =>
    new GovernedForwarder(forwarder, policy, { auditWriter, upstreamName })

  let app: Hono
  if (isForwarder(upstream)) {
    app = createApp(makeConfig(), govern(upstream))
  } else {
    const doors = Object.entries(upstream).map(([name, forwarder]) => [
      name,
      govern(forwarder, name),
    ])
    app = createMultiApp(
      makeNamedConfig(Object.keys(upstream)),
      Object.fromEntries(doors) as Record<string, McpForwarder>,
    )
  }
  const proxy = await startOnDynamicPort(app)
  return {
    port: proxy.port,
    rows: () => {
      auditWriter.flush()
      return store.list({}, { order: 'asc' }).records
    },
    close: async () => {
      await proxy.close()
      auditWriter.close() // also closes the store
    },
  }
}

function isForwarder(
  upstream: McpForwarder | Record<string, McpForwarder>,
): upstream is McpForwarder {
  return typeof upstream.forward === 'function'
}
