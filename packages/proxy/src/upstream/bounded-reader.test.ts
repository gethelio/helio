import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import {
  ByteBuffer,
  LineReader,
  idAtStart,
  idAtEnd,
  methodAtStart,
  readBounded,
} from './bounded-reader.js'
import type { LinePart } from './bounded-reader.js'
import { ResponseBudget } from './response-budget.js'
import { ResponseDiscardedError } from './discarded-response.js'

const LIMIT = 100_000

function newBudget(): ResponseBudget {
  return ResponseBudget.forMaxResponse(LIMIT)
}

/** A streamed Response of the given chunks, with no declared length. */
function chunked(chunks: readonly Uint8Array[], onCancel?: () => void): Response {
  let at = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[at++]
        if (chunk) controller.enqueue(chunk)
        else controller.close()
      },
      cancel() {
        onCancel?.()
      },
    }),
  )
}

async function withServer<T>(
  listener: RequestListener,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await run(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

// ---------------------------------------------------------------------------
// One whole body
// ---------------------------------------------------------------------------

describe('readBounded', () => {
  const read = async (res: Response): Promise<string> => {
    const lease = newBudget().lease()
    try {
      return await readBounded(res, { maxBytes: LIMIT, lease })
    } finally {
      lease.release()
    }
  }

  it('reads a declared body of exactly the limit and refuses one byte more', async () => {
    await withServer(
      (req, res) => {
        const body = Buffer.alloc(req.url === '/over' ? LIMIT + 1 : LIMIT, 97)
        res.writeHead(200, { 'content-length': body.length })
        res.end(body)
      },
      async (url) => {
        expect(await read(await fetch(url))).toHaveLength(LIMIT)
        await expect(read(await fetch(`${url}over`))).rejects.toThrow(ResponseDiscardedError)
      },
    )
  })

  it('reads a chunked body of exactly the limit and refuses one byte more', async () => {
    const half = Buffer.alloc(LIMIT / 2, 97)
    expect(await read(chunked([half, half]))).toHaveLength(LIMIT)
    await expect(read(chunked([half, half, Buffer.from('a')]))).rejects.toMatchObject({
      failureClass: 'upstream_response_too_large',
      limitBytes: LIMIT,
    })
  })

  it('refuses a declared body over the limit without reading it', async () => {
    let cancelled = false
    const res = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
      { headers: { 'content-length': String(LIMIT + 1) } },
    )
    await expect(read(res)).rejects.toThrow(ResponseDiscardedError)
    expect(cancelled).toBe(true)
  })

  it('counts a compressed body after decompression, whatever length it declares', async () => {
    await withServer(
      (req, res) => {
        const plain = Buffer.alloc(req.url === '/over' ? LIMIT * 40 : LIMIT, 97)
        const body = gzipSync(plain)
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length })
        res.end(body)
      },
      async (url) => {
        expect(await read(await fetch(url))).toHaveLength(LIMIT)
        await expect(read(await fetch(`${url}over`))).rejects.toThrow(ResponseDiscardedError)
      },
    )
  })

  it('stops an endless body at the limit and cancels the upstream', async () => {
    let cancelled = false
    const endless = Array.from({ length: 1_000 }, () => Buffer.alloc(10_000, 97))
    await expect(
      read(
        chunked(endless, () => {
          cancelled = true
        }),
      ),
    ).rejects.toThrow(ResponseDiscardedError)
    expect(cancelled).toBe(true)
  })

  it('does not trust a declared length smaller than what arrives', async () => {
    const res = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.alloc(LIMIT, 97))
          controller.enqueue(Buffer.from('b'))
          controller.close()
        },
      }),
      { headers: { 'content-length': '10' } },
    )
    await expect(read(res)).rejects.toThrow(ResponseDiscardedError)
  })

  it('keeps characters whole when every chunk is one byte', async () => {
    const text = '{"a":"héllo → 🌞"}'
    const bytes = Array.from(Buffer.from(text), (byte) => Uint8Array.of(byte))
    expect(await read(chunked(bytes))).toBe(text)
  })

  it('drops a leading byte order mark, as Response.text() does', async () => {
    expect(await read(chunked([Buffer.from('\uFEFF{}')]))).toBe('{}')
  })

  it('reads an answer without a body as empty', async () => {
    expect(await read(new Response(null, { status: 204 }))).toBe('')
  })

  it('leaves the lease holding the real size', async () => {
    const budget = newBudget()
    const lease = budget.lease()
    await readBounded(chunked([Buffer.alloc(70_000, 97), Buffer.alloc(10, 97)]), {
      maxBytes: LIMIT,
      lease,
    })
    expect(budget.inFlight).toBe(70_010)
    lease.release()
  })

  it('cancels the upstream when the wait for room is aborted', async () => {
    const budget = new ResponseBudget({ largeShareBytes: LIMIT })
    const other = budget.lease()
    await other.hold(LIMIT, LIMIT)
    const abort = new AbortController()
    let cancelled = false
    const reading = readBounded(
      chunked([Buffer.alloc(70_000, 97), Buffer.alloc(1, 97)], () => {
        cancelled = true
      }),
      { maxBytes: LIMIT, lease: budget.lease(), signal: abort.signal },
    )
    setTimeout(() => {
      abort.abort(new Error('timed out'))
    }, 20)
    await expect(reading).rejects.toThrow('timed out')
    expect(cancelled).toBe(true)
    expect(budget.waiting).toBe(0)
  })

  it('reports a body cut off mid-way as an error, not as a short answer', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    server.on('request', (_req, res) => {
      res.writeHead(200, { 'content-length': 50 })
      res.write('half')
      setTimeout(() => res.destroy(), 10)
    })
    await expect(read(await fetch(`http://127.0.0.1:${String(port)}/`))).rejects.toThrow()
    connect(port, '127.0.0.1')
      .on('error', () => undefined)
      .destroy()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
})

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

describe('LineReader', () => {
  const lines = (parts: Iterable<LinePart>): string[] =>
    [...parts].map((part) => (part.kind === 'line' ? part.bytes.toString() : part.kind))

  it('yields a line of exactly the limit and skips one byte more', () => {
    const reader = new LineReader(10)
    expect(lines(reader.push(Buffer.from('0123456789\n01234567890\nafter\n')))).toEqual([
      '0123456789',
      'overflow',
      'dropped',
      'after',
    ])
  })

  it('does not count the carriage return of a CRLF line', () => {
    const reader = new LineReader(10)
    expect(lines(reader.push(Buffer.from('0123456789\r\n01234567890\r\nok\r\n')))).toEqual([
      '0123456789',
      'overflow',
      'dropped',
      'ok',
    ])
  })

  it('reassembles lines from single bytes, multi-byte characters included', () => {
    const reader = new LineReader(100)
    const seen: string[] = []
    for (const byte of Buffer.from('héllo 🌞\nnext\n')) {
      seen.push(...lines(reader.push(Uint8Array.of(byte))))
    }
    expect(seen).toEqual(['héllo 🌞', 'next'])
  })

  it('reports an over-long line once at the limit and once at its end, with both ends', () => {
    const reader = new LineReader(1_000)
    const parts: LinePart[] = []
    parts.push(...reader.push(Buffer.from(`HEAD${'a'.repeat(2_000)}`)))
    expect(parts.map((part) => part.kind)).toEqual(['overflow'])
    for (let i = 0; i < 100; i++) parts.push(...reader.push(Buffer.from('b'.repeat(1_000))))
    expect(parts).toHaveLength(1)
    parts.push(...reader.push(Buffer.from('TAIL\nnext\n')))
    expect(parts.map((part) => part.kind)).toEqual(['overflow', 'dropped', 'line'])
    const [overflow, dropped] = parts
    expect(overflow?.kind === 'overflow' && overflow.head.toString()).toMatch(/^HEADa+$/)
    expect(dropped?.kind === 'dropped' && dropped.tail.toString()).toMatch(/^b+TAIL$/)
    expect(dropped?.kind === 'dropped' && dropped.tail.length).toBe(256)
  })

  it('holds nothing of a line that never ends', () => {
    const reader = new LineReader(1_000)
    for (let i = 0; i < 1_000; i++) void [...reader.push(Buffer.alloc(1_000, 97))]
    expect(reader.held).toBe(0)
  })

  it('scans each byte once however many chunks a line arrives in', () => {
    // Rescanning what is buffered makes this quadratic: minutes, not milliseconds.
    const reader = new LineReader(8 * 1_024 * 1_024)
    const chunk = Buffer.alloc(64, 97)
    const start = performance.now()
    for (let i = 0; i < 100_000; i++) void [...reader.push(chunk)]
    const [line] = [...reader.push(Buffer.from('\n'))]
    expect(line?.kind === 'line' && line.bytes.length).toBe(6_400_000)
    expect(performance.now() - start).toBeLessThan(5_000)
  })
})

// ---------------------------------------------------------------------------
// Ids at either end
// ---------------------------------------------------------------------------

describe('idAtStart and idAtEnd', () => {
  const start = (text: string): string | undefined => idAtStart(Buffer.from(text))
  const end = (text: string): string | undefined => idAtEnd(Buffer.from(text))

  it('reads a leading id, numeric or string, with or without jsonrpc first', () => {
    expect(start('{"jsonrpc":"2.0","id":7,"result":{')).toBe('7')
    expect(start('{ "jsonrpc" : "2.0" , "id" : "a\\"b" , "result":')).toBe('a"b')
    expect(start('{"id":-3,"jsonrpc":"2.0","result":')).toBe('-3')
  })

  it('reads a trailing id, with or without jsonrpc after it', () => {
    expect(end('...}],"id":7}')).toBe('7')
    expect(end('...]},"id":"é1","jsonrpc":"2.0"}\r')).toBe('é1')
  })

  it('does not take an id that belongs to something nested', () => {
    expect(start('{"jsonrpc":"2.0","result":{"id":5,')).toBeUndefined()
    expect(end('"result":{"a":1,"id":5}}')).toBeUndefined()
    expect(end('"text":"x,\\"id\\":5}"}')).toBeUndefined()
  })

  it('treats an id no JSON parser accepts as no id', () => {
    expect(start('{"jsonrpc":"2.0","id":007,"result":')).toBeUndefined()
    expect(start('{"jsonrpc":"2.0","id":"\\x",')).toBeUndefined()
    expect(end(',"id":"\\q"}')).toBeUndefined()
  })
})

describe('methodAtStart', () => {
  const start = (text: string): boolean => methodAtStart(Buffer.from(text))

  it('sees a method behind nothing but the version and the id', () => {
    expect(start('{"method":"ping","params":')).toBe(true)
    expect(start('{"jsonrpc":"2.0","method":"ping",')).toBe(true)
    expect(start(' { "jsonrpc" : "2.0" , "id" : "a\\"b" , "method" : "ping"')).toBe(true)
    expect(start('{"id":7,"jsonrpc":"2.0","method":"ping"')).toBe(true)
  })

  it('does not take one that belongs to something nested, or to a string', () => {
    expect(start('{"jsonrpc":"2.0","id":7,"result":{"method":"ping",')).toBe(false)
    expect(start('{"jsonrpc":"2.0","id":"x,\\"method\\":","result":')).toBe(false)
    expect(start('{"jsonrpc":"2.0","id":7,"result":"method":')).toBe(false)
  })
})

describe('ByteBuffer', () => {
  it('never allocates past its cap, or past a declared size', () => {
    const buffer = new ByteBuffer(1_000)
    for (let i = 0; i < 1_000; i++) buffer.add(Uint8Array.of(97))
    expect(buffer.capacity).toBeLessThanOrEqual(1_000)
    expect(buffer.take().toString()).toBe('a'.repeat(1_000))
    expect(buffer.size).toBe(0)
  })
})
