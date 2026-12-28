import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'
import { createApp } from '../server.js'
import { SseUpstreamForwarder } from '../upstream/sse-forwarder.js'
import {
  startOnDynamicPort,
  makeConfig,
  closeServer,
  sendMcpRequest,
} from './helpers/test-utils.js'
import type { ManagedServer } from './helpers/test-utils.js'
import { startGovernedDoors } from './helpers/governed-doors.js'
import type { GovernedDoors } from './helpers/governed-doors.js'

// ---------------------------------------------------------------------------
// Mock SSE upstream — speaks the SSE wire protocol with real MCP responses
// ---------------------------------------------------------------------------

interface MockSseUpstream {
  server: ServerType
  port: number
}

/**
 * Create a mock MCP server that speaks SSE transport.
 * Returns actual MCP-style responses for tools/list, tools/call, etc. A call
 * with an `after` argument is answered that many milliseconds later.
 * Bound to 127.0.0.1 so the kernel cannot hand it a port another process
 * holds (issue #271); the port is known once the server is listening.
 */
function createMockSseUpstream(): Promise<MockSseUpstream> {
  const app = new Hono()
  const writers: WritableStreamDefaultWriter<Uint8Array>[] = []
  const encoder = new TextEncoder()

  // Tool definitions matching the real MCP test server
  const tools = [
    { name: 'get_weather', description: 'Get the current weather for a city' },
    { name: 'send_email', description: 'Send an email to a recipient' },
    { name: 'create_payment', description: 'Create a payment' },
    { name: 'delete_record', description: 'Delete a record by ID' },
  ]

  app.get('/', () => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const writer = writable.getWriter()
    writers.push(writer)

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
    const body: { id?: string | number; method?: string; params?: Record<string, unknown> } =
      await c.req.json()

    if (body.id !== undefined) {
      let result: unknown
      let after = 0

      switch (body.method) {
        case 'tools/list':
          result = { tools }
          break
        case 'tools/call': {
          const name = body.params?.['name'] as string | undefined
          const args = body.params?.['arguments'] as Record<string, unknown> | undefined
          after = Number(args?.['after'] ?? 0)
          if (name === 'get_weather') {
            result = {
              content: [{ type: 'text', text: `Sunny, 22°C in ${String(args?.['city'])}` }],
            }
          } else {
            result = { content: [{ type: 'text', text: `Called ${String(name)}` }] }
          }
          break
        }
        default:
          result = {}
      }

      const response = JSON.stringify({ jsonrpc: '2.0', id: body.id, result })
      const messageEvent = `event: message\ndata: ${response}\n\n`
      setTimeout(() => {
        for (const writer of writers) {
          void writer.write(encoder.encode(messageEvent)).catch(() => {})
        }
      }, after)
    }

    return c.body(null, 202)
  })

  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({ server, port: info.port })
    })
    server.once('error', reject)
  })
}

// ---------------------------------------------------------------------------
// SSE client helpers
// ---------------------------------------------------------------------------

interface SseClientSession {
  sessionId: string
  postUrl: string
  reader: ReadableStreamDefaultReader<Uint8Array>
  abort: () => void
}

/**
 * Establish an SSE session with the proxy:
 * 1. GET /sse to get the event stream
 * 2. Parse the endpoint event to extract sessionId
 */
async function establishSseSession(
  proxyPort: number,
  controller?: AbortController,
): Promise<SseClientSession> {
  const ac = controller ?? new AbortController()
  const response = await fetch(`http://127.0.0.1:${String(proxyPort)}/sse`, {
    signal: ac.signal,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('text/event-stream')

  if (!response.body) throw new Error('SSE response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()

  // Read until we get the endpoint event
  let buffer = ''
  let sessionId = ''

  while (!sessionId) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- ReadableStreamDefaultReader.read() types
    const { done, value } = await reader.read()
    if (done) throw new Error('SSE stream ended before endpoint event')
    buffer += decoder.decode(value as Uint8Array, { stream: true })

    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      if (part.includes('event: endpoint')) {
        const dataMatch = part.match(/data: \?sessionId=([a-f0-9-]+)/)
        if (dataMatch?.[1]) {
          sessionId = dataMatch[1]
        }
      }
    }
  }

  const postUrl = `http://127.0.0.1:${String(proxyPort)}/sse?sessionId=${sessionId}`
  return {
    sessionId,
    postUrl,
    reader,
    abort: () => {
      ac.abort()
    },
  }
}

/** Read the next SSE message event from a reader. */
async function readNextSseMessage(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder()
  let buffer = ''

  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error('SSE stream ended before message event')
    buffer += decoder.decode(chunk.value, { stream: true })

    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      if (part.includes('event: message')) {
        const dataMatch = part.match(/data: (.+)/)
        if (dataMatch?.[1]) {
          return JSON.parse(dataMatch[1]) as Record<string, unknown>
        }
      }
    }
  }
}

/** POST a JSON-RPC request to the proxy's SSE endpoint. */
function postSseRequest(
  postUrl: string,
  method: string,
  params?: unknown,
  id: number | string = 1,
): Promise<Response> {
  const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method }
  if (params !== undefined) payload['params'] = params

  return fetch(postUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SSE integration', () => {
  let mockUpstream: MockSseUpstream
  let forwarder: SseUpstreamForwarder
  let proxy: ManagedServer
  let proxyPort: number
  const activeSessions: SseClientSession[] = []

  beforeAll(async () => {
    mockUpstream = await createMockSseUpstream()

    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mockUpstream.port)}/`,
    })
    await forwarder.connect()

    const config = makeConfig({
      upstream: {
        url: `http://127.0.0.1:${String(mockUpstream.port)}/`,
        transport: 'sse',
      },
    })

    const app = createApp(config, forwarder)
    proxy = await startOnDynamicPort(app)
    proxyPort = proxy.port
  })

  afterAll(async () => {
    // Abort all SSE connections so the proxy server can close cleanly
    for (const session of activeSessions) {
      session.abort()
    }
    await proxy.close()
    await forwarder.close()
    await closeServer(mockUpstream.server)
  })

  it('GET /sse returns SSE stream with endpoint event', async () => {
    const session = await establishSseSession(proxyPort)
    activeSessions.push(session)
    expect(session.sessionId).toMatch(/^[a-f0-9-]+$/)
  })

  it('tools/list via SSE returns tools', async () => {
    const session = await establishSseSession(proxyPort)
    activeSessions.push(session)

    const postRes = await postSseRequest(session.postUrl, 'tools/list')
    expect(postRes.status).toBe(202)

    const message = await readNextSseMessage(session.reader)
    const result = message['result'] as { tools: { name: string }[] }
    const names = result.tools.map((t) => t.name).sort()
    expect(names).toEqual(['create_payment', 'delete_record', 'get_weather', 'send_email'])
  })

  it('tools/call get_weather via SSE returns response', async () => {
    const session = await establishSseSession(proxyPort)
    activeSessions.push(session)

    await postSseRequest(session.postUrl, 'tools/call', {
      name: 'get_weather',
      arguments: { city: 'Berlin' },
    })

    const message = await readNextSseMessage(session.reader)
    const result = message['result'] as { content: { text: string }[] }
    expect(result.content[0]?.text).toBe('Sunny, 22°C in Berlin')
  })

  it('multiple sequential requests on same session', async () => {
    const session = await establishSseSession(proxyPort)
    activeSessions.push(session)

    // Send 3 sequential requests
    for (let i = 1; i <= 3; i++) {
      await postSseRequest(session.postUrl, 'tools/list', undefined, i)
      const message = await readNextSseMessage(session.reader)
      expect(message['id']).toBe(i)
      expect(message['result']).toBeDefined()
    }
  })

  it('unknown session returns 404', async () => {
    const res = await fetch(`http://127.0.0.1:${String(proxyPort)}/sse?sessionId=nonexistent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })

    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Clients that use the same id
// ---------------------------------------------------------------------------

describe('SSE integration with clients that use the same id', () => {
  let mockUpstream: MockSseUpstream
  let forwarder: SseUpstreamForwarder
  let doors: GovernedDoors

  beforeEach(async () => {
    mockUpstream = await createMockSseUpstream()
    forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mockUpstream.port)}/`,
      requestTimeoutMs: 2_000,
    })
    await forwarder.connect()
    doors = await startGovernedDoors(forwarder)
  })

  afterEach(async () => {
    await doors.close()
    await forwarder.close()
    await closeServer(mockUpstream.server)
  })

  const weatherIn = (city: string, after: number) => ({
    name: 'get_weather',
    arguments: { city, after },
  })
  const answerFor = (city: string) => ({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: `Sunny, 22°C in ${city}` }] },
  })

  /** Every row holds the answer to its own call. */
  function expectOwnRows(cityOf: Record<string, string>): void {
    const rows = doors.rows()
    expect(rows).toHaveLength(Object.keys(cityOf).length)
    for (const row of rows) {
      const city = cityOf[row.session_id ?? '']
      expect(row.tool_input).toMatchObject({ city })
      expect(JSON.stringify(row.upstream_response)).toContain(`in ${String(city)}"`)
      expect(row.upstream_error).toBeNull()
    }
  }

  it.each([
    { first: 'a', afterA: 20, afterB: 200 },
    { first: 'b', afterA: 200, afterB: 20 },
  ])('answers and records each call on /mcp as its own, $first first', async (order) => {
    const url = `http://127.0.0.1:${String(doors.port)}/mcp`
    const [a, b] = await Promise.all([
      sendMcpRequest(url, 'tools/call', weatherIn('Oslo', order.afterA), 1, {
        helioSessionId: 'session-a',
      }),
      sendMcpRequest(url, 'tools/call', weatherIn('Rome', order.afterB), 1, {
        helioSessionId: 'session-b',
      }),
    ])
    expect(a.body).toEqual(answerFor('Oslo'))
    expect(b.body).toEqual(answerFor('Rome'))
    expectOwnRows({ 'session-a': 'Oslo', 'session-b': 'Rome' })
  })

  it('answers and records each call on /sse as its own', async () => {
    const a = await establishSseSession(doors.port)
    const b = await establishSseSession(doors.port)
    try {
      const posts = [
        postSseRequest(a.postUrl, 'tools/call', weatherIn('Oslo', 200)),
        postSseRequest(b.postUrl, 'tools/call', weatherIn('Rome', 20)),
      ]
      expect(await readNextSseMessage(a.reader)).toEqual(answerFor('Oslo'))
      expect(await readNextSseMessage(b.reader)).toEqual(answerFor('Rome'))
      await Promise.all(posts)
      expectOwnRows({ [a.sessionId]: 'Oslo', [b.sessionId]: 'Rome' })
    } finally {
      a.abort()
      b.abort()
    }
  })
})

// ---------------------------------------------------------------------------
// A stream older than the connect timeout (issue #555)
// ---------------------------------------------------------------------------

describe('SSE integration after the connect timeout', () => {
  it('answers and records a call made after connect_timeout has passed', async () => {
    const mockUpstream = await createMockSseUpstream()
    const forwarder = new SseUpstreamForwarder({
      url: `http://127.0.0.1:${String(mockUpstream.port)}/`,
      connectTimeoutMs: 200,
      requestTimeoutMs: 2_000,
    })
    await forwarder.connect()
    const doors = await startGovernedDoors(forwarder)
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const { body } = await sendMcpRequest(
        `http://127.0.0.1:${String(doors.port)}/mcp`,
        'tools/call',
        { name: 'get_weather', arguments: { city: 'Oslo' } },
      )
      expect(body).toMatchObject({
        result: { content: [{ type: 'text', text: 'Sunny, 22°C in Oslo' }] },
      })
      const rows = doors.rows()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        tool_name: 'get_weather',
        policy_decision: 'allow',
        upstream_error: null,
      })
      expect(JSON.stringify(rows[0]?.upstream_response)).toContain('in Oslo')
    } finally {
      await doors.close()
      await forwarder.close()
      await closeServer(mockUpstream.server)
    }
  })
})
