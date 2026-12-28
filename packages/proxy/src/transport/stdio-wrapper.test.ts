import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StdioForwarder } from './stdio-wrapper.js'
import { ResponseBudget, ResponseLease } from '../upstream/response-budget.js'
import { listToolsInternal } from '../upstream/list-tools.js'
import type { McpRequest } from '../mcp/types.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Inline Node script that echoes JSON-RPC requests back as responses.
 * Reads stdin line-by-line, parses JSON, and writes a JSON-RPC response
 * with the method name as the result.
 */
const ECHO_SCRIPT = `
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    try {
      const req = JSON.parse(line);
      if (req.id !== undefined && req.id !== null) {
        const res = { jsonrpc: '2.0', id: req.id, result: { method: req.method } };
        process.stdout.write(JSON.stringify(res) + '\\n');
      }
    } catch {}
  });
`

/** Script that exits immediately with code 1. */
const CRASH_SCRIPT = 'process.exit(1);'

function makeRequest(id: number, method: string): McpRequest {
  return { jsonrpc: '2.0', id, method }
}

/** Wait for the forwarder's death line to reach the console spy. */
async function waitForDeathLine(logged: string[], line: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(logged).toContain(line)
    },
    { timeout: 4000, interval: 20 },
  )
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StdioForwarder', () => {
  let forwarder: StdioForwarder | null = null

  afterEach(async () => {
    if (forwarder) {
      await forwarder.close()
      forwarder = null
    }
  })

  it('forwards a request and receives a response', async () => {
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', ECHO_SCRIPT] })
    await forwarder.start()

    const result = await forwarder.forward(makeRequest(1, 'tools/list'))

    expect(result.response.status).toBe(200)
    expect(result.response.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { method: 'tools/list' },
    })
  })

  it('measures durationMs', async () => {
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', ECHO_SCRIPT] })
    await forwarder.start()

    const result = await forwarder.forward(makeRequest(1, 'ping'))

    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(result.durationMs).toBeLessThan(5000)
  })

  it('handles multiple concurrent requests', async () => {
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', ECHO_SCRIPT] })
    await forwarder.start()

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

  it('strips sessionId and headers from the body sent to stdin', async () => {
    // Use a script that echoes the raw received JSON back as the result
    const inspectScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        try {
          const req = JSON.parse(line);
          if (req.id !== undefined) {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0', id: req.id, result: { received: req }
            }) + '\\n');
          }
        } catch {}
      });
    `
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', inspectScript] })
    await forwarder.start()

    const request: McpRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      session: { id: 'session-123', source: 'header' },
      transportSessionId: 'session-123',
      headers: { authorization: 'Bearer token' },
    }
    const result = await forwarder.forward(request)
    const body = result.response.body as { result: { received: Record<string, unknown> } }
    const received = body.result.received

    expect(received).not.toHaveProperty('session')
    expect(received).not.toHaveProperty('transportSessionId')
    expect(received).not.toHaveProperty('headers')
    expect(received).toHaveProperty('method', 'tools/list')
  })

  it('handles notifications (no id) without hanging', async () => {
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', ECHO_SCRIPT] })
    await forwarder.start()

    const request: McpRequest = { jsonrpc: '2.0', method: 'notifications/initialized' }
    const result = await forwarder.forward(request)

    expect(result.response.status).toBe(200)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('treats id: null as a request id (not a notification)', async () => {
    const nullIdScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        try {
          const req = JSON.parse(line);
          if (Object.prototype.hasOwnProperty.call(req, 'id')) {
            const res = { jsonrpc: '2.0', id: req.id, result: { method: req.method } };
            process.stdout.write(JSON.stringify(res) + '\\n');
          }
        } catch {}
      });
    `
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', nullIdScript] })
    await forwarder.start()

    const request: McpRequest = { jsonrpc: '2.0', id: null, method: 'tools/list' }
    const result = await forwarder.forward(request)

    expect(result.response.status).toBe(200)
    expect(result.response.body).toEqual({
      jsonrpc: '2.0',
      id: null,
      result: { method: 'tools/list' },
    })
  })

  it('rejects forward when not started', async () => {
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', ECHO_SCRIPT] })

    await expect(forwarder.forward(makeRequest(1, 'ping'))).rejects.toThrow('not started')
  })

  it('rejects forward when dead after max retries', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(String(args[0]))
    })
    try {
      forwarder = new StdioForwarder({
        command: 'node',
        args: ['-e', CRASH_SCRIPT],
        maxRetries: 0,
        retryDelayMs: 10,
      })

      // start() will succeed (process spawns), but it will exit immediately.
      // After exit with maxRetries=0, the forwarder should be dead.
      await forwarder.start()

      // The death line is logged only after the forwarder is marked dead
      // and its child is gone, so the forward() below never writes.
      await waitForDeathLine(logged, '[helio] Stdio forwarder: max retries (0) exceeded')

      await expect(forwarder.forward(makeRequest(1, 'ping'))).rejects.toThrow('dead')
    } finally {
      spy.mockRestore()
    }
  }, 5000)

  it('tags the max-retries death line with the upstream name when one is set (issue #294)', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(String(args[0]))
    })
    try {
      forwarder = new StdioForwarder({
        command: 'node',
        args: ['-e', CRASH_SCRIPT],
        maxRetries: 0,
        retryDelayMs: 10,
        upstreamName: 'files',
      })
      await forwarder.start()

      await waitForDeathLine(logged, '[helio][files] Stdio forwarder: max retries (0) exceeded')
    } finally {
      spy.mockRestore()
    }
  }, 5000)

  it('keeps the max-retries death line bare when no upstream name is set', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(String(args[0]))
    })
    try {
      forwarder = new StdioForwarder({
        command: 'node',
        args: ['-e', CRASH_SCRIPT],
        maxRetries: 0,
        retryDelayMs: 10,
      })
      await forwarder.start()

      await waitForDeathLine(logged, '[helio] Stdio forwarder: max retries (0) exceeded')
    } finally {
      spy.mockRestore()
    }
  }, 5000)

  it('auto-restarts on crash up to maxRetries', async () => {
    // The script's marker files, keyed by this worker's pid (the child
    // sees it as process.ppid). A stale first marker from an earlier run
    // with the same worker pid would make the script skip the crash, and
    // the test would pass without exercising a restart.
    const marker = join(tmpdir(), 'helio-stdio-test-' + String(process.pid))
    const restarted = marker + '.restarted'
    rmSync(marker, { force: true })
    rmSync(restarted, { force: true })

    // Script that crashes on first run, then works on second and says so
    // through a second marker the test can wait for.
    const crashOnceScript = `
        const fs = require('fs');
        const path = require('path');
        const marker = path.join(require('os').tmpdir(), 'helio-stdio-test-' + process.ppid);
        if (!fs.existsSync(marker)) {
          fs.writeFileSync(marker, '');
          process.exit(1);
        }
        fs.unlinkSync(marker);
        fs.writeFileSync(marker + '.restarted', '');
        const readline = require('readline');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', (line) => {
          try {
            const req = JSON.parse(line);
            if (req.id !== undefined) {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0', id: req.id, result: { ok: true }
              }) + '\\n');
            }
          } catch {}
        });
      `

    forwarder = new StdioForwarder({
      command: 'node',
      args: ['-e', crashOnceScript],
      maxRetries: 3,
      retryDelayMs: 50,
    })
    try {
      await forwarder.start()

      // Wait for the restarted child before forwarding: a request written
      // to the first child's stdin is orphaned when that child exits.
      await vi.waitFor(
        () => {
          expect(existsSync(restarted)).toBe(true)
        },
        { timeout: 8000, interval: 20 },
      )

      const result = await forwarder.forward(makeRequest(1, 'ping'))
      expect(result.response.body).toHaveProperty('result', { ok: true })
    } finally {
      rmSync(marker, { force: true })
      rmSync(restarted, { force: true })
    }
  }, 10000)

  it('close rejects pending requests', async () => {
    // Script that never responds
    const silentScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', () => {});
    `
    forwarder = new StdioForwarder({
      command: 'node',
      args: ['-e', silentScript],
      requestTimeoutMs: 60000,
    })
    await forwarder.start()

    // Capture the rejection before closing to avoid unhandled rejection
    const promise = forwarder.forward(makeRequest(1, 'tools/list'))
    const rejection = expect(promise).rejects.toThrow('closing')

    await forwarder.close()
    forwarder = null // already closed

    await rejection
  })

  it('handles partial stdout lines (buffered)', async () => {
    // Script that sends a response in two chunks with a delay between them
    const chunkedScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        try {
          const req = JSON.parse(line);
          if (req.id !== undefined) {
            const res = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} });
            // Send first half
            process.stdout.write(res.slice(0, 10));
            // Send rest after a small delay
            setTimeout(() => {
              process.stdout.write(res.slice(10) + '\\n');
            }, 20);
          }
        } catch {}
      });
    `
    forwarder = new StdioForwarder({ command: 'node', args: ['-e', chunkedScript] })
    await forwarder.start()

    const result = await forwarder.forward(makeRequest(1, 'ping'))
    expect(result.response.body).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
  })

  it('spawns the child with `env` spread over the proxy environment (issue #398)', async () => {
    // The child reports the option's variable and whether PATH survived the
    // spread: an option-only environment would lose PATH.
    const envScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        const res = { jsonrpc: '2.0', id: req.id, result: {
          probe: process.env.HELIO_TEST_PROBE ?? 'UNSET',
          hasPath: typeof process.env.PATH === 'string',
        } };
        process.stdout.write(JSON.stringify(res) + '\\n');
      });
    `
    forwarder = new StdioForwarder({
      command: process.execPath,
      args: ['-e', envScript],
      env: { HELIO_TEST_PROBE: 'from-options' },
    })
    await forwarder.start()

    const result = await forwarder.forward(makeRequest(1, 'ping'))
    expect(result.response.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { probe: 'from-options', hasPath: true },
    })
  })
})

// ---------------------------------------------------------------------------
// start(signal) (issue #299): a caller-owned abort during the spawn window
// ---------------------------------------------------------------------------

describe('StdioForwarder.start(signal)', () => {
  /** A child that appends its pid to a file on start and then ignores stdin EOF. */
  function spawnLogScript(logPath: string): string {
    return (
      `require('fs').appendFileSync(${JSON.stringify(logPath)}, String(process.pid) + '\\n'); ` +
      `for (const s of [process.stdin, process.stdout, process.stderr]) s.on('error', () => {}); ` +
      `process.stdin.resume(); setInterval(() => {}, 1000)`
    )
  }

  function pidsIn(logPath: string): number[] {
    if (!existsSync(logPath)) return []
    return readFileSync(logPath, 'utf-8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map(Number)
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('rejects at once on an already-aborted signal and spawns nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-stdio-abort-'))
    const logPath = join(dir, 'spawns.log')
    const forwarder = new StdioForwarder({
      command: 'node',
      args: ['-e', spawnLogScript(logPath)],
      retryDelayMs: 50,
    })
    const controller = new AbortController()
    controller.abort()
    try {
      await expect(forwarder.start(controller.signal)).rejects.toThrow(/aborted/)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(pidsIn(logPath)).toEqual([])
      await expect(forwarder.forward(makeRequest(1, 'ping'))).rejects.toThrow('not started')
    } finally {
      await forwarder.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('kills the child, rejects start and schedules no restart when aborted before spawn resolves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'helio-stdio-abort-'))
    const logPath = join(dir, 'spawns.log')
    const forwarder = new StdioForwarder({
      command: 'node',
      args: ['-e', spawnLogScript(logPath)],
      retryDelayMs: 50,
    })
    const controller = new AbortController()
    try {
      const start = forwarder.start(controller.signal)
      controller.abort()
      await expect(start).rejects.toThrow(/aborted/)
      // Past several retry delays: one spawn at most, and it is gone.
      await new Promise((resolve) => setTimeout(resolve, 400))
      const pids = pidsIn(logPath)
      expect(pids.length).toBeLessThanOrEqual(1)
      for (const pid of pids) {
        await vi.waitFor(
          () => {
            expect(alive(pid)).toBe(false)
          },
          { timeout: 3_000, interval: 20 },
        )
      }
      await expect(forwarder.forward(makeRequest(1, 'ping'))).rejects.toThrow('not started')
    } finally {
      await forwarder.close()
      for (const pid of pidsIn(logPath)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)
})

// ---------------------------------------------------------------------------
// Many clients on one child
// ---------------------------------------------------------------------------

/**
 * Answers `params.text` after `params.after` ms, and a cancelled call at once
 * with 'cancelled'. `params.ping` makes it send a request of its own first,
 * under the id it was called with. `received` answers with all it was sent.
 */
const SHARED_CHILD = `
  const received = [];
  const running = new Map();
  const send = (message) =>
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
  require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const req = JSON.parse(line);
    received.push(req);
    if (req.method === 'notifications/cancelled') {
      const id = req.params.requestId;
      if (!running.has(id)) return;
      clearTimeout(running.get(id));
      running.delete(id);
      send({ id, result: 'cancelled' });
      return;
    }
    if (req.id === undefined) return;
    if (req.method === 'exit') process.exit(1);
    if (req.method === 'received') return send({ id: req.id, result: received });
    const { after = 0, text = req.method, ping } = req.params ?? {};
    if (ping) send({ id: req.id, method: 'ping' });
    running.set(req.id, setTimeout(() => {
      running.delete(req.id);
      send({ id: req.id, result: text });
    }, after));
  });
`

describe('StdioForwarder with clients that share a child', () => {
  let forwarder: StdioForwarder
  const budget = new ResponseBudget({ largeShareBytes: 1_000_000 })

  beforeEach(async () => {
    forwarder = new StdioForwarder({
      command: process.execPath,
      args: ['-e', SHARED_CHILD],
      requestTimeoutMs: 1_000,
      retryDelayMs: 20,
    })
    await forwarder.start()
  })

  afterEach(async () => {
    await forwarder.close()
  })

  /** Forward the way a door does: with a session and a lease. */
  async function send(session: string | undefined, message: Partial<McpRequest>): Promise<unknown> {
    const { response } = await forwarder.forward({
      jsonrpc: '2.0',
      method: 'tools/call',
      responseLease: budget.lease(),
      ...(session !== undefined && { session: { id: session, source: 'header' } }),
      ...message,
    })
    return response.body
  }

  const received = async (): Promise<McpRequest[]> =>
    ((await send('probe', { id: 'probe', method: 'received' })) as { result: McpRequest[] }).result

  it.each([
    { first: 'a', afterA: 20, afterB: 200 },
    { first: 'b', afterA: 200, afterB: 20 },
  ])('gives two calls with one id their own answers, $first first', async ({ afterA, afterB }) => {
    const [a, b] = await Promise.all([
      send('a', { id: 1, params: { text: 'for a', after: afterA } }),
      send('b', { id: 1, params: { text: 'for b', after: afterB } }),
    ])
    expect(a).toEqual({ jsonrpc: '2.0', id: 1, result: 'for a' })
    expect(b).toEqual({ jsonrpc: '2.0', id: 1, result: 'for b' })
  })

  it('does not take a request of the server for an answer', async () => {
    expect(await send('a', { id: 1, params: { text: 'for a', ping: true, after: 50 } })).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: 'for a',
    })
  })

  it('passes a cancellation on under the id the child knows, from its own session only', async () => {
    const cancel = { method: 'notifications/cancelled', params: { requestId: 1, reason: 'r' } }
    const running = send('a', { id: 1, params: { text: 'for a', after: 900 } })
    await send('b', cancel)
    const before = await received()
    expect(before.map((message) => message.method)).toEqual(['tools/call', 'received'])

    await send('a', cancel)
    expect(await running).toEqual({ jsonrpc: '2.0', id: 1, result: 'cancelled' })
    const passedOn = (await received()).find((message) => message.method === cancel.method)
    expect(passedOn?.params).toEqual({ requestId: before[0]?.id, reason: 'r' })
  })

  it('treats a cancellation sent as a request no differently', async () => {
    const cancel = { id: 2, method: 'notifications/cancelled' }
    const running = send('a', { id: 1, params: { text: 'for a', after: 400 } })
    const [call] = await received()
    // Even a client that knows the id the child sees cannot name it.
    await expect(send('b', { ...cancel, params: { requestId: call?.id } })).rejects.toThrow(
      'names no waiting call',
    )
    await expect(send('b', { ...cancel, params: { requestId: 1 } })).rejects.toThrow(
      'names no waiting call',
    )
    expect(await running).toEqual({ jsonrpc: '2.0', id: 1, result: 'for a' })

    const own = send('a', { id: 1, params: { text: 'for a', after: 900 } })
    // The child does not answer the cancellation itself.
    const unanswered = expect(send('a', { ...cancel, params: { requestId: 1 } })).rejects.toThrow(
      'timed out',
    )
    expect(await own).toEqual({ jsonrpc: '2.0', id: 1, result: 'cancelled' })
    await unanswered
  })

  it('never uses an id again, also after the child restarted', async () => {
    const [before] = await received()
    await expect(send('a', { id: 'probe', method: 'exit' })).rejects.toThrow('timed out')
    const after = await received()
    expect(after).toHaveLength(1)
    // The count goes on where it was: one for the call that ended the child, one for this.
    expect(after[0]?.id).toBe(Number(before?.id) + 2)
  })

  it('sends a number whatever id the client chose', async () => {
    const ids = [null, 0, '', 'x-1']
    for (const id of ids) expect(await send('a', { id })).toMatchObject({ id })
    const sent = (await received()).map((message) => message.id)
    expect(sent).toHaveLength(ids.length + 1)
    for (const id of sent) expect(id).toEqual(expect.any(Number))
  })

  it('passes on the cancellation of a call made without a lease', async () => {
    const running = forwarder.forward({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { after: 900 },
    })
    await send(undefined, { method: 'notifications/cancelled', params: { requestId: 1 } })
    expect((await running).response.body).toEqual({ jsonrpc: '2.0', id: 1, result: 'cancelled' })
  })

  it("keeps Helio's own tools/list apart from a client's call and cancellation", async () => {
    const id = 'helio-prime-annotations'
    const own = listToolsInternal(forwarder)
    const client = send(undefined, { id, params: { text: 'for the client', after: 50 } })
    expect(await client).toEqual({ jsonrpc: '2.0', id, result: 'for the client' })
    expect(await own).toMatchObject({ response: { body: { id, result: 'tools/list' } } })

    const again = listToolsInternal(forwarder)
    await send(undefined, { method: 'notifications/cancelled', params: { requestId: id } })
    expect(await again).toMatchObject({ response: { body: { id, result: 'tools/list' } } })
    expect((await received()).map((message) => message.method)).not.toContain(
      'notifications/cancelled',
    )
  })
})

// ---------------------------------------------------------------------------
// The response limit
// ---------------------------------------------------------------------------

/**
 * Writes `params.write` to stdout, a chunk at a time with a pause between
 * them. `$ID` stands for the id the child received, `$FIRST` for the one of
 * its first request and `$PID` for the child's pid. `['a', n]` is n times
 * the text, and `{ line: n }` an answer padded to n bytes, id included.
 */
const SCRIPTED_CHILD = `
  const rl = require('readline').createInterface({ input: process.stdin });
  let first;
  rl.on('line', async (line) => {
    const req = JSON.parse(line);
    first ??= req.id;
    for (const text of req.params.write) {
      const [piece, times] = Array.isArray(text) ? text : [text, 1];
      let out;
      if (piece.line) {
        const open = '{"jsonrpc":"2.0","id":' + JSON.stringify(req.id) + ',"result":"';
        out = open + 'a'.repeat(piece.line - open.length - 2) + '"}';
      } else {
        out = piece.replaceAll('$ID', JSON.stringify(req.id)).replaceAll('$PID', process.pid);
        out = out.replaceAll('$FIRST', JSON.stringify(first));
      }
      await new Promise((resolve) => process.stdout.write(out.repeat(times), resolve));
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  });
`

describe('StdioForwarder response limit', () => {
  const LIMIT = 200_000
  const OPEN = '{"jsonrpc":"2.0","id":$ID,"result":"'
  const SMALL = '{"jsonrpc":"2.0","id":$ID,"result":"$PID"}\n'
  let forwarder: StdioForwarder
  let budget: ResponseBudget
  let logged: string[]

  async function start(
    options: { requestTimeoutMs?: number; largeShareBytes?: number } = {},
  ): Promise<void> {
    budget = new ResponseBudget({ largeShareBytes: options.largeShareBytes ?? 2 * LIMIT })
    forwarder = new StdioForwarder({
      command: process.execPath,
      args: ['-e', SCRIPTED_CHILD],
      requestTimeoutMs: options.requestTimeoutMs ?? 4_000,
      maxResponseBytes: LIMIT,
      responseBudget: budget,
    })
    await forwarder.start()
  }

  const call = async (
    id: number | string,
    write: ReadonlyArray<string | readonly [string, number] | { readonly line: number }>,
    lease?: ResponseLease,
  ): Promise<unknown> => {
    const request: McpRequest = { jsonrpc: '2.0', id, method: 'x', params: { write } }
    if (lease) request.responseLease = lease
    const { response } = await forwarder.forward(request)
    return (response.body as { result: unknown }).result
  }

  beforeEach(() => {
    logged = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await forwarder.close()
  })

  it('passes a line of exactly the limit', async () => {
    await start()
    const result = (await call(1, [{ line: LIMIT }, '\r\n'])) as string
    // All of the line but the frame around the text, whose id has up to ten digits.
    const frame = LIMIT - result.length - (OPEN.replace('$ID', '').length + '"}'.length)
    expect(frame).toBeGreaterThanOrEqual(1)
    expect(frame).toBeLessThanOrEqual(10)
  })

  it('fails the call whose line is one byte over, and the same child answers the next', async () => {
    await start()
    const pid = await call(1, [SMALL])
    await expect(call(2, [{ line: LIMIT + 1 }, '\n'])).rejects.toMatchObject({
      failureClass: 'upstream_response_too_large',
      limitBytes: LIMIT,
    })
    expect(await call(3, [SMALL])).toBe(pid)
    expect(budget.inFlight).toBe(0)
  })

  it('fails the call before its line ends when the id comes first', async () => {
    await start()
    // The line is never finished, so only its start can name the call.
    await expect(call('a-1', [OPEN, ['a', LIMIT * 2]])).rejects.toMatchObject({
      failureClass: 'upstream_response_too_large',
    })
  })

  it('finds an id that comes last', async () => {
    await start()
    await expect(
      call(1, ['{"jsonrpc":"2.0","result":"', ['a', LIMIT * 2], '","id":$ID}\n']),
    ).rejects.toMatchObject({ failureClass: 'upstream_response_too_large' })
    expect(logged).toEqual([])
  })

  it.each([
    ['first', OPEN + 'a'.repeat(LIMIT) + '"}\n'],
    ['last', '{"jsonrpc":"2.0","result":"' + 'a'.repeat(LIMIT) + '","id":$ID}\n'],
  ])('fails only the call it answers when another has the same id, id %s', async (_, tooLong) => {
    await start({ requestTimeoutMs: 1_500 })
    const failed = expect(call(1, [tooLong])).rejects.toMatchObject({
      failureClass: 'upstream_response_too_large',
    })
    expect(await call(1, ['', '', '', '', SMALL])).toMatch(/^\d+$/)
    await failed
  })

  it.each([
    [
      'id first',
      '{"jsonrpc":"2.0","id":$ID,"method":"ping","params":"' + 'a'.repeat(LIMIT) + '"}\n',
    ],
    [
      'id last',
      '{"jsonrpc":"2.0","method":"ping","params":"' + 'a'.repeat(LIMIT) + '","id":$ID}\n',
    ],
  ])('skips a request of the server that is too long, %s, and ends no call', async (_, ping) => {
    await start()
    expect(await call(1, [ping, SMALL])).toMatch(/^\d+$/)
    expect(logged).toEqual([])
  })

  it('lets the call time out, and says so once, when the id is at neither end', async () => {
    await start({ requestTimeoutMs: 700 })
    const middle = [
      '{"result":["',
      ['a', LIMIT],
      '"],"id":$ID,"x":"',
      ['b', LIMIT],
      '"}\n',
    ] as const
    await expect(call(1, middle)).rejects.toThrow('timed out')
    await expect(call(2, middle)).rejects.toThrow('timed out')
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain(`over the ${String(LIMIT)}-byte limit`)
    expect(await call(3, [SMALL])).toMatch(/^\d+$/)
  })

  it('survives an over-long line whose id is not valid JSON', async () => {
    await start({ requestTimeoutMs: 700 })
    await expect(
      call(1, ['{"jsonrpc":"2.0","id":007,"result":"', ['a', LIMIT * 2], '"}\n']),
    ).rejects.toThrow('timed out')
    await expect(
      call(2, ['{"jsonrpc":"2.0","result":"', ['a', LIMIT * 2], '","id":"\\q"}\n']),
    ).rejects.toThrow('timed out')
    expect(await call(3, [SMALL])).toMatch(/^\d+$/)
  })

  it('does not let the end of a dropped line fail a later call that reuses its id', async () => {
    await start()
    const dropped = call(1, [OPEN, ['a', LIMIT * 2], ['a', 10], ['a', 10], '","id":$ID}\n'])
    await expect(dropped).rejects.toMatchObject({ failureClass: 'upstream_response_too_large' })
    // Sent while the dropped line is still arriving.
    expect(await call(1, ['', '', '', '', '', SMALL])).toMatch(/^\d+$/)
  })

  it('hands the held bytes to the call, and holds nothing for one without a lease', async () => {
    await start()
    const lease = budget.lease()
    await call(1, [OPEN, ['a', 100_000], '"}\n'], lease)
    expect(budget.inFlight).toBeGreaterThan(100_000)
    lease.release()
    await call(2, [OPEN, ['a', 100_000], '"}\n'])
    expect(budget.inFlight).toBe(0)
  })

  it('waits for room, then reads everything that arrived meanwhile, in order', async () => {
    await start({ largeShareBytes: LIMIT })
    const other = budget.lease()
    await other.hold(LIMIT, LIMIT)
    const answered: number[] = []
    const large = call(1, [OPEN, ['a', 100_000], '"}\n']).then(() => answered.push(1))
    await vi.waitFor(() => {
      expect(budget.waiting).toBe(1)
    })
    const rest = [2, 3, 4].map((id) => call(id, [SMALL]).then(() => answered.push(id)))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(answered).toEqual([])
    // The child writes nothing after this: releasing is all that wakes the reader.
    other.release()
    await Promise.all([large, ...rest])
    expect(answered).toEqual([1, 2, 3, 4])
  })

  it('goes on with the lines behind one that failed to be handled', async () => {
    await start({ requestTimeoutMs: 700 })
    class Broken extends ResponseLease {
      override adopt(): void {
        throw new Error('broken lease')
      }
    }
    const first = call(1, [], new Broken(budget))
    const failed = expect(first).rejects.toThrow('timed out')
    // Both answers arrive in one chunk; handling the first one throws.
    expect(await call(2, ['{"jsonrpc":"2.0","id":$FIRST,"result":"x"}\n' + SMALL])).toMatch(/^\d+$/)
    await failed
    expect(logged.join('\n')).toContain('broken lease')
  })
})
