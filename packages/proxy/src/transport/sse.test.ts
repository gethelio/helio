import { describe, it, expect, vi, afterEach } from 'vitest'
import { Hono } from 'hono'
import { createSseRoute } from './sse.js'
import type { McpForwarder, McpRequest, McpResponse, JsonRpcResponse } from '../mcp/types.js'
import type { SseRouteOptions } from './sse.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockForwarder(response: McpResponse): McpForwarder & { calls: McpRequest[] } {
  const calls: McpRequest[] = []
  return {
    calls,
    forward(req: McpRequest) {
      calls.push(req)
      return Promise.resolve({ response, durationMs: 0 })
    },
  }
}

function createThrowingForwarder(): McpForwarder {
  return {
    forward() {
      return Promise.reject(new Error('upstream exploded'))
    },
  }
}

function mountRoute(forwarder: McpForwarder, options: SseRouteOptions = {}): Hono {
  const app = new Hono()
  app.route('/sse', createSseRoute(forwarder, options))
  return app
}

/** Parse SSE events from a Response body. */
async function readSseEvents(
  response: Response,
  maxEvents = 10,
): Promise<Array<{ event: string; data: string }>> {
  const events: Array<{ event: string; data: string }> = []
  const reader = response.body?.getReader()
  if (!reader) return events

  const decoder = new TextDecoder()
  let buffer = ''

  while (events.length < maxEvents) {
    const chunk = await (reader as ReadableStreamDefaultReader<Uint8Array>).read()
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })

    // Parse complete SSE events (delimited by double newline)
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      if (part.trim().length === 0) continue
      let event = ''
      let data = ''
      for (const line of part.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7)
        else if (line.startsWith('data: ')) data = line.slice(6)
      }
      if (event || data) events.push({ event, data })
    }
  }

  reader.releaseLock()
  return events
}

async function readSseEventsWithTimeout(
  response: Response,
  maxEvents: number,
  timeoutMs: number,
): Promise<Array<{ event: string; data: string }>> {
  return Promise.race([
    readSseEvents(response, maxEvents),
    new Promise<Array<{ event: string; data: string }>>((resolve) => {
      setTimeout(() => {
        resolve([])
      }, timeoutMs)
    }),
  ])
}

/** Extract sessionId from an SSE endpoint event's data field. */
function extractSessionId(endpointData: string): string {
  const match = endpointData.match(/sessionId=([a-f0-9-]+)/)
  return match?.[1] ?? ''
}

function postSse(
  app: Hono,
  sessionId: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(`/sse?sessionId=${sessionId}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SSE transport', () => {
  const okResponse: McpResponse = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
  }

  it('GET /sse returns SSE stream with endpoint event', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const res = await app.request('/sse')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('cache-control')).toBe('no-cache')

    const events = await readSseEvents(res, 1)
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toBe('endpoint')
    expect(events[0]?.data).toMatch(/\?sessionId=[a-f0-9-]+/)
  })

  it('POST with valid sessionId forwards request and returns 202', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    // Establish SSE connection to get sessionId
    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const postRes = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })

    expect(postRes.status).toBe(202)
    expect(forwarder.calls).toHaveLength(1)
    expect(forwarder.calls[0]?.method).toBe('tools/list')
    // The minted stream id is the implicit transport fallback — and it is
    // NOT the verbatim wire session id, so nothing is relayed upstream.
    expect(forwarder.calls[0]?.session).toEqual({ id: sessionId, source: 'transport' })
    expect(forwarder.calls[0]?.transportSessionId).toBeUndefined()
    expect(forwarder.calls[0]?.signal).toBeDefined()
    expect(forwarder.calls[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('lets an explicit x-helio-session-id override the minted stream identity', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const postRes = await postSse(
      app,
      sessionId,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { 'x-helio-session-id': 'explicit-run' },
    )

    expect(postRes.status).toBe(202)
    expect(forwarder.calls[0]?.session).toEqual({ id: 'explicit-run', source: 'header' })
  })

  it('lets a wire Mcp-Session-Id override the stream identity via legacy_header', async () => {
    // Named behavior change (issue #218): the SSE POST leg used to ignore
    // this header entirely; chain uniformity now applies it before the
    // implicit transport fallback, and it becomes the upstream relay value.
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const postRes = await postSse(
      app,
      sessionId,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { 'Mcp-Session-Id': 'client-upstream-session' },
    )

    expect(postRes.status).toBe(202)
    expect(forwarder.calls[0]?.session).toEqual({
      id: 'client-upstream-session',
      source: 'legacy_header',
    })
    expect(forwarder.calls[0]?.transportSessionId).toBe('client-upstream-session')
  })

  it('POST notification returns 202 with empty body and no SSE response envelope', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const postRes = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })

    expect(postRes.status).toBe(202)
    expect(await postRes.text()).toBe('')
    expect(forwarder.calls).toHaveLength(1)
    expect(forwarder.calls[0]?.method).toBe('notifications/initialized')
    expect(forwarder.calls[0]?.id).toBeUndefined()
    expect(forwarder.calls[0]?.signal).toBeUndefined()

    const messageEvents = await readSseEventsWithTimeout(sseRes, 1, 50)
    expect(messageEvents).toHaveLength(0)
  })

  it('POST notification returns 202 when forwarder throws and emits no SSE response envelope', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createThrowingForwarder()
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const postRes = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'req-1' },
    })

    expect(postRes.status).toBe(202)
    expect(await postRes.text()).toBe('')

    await Promise.resolve()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[helio] Upstream notification forward failed'),
    )

    const messageEvents = await readSseEventsWithTimeout(sseRes, 1, 50)
    expect(messageEvents).toHaveLength(0)
    errorSpy.mockRestore()
  })

  it('shortens a long method in the failed-notification log line', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = mountRoute(createThrowingForwarder())
    const events = await readSseEvents(await app.request('/sse'), 1)

    await postSse(app, extractSessionId(events[0]?.data ?? ''), {
      jsonrpc: '2.0',
      method: 'm'.repeat(5_000),
    })

    await vi.waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith(
        `[helio] Upstream notification forward failed (${'m'.repeat(256)}… (truncated)): upstream exploded`,
      )
    })
    errorSpy.mockRestore()
  })

  it('POST with unknown sessionId returns 404', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const res = await postSse(app, 'nonexistent-session', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })

    expect(res.status).toBe(404)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.message).toContain('unknown session')
    expect(Object.hasOwn(json, 'id')).toBe(false)
    expect(forwarder.calls).toHaveLength(0)
  })

  it('POST without sessionId returns 400', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const res = await app.request('/sse', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'Content-Type': 'application/json' },
    })

    expect(res.status).toBe(400)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.message).toContain('sessionId')
    expect(Object.hasOwn(json, 'id')).toBe(false)
  })

  it('returns 415 when Content-Type is not application/json', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await app.request(`/sse?sessionId=${sessionId}`, {
      method: 'POST',
      body: 'not json',
      headers: { 'Content-Type': 'text/plain' },
    })

    expect(res.status).toBe(415)
    const json = (await res.json()) as JsonRpcResponse
    expect(Object.hasOwn(json, 'id')).toBe(false)
  })

  // See the matching case in streamable-http.test.ts: a CORS-safelisted
  // Content-Type reaches the endpoint from a browser without a preflight, so
  // the JSON requirement has to compare the essence rather than search for a
  // substring the caller can hide in a parameter.
  it.each([
    'text/plain;x=application/json',
    'text/plain; charset=application/json',
    'multipart/form-data; boundary=application/json',
    'application/x-www-form-urlencoded;v=application/json',
    'text/plain;charset=utf-8',
  ])('returns 415 for CORS-safelisted Content-Type %s', async (contentType) => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await app.request(`/sse?sessionId=${sessionId}`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'Content-Type': contentType },
    })

    expect(res.status).toBe(415)
    expect(forwarder.calls).toHaveLength(0)
  })

  it('accepts Content-Type with a charset parameter', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await app.request(`/sse?sessionId=${sessionId}`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })

    expect(res.status).toBe(202)
    expect(forwarder.calls).toHaveLength(1)
  })

  it('returns -32700 for malformed JSON', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await app.request(`/sse?sessionId=${sessionId}`, {
      method: 'POST',
      body: '{bad json!!!',
      headers: { 'Content-Type': 'application/json' },
    })

    expect(res.status).toBe(400)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.code).toBe(-32700)
    expect(Object.hasOwn(json, 'id')).toBe(false)
  })

  it('returns -32600 for invalid JSON-RPC', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await postSse(app, sessionId, { method: 'tools/list' })

    expect(res.status).toBe(400)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.code).toBe(-32600)
    expect(Object.hasOwn(json, 'id')).toBe(false)
  })

  it('echoes the request id on an invalid envelope', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await postSse(app, sessionId, { jsonrpc: '2.0', id: 5 })

    expect(res.status).toBe(400)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.code).toBe(-32600)
    expect(json.id).toBe(5)
  })

  // Guards the `=== null` arm of the envelope rejection: a truthiness rewrite
  // typechecks identically but would route these falsy-but-usable ids into the
  // id-omitting branch instead of echoing them.
  it.each([0, ''])('echoes the falsy request id %j on an invalid envelope', async (id) => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await postSse(app, sessionId, { jsonrpc: '2.0', id })

    expect(res.status).toBe(400)
    const json = (await res.json()) as JsonRpcResponse
    expect(json.error?.code).toBe(-32600)
    expect(Object.hasOwn(json, 'id')).toBe(true)
    expect(json.id).toBe(id)
  })

  it('emits normalized JSON-RPC error event when forwarder throws', async () => {
    const forwarder = createThrowingForwarder()
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })

    expect(res.status).toBe(202)
    const messageEvents = await readSseEvents(sseRes, 1)
    expect(messageEvents).toHaveLength(1)
    expect(messageEvents[0]?.event).toBe('message')
    const payload = JSON.parse(messageEvents[0]?.data ?? '{}') as JsonRpcResponse
    expect(payload.error?.code).toBe(-32603)
    const data = payload.error?.data as Record<string, unknown>
    expect(data['failure_class']).toBe('upstream_forward_error')
  })

  it('emits normalized JSON-RPC error for non-JSON-RPC upstream body', async () => {
    const forwarder = createMockForwarder({
      status: 500,
      headers: { 'content-type': 'text/plain' },
      body: 'upstream failed',
    })
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    const res = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })

    expect(res.status).toBe(202)
    const messageEvents = await readSseEvents(sseRes, 1)
    const payload = JSON.parse(messageEvents[0]?.data ?? '{}') as JsonRpcResponse
    expect(payload.error?.code).toBe(-32603)
    const data = payload.error?.data as Record<string, unknown>
    expect(data['failure_class']).toBe('upstream_invalid_jsonrpc')
    expect(data['upstream_http_status']).toBe(500)
    expect(data['upstream_content_type']).toBe('text/plain')
  })

  it('forwards Authorization but not caller X-* headers by default', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    await postSse(
      app,
      sessionId,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { Authorization: 'Bearer token', 'X-Request-Id': 'req-123' },
    )

    expect(forwarder.calls[0]?.headers?.['authorization']).toBe('Bearer token')
    expect(forwarder.calls[0]?.headers?.['x-request-id']).toBeUndefined()
  })

  it('forwards allowlisted caller X-* headers', async () => {
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, {
      forwardHeadersAllowlist: ['x-request-id'],
    })

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    await postSse(
      app,
      sessionId,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { Authorization: 'Bearer token', 'X-Request-Id': 'req-123', 'X-Trace-Id': 'trace-456' },
    )

    expect(forwarder.calls[0]?.headers?.['authorization']).toBe('Bearer token')
    expect(forwarder.calls[0]?.headers?.['x-request-id']).toBe('req-123')
    expect(forwarder.calls[0]?.headers?.['x-trace-id']).toBeUndefined()
  })
})

describe('SSE transport — stale session sweeper', () => {
  const okResponse: McpResponse = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('evicts sessions idle past the stale threshold', async () => {
    vi.useFakeTimers()
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')
    expect(sessionId).not.toBe('')

    const live = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })
    expect(live.status).toBe(202)

    // Advance well past the 90s stale threshold. Sweep fires every 60s.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    const stale = await postSse(app, sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })
    expect(stale.status).toBe(404)
    const json = (await stale.json()) as JsonRpcResponse
    expect(json.error?.message).toContain('unknown session')
    expect(Object.hasOwn(json, 'id')).toBe(false)
  })

  it('keeps sessions alive while activity refreshes lastActivity', async () => {
    vi.useFakeTimers()
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder)

    const sseRes = await app.request('/sse')
    const events = await readSseEvents(sseRes, 1)
    const sessionId = extractSessionId(events[0]?.data ?? '')

    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      const res = await postSse(app, sessionId, {
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/list',
      })
      expect(res.status).toBe(202)
    }
  })

  describe('origin validation (issue #213)', () => {
    it('rejects a hostile Origin on GET without opening a stream or minting a session', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const forwarder = createMockForwarder(okResponse)
      const app = mountRoute(forwarder)

      const res = await app.request('/sse', {
        headers: { origin: 'https://evil.example' },
      })

      expect(res.status).toBe(403)
      expect(res.headers.get('content-type')).not.toContain('text/event-stream')
      expect(await res.text()).not.toContain('sessionId')
      errorSpy.mockRestore()
    })

    it('rejects a hostile Origin on POST to a live session and never calls the forwarder', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const forwarder = createMockForwarder(okResponse)
      const app = mountRoute(forwarder)

      const sseRes = await app.request('/sse')
      const events = await readSseEvents(sseRes, 1)
      const sessionId = extractSessionId(events[0]?.data ?? '')
      expect(sessionId).not.toBe('')

      const res = await postSse(
        app,
        sessionId,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { origin: 'https://evil.example' },
      )

      expect(res.status).toBe(403)
      expect(forwarder.calls).toHaveLength(0)
      errorSpy.mockRestore()
    })

    it('establishes a stream when the Origin is allowlisted', async () => {
      const forwarder = createMockForwarder(okResponse)
      const app = mountRoute(forwarder, { allowedOrigins: ['http://localhost:5173'] })

      const res = await app.request('/sse', {
        headers: { origin: 'http://localhost:5173' },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const events = await readSseEvents(res, 1)
      expect(events[0]?.event).toBe('endpoint')
    })
  })
})

describe('SSE transport — concurrent session cap (issue #232)', () => {
  const okResponse: McpResponse = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  async function openStream(app: Hono): Promise<{ res: Response; sessionId: string }> {
    const res = await app.request('/sse')
    const events = await readSseEvents(res, 1)
    return { res, sessionId: extractSessionId(events[0]?.data ?? '') }
  }

  function capLogLines(spy: { mock: { calls: unknown[][] } }): string[] {
    return spy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('at session cap'))
  }

  it('a HEAD request does not hold a session slot (issue #542)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = mountRoute(createMockForwarder(okResponse), { maxConcurrentSessions: 1 })

    const head = await app.request('/sse', { method: 'HEAD' })
    expect(head.status).toBe(200)

    // The slot comes back when the canceled stream rejects the pending
    // endpoint write, a few microtasks after the HEAD response.
    await vi.waitFor(async () => {
      const stream = await app.request('/sse')
      expect(stream.status).toBe(200)
      await stream.body?.cancel()
    })
    errorSpy.mockRestore()
  })

  it('admits streams up to the cap and refuses past it without minting', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 3 })

    const streams = [await openStream(app), await openStream(app), await openStream(app)]
    for (const { res, sessionId } of streams) {
      expect(res.status).toBe(200)
      expect(sessionId).not.toBe('')
    }

    const refused = await app.request('/sse')
    expect(refused.status).toBe(503)
    expect(refused.headers.get('content-type')).not.toContain('text/event-stream')
    expect(await refused.json()).toEqual({ error: 'session capacity reached' })

    // The refused GET minted nothing: all three live sessions still work.
    for (const { sessionId } of streams) {
      const postRes = await postSse(app, sessionId, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })
      expect(postRes.status).toBe(202)
    }
    errorSpy.mockRestore()
  })

  it('never evicts a live session under refusal pressure', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 3 })

    const oldest = await openStream(app)
    await openStream(app)
    await openStream(app)

    for (let i = 0; i < 5; i++) {
      const refused = await app.request('/sse')
      expect(refused.status).toBe(503)
    }

    // The OLDEST stream survived — refuse-new evicted nobody (LRU would
    // have dropped it).
    const postRes = await postSse(app, oldest.sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })
    expect(postRes.status).toBe(202)
    errorSpy.mockRestore()
  })

  it('frees capacity when the sweeper reclaims stale sessions', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 3 })

    await openStream(app)
    await openStream(app)
    await openStream(app)

    const refused = await app.request('/sse')
    expect(refused.status).toBe(503)

    // Advance well past the 90s stale threshold. Sweep fires every 60s.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    const admitted = await app.request('/sse')
    expect(admitted.status).toBe(200)
    expect(admitted.headers.get('content-type')).toBe('text/event-stream')
    const events = await readSseEvents(admitted, 1)
    expect(events[0]?.event).toBe('endpoint')
    errorSpy.mockRestore()
  })

  it('bounds refusal logging to one line per time window with a cumulative count', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 3 })

    await openStream(app)
    await openStream(app)
    await openStream(app)

    // First refusal logs immediately.
    const first = await app.request('/sse')
    expect(first.status).toBe(503)
    expect(capLogLines(errorSpy)).toHaveLength(1)

    // Further refusals inside the same window are suppressed regardless of
    // count — the bound is time-based, not per-N.
    for (let i = 0; i < 5; i++) {
      const refused = await app.request('/sse')
      expect(refused.status).toBe(503)
    }
    expect(capLogLines(errorSpy)).toHaveLength(1)

    // Advancing exactly one window stays far below the sweeper's first
    // evicting tick (entries are not yet 90s idle at 10s), so the next GET
    // is still a refusal — and it carries the one summary line for the
    // window, with the cumulative count (1 + 5 + 1 = 7).
    await vi.advanceTimersByTimeAsync(10_000)
    const afterWindow = await app.request('/sse')
    expect(afterWindow.status).toBe(503)
    const lines = capLogLines(errorSpy)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('7 refusals')
    errorSpy.mockRestore()
  })

  it('interpolates the configured routeLabel into the cap-refusal line (issue #295)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Self-contained history: vi.spyOn returns the shared spy instance, and a
    // prior failing test never reaches its mockRestore.
    errorSpy.mockClear()
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 0, routeLabel: '/sse/payments' })

    const refused = await app.request('/sse')
    expect(refused.status).toBe(503)
    expect(capLogLines(errorSpy)).toEqual([
      '[helio] /sse/payments at session cap (0); refusing new streams (1 refusals so far).',
    ])
    errorSpy.mockRestore()
  })

  it('emits the byte-exact default-label cap line when no routeLabel is set (issue #295)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    errorSpy.mockClear()
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 3 })

    await openStream(app)
    await openStream(app)
    await openStream(app)

    const refused = await app.request('/sse')
    expect(refused.status).toBe(503)
    expect(capLogLines(errorSpy)).toEqual([
      '[helio] /sse at session cap (3); refusing new streams (1 refusals so far).',
    ])
    errorSpy.mockRestore()
  })

  it('refuses with plain JSON that is not a JSON-RPC envelope', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const forwarder = createMockForwarder(okResponse)
    const app = mountRoute(forwarder, { maxConcurrentSessions: 1 })

    await openStream(app)

    const refused = await app.request('/sse')
    expect(refused.status).toBe(503)
    expect(refused.headers.get('content-type')).toContain('application/json')
    const json = (await refused.json()) as Record<string, unknown>
    expect(typeof json['error']).toBe('string')
    expect(Object.hasOwn(json, 'id')).toBe(false)
    expect(Object.hasOwn(json, 'jsonrpc')).toBe(false)
    errorSpy.mockRestore()
  })
})
