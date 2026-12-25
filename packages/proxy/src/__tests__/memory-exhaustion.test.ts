/**
 * Requests that used to end the proxy, against the built CLI at the smallest
 * supported heap (512 MiB).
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
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AuditStore } from '../audit/store.js'

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const HEAP_MIB = 512
const MIB = 1_024 * 1_024
const SECRET = 'memory-test-secret'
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
      const result = head.includes('"tools/list"') ? '{"tools":[]}' : '{"content":[]}'
      res.setHeader('content-type', 'application/json')
      res.end(`{"jsonrpc":"2.0","id":${id},"result":${result}}`)
    })
  })
  upstreamPort = await listen(upstream)
})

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
  readonly stderr: () => string
  /** `running`, or how the process ended. */
  readonly state: () => string
}

const running: ChildProcess[] = []
const directories: string[] = []

afterEach(async () => {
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

async function startProxy(prepare?: (auditPath: string) => void): Promise<Proxy> {
  const directory = mkdtempSync(join(tmpdir(), 'helio-memory-'))
  directories.push(directory)
  const auditPath = join(directory, 'audit.db')
  prepare?.(auditPath)
  const port = await freePort()
  const dashboardPort = await freePort()
  const configPath = join(directory, 'helio.yaml')
  writeFileSync(
    configPath,
    `version: '1'
upstream: { url: 'http://127.0.0.1:${String(upstreamPort)}/mcp' }
listen: { port: ${String(port)} }
policies:
  default: allow
  rules:${HOLD_RULES}
audit: { path: '${auditPath}' }
dashboard: { enabled: true, port: ${String(dashboardPort)}, api_secret: '${SECRET}' }
`,
  )
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${String(HEAP_MIB)}`, CLI, 'start', '-c', configPath],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  running.push(child)
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const proxy: Proxy = {
    port,
    dashboardPort,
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
    expect(proxy.stderr()).not.toContain('listen.max_body')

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
      const proxy = await startProxy(fillDatabase(60, MIB))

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
