/**
 * Upstream answers on their way to clients, over real sockets: who holds the
 * bytes and for how long, and which clients are closed for not reading.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { createApp, startServer } from '../server.js'
import type { ServerHandle } from '../server.js'
import { ResponseBudget } from '../upstream/response-budget.js'
import { ResponseDiscardedError } from '../upstream/discarded-response.js'
import type { ForwardResult, McpForwarder, McpRequest } from '../mcp/types.js'
import { makeConfig } from './helpers/test-utils.js'

const MIB = 1_024 * 1_024
const TICK_MS = 5

let handle: ServerHandle
let budget: ResponseBudget
let port: number
let logged: string[]
const sockets: Socket[] = []

beforeEach(() => {
  logged = []
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '))
  })
})

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await handle.close()
  vi.restoreAllMocks()
})

function answer(request: McpRequest, body: unknown): ForwardResult {
  return {
    response: { status: 200, headers: { 'content-type': 'application/json' }, body },
    durationMs: 0,
  }
}

/** Holds the answer on the request's lease, as every forwarder does. */
async function hold(request: McpRequest, bytes: number): Promise<ForwardResult> {
  await request.responseLease?.hold(bytes, bytes, request.signal)
  const result = 'a'.repeat(bytes)
  return answer(request, { jsonrpc: '2.0', id: request.id ?? null, result })
}

async function start(forward: McpForwarder['forward'], largeShareBytes = 64 * MIB): Promise<void> {
  budget = new ResponseBudget({ largeShareBytes, tickMs: TICK_MS })
  const config = makeConfig()
  handle = await startServer(createApp(config, { forward }, { responseBudget: budget }), config)
  port = (handle.server.address() as AddressInfo).port
}

const post = (id: number | undefined, path = '/mcp', signal?: AbortSignal): Promise<Response> =>
  fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'x' }),
    ...(signal && { signal }),
  })

/** Send a request and take nothing of the answer. */
function unreadPost(id: number): Socket {
  const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'x' })
  const socket = connect(port, '127.0.0.1')
  sockets.push(socket)
  socket.on('error', () => undefined)
  socket.pause()
  socket.write(
    `POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${String(body.length)}\r\n\r\n${body}`,
  )
  return socket
}

/** Open a legacy stream. Everything read so far is in `text()`. */
async function openStream(): Promise<{ socket: Socket; id: string; text: () => string }> {
  const socket = connect(port, '127.0.0.1')
  sockets.push(socket)
  socket.on('error', () => undefined)
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  socket.write('GET /sse HTTP/1.1\r\nHost: x\r\n\r\n')
  const text = (): string => Buffer.concat(chunks).toString()
  const id = await vi.waitFor(() => {
    const match = /sessionId=([0-9a-f-]+)/.exec(text())
    if (!match?.[1]) throw new Error('no endpoint yet')
    return match[1]
  })
  return { socket, id, text }
}

const released = (): Promise<void> =>
  vi.waitFor(() => {
    expect(budget.inFlight).toBe(0)
  })

describe('an answer over HTTP', () => {
  it.each([100, 3 * MIB])('of %s bytes arrives whole and is released when taken', async (size) => {
    await start((request) => hold(request, size))
    const res = await post(1)
    expect(res.headers.get('content-type')).toBe('application/json')
    const body = (await res.json()) as { id: number; result: string }
    expect(body.id).toBe(1)
    expect(body.result).toHaveLength(size)
    await released()
  })

  it('is held for as long as the client leaves it unread', async () => {
    await start((request) => hold(request, 20 * MIB))
    const socket = unreadPost(1)
    await vi.waitFor(() => {
      expect(budget.inFlight).toBeGreaterThan(20 * MIB)
    })
    await new Promise((resolve) => setTimeout(resolve, 300 * TICK_MS))
    expect(budget.inFlight).toBeGreaterThan(20 * MIB)
    expect(socket.destroyed).toBe(false)
    socket.destroy()
    await released()
  })

  it.each([
    ['an error', () => Promise.reject(new Error('upstream exploded')), 'upstream_forward_error'],
    [
      'a discarded answer',
      () => Promise.reject(ResponseDiscardedError.tooLarge(MIB)),
      'upstream_response_too_large',
    ],
    [
      'an answer nested too deeply',
      (request: McpRequest) =>
        Promise.resolve(
          answer(request, {
            jsonrpc: '2.0',
            id: request.id,
            result: JSON.parse('['.repeat(20_000) + ']'.repeat(20_000)) as unknown,
          }),
        ),
      'upstream_response_unserializable',
    ],
  ])('releases what %s held', async (_name, outcome, failureClass) => {
    await start(async (request) => {
      await request.responseLease?.hold(MIB, MIB)
      return outcome(request)
    })
    const res = await post(1)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { error: { data: { failure_class: string } } }
    expect(body.error.data.failure_class).toBe(failureClass)
    await released()
  })

  it('releases what a notification held', async () => {
    await start((request) => hold(request, MIB))
    expect((await post(undefined)).status).toBe(202)
    await released()
  })

  it('releases what a client that left had coming', async () => {
    let arrived = (): void => undefined
    const waiting = new Promise<void>((resolve) => (arrived = resolve))
    await start(async (request) => {
      await request.responseLease?.hold(MIB, MIB)
      arrived()
      await new Promise((resolve) => setTimeout(resolve, 50))
      return hold(request, MIB)
    })
    const client = new AbortController()
    const call = post(1, '/mcp', client.signal).catch(() => undefined)
    await waiting
    client.abort()
    await call
    await released()
  })
})

describe('clients that do not read', () => {
  it('are closed once others wait, and the ones waiting are answered', async () => {
    await start((request) => hold(request, 20 * MIB), 45 * MIB)
    const idle = [unreadPost(1), unreadPost(2)]
    const closed = idle.map((socket) => new Promise((resolve) => socket.on('close', resolve)))
    await vi.waitFor(() => {
      expect(budget.inFlight).toBeGreaterThan(40 * MIB)
    })
    const res = await post(3)
    expect(((await res.json()) as { result: string }).result).toHaveLength(20 * MIB)
    // A paused socket learns that it was closed only when it reads again.
    for (const socket of idle) socket.resume()
    await Promise.race(closed)
    expect(logged.filter((line) => line.includes('did not take its answer'))).toHaveLength(1)
    await released()
  })

  it('does not close one that reads slowly while others wait', async () => {
    await start((request) => hold(request, request.id === 1 ? 12 * MIB : MIB), 12 * MIB)
    const slow = unreadPost(1)
    let read = 0
    let ended = false
    slow.on('close', () => (ended = true))
    await vi.waitFor(() => {
      expect(budget.inFlight).toBeGreaterThan(12 * MIB)
    })
    const other = post(2)
    // Takes a little at a time, well past the 40 ticks an idle client gets.
    const timer = setInterval(() => {
      for (let i = 0; i < 4; i++) {
        const chunk = slow.read() as Buffer | null
        if (chunk) read += chunk.length
      }
    }, TICK_MS)
    await other.then((res) => res.arrayBuffer())
    await vi.waitFor(() => {
      expect(read).toBeGreaterThan(12 * MIB)
    })
    clearInterval(timer)
    expect(ended).toBe(false)
    expect(logged).toEqual([])
  })
})

describe('an answer on the legacy stream', () => {
  it('arrives whole, and two large ones never mix', async () => {
    await start((request) => hold(request, MIB))
    const stream = await openStream()
    await Promise.all([1, 2].map((id) => post(id, `/sse?sessionId=${stream.id}`)))
    // Chunk sizes of the HTTP framing sit between the slices.
    const plain = (): string => stream.text().replace(/\r\n[0-9a-f]+\r\n/g, '')
    await vi.waitFor(() => {
      expect(plain().match(/"\}\n\n/g)).toHaveLength(2)
    })
    const messages = [...plain().matchAll(/event: message\ndata: (.*)\n\n/g)].map(
      (match) => JSON.parse(match[1] ?? '') as { id: number; result: string },
    )
    expect(messages.map((message) => message.id).sort()).toEqual([1, 2])
    for (const message of messages) expect(message.result).toHaveLength(MIB)
    await released()
  })

  it('is released when its stream closes', async () => {
    await start((request) => hold(request, 10 * MIB))
    const stream = await openStream()
    stream.socket.pause()
    await Promise.all([1, 2].map((id) => post(id, `/sse?sessionId=${stream.id}`)))
    await vi.waitFor(() => {
      expect(budget.inFlight).toBeGreaterThan(20 * MIB)
    })
    stream.socket.destroy()
    await released()
  })

  it('is released when its stream closed before it came', async () => {
    let finish = (): void => undefined
    await start(async (request) => {
      await new Promise<void>((resolve) => (finish = resolve))
      return hold(request, MIB)
    })
    const stream = await openStream()
    const call = post(1, `/sse?sessionId=${stream.id}`)
    await new Promise((resolve) => setTimeout(resolve, 30))
    stream.socket.destroy()
    await new Promise((resolve) => setTimeout(resolve, 30))
    finish()
    expect((await call).status).toBe(202)
    await released()
  })

  it('ends the session of a client that does not read while others wait', async () => {
    await start((request) => hold(request, 20 * MIB), 25 * MIB)
    const stream = await openStream()
    stream.socket.pause()
    await post(1, `/sse?sessionId=${stream.id}`)
    await vi.waitFor(() => {
      expect(budget.inFlight).toBeGreaterThan(20 * MIB)
    })
    const res = await post(2)
    expect(((await res.json()) as { result: string }).result).toHaveLength(20 * MIB)
    expect((await post(3, `/sse?sessionId=${stream.id}`)).status).toBe(404)
    await released()
  })
})
