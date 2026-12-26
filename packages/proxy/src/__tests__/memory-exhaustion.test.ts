/**
 * Requests, answers and leftover state that used to end the proxy, against
 * the built CLI. The request cases run at a 512 MiB heap, below the supported
 * floor of 640 MiB, and the others at that floor.
 *
 * A heap that runs out aborts the whole process, so each case starts its own
 * proxy as a child and asks two things after the load: is it still running,
 * and does `/healthz` answer. The file runs after every other one (see
 * `vitest.config.ts`): it needs `pnpm build`, and it loads the machine enough
 * to disturb tests that measure time.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Agent, createServer, request as httpRequest } from 'node:http'
import type { Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { AuditStore } from '../audit/store.js'

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const REQUEST_HEAP_MIB = 512
const SUPPORTED_HEAP_MIB = 640
const MIB = 1_024 * 1_024
const SECRET = 'memory-test-secret'
const SDK_TOKEN = 'memory-test-sdk-token'
const ADAPTER_TOKEN = 'memory-test-adapter-token'
const CASE_TIMEOUT_MS = 90_000

// ---------------------------------------------------------------------------
// Upstream and proxy
// ---------------------------------------------------------------------------

let upstream: Server
let upstreamPort: number

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run pnpm build first`)
  upstream = createServer((req, res) => {
    let head = ''
    req.on('data', (chunk: Buffer) => {
      if (head.length < 200) head += chunk.toString('latin1', 0, 200)
    })
    req.on('end', () => {
      const id = /"id":(\d+|"[^"]*")/.exec(head)?.[1] ?? 'null'
      if (head.includes('"tools/list"') && listTools) {
        res.setHeader('content-type', 'application/json')
        res.end(`{"jsonrpc":"2.0","id":${id},"result":{"tools":[${listTools()}]}}`)
        return
      }
      const size = /"name":"(json|gzip|sse|text)_(\d+)"/.exec(head)
      if (size) {
        answerLarge(res, id, size[1] ?? '', Number(size[2]) * MIB)
        return
      }
      const result = head.includes('"tools/list"') ? '{"tools":[]}' : '{"content":[]}'
      res.setHeader('content-type', 'application/json')
      res.end(`{"jsonrpc":"2.0","id":${id},"result":${result}}`)
    })
  })
  upstreamPort = await listen(upstream)
})

/** Tools for the next `tools/list`, for the cases about them. */
let listTools: (() => string) | null = null

const bodies = new Map<string, Buffer>()

/** Answer a call with `bytes` of result, framed as `kind` says. */
function answerLarge(res: ServerResponse, id: string, kind: string, bytes: number): void {
  const key = `${kind}:${String(bytes)}`
  let value = bodies.get(key)
  if (!value) {
    value = Buffer.from(kind === 'text' ? `"${'a'.repeat(bytes - 200)}"` : dense(bytes - 200))
    bodies.set(key, value)
  }
  const whole = Buffer.concat([
    Buffer.from(`{"jsonrpc":"2.0","id":${id},"result":{"content":[],"x":`),
    value,
    Buffer.from('}}'),
  ])
  if (kind === 'sse') {
    res.setHeader('content-type', 'text/event-stream')
    res.end(Buffer.concat([Buffer.from('event: message\ndata: '), whole, Buffer.from('\n\n')]))
    return
  }
  res.setHeader('content-type', 'application/json')
  if (kind === 'gzip') res.setHeader('content-encoding', 'gzip')
  // No declared length: what it is must be learned by reading it.
  res.flushHeaders()
  res.end(kind === 'gzip' ? gzipSync(whole) : whole)
}

afterAll(() => {
  upstream.closeAllConnections()
  upstream.close()
})

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port)
    })
  })
}

async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await new Promise((resolve) => server.close(resolve))
  return port
}

interface Proxy {
  readonly port: number
  readonly dashboardPort: number
  readonly sidebandPort: number
  readonly directory: string
  readonly signal: (name: NodeJS.Signals) => void
  readonly stderr: () => string
  /** `running`, or how the process ended. */
  readonly state: () => string
}

const running: ChildProcess[] = []
const directories: string[] = []
const unread: Socket[] = []

afterEach(async () => {
  listTools = null
  bodies.clear()
  for (const socket of unread.splice(0)) socket.destroy()
  for (const child of running.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const closed = new Promise((resolve) => child.once('close', resolve))
    child.kill('SIGKILL')
    await closed
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const HOLD_RULES = `
    - { name: brief, match: { tool: brief }, action: require_approval, approval: { channel: dashboard, timeout: 1s } }
    - { name: hold, match: { tool: held }, action: require_approval, approval: { channel: dashboard, timeout: 300s } }`

interface StartOptions {
  readonly heapMib?: number
  readonly prepare?: (auditPath: string) => void
  /** Start on the files an earlier proxy left behind. */
  readonly directory?: string
  /** YAML for `upstream`. Default: the shared HTTP upstream. */
  readonly upstream?: string
  /** Lines added to `policies`, and to `rules` after the hold rules. */
  readonly policies?: string
  readonly rules?: string
  /** Top-level YAML added at the end. */
  readonly extra?: string
  /** Extra Node arguments, given the proxy's directory. */
  readonly nodeArgs?: (directory: string) => readonly string[]
}

async function startProxy(options: StartOptions = {}): Promise<Proxy> {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'helio-memory-'))
  if (!directories.includes(directory)) directories.push(directory)
  const auditPath = join(directory, 'audit.db')
  options.prepare?.(auditPath)
  const port = await freePort()
  const dashboardPort = await freePort()
  const sidebandPort = await freePort()
  const configPath = join(directory, 'helio.yaml')
  writeFileSync(
    configPath,
    `version: '1'
upstream: ${options.upstream ?? `{ url: 'http://127.0.0.1:${String(upstreamPort)}/mcp' }`}
listen: { port: ${String(port)} }
policies:
  default: allow
${options.policies ?? ''}  rules:${HOLD_RULES}${options.rules ?? ''}
audit: { path: '${auditPath}' }
dashboard: { enabled: true, port: ${String(dashboardPort)}, api_secret: '${SECRET}' }
sdk: { enabled: true, port: ${String(sidebandPort)} }
${options.extra ?? ''}`,
  )
  const child = spawn(
    process.execPath,
    [
      `--max-old-space-size=${String(options.heapMib ?? REQUEST_HEAP_MIB)}`,
      ...(options.nodeArgs?.(directory) ?? []),
      CLI,
      'start',
      '-c',
      configPath,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HELIO_SDK_TOKEN: SDK_TOKEN, HELIO_ADAPTER_TOKEN: ADAPTER_TOKEN },
    },
  )
  running.push(child)
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const proxy: Proxy = {
    port,
    dashboardPort,
    sidebandPort,
    directory,
    signal: (name) => {
      child.kill(name)
    },
    stderr: () => stderr,
    state: () =>
      child.exitCode === null && child.signalCode === null
        ? 'running'
        : `ended (${child.signalCode ?? String(child.exitCode)})${stderr.includes('heap out of memory') ? ', heap out of memory' : ''}`,
  }
  // The dashboard binds last, so it answering means the boot is done.
  for (let i = 0; i < 300; i += 1) {
    if (proxy.state() !== 'running') throw new Error(`proxy did not start: ${stderr.slice(-800)}`)
    if ((await send(dashboardPort, '/api/health')) === 200) return proxy
    await sleep(100)
  }
  throw new Error('proxy did not start in time')
}

/** The assertion of every case. The pause lets an abort that has begun finish. */
async function expectSurvived(proxy: Proxy): Promise<void> {
  await sleep(1_000)
  expect(proxy.state()).toBe('running')
  expect(await send(proxy.port, '/healthz')).toBe(200)
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** Send one request and read its whole answer. Resolves to the status, or the socket error's code. */
function send(
  port: number,
  path: string,
  body?: Buffer,
  headers: Record<string, string> = { 'content-type': 'application/json' },
): Promise<number | string> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: body ? 'POST' : 'GET',
        agent: false,
        headers: { ...headers, ...(body && { 'content-length': String(body.length) }) },
      },
      (res) => {
        res.resume()
        res.on('end', () => {
          resolve(res.statusCode ?? 0)
        })
        res.on('error', (err: NodeJS.ErrnoException) => {
          resolve(err.code ?? 'error')
        })
      },
    )
    req.on('error', (err: NodeJS.ErrnoException) => {
      resolve(err.code ?? 'error')
    })
    req.end(body)
  })
}

/** JSON of `bytes` made of empty arrays, the most heap per byte a parser can be asked for. */
function dense(bytes: number): string {
  return `[${'[],'.repeat(Math.floor((bytes - 4) / 3))}[]]`
}

/** A `tools/call` of about `bytes`. Without an id it is a notification. */
function call(tool: string, bytes: number, id?: number): Buffer {
  const head = `{"jsonrpc":"2.0",${id === undefined ? '' : `"id":${String(id)},`}"method":"tools/call","params":{"name":"${tool}","arguments":{"content":`
  return Buffer.from(`${head}${dense(bytes - head.length - 3)}}}}`)
}

/** Fill a database the way releases without the storage bound did. */
function fillDatabase(rows: number, rowBytes: number): (auditPath: string) => void {
  return (auditPath) => {
    const store = new AuditStore({
      path: auditPath,
      retention: '90d',
      includeResponses: true,
      cleanupIntervalMs: 0,
    })
    const content = `{"content":${dense(rowBytes)}}`
    const update = store.database.prepare('UPDATE audit_records SET tool_input = ? WHERE id = ?')
    for (let i = 0; i < rows; i += 1) {
      const id = store.insert({
        timestamp: new Date().toISOString(),
        session_id: null,
        session_source: null,
        agent_id: null,
        environment: null,
        tool_name: 'write_file',
        tool_input: {},
        policy_decision: 'deny',
        block_reason: 'policy_denied',
        matched_rule: null,
        matched_rule_index: null,
        evidence_chain: null,
        approval_status: null,
        approved_by: null,
        upstream_response: null,
        upstream_error: null,
        upstream_http_status: null,
        upstream_latency_ms: null,
        total_duration_ms: 1,
        approval_wait_ms: 0,
        proxy_compute_ms: 1,
        flagged_destructive: false,
        dry_run: false,
        record_kind: 'tool_call',
        origin: 'mcp',
        metadata: null,
        protocol_version: null,
        upstream: null,
      })
      update.run(content, id)
    }
    store.close()
  }
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

describe('the built proxy at a 512 MiB heap', { timeout: CASE_TIMEOUT_MS }, () => {
  it('survives one 20 MiB body on /mcp', async () => {
    const proxy = await startProxy()
    expect(proxy.stderr()).toContain('need a heap of about 640 MiB, and this process has 512 MiB')

    await send(proxy.port, '/mcp', call('write_file', 20 * MIB, 1))

    await expectSurvived(proxy)
  })

  it('survives a 40 MiB body a web page could post to the dashboard login', async () => {
    const proxy = await startProxy()

    await send(proxy.dashboardPort, '/api/auth/session', Buffer.from(dense(40 * MIB)), {
      'content-type': 'text/plain',
      origin: 'https://evil.example',
    })

    await expectSurvived(proxy)
  })

  it('survives twelve 4 MiB calls sent together', async () => {
    const proxy = await startProxy()
    const body = call('write_file', 4 * MIB, 1)

    await Promise.all(Array.from({ length: 12 }, () => send(proxy.port, '/mcp', body)))

    await expectSurvived(proxy)
  })

  it('survives five 4 MiB notifications held for approval', async () => {
    const proxy = await startProxy()
    const body = call('held', 4 * MIB)

    // One after another: each connection is closed before the next opens, so
    // nothing but the held work itself adds up.
    for (let i = 0; i < 5; i += 1) {
      await send(proxy.port, '/mcp', body)
      await sleep(300)
    }

    await expectSurvived(proxy)
  })

  it.each(['/api/feed?limit=200', '/api/audit/export', '/api/audit/export?format=csv'])(
    'survives %s over a database already full of large records',
    async (path) => {
      const proxy = await startProxy({ prepare: fillDatabase(60, MIB) })

      const status = await send(proxy.dashboardPort, path, undefined, {
        authorization: `Bearer ${SECRET}`,
      })

      await expectSurvived(proxy)
      expect(status).toBe(200)
    },
  )

  it('survives a flood while every share is held and resolved tickets are kept', async () => {
    const proxy = await startProxy()
    const smallBytes = 64 * 1_024 - 100

    // Approvals that time out leave resolved tickets behind.
    for (let i = 0; i < 2; i += 1) await send(proxy.port, '/mcp', call('brief', 4 * MIB, 1))
    // Then fill both shares with notifications nobody decides.
    const large = call('held', 4 * MIB - 100)
    const held = { large: 0, small: 0 }
    for (let i = 0; i < 4; i += 1) {
      if ((await send(proxy.port, '/mcp', large)) === 202) held.large += 1
    }
    const small = call('held', smallBytes)
    for (let i = 0; i < 40; i += 1) {
      if ((await send(proxy.port, '/mcp', small)) === 202) held.small += 1
    }
    expect(held).toEqual({ large: 2, small: 32 })

    const until = Date.now() + 10_000
    const flood = async (body: Buffer): Promise<void> => {
      while (Date.now() < until && proxy.state() === 'running') await send(proxy.port, '/mcp', body)
    }
    await Promise.all([
      ...Array.from({ length: 6 }, () => flood(call('write_file', 4 * MIB, 1))),
      ...Array.from({ length: 6 }, () => flood(call('write_file', smallBytes, 1))),
    ])

    await expectSurvived(proxy)
  })
})

// ---------------------------------------------------------------------------
// Answers and state
// ---------------------------------------------------------------------------

const JSON_HEADERS = { 'content-type': 'application/json' }

/** Send one request and return its status and body, `''` when the connection failed. */
function ask(
  port: number,
  path: string,
  body: string,
  headers: Record<string, string> = {},
  agent: Agent | false = false,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve) => {
    const fail = (): void => {
      resolve({ status: 0, body: '' })
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent,
        headers: { ...JSON_HEADERS, ...headers, 'content-length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() })
        })
        res.on('error', fail)
      },
    )
    req.on('error', fail)
    req.end(body)
  })
}

const toolCall = (tool: string, id: number | undefined, args = '{}'): string =>
  `{"jsonrpc":"2.0",${id === undefined ? '' : `"id":${String(id)},`}"method":"tools/call",` +
  `"params":{"name":"${tool}","arguments":${args}}}`

/** Send `count` requests over 24 kept connections, stopping when the proxy ends. */
async function sendMany(
  proxy: Proxy,
  count: number,
  one: (i: number, agent: Agent) => Promise<{ readonly status: number; readonly body: string }>,
): Promise<Map<string, number>> {
  const agent = new Agent({ keepAlive: true, maxSockets: 24 })
  const seen = new Map<string, number>()
  let next = 0
  await Promise.all(
    Array.from({ length: 24 }, async () => {
      while (next < count && proxy.state() === 'running') {
        const { status, body } = await one(next++, agent)
        const reason = /"(?:reason|error)":"([a-z_]+)"/.exec(body)?.[1]
        const key = reason === undefined ? String(status) : `${String(status)} ${reason}`
        seen.set(key, (seen.get(key) ?? 0) + 1)
      }
    }),
  )
  agent.destroy()
  return seen
}

/** What a call was answered with: `result`, or the class of its failure. */
function outcome(body: string): string {
  return (
    /"failure_class":"([a-z_]+)"/.exec(body)?.[1] ?? (body.includes('"result"') ? 'result' : body)
  )
}

const callTool = async (proxy: Proxy, tool: string, id = 1): Promise<string> =>
  outcome((await ask(proxy.port, '/mcp', toolCall(tool, id))).body)

const STDIO_CHILD = `
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const size = /_(\\d+)$/.exec((params && params.name) || '')
  const x = size ? '[' + '[],'.repeat(size[1] * 349525) + '[]]' : '[]'
  process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"result":{"tools":[],"content":[],"x":' + x + '}}\\n')
})
`

describe('the built proxy at a 640 MiB heap', { timeout: CASE_TIMEOUT_MS }, () => {
  const heapMib = SUPPORTED_HEAP_MIB

  it('starts without a word about the heap', async () => {
    const proxy = await startProxy({ heapMib })
    expect(proxy.stderr()).not.toContain('need a heap')
  })

  it.each(['json', 'gzip', 'sse'])('survives one 48 MiB answer as %s', async (kind) => {
    const proxy = await startProxy({ heapMib })

    expect(await callTool(proxy, `${kind}_48`)).toBe('upstream_response_too_large')

    await expectSurvived(proxy)
    expect(await callTool(proxy, 'small')).toBe('result')
  })

  it('survives one 48 MiB line from a stdio upstream, which goes on answering', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'helio-memory-child-'))
    directories.push(directory)
    const child = join(directory, 'child.cjs')
    writeFileSync(child, STDIO_CHILD)
    const proxy = await startProxy({
      heapMib,
      upstream: `{ transport: stdio, command: '${process.execPath}', args: ['${child}'] }`,
    })

    expect(await callTool(proxy, 'large_48')).toBe('upstream_response_too_large')

    await expectSurvived(proxy)
    expect(await callTool(proxy, 'small', 2)).toBe('result')
  })

  it('survives eight 24 MiB answers at once', async () => {
    const proxy = await startProxy({ heapMib })

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => callTool(proxy, 'json_24', i)),
    )

    await expectSurvived(proxy)
    expect(new Set(outcomes)).toEqual(new Set(['upstream_response_too_large']))
  })

  it('delivers twenty 7 MiB answers asked for at once', async () => {
    const proxy = await startProxy({ heapMib })

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) => callTool(proxy, 'json_7', i)),
    )

    await expectSurvived(proxy)
    expect(outcomes).toEqual(Array<string>(20).fill('result'))
  })

  it('survives 200 clients that never read a 4 MiB answer', async () => {
    const proxy = await startProxy({ heapMib })
    const body = toolCall('text_4', 1)

    for (let i = 0; i < 200 && proxy.state() === 'running'; i += 1) {
      const socket = connect(proxy.port, '127.0.0.1')
      unread.push(socket)
      socket.on('error', () => undefined)
      socket.pause()
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${String(body.length)}\r\n\r\n${body}`,
      )
      if (i % 10 === 9) await sleep(400)
    }
    await sleep(3_000)

    await expectSurvived(proxy)
    expect(await callTool(proxy, 'small')).toBe('result')
  })

  it('survives nine tool lists of 8 MiB with new names each time, and the restart after', async () => {
    let list = 0
    listTools = () => {
      list += 1
      return Array.from(
        { length: 125_000 },
        (_, i) => `{"name":"t${String(list)}_${String(i)}","inputSchema":{"a":[],"b":[],"c":[]}}`,
      ).join()
    }
    const proxy = await startProxy({ heapMib })
    for (let i = 0; i < 9 && proxy.state() === 'running'; i += 1) {
      await ask(proxy.port, '/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
    }
    await expectSurvived(proxy)

    proxy.signal('SIGKILL')
    await expect.poll(proxy.state).not.toBe('running')
    const again = await startProxy({ heapMib, directory: proxy.directory })
    await expectSurvived(again)
  })

  it('survives calls held on a tool whose large definition drifted', async () => {
    let list = 0
    listTools = () => {
      list += 1
      const field = (name: string): string =>
        `"${name}":{"v":${String(list > 1)},"x":${dense(4_000)}}`
      const fields = ['title', 'description', 'inputSchema', 'outputSchema', 'annotations']
      return `{"name":"drifted",${fields.map(field).join()}}`
    }
    const proxy = await startProxy({ heapMib, policies: '  on_tool_drift: require_approval\n' })
    await ask(proxy.port, '/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')

    const held = await sendMany(proxy, 1_900, (_, agent) =>
      ask(proxy.port, '/mcp', toolCall('drifted', undefined), {}, agent),
    )

    await expectSurvived(proxy)
    expect(held).toEqual(new Map([['202', 1_900]]))
  })

  it.each([
    ['text', dense(1_000_000)],
    ['values that have to stay parsed', `[1e999,${dense(1_000_000)}]`],
  ])('survives 120 evidence and context writes of 1 MB of %s', async (_name, value) => {
    const proxy = await startProxy({
      heapMib,
      rules: `
    - { name: needs, match: { tool: gated }, action: allow, evidence: { requires: [k] } }`,
    })
    const headers = { authorization: `Bearer ${SDK_TOKEN}` }

    const answers = await sendMany(proxy, 120, (i, agent) => {
      const session = `"session_id":"s${String(i)}"`
      return i % 2 === 0
        ? ask(
            proxy.sidebandPort,
            '/evidence',
            `{${session},"evidence_key":"k","tool_name":"t","evidence_data":${value}}`,
            headers,
            agent,
          )
        : ask(
            proxy.sidebandPort,
            '/context',
            `{${session},"key":"k","value":${value}}`,
            headers,
            agent,
          )
    })

    await expectSurvived(proxy)
    for (const answer of answers.keys()) expect(['201', '507 session_state_full']).toContain(answer)
  })

  it.each([
    ['allowed', '', '503 evaluation_backlog_full'],
    [
      'held for approval',
      '\n    - { name: ask, match: { tool: t }, action: require_approval, approval: { channel: dashboard } }',
      '503 evaluation_backlog_full',
    ],
  ])('survives 1,100 pending evaluations, %s', async (_name, rules, refusal) => {
    const proxy = await startProxy({ heapMib, rules })
    const body = `{"origin":"a","tool":{"name":"t"},"arguments":{"c":${dense(62_000)}}}`

    const answers = await sendMany(proxy, 1_100, (_, agent) =>
      ask(
        proxy.sidebandPort,
        '/evaluate',
        body,
        { authorization: `Bearer ${ADAPTER_TOKEN}` },
        agent,
      ),
    )

    await expectSurvived(proxy)
    expect(answers.get('200')).toBeGreaterThan(100)
    expect(answers.get(refusal)).toBeGreaterThan(0)
  })

  it('survives new tool definitions of 1 MB from an adapter', async () => {
    const proxy = await startProxy({ heapMib })
    const schema = `{"x":${dense(1_000_000)}}`

    const answers = await sendMany(proxy, 120, (i, agent) =>
      ask(
        proxy.sidebandPort,
        '/evaluate',
        `{"origin":"o${String(i % 8)}","tool":{"name":"t${String(i)}","input_schema":${schema}}}`,
        { authorization: `Bearer ${ADAPTER_TOKEN}` },
        agent,
      ),
    )

    await expectSurvived(proxy)
    expect(answers.get('400 tool_baseline_limit')).toBeGreaterThan(100)
  })

  it('does not keep what 40,000 sessions leave behind', async () => {
    const proxy = await startProxy({
      heapMib,
      nodeArgs: (directory) => {
        const preload = join(directory, 'preload.cjs')
        writeFileSync(
          preload,
          `process.on('SIGUSR2', () => {
  gc()
  require('node:fs').writeFileSync(${JSON.stringify(join(directory, 'heap'))}, String(process.memoryUsage().heapUsed))
})`,
        )
        return ['--expose-gc', '--require', preload]
      },
    })
    const pad = (i: number, length: number): string =>
      String(i).padStart(8, '0').padEnd(length, 'n')

    const answers = await sendMany(proxy, 40_000, (i, agent) =>
      ask(
        proxy.port,
        '/mcp',
        toolCall(pad(i, 1_024), 1),
        { 'x-helio-session-id': pad(i, 256) },
        agent,
      ),
    )

    await expectSurvived(proxy)
    expect(answers).toEqual(new Map([['200', 40_000]]))
    proxy.signal('SIGUSR2')
    const heapFile = join(proxy.directory, 'heap')
    await expect
      .poll(() => existsSync(heapFile) && readFileSync(heapFile, 'utf8') !== '')
      .toBe(true)
    // Without a bound this is about 140 MiB, and it goes on growing.
    expect(Number(readFileSync(heapFile, 'utf8')) / MIB).toBeLessThan(100)
  })

  it('survives a load of large answers with every table full and calls waiting', async () => {
    listTools = () =>
      Array.from(
        { length: 9_900 },
        (_, i) => `{"name":"tool_${String(i)}","inputSchema":{"p":${dense(360)}}}`,
      ).join()
    const proxy = await startProxy({
      heapMib,
      rules: `
    - { name: fill, match: { tool: fill }, action: rate_limit, limits: { max_calls: 1, window: 24h, key: session } }`,
      extra: `budgets:
  - { name: pot, limit: 100, currency: USD, window: session, key: session, on_exceed: deny, contributors: [{ match: { tool: fill }, field: '$.amount' }] }
`,
    })
    const filled = await sendMany(proxy, 13_000, (i, agent) =>
      ask(
        proxy.port,
        '/mcp',
        toolCall('fill', 1, '{"amount":1}'),
        { 'x-helio-session-id': String(i).padEnd(256, 's') },
        agent,
      ),
    )
    // 10,000 keys for every 512 MiB of heap, and not one more.
    expect(filled).toEqual(
      new Map([
        ['200', 12_500],
        ['200 rate_limited', 500],
      ]),
    )
    await ask(proxy.port, '/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')

    for (let i = 0; i < 2; i += 1) {
      expect(await send(proxy.port, '/mcp', call('held', 4 * MIB - 100))).toBe(202)
    }
    const waiting = await sendMany(proxy, 1_900, (_, agent) =>
      ask(proxy.port, '/mcp', toolCall('held', undefined), {}, agent),
    )
    expect(waiting).toEqual(new Map([['202', 1_900]]))

    const until = Date.now() + 10_000
    const outcomes = new Set<string>()
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        while (Date.now() < until && proxy.state() === 'running') {
          outcomes.add(await callTool(proxy, 'json_7', i))
        }
      }),
    )

    await expectSurvived(proxy)
    expect([...outcomes]).toContain('result')
  })
})
