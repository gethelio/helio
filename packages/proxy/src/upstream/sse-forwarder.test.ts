import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SseUpstreamForwarder } from './sse-forwarder.js'
import { ResponseBudget } from './response-budget.js'
import type { ResponseLease } from './response-budget.js'
import type { McpRequest } from '../mcp/types.js'

// ---------------------------------------------------------------------------
// Mock SSE upstream server
// ---------------------------------------------------------------------------

interface MockSseServer {
  server: ServerType
  port: number
  /** Captured POST bodies for assertions. */
  receivedBodies: unknown[]
  /** Captured POST request headers (lowercased names) for assertions. */
  receivedHeaders: Record<string, string>[]
  /** Captured GET (connect) request headers (lowercased names) for assertions. */
  receivedGetHeaders: Record<string, string>[]
}

/**
 * Create a mock MCP server that speaks SSE transport.
 * GET / returns SSE stream with endpoint event.
 * POST /messages accepts JSON-RPC and pushes response on the SSE stream.
 * Bound to 127.0.0.1 so the kernel cannot hand it a port another process
 * holds (issue #271); the port is known once the server is listening.
 */
function createMockSseServer(postStatus: number = 202): Promise<MockSseServer> {
  const receivedBodies: unknown[] = []
  const receivedHeaders: Record<string, string>[] = []
  const receivedGetHeaders: Record<string, string>[] = []
  const app = new Hono()

  // Store SSE writers by session (for simplicity, just use a single writer)
  const writers: WritableStreamDefaultWriter<Uint8Array>[] = []
  const encoder = new TextEncoder()

  app.get('/', (c) => {
    receivedGetHeaders.push(Object.fromEntries(c.req.raw.headers))
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const writer = writable.getWriter()
    writers.push(writer)

    // Send endpoint event with relative URL
    const endpointEvent = `event: endpoint\ndata: /messages\n\n`
    void writer.write(encoder.encode(endpointEvent))

    return new Response(readable, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      },
    })
  })

  app.post('/messages', async (c) => {
    const body: { id?: string | number | null; method?: string } = await c.req.json()
    receivedBodies.push(body)
    receivedHeaders.push(Object.fromEntries(c.req.raw.headers))

    if (body.id !== undefined && postStatus === 202) {
      const response = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { method: body.method },
      })
      const messageEvent = `event: message\ndata: ${response}\n\n`
      // Write to all active SSE streams (ignore errors from closed streams)
      for (const writer of writers) {
        void writer.write(encoder.encode(messageEvent)).catch(() => {})
      }
    }

    return c.body(null, postStatus as 202 | 500)
  })

  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({ server, port: info.port, receivedBodies, receivedHeaders, receivedGetHeaders })
    })
    server.once('error', reject)
  })
}

function closeServer(server: ServerType): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function makeRequest(id: number, method: string): McpRequest {
  return { jsonrpc: '2.0', id, method }
}

function fetchFailed(code: string): TypeError {
  const wrapper = new TypeError('fetch failed')
  ;(wrapper as { cause?: unknown }).cause = Object.assign(new Error('connect failed'), { code })
  return wrapper
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SseUpstreamForwarder', () => {
  let mock: MockSseServer | null = null
  let forwarder: SseUpstreamForwarder | null = null

  afterEach(async () => {
    if (forwarder) {
      await forwarder.close()
      forwarder = null
    }
    if (mock) {
      await closeServer(mock.server)
      mock = null
    }
  })

  it('connects and learns POST URL from endpoint event', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })

    await forwarder.connect()

    // If connect() resolves, the endpoint was received
    const result = await forwarder.forward(makeRequest(1, 'tools/list'))
    expect(result.response.status).toBe(200)
  })

  it('forwards a request and receives response via SSE', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const result = await forwarder.forward(makeRequest(1, 'tools/list'))

    expect(result.response.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { method: 'tools/list' },
    })
  })

  it('measures durationMs', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const result = await forwarder.forward(makeRequest(1, 'ping'))

    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(result.durationMs).toBeLessThan(5000)
  })

  it('strips session fields and headers from the POST body', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const request: McpRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      transportSessionId: 'session-123',
      session: { id: 'run-a', source: 'header' },
      headers: { authorization: 'Bearer token' },
    }
    await forwarder.forward(request)

    const sent = mock.receivedBodies[0] as Record<string, unknown>
    expect(sent).not.toHaveProperty('session')
    expect(sent).not.toHaveProperty('transportSessionId')
    expect(sent).not.toHaveProperty('headers')
    expect(sent).toHaveProperty('method', 'tools/list')
  })

  it('sends only transportSessionId upstream as Mcp-Session-Id, never the resolved session', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      session: { id: 'run-a', source: 'header' },
    })
    expect(mock.receivedHeaders[0]?.['mcp-session-id']).toBeUndefined()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      transportSessionId: 'wire-77',
    })
    expect(mock.receivedHeaders[1]?.['mcp-session-id']).toBe('wire-77')
  })

  it('strips caller-supplied mcp-method and mcp-name from the request POST', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    // Mixed-case Mcp-Name proves the strip runs after the merge lower-cases names.
    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'mcp-method': 'lie', 'Mcp-Name': 'lie-name' },
    })

    expect(mock.receivedHeaders[0]?.['mcp-method']).toBeUndefined()
    expect(mock.receivedHeaders[0]?.['mcp-name']).toBeUndefined()
    expect(mock.receivedBodies[0]).toMatchObject({ method: 'tools/list' })
  })

  it('strips caller-supplied mcp-method and mcp-name from the notification POST', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      method: 'notifications/ping',
      headers: { 'mcp-method': 'lie', 'Mcp-Name': 'lie-name' },
    })

    expect(mock.receivedHeaders[0]?.['mcp-method']).toBeUndefined()
    expect(mock.receivedHeaders[0]?.['mcp-name']).toBeUndefined()
  })

  it('never sends a caller-supplied mcp-session-id header', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'mcp-session-id': 'caller-forged' },
    })

    expect(mock.receivedHeaders[0]?.['mcp-session-id']).toBeUndefined()
  })

  it('sends transportSessionId even when a caller mcp-session-id header is present', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      transportSessionId: 'wire-real',
      headers: { 'mcp-session-id': 'caller-forged' },
    })

    expect(mock.receivedHeaders[0]?.['mcp-session-id']).toBe('wire-real')
  })

  it('re-stamps application/json over a caller-supplied content-type on the request POST', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'content-type': 'text/evil' },
    })

    expect(mock.receivedHeaders[0]?.['content-type']).toBe('application/json')
  })

  it('re-stamps application/json over a caller-supplied content-type on the notification POST', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      method: 'notifications/ping',
      headers: { 'content-type': 'text/evil' },
    })

    expect(mock.receivedHeaders[0]?.['content-type']).toBe('application/json')
  })

  it('re-stamps application/json over a constructor static-header content-type', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { 'content-type': 'text/plain' },
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })

    expect(mock.receivedHeaders[0]?.['content-type']).toBe('application/json')
  })

  it('re-stamps application/json whatever the caller content-type key casing', async () => {
    // Mirrors the mixed-case pin above: the re-stamp runs after the merge
    // lower-cases names, so a cased key cannot dodge it.
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'Content-Type': 'text/evil' },
    })

    expect(mock.receivedHeaders[0]?.['content-type']).toBe('application/json')
  })

  it('drops a caller-supplied content-length so the wire carries the computed truthful length', async () => {
    mock = await createMockSseServer()
    // The 1500ms pin is load-bearing: pre-fix, undici honors the caller's
    // content-length promise and the POST never transmits, so the run must
    // die as this forwarder's own named timeout rejection — not Vitest's
    // generic 5s test timeout. Real time on purpose: AbortSignal.timeout
    // ignores fake timers.
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      requestTimeoutMs: 1500,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'content-length': '5' },
    })

    // The stub keeps parsed JSON only; stringify of the parsed body is
    // byte-identical to the wire body for this envelope, so the truthful
    // computed length is recoverable from it.
    expect(mock.receivedHeaders[0]?.['content-length']).toBe(
      String(Buffer.byteLength(JSON.stringify(mock.receivedBodies[0]))),
    )
  })

  it('re-stamps text/event-stream on the connect GET over a static accept without dropping other statics', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { accept: 'application/json', authorization: 'Bearer s' },
    })

    await forwarder.connect()

    expect(mock.receivedGetHeaders[0]?.['accept']).toBe('text/event-stream')
    expect(mock.receivedGetHeaders[0]?.['authorization']).toBe('Bearer s')
  })

  it('re-stamps exactly text/event-stream on the connect GET whatever the static key casing', async () => {
    // An Accept-cased static must not survive alongside the seed either:
    // Node fetch combines case-distinct keys into one comma-joined wire
    // value, so only a case-collapsing merge plus re-stamp owns the header.
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { Accept: 'application/json' },
    })

    await forwarder.connect()

    expect(mock.receivedGetHeaders[0]?.['accept']).toBe('text/event-stream')
  })

  it('drops a caller-supplied accept from the request POST, leaving the runtime default', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { accept: 'application/xml' },
    })

    // Helio asserts no accept on this leg; what the wire then carries is
    // undici's own default, not a Helio advertisement.
    expect(mock.receivedHeaders[0]?.['accept']).toBe('*/*')
  })

  it('drops a constructor static accept from the request POST, asserting none at the fetch layer', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { accept: 'application/xml' },
    })
    await forwarder.connect()

    // The wire alone cannot distinguish the delete from an explicit */*
    // stamp — both ship */* — so the headers Helio passes to fetch must
    // additionally carry no accept key at all.
    const originalFetch = globalThis.fetch
    let postInit: RequestInit | undefined
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      if (method === 'POST') {
        postInit = init
      }
      return originalFetch(input, init)
    }

    try {
      await forwarder.forward({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(mock.receivedHeaders[0]?.['accept']).toBe('*/*')
    expect(postInit).toBeDefined()
    expect(postInit?.headers).not.toHaveProperty('accept')
  })

  it('drops a constructor static accept from the notification POST', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { accept: 'application/xml' },
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      method: 'notifications/ping',
    })

    expect(mock.receivedHeaders[0]?.['accept']).toBe('*/*')
  })

  it('passes legitimate caller and static headers through untouched', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
      headers: { 'x-static': 'from-config' },
    })
    await forwarder.connect()

    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { authorization: 'Bearer tok', 'x-trace': 'abc' },
    })

    expect(mock.receivedHeaders[0]?.['authorization']).toBe('Bearer tok')
    expect(mock.receivedHeaders[0]?.['x-trace']).toBe('abc')
    expect(mock.receivedHeaders[0]?.['x-static']).toBe('from-config')
    expect(mock.receivedHeaders[0]?.['content-type']).toBe('application/json')
  })

  it('passes a caller-supplied mcp-protocol-version through', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    // Pins that the strip covers only mcp-method/mcp-name/mcp-session-id
    // (content-type is a re-stamp and content-length a drop, not strips):
    // mcp-protocol-version is a passthrough of a caller value, NOT Helio
    // stamping — stripping it here would make this deprecated leg stricter
    // than the streamable legacy leg, which documentedly preserves a
    // caller-preset value. Any surviving value pins the behavior; the
    // specific string is incidental.
    await forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      headers: { 'mcp-protocol-version': '2026-07-28' },
    })

    expect(mock.receivedHeaders[0]?.['mcp-protocol-version']).toBe('2026-07-28')
  })

  it('rejects forward when not connected', async () => {
    forwarder = new SseUpstreamForwarder({ url: 'http://127.0.0.1:1/' })

    await expect(forwarder.forward(makeRequest(1, 'ping'))).rejects.toThrow('not connected')
  })

  it('close can be called cleanly after connect', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()
    await forwarder.close()
    forwarder = null

    // After close, forward should reject
    const closed = new SseUpstreamForwarder({ url: 'http://127.0.0.1:1/' })
    await expect(closed.forward(makeRequest(1, 'ping'))).rejects.toThrow('not connected')
  })

  it('handles relative endpoint URLs', async () => {
    mock = await createMockSseServer()
    // The mock server sends `data: /messages` (relative URL)
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    // If we can forward, the relative URL was resolved correctly
    const result = await forwarder.forward(makeRequest(1, 'ping'))
    expect(result.response.status).toBe(200)
  })

  it('handles concurrent requests', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const results = await Promise.all([
      forwarder.forward(makeRequest(1, 'tools/list')),
      forwarder.forward(makeRequest(2, 'tools/call')),
      forwarder.forward(makeRequest(3, 'initialize')),
    ])

    expect(results).toHaveLength(3)
    for (const [i, result] of results.entries()) {
      expect(result.response.body).toHaveProperty('id', i + 1)
    }
  })

  it('treats id: null as a request id (not a notification)', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const request: McpRequest = { jsonrpc: '2.0', id: null, method: 'tools/list' }
    const result = await forwarder.forward(request)

    expect(result.response.body).toEqual({
      jsonrpc: '2.0',
      id: null,
      result: { method: 'tools/list' },
    })
    expect(mock.receivedBodies).toHaveLength(1)
    expect(mock.receivedBodies[0]).toMatchObject({ id: null, method: 'tools/list' })
  })

  it('rejects a request when upstream POST fails and cleans pending state', async () => {
    mock = await createMockSseServer(500)
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    await expect(forwarder.forward(makeRequest(1, 'tools/list'))).rejects.toThrow(
      'upstream request POST failed: HTTP 500',
    )
  })

  it('translates request POST fetch failures into actionable unreachable guidance', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const originalFetch = globalThis.fetch
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      if (method === 'POST') {
        return Promise.reject(fetchFailed('ECONNREFUSED'))
      }
      return originalFetch(input, init)
    }

    try {
      await expect(forwarder.forward(makeRequest(1, 'tools/list'))).rejects.toThrow(
        /is unreachable \(ECONNREFUSED\) — is it running\?/,
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('translates notification POST fetch failures into actionable unreachable guidance', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const originalFetch = globalThis.fetch
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      if (method === 'POST') {
        return Promise.reject(fetchFailed('ECONNREFUSED'))
      }
      return originalFetch(input, init)
    }

    try {
      const notification: McpRequest = { jsonrpc: '2.0', method: 'notifications/ping' }
      await expect(forwarder.forward(notification)).rejects.toThrow(
        /is unreachable \(ECONNREFUSED\) — is it running\?/,
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('rejects immediately when downstream signal is already aborted', async () => {
    mock = await createMockSseServer()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mock.port)}/`,
    })
    await forwarder.connect()

    const controller = new AbortController()
    controller.abort()
    const request: McpRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      signal: controller.signal,
    }

    await expect(forwarder.forward(request)).rejects.toThrow('request aborted by downstream client')
  })

  it('surfaces connect timeout with explicit message', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = () => {
      const timeoutError = new Error('connect timeout')
      timeoutError.name = 'TimeoutError'
      return Promise.reject(timeoutError)
    }

    try {
      forwarder = new SseUpstreamForwarder({
        url: 'http://127.0.0.1:65535/',
        connectTimeoutMs: 1234,
      })
      await expect(forwarder.connect()).rejects.toThrow('timed out after 1234ms')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

// ---------------------------------------------------------------------------
// connect(signal) (issue #299): a caller-owned abort during the connect window
// ---------------------------------------------------------------------------

describe('SseUpstreamForwarder.connect(signal)', () => {
  it('rejects promptly when the signal aborts while the endpoint event has not arrived', async () => {
    // A stand-in that accepts the GET as an event stream and never writes the endpoint event.
    const accepted: boolean[] = []
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      accepted.push(true)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(port)}/sse`,
      connectTimeoutMs: 10_000,
    })
    const controller = new AbortController()
    try {
      const connect = forwarder.connect(controller.signal)
      let settled = false
      void connect.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (accepted.length > 0) {
            clearInterval(poll)
            resolve()
          }
        }, 5)
      })
      expect(settled).toBe(false)
      const started = performance.now()
      controller.abort()
      await expect(connect).rejects.toThrow()
      expect(performance.now() - started).toBeLessThan(1_000)
    } finally {
      await forwarder.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
  }, 5_000)
})

describe('SseUpstreamForwarder.connect before the endpoint event', () => {
  async function openStream(
    onAccept: (res: ServerResponse) => void,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      onAccept(res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    return {
      url: `http://127.0.0.1:${String(port)}/sse`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => {
            resolve()
          })
        }),
    }
  }

  it('rejects when the stream ends before the endpoint event', async () => {
    const stand = await openStream((res) => {
      res.end()
    })
    const forwarder = new SseUpstreamForwarder({ url: stand.url, connectTimeoutMs: 10_000 })
    try {
      await expect(forwarder.connect()).rejects.toThrow(/endpoint/)
    } finally {
      await forwarder.close()
      await stand.close()
    }
  }, 5_000)

  it('rejects with the timeout message when the endpoint event never comes', async () => {
    const stand = await openStream(() => {
      // Headers flushed; nothing else ever written.
    })
    const forwarder = new SseUpstreamForwarder({ url: stand.url, connectTimeoutMs: 200 })
    try {
      await expect(forwarder.connect()).rejects.toThrow(
        /timed out after 200ms while waiting for endpoint/,
      )
    } finally {
      await forwarder.close()
      await stand.close()
    }
  }, 5_000)
})

// ---------------------------------------------------------------------------
// The response limit
// ---------------------------------------------------------------------------

describe('SseUpstreamForwarder response limit', () => {
  const LIMIT = 100_000
  let server: ReturnType<typeof createServer>
  let stream: ServerResponse
  let postsClosed: number
  let forwarder: SseUpstreamForwarder
  let budget: ResponseBudget
  let logged: string[]

  beforeEach(() => {
    logged = []
    postsClosed = 0
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await forwarder.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  /** An upstream that writes `answer(id)` to the stream; POST bodies never end. */
  async function start(
    answer: (id: number) => string,
    options: { requestTimeoutMs?: number; largeShareBytes?: number } = {},
  ): Promise<void> {
    server = createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('event: endpoint\ndata: /messages\n\n')
        stream = res
        return
      }
      let raw = ''
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
      req.on('end', () => {
        const { id } = JSON.parse(raw) as { id?: number }
        res.on('close', () => postsClosed++)
        res.writeHead(202)
        res.write('unread')
        if (id !== undefined) stream.write(answer(id))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    budget = new ResponseBudget({ largeShareBytes: options.largeShareBytes ?? 2 * LIMIT })
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`,
      requestTimeoutMs: options.requestTimeoutMs ?? 4_000,
      maxResponseBytes: LIMIT,
      responseBudget: budget,
    })
    await forwarder.connect()
  }

  const event = (data: string): string => `event: message\ndata: ${data}\n\n`
  const answerOf = (id: number, bytes: number): string => {
    const open = `{"jsonrpc":"2.0","id":${String(id)},"result":"`
    return `${open}${'a'.repeat(bytes - open.length - 2)}"}`
  }
  const call = (id: number, lease?: ResponseLease): Promise<unknown> =>
    forwarder.forward({
      jsonrpc: '2.0',
      id,
      method: 'x',
      ...(lease && { responseLease: lease }),
    })

  it('passes exactly the limit, fails one byte more, and the stream goes on', async () => {
    await start((id) => event(answerOf(id, id === 2 ? LIMIT + 1 : LIMIT)))
    await call(1)
    await expect(call(2)).rejects.toMatchObject({
      failureClass: 'upstream_response_too_large',
      limitBytes: LIMIT,
    })
    await call(3)
    expect(budget.inFlight).toBe(0)
  })

  it('survives an over-long event whose id is not valid JSON', async () => {
    await start(
      (id) =>
        id === 1
          ? event(`{"jsonrpc":"2.0","id":007,"result":"${'a'.repeat(LIMIT)}"}`)
          : event(answerOf(id, 100)),
      { requestTimeoutMs: 400 },
    )
    await expect(call(1)).rejects.toThrow('timed out')
    await call(2)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(`over the ${String(LIMIT)}-byte limit`)
  })

  it('waits for room, then reads what arrived meanwhile, in order', async () => {
    await start((id) => event(answerOf(id, id === 1 ? 90_000 : 100)), { largeShareBytes: LIMIT })
    const other = budget.lease()
    await other.hold(LIMIT, LIMIT)
    const answered: number[] = []
    const calls = [call(1).then(() => answered.push(1))]
    await vi.waitFor(() => {
      expect(budget.waiting).toBe(1)
    })
    calls.push(...[2, 3].map((id) => call(id).then(() => answered.push(id))))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(answered).toEqual([])
    other.release()
    await Promise.all(calls)
    expect(answered).toEqual([1, 2, 3])
  })

  it('hands the held bytes to the call that brought a lease', async () => {
    await start((id) => event(answerOf(id, 90_000)))
    const lease = budget.lease()
    await call(1, lease)
    expect(budget.inFlight).toBe(90_000)
    lease.release()
    expect(budget.inFlight).toBe(0)
  })

  it('does not leave the body of a message POST unread', async () => {
    await start((id) => event(answerOf(id, 100)))
    await call(1)
    await forwarder.forward({ jsonrpc: '2.0', method: 'notifications/x' })
    await vi.waitFor(() => {
      expect(postsClosed).toBe(2)
    })
  })
})
