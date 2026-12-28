import { parseByteSize, parseDuration } from './config/schema.js'
import type { ResponseBudget } from './upstream/response-budget.js'
import { helioLogTag } from './util/log-label.js'
import { SseUpstreamForwarder, StreamableHttpForwarder } from './upstream/index.js'
import { StdioForwarder } from './transport/stdio-wrapper.js'
import type { SingularHelioConfig } from './config/index.js'
import type { McpForwarder } from './mcp/types.js'

export interface BuiltForwarder {
  readonly forwarder: McpForwarder
  readonly close?: () => Promise<void>
}

export interface CreateForwarderOptions {
  /**
   * Aborts the connect window (issue #299): the SSE endpoint wait and the
   * stdio spawn. `helio start` passes none; `helio scan` passes the signal
   * its SIGINT handler fires while the forwarder is still being built.
   */
  readonly signal?: AbortSignal
  /** Answer bytes in flight, shared by every upstream and door. Default: this forwarder's own. */
  readonly responseBudget?: ResponseBudget
}

/**
 * Construct the upstream forwarder for the configured transport. Static
 * `upstream.headers` are passed to the HTTP transports (`streamable-http`,
 * `sse`); `stdio` is a child process with no request headers. Only the
 * `upstream` section is read, so callers may pass any object carrying one —
 * a full singular config, or a named entry wrapped as `{ upstream: entry }`.
 */
export async function createForwarderFromConfig(
  config: Pick<SingularHelioConfig, 'upstream'>,
  upstreamName?: string,
  options: CreateForwarderOptions = {},
): Promise<BuiltForwarder> {
  const limits = {
    maxResponseBytes: parseByteSize(config.upstream.max_response),
    responseBudget: options.responseBudget,
  }
  switch (config.upstream.transport) {
    case 'streamable-http': {
      // connect() is a no-op (upstream sessions are established lazily), so
      // upstream.connect_timeout does not apply to this transport — the
      // initialize handshake is bounded by request_timeout instead.
      const http = new StreamableHttpForwarder({
        url: config.upstream.url as string,
        headers: config.upstream.headers,
        requestTimeoutMs: parseDuration(config.upstream.request_timeout),
        ...limits,
        protocolVersion: config.upstream.protocol_version,
        upstreamName,
      })
      if (config.upstream.protocol_version !== 'auto') {
        // A pin is never probed, so no era-detected line will ever appear;
        // this line is the operator's confirmation the pin took effect.
        // eslint-disable-next-line no-console -- operator-visible startup detail
        console.error(
          `${helioLogTag(upstreamName)} Upstream MCP protocol version pinned: ` +
            `${config.upstream.protocol_version} (upstream.protocol_version)`,
        )
      }
      await http.connect()
      return { forwarder: http, close: () => http.close() }
    }
    case 'sse': {
      const sse = new SseUpstreamForwarder({
        url: config.upstream.url as string,
        headers: config.upstream.headers,
        connectTimeoutMs: parseDuration(config.upstream.connect_timeout),
        requestTimeoutMs: parseDuration(config.upstream.request_timeout),
        ...limits,
      })
      await sse.connect(options.signal)
      return { forwarder: sse, close: () => sse.close() }
    }
    case 'stdio': {
      const stdio = new StdioForwarder({
        command: config.upstream.command as string,
        args: config.upstream.args,
        env: config.upstream.env,
        requestTimeoutMs: parseDuration(config.upstream.request_timeout),
        ...limits,
        upstreamName,
      })
      await stdio.start(options.signal)
      return { forwarder: stdio, close: () => stdio.close() }
    }
  }
}
