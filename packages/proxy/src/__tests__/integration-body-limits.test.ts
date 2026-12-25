/**
 * Request body limits over real sockets.
 *
 * Every request here crosses a real HTTP server, never `app.request`: what
 * Node's parser does with a false length, an unfinished body or a client that
 * leaves is the behavior under test, and an in-process request has none of it.
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import { request as httpRequest } from 'node:http'
import type { ClientRequest } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { createApp, createMultiApp, startServer, startSidebandServer } from '../server.js'
import type { ReceiveTimeouts, ServerHandle } from '../server.js'
import { createDashboardAppWithLifecycle } from '../dashboard/api.js'
import { DashboardEventBus } from '../dashboard/event-bus.js'
import { createSlackActionApp } from '../approval/slack-actions.js'
import { ApprovalQueue } from '../approval/queue.js'
import { ApprovalRouter } from '../approval/router.js'
import { QueueChannel } from '../approval/channels.js'
import { AuditStore, AuditWriter } from '../audit/index.js'
import { buildHeaderMismatchAuditRecord } from '../audit/header-mismatch.js'
import { EvidenceStore } from '../evidence/store.js'
import { RateLimiter } from '../policy/rate-limiter.js'
import { SpendLimiter } from '../policy/spend-limiter.js'
import { GovernedForwarder } from '../policy/governed-forwarder.js'
import { compilePolicies } from '../policy/index.js'
import type { McpForwarder, McpRequest } from '../mcp/types.js'
import { makeConfig, makeNamedConfig } from './helpers/test-utils.js'

const KIB = 1_024
const MIB = 1_024 * KIB
const MCP_LIMIT = 4 * MIB
const SECRET = 'body-limit-test-secret'

// ---------------------------------------------------------------------------
// The stack under test
// ---------------------------------------------------------------------------

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

interface Stack {
  readonly mcpPort: number
  readonly dashboardPort: number
  /** Requests that reached the upstream. */
  readonly upstream: McpRequest[]
  readonly auditStore: AuditStore
  readonly auditWriter: AuditWriter
  readonly queue: ApprovalQueue
  readonly router: ApprovalRouter
}

function portOf(handle: ServerHandle): number {
  return (handle.server.address() as AddressInfo).port
}

/** The proxy and the dashboard on real ports. `held` is a tool that waits for approval. */
async function startStack(
  options: { named?: boolean; apiSecret?: string | null; timeouts?: ReceiveTimeouts } = {},
): Promise<Stack> {
  const upstream: McpRequest[] = []
  const inner: McpForwarder = {
    forward(request) {
      upstream.push(request)
      return Promise.resolve({
        response: {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { jsonrpc: '2.0', id: request.id ?? null, result: { content: [] } },
        },
        durationMs: 0,
      })
    },
  }
  const auditStore = new AuditStore({
    path: ':memory:',
    retention: '90d',
    includeResponses: true,
    cleanupIntervalMs: 0,
  })
  const auditWriter = new AuditWriter({ store: auditStore, flushIntervalMs: 0 })
  const queue = new ApprovalQueue({ cleanupIntervalMs: 0 })
  const router = new ApprovalRouter({
    defaultTimeoutMs: 60_000,
    defaultOnTimeout: 'deny',
    channels: new Map([['dashboard', new QueueChannel()]]),
    queue,
  })
  const { policy } = compilePolicies({
    default: 'allow',
    dry_run: false,
    rules: [
      {
        name: 'hold',
        match: { tool: 'held' },
        action: 'require_approval',
        approval: { channel: 'dashboard' },
      },
      { name: 'refuse', match: { tool: 'refused' }, action: 'deny' },
    ],
  })
  const governed = new GovernedForwarder(inner, policy, {
    auditWriter,
    approvalRouter: router,
  })
  const slackActionApp = createSlackActionApp({ router, channels: new Map() })
  const config = options.named === true ? makeNamedConfig(['files']) : makeConfig()
  const app =
    options.named === true
      ? createMultiApp(config, { files: governed }, { slackActionApp })
      : createApp(config, governed, {
          slackActionApp,
          onHeaderMismatch: (rejection) => {
            auditWriter.pushImmediate(buildHeaderMismatchAuditRecord(rejection))
          },
        })
  const mcp = await startServer(
    app,
    { ...config, listen: { ...config.listen, port: 0 } },
    options.timeouts,
  )

  const dashboard = createDashboardAppWithLifecycle(
    {
      auditStore,
      approvalRouter: router,
      approvalQueue: queue,
      rateLimiter: new RateLimiter({ cleanupIntervalMs: 0 }),
      spendLimiter: new SpendLimiter({ cleanupIntervalMs: 0 }),
      evidenceStore: new EvidenceStore({ cleanupIntervalMs: 0 }),
      eventBus: new DashboardEventBus(),
    },
    { apiSecret: options.apiSecret === null ? undefined : (options.apiSecret ?? SECRET) },
  )
  const dashboardHandle = await startSidebandServer(dashboard.app, 0, '127.0.0.1', options.timeouts)

  cleanups.push(async () => {
    router.close()
    await Promise.all([mcp.close(), dashboardHandle.close()])
    dashboard.close()
    auditWriter.close()
  })
  return {
    mcpPort: portOf(mcp),
    dashboardPort: portOf(dashboardHandle),
    upstream,
    auditStore,
    auditWriter,
    queue,
    router,
  }
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

interface Reply {
  readonly status: number
  readonly body: string
}

type Framing = 'declared' | 'chunked'

function open(
  port: number,
  path: string,
  headers: Record<string, string>,
): { req: ClientRequest; reply: Promise<Reply> } {
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false })
  const reply = new Promise<Reply>((resolve, reject) => {
    let answered = false
    req.on('response', (res) => {
      answered = true
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body })
      })
      res.on('error', reject)
    })
    // A refused client that is still sending can see its socket close after
    // the answer has already arrived.
    req.on('error', (err) => {
      if (!answered) reject(err)
    })
  })
  return { req, reply }
}

/** POST `body` as JSON, either declaring its length or chunked. */
function post(
  port: number,
  path: string,
  body: string,
  framing: Framing = 'declared',
  headers: Record<string, string> = {},
): Promise<Reply> {
  const { req, reply } = open(port, path, {
    'content-type': 'application/json',
    ...(framing === 'declared'
      ? { 'content-length': String(Buffer.byteLength(body)) }
      : { 'transfer-encoding': 'chunked' }),
    ...headers,
  })
  req.end(body)
  return reply
}

/**
 * POST a body the server should refuse, and leave the upload unfinished: a
 * client still writing when it is refused can see a reset instead of the
 * answer. A declared body needs only its first bytes, since the length is
 * already too much; a chunked one needs every byte but no end.
 */
async function postUnfinished(
  port: number,
  path: string,
  body: string,
  framing: Framing = 'declared',
  headers: Record<string, string> = {},
): Promise<Reply> {
  const { req, reply } = open(port, path, {
    'content-type': 'application/json',
    ...(framing === 'declared'
      ? { 'content-length': String(Buffer.byteLength(body)) }
      : { 'transfer-encoding': 'chunked' }),
    ...headers,
  })
  req.write(framing === 'declared' ? body.slice(0, KIB) : body)
  const answer = await reply
  req.destroy()
  return answer
}

/** Pad a JSON document to exactly `bytes` with trailing whitespace. */
function padded(value: unknown, bytes: number): string {
  return JSON.stringify(value).padEnd(bytes, ' ')
}

function call(name: string, options: { id?: number; args?: Record<string, unknown> } = {}): object {
  return {
    jsonrpc: '2.0',
    ...(options.id !== undefined && { id: options.id }),
    method: 'tools/call',
    params: { name, arguments: options.args ?? {} },
  }
}

/** Write raw bytes to the port and collect whatever comes back until it closes. */
function raw(port: number, payload: Array<string | Buffer>): Promise<string> {
  return new Promise((resolve) => {
    let received = ''
    const socket = connect(port, '127.0.0.1', () => {
      for (const part of payload) socket.write(part)
    })
    socket.setTimeout(1_500, () => socket.destroy())
    socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')))
    socket.on('error', () => undefined)
    socket.on('close', () => {
      resolve(received)
    })
  })
}

async function openSseStream(port: number, path: string): Promise<string> {
  const abort = new AbortController()
  cleanups.push(() => {
    abort.abort()
  })
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, { signal: abort.signal })
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const { value } = await reader.read()
  const match = /sessionId=(\S+)/.exec(new TextDecoder().decode(value))
  return `${path}?sessionId=${match?.[1] ?? 'missing'}`
}

const until = (assertion: () => void): Promise<void> =>
  vi.waitFor(assertion, { timeout: 5_000, interval: 20 })

// ---------------------------------------------------------------------------
// Limits per route
// ---------------------------------------------------------------------------

describe.each<Framing>(['declared', 'chunked'])('body limits, %s', (framing) => {
  it('/mcp takes 4 MiB and refuses one byte more', async () => {
    const stack = await startStack()

    const atLimit = await post(
      stack.mcpPort,
      '/mcp',
      padded(call('t', { id: 1 }), MCP_LIMIT),
      framing,
    )
    expect(atLimit.status).toBe(200)
    expect(stack.upstream).toHaveLength(1)

    const over = await postUnfinished(
      stack.mcpPort,
      '/mcp',
      padded(call('t', { id: 2 }), MCP_LIMIT + 1),
      framing,
    )
    expect(over.status).toBe(413)
    expect(JSON.parse(over.body)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Request body too large' },
    })
    expect(stack.upstream).toHaveLength(1)

    // Refused before any session is known: logged, never audited.
    stack.auditWriter.flush()
    expect(stack.auditStore.list().total).toBe(1)
  })

  it('/sse takes 4 MiB and refuses one byte more', async () => {
    const stack = await startStack()
    const path = await openSseStream(stack.mcpPort, '/sse')

    const atLimit = padded(call('t', { id: 1 }), MCP_LIMIT)
    expect((await post(stack.mcpPort, path, atLimit, framing)).status).toBe(202)
    expect((await postUnfinished(stack.mcpPort, path, `${atLimit} `, framing)).status).toBe(413)
    expect(stack.upstream).toHaveLength(1)
  })

  it.each(['/mcp/files', '/sse/files'])('the named door %s has the same limit', async (door) => {
    const stack = await startStack({ named: true })
    const path = door.startsWith('/sse') ? await openSseStream(stack.mcpPort, door) : door

    const atLimit = padded(call('t', { id: 1 }), MCP_LIMIT)
    expect((await post(stack.mcpPort, path, atLimit, framing)).status).toBeLessThan(300)
    expect((await postUnfinished(stack.mcpPort, path, `${atLimit} `, framing)).status).toBe(413)
    expect(stack.upstream).toHaveLength(1)
  })

  it('the dashboard login takes 64 KiB and refuses one byte more', async () => {
    const stack = await startStack()
    const login = padded({ secret: SECRET }, 64 * KIB)

    expect((await post(stack.dashboardPort, '/api/auth/session', login, framing)).status).toBe(200)
    const over = await postUnfinished(
      stack.dashboardPort,
      '/api/auth/session',
      `${login} `,
      framing,
    )
    expect(over.status).toBe(413)
    expect(JSON.parse(over.body)).toEqual({ error: 'request_body_too_large' })
  })

  it('an approval route takes 64 KiB and refuses one byte more', async () => {
    const stack = await startStack()
    const auth = { authorization: `Bearer ${SECRET}` }
    const body = padded({ approved_by: 'ops' }, 64 * KIB)
    const path = '/api/approvals/unknown/approve'

    expect((await post(stack.dashboardPort, path, body, framing, auth)).status).toBe(404)
    expect(
      (await postUnfinished(stack.dashboardPort, path, `${body} `, framing, auth)).status,
    ).toBe(413)
  })

  it('the Slack callback takes 1 MiB and refuses one byte more', async () => {
    const stack = await startStack()
    const body = 'x'.repeat(MIB)

    // Unsigned, so 401 is the answer of the handler that read it.
    expect((await post(stack.mcpPort, '/slack/actions', body, framing)).status).toBe(401)
    const over = await postUnfinished(stack.mcpPort, '/slack/actions', `${body}x`, framing)
    expect(over.status).toBe(413)
    expect(JSON.parse(over.body)).toEqual({ error: 'request_body_too_large' })
  })
})

it('applies listen.max_body to the doors', async () => {
  const forward = vi.fn(() =>
    Promise.resolve({ response: { status: 200, headers: {}, body: {} }, durationMs: 0 }),
  )
  const config = makeConfig({ listen: { max_body: '64kb' } })
  const handle = await startServer(createApp(config, { forward }), config)
  cleanups.push(() => handle.close())
  const atLimit = padded(call('t', { id: 1 }), 64 * KIB)

  expect((await post(portOf(handle), '/mcp', atLimit)).status).toBe(200)
  expect((await postUnfinished(portOf(handle), '/mcp', `${atLimit} `)).status).toBe(413)
})

// ---------------------------------------------------------------------------
// Order of the checks
// ---------------------------------------------------------------------------

describe('order of the checks', () => {
  it.each(['/mcp', '/sse'])(
    '%s refuses a disallowed Origin before it looks at the size',
    async (path) => {
      const stack = await startStack()
      const over = padded(call('t', { id: 1 }), MCP_LIMIT + 1)

      const reply = await postUnfinished(stack.mcpPort, path, over, 'declared', {
        origin: 'https://evil.example',
      })

      expect(reply.status).toBe(403)
    },
  )

  it.each([
    ['with a secret', SECRET],
    ['in open mode', null],
  ])('login refuses an oversized cross-origin text/plain body %s', async (_label, apiSecret) => {
    const stack = await startStack({ apiSecret })
    const reply = await postUnfinished(
      stack.dashboardPort,
      '/api/auth/session',
      'x'.repeat(64 * KIB + 1),
      'declared',
      { origin: 'https://evil.example', 'content-type': 'text/plain' },
    )

    expect(reply.status).toBe(413)
  })
})

// ---------------------------------------------------------------------------
// Declared lengths that are not true
// ---------------------------------------------------------------------------

describe('a 4 MiB body behind a false length', () => {
  const big = Buffer.from(padded(call('smuggled', { id: 1, args: { a: 'x' } }), MCP_LIMIT))

  it.each<[string, string[]]>([
    ['0', ['Content-Length: 0']],
    ['1', ['Content-Length: 1']],
    ['10', ['Content-Length: 10']],
    ['-1', ['Content-Length: -1']],
    ['two lengths', ['Content-Length: 10', `Content-Length: ${String(MCP_LIMIT)}`]],
    ['a length beside chunked', ['Content-Length: 10', 'Transfer-Encoding: chunked']],
    ['a huge length', ['Content-Length: 99999999999999999999']],
  ])('%s: nothing past the declared length is acted on', async (_label, lengthHeaders) => {
    const stack = await startStack()
    const head = [
      'POST /mcp HTTP/1.1',
      'Host: 127.0.0.1',
      'Content-Type: application/json',
      ...lengthHeaders,
      '',
      '',
    ].join('\r\n')

    const answer = await raw(stack.mcpPort, [head, big])

    // A 4xx, or a reset before any answer; never a call that went through.
    expect(answer === '' || /^HTTP\/1\.1 4\d\d /.test(answer)).toBe(true)
    expect(answer).not.toContain('HTTP/1.1 2')
    expect(stack.upstream).toEqual([])
    stack.auditWriter.flush()
    expect(stack.auditStore.list().total).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Clients that leave
// ---------------------------------------------------------------------------

describe('clients that leave', () => {
  it.each<[string, Framing]>([
    ['/mcp', 'declared'],
    ['/mcp', 'chunked'],
    ['/slack/actions', 'chunked'],
    ['/api/auth/session', 'declared'],
    ['/api/auth/session', 'chunked'],
  ])('a disconnect in the middle of a body on %s (%s) logs nothing', async (path, framing) => {
    const stack = await startStack()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const port = path.startsWith('/api') ? stack.dashboardPort : stack.mcpPort

    for (let i = 0; i < 5; i += 1) {
      const { req, reply } = open(port, path, {
        'content-type': 'application/json',
        ...(framing === 'declared' ? { 'content-length': '50000' } : {}),
      })
      req.write('{"jsonrpc":')
      await new Promise((resolve) => setTimeout(resolve, 20))
      req.destroy()
      await reply.catch(() => undefined)
    }
    // The server hears about the last disconnect after the client does.
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(errors).not.toHaveBeenCalled()
  })

  it.each<Framing>(['declared', 'chunked'])(
    'a held call sent %s resolves as client_disconnected when its client leaves',
    async (framing) => {
      const stack = await startStack()
      const body = JSON.stringify(call('held', { id: 1 }))
      const { req, reply } = open(stack.mcpPort, '/mcp', {
        'content-type': 'application/json',
        ...(framing === 'declared'
          ? { 'content-length': String(body.length) }
          : { 'transfer-encoding': 'chunked' }),
      })
      req.end(body)
      await until(() => {
        expect(stack.queue.listPending()).toHaveLength(1)
      })

      req.destroy()
      await reply.catch(() => undefined)

      await until(() => {
        expect(stack.queue.list()[0]?.status).toBe('client_disconnected')
      })
      stack.auditWriter.flush()
      const [record] = stack.auditStore.list().records
      expect(record?.block_reason).toBe('client_disconnected')
      expect(stack.upstream).toEqual([])
    },
  )
})

// ---------------------------------------------------------------------------
// Bytes in flight
// ---------------------------------------------------------------------------

describe('bytes in flight', () => {
  it.each(['/mcp', '/sse'])(
    'a notification on %s held for approval stays counted after its 202',
    async (door) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stack = await startStack()
      const path = door === '/sse' ? await openSseStream(stack.mcpPort, door) : door
      const notification = padded(call('held'), MCP_LIMIT)

      expect((await post(stack.mcpPort, path, notification)).status).toBe(202)
      expect((await post(stack.mcpPort, path, notification)).status).toBe(202)
      expect((await postUnfinished(stack.mcpPort, path, notification)).status).toBe(503)

      // Ordinary calls draw on their own share.
      const small = await post(stack.mcpPort, '/mcp', JSON.stringify(call('t', { id: 1 })))
      expect(small.status).toBe(200)

      for (const ticket of stack.queue.listPending()) stack.router.deny(ticket.id, 'ops')
      await vi.waitFor(async () => {
        expect((await post(stack.mcpPort, path, notification)).status).toBe(202)
      })
    },
  )

  it('is shared by every route on the main port', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stack = await startStack({ named: true })
    const notification = padded(call('held'), MCP_LIMIT)
    const ssePath = await openSseStream(stack.mcpPort, '/sse/files')

    expect((await post(stack.mcpPort, '/mcp/files', notification)).status).toBe(202)
    expect((await post(stack.mcpPort, ssePath, notification)).status).toBe(202)

    const slack = await postUnfinished(stack.mcpPort, '/slack/actions', 'x'.repeat(MIB))
    expect(slack.status).toBe(503)
    expect(JSON.parse(slack.body)).toEqual({ error: 'too_many_request_bytes_in_flight' })
  })
})

// ---------------------------------------------------------------------------
// Time to receive a request
// ---------------------------------------------------------------------------

describe('time to receive a request', () => {
  it('is 30 s on every port, checked every 10 s', async () => {
    const config = makeConfig()
    const app = createApp(config, { forward: () => Promise.reject(new Error('unused')) })
    for (const handle of [await startServer(app, config), await startSidebandServer(app, 0)]) {
      cleanups.push(() => handle.close())
      expect(handle.server).toMatchObject({
        requestTimeout: 30_000,
        headersTimeout: 30_000,
        connectionsCheckingInterval: 10_000,
      })
    }
  })

  it('ends an unfinished body with 408 and leaves a held call alone', async () => {
    const stack = await startStack({ timeouts: { receiveMs: 300, checkEveryMs: 50 } })
    const held = post(stack.mcpPort, '/mcp', JSON.stringify(call('held', { id: 1 })))
    await until(() => {
      expect(stack.queue.listPending()).toHaveLength(1)
    })

    const unfinished = await Promise.all(
      [stack.mcpPort, stack.dashboardPort].map((port) => {
        const path = port === stack.mcpPort ? '/mcp' : '/api/auth/session'
        return raw(port, [
          `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
        ])
      }),
    )
    for (const answer of unfinished) expect(answer).toMatch(/^HTTP\/1\.1 408 /)

    // Well past the timeout, the held call is still waiting and still answers.
    await new Promise((resolve) => setTimeout(resolve, 500))
    const ticket = stack.queue.listPending()[0]
    stack.router.approve(ticket?.id ?? 'missing', 'ops')
    expect((await held).status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------

describe('a call with large arguments', () => {
  const args = { path: '/srv/a.txt', content: 'x'.repeat(100_000) }

  it('reaches the upstream whole and is stored truncated', async () => {
    const stack = await startStack()

    const reply = await post(
      stack.mcpPort,
      '/mcp',
      JSON.stringify(call('write_file', { id: 1, args })),
    )

    expect(reply.status).toBe(200)
    expect(stack.upstream[0]?.params).toEqual({ name: 'write_file', arguments: args })
    stack.auditWriter.flush()
    expect(stack.auditStore.list().records[0]).toMatchObject({
      tool_name: 'write_file',
      policy_decision: 'allow',
      tool_input: { path: '/srv/a.txt' },
      evidence_chain: { tool_input_truncated: { omitted_fields: 1 } },
    })
  })

  it.each<[string, object, Record<string, string>, object]>([
    [
      'denied',
      call('refused', { id: 1, args }),
      {},
      { block_reason: 'policy_denied', tool_input: { path: '/srv/a.txt' } },
    ],
    [
      'nameless',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: args } },
      {},
      { block_reason: 'missing_tool_name', tool_input: {} },
    ],
    [
      'mismatched',
      call('write_file', { id: 1, args }),
      { 'mcp-name': 'read_file' },
      { block_reason: 'header_mismatch', tool_input: { body_method: 'tools/call' } },
    ],
  ])('is stored truncated when it is %s', async (_label, body, headers, expected) => {
    const stack = await startStack()

    await post(stack.mcpPort, '/mcp', JSON.stringify(body), 'declared', headers)

    expect(stack.upstream).toEqual([])
    stack.auditWriter.flush()
    const [record] = stack.auditStore.list().records
    expect(record).toMatchObject(expected)
    expect(record?.evidence_chain).toMatchObject({
      tool_input_truncated: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown },
    })
    expect(JSON.stringify(record)).not.toContain('xxxxxxxx')
  })

  it('still answers a mismatched call nested too deeply to store', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stack = await startStack()
    const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{"a":${deep}}}}`

    const reply = await post(stack.mcpPort, '/mcp', body, 'declared', { 'mcp-name': 'b' })

    expect(reply.status).toBe(400)
    expect(JSON.parse(reply.body)).toMatchObject({ id: 1, error: { code: -32020 } })
    errors.mockRestore()
  })
})
