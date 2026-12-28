import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import {
  BodyBudget,
  createBodyGate,
  holdBodyUntil,
  jsonRpcRefusal,
  plainRefusal,
  SMALL_BODY_BYTES,
} from './body-gate.js'
import type { BodyGateOptions } from './body-gate.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LIMIT = 256 * 1_024
const LARGE = SMALL_BODY_BYTES + 1

/** A request that declares its length, as every non-chunked client does. */
function declared(bytes: number, declaredBytes: number | string = bytes): Request {
  return new Request('http://localhost/', {
    method: 'POST',
    body: 'x'.repeat(bytes),
    headers: { 'content-length': String(declaredBytes) },
  })
}

/** A request that streams its body in `chunks` and declares no length. */
function chunked(chunks: readonly number[], signal?: AbortSignal): Request {
  const pending = [...chunks]
  return new Request('http://localhost/', {
    method: 'POST',
    headers: { 'transfer-encoding': 'chunked' },
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const size = pending.shift()
        if (size === undefined) controller.close()
        else controller.enqueue(new Uint8Array(size).fill(120))
      },
    }),
    duplex: 'half',
    ...(signal && { signal }),
  } as RequestInit)
}

interface Harness {
  readonly app: Hono
  readonly budget: BodyBudget
  readonly lines: string[]
  /** Body length each admitted request showed its handler. */
  readonly seen: number[]
}

function harness(
  options: Partial<BodyGateOptions> = {},
  handler?: (app: Hono, seen: number[]) => void,
): Harness {
  const app = new Hono()
  const lines: string[] = []
  const seen: number[] = []
  const budget = options.budget ?? new BodyBudget(LIMIT * 2, SMALL_BODY_BYTES * 2)
  app.use(
    '*',
    createBodyGate({
      maxBytes: LIMIT,
      budget,
      label: '/test',
      refusalBody: plainRefusal,
      log: (line) => lines.push(line),
      ...options,
    }),
  )
  if (handler) handler(app, seen)
  else {
    app.post('/', async (c) => {
      seen.push((await c.req.text()).length)
      return c.text('ok')
    })
  }
  return { app, budget, lines, seen }
}

/** A handler that holds every request until `release` is called. */
function holding(options: Partial<BodyGateOptions> = {}): Harness & { release: () => void } {
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = harness(options, (app, seen) => {
    app.post('/', async (c) => {
      seen.push((await c.req.text()).length)
      await gate
      return c.text('ok')
    })
  })
  return { ...h, release }
}

const send = (app: Hono, request: Request): Promise<Response> =>
  Promise.resolve(app.request(request))

const until = (assertion: () => void): Promise<void> => vi.waitFor(assertion, { timeout: 2_000 })

// ---------------------------------------------------------------------------
// The limit
// ---------------------------------------------------------------------------

describe('createBodyGate limit', () => {
  it('admits a declared body of exactly the limit and refuses one byte more', async () => {
    const { app, seen } = harness()

    expect((await app.request(declared(LIMIT))).status).toBe(200)
    const refused = await app.request(declared(LIMIT + 1))

    expect(refused.status).toBe(413)
    expect(await refused.json()).toEqual({ error: 'request_body_too_large' })
    expect(seen).toEqual([LIMIT])
  })

  it('admits a chunked body of exactly the limit and refuses one byte more', async () => {
    const { app, seen } = harness()

    expect((await app.request(chunked([LIMIT / 2, LIMIT / 2]))).status).toBe(200)
    expect((await app.request(chunked([LIMIT / 2, LIMIT / 2, 1]))).status).toBe(413)
    expect(seen).toEqual([LIMIT])
  })

  it('stops reading a chunked body once it is past the limit', async () => {
    const { app } = harness()
    let produced = 0
    const endless = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          produced += 1
          controller.enqueue(new Uint8Array(LIMIT / 4))
        },
      }),
      duplex: 'half',
    } as RequestInit)

    expect((await app.request(endless)).status).toBe(413)
    expect(produced).toBeLessThan(10)
  })

  it('refuses from the declared length without reading the body', async () => {
    const { app, seen } = harness()
    const request = declared(10, LIMIT + 1)

    expect((await app.request(request)).status).toBe(413)
    expect(request.bodyUsed).toBe(false)
    expect(seen).toEqual([])
  })

  it.each(['1e9', '-1', 'ten', '0x10'])('refuses the unusable length %j', async (length) => {
    const { app, seen } = harness()

    expect((await app.request(declared(10, length))).status).toBe(413)
    expect(seen).toEqual([])
  })

  it('counts the bytes itself when a length sits beside chunked encoding', async () => {
    const { app } = harness()
    const request = new Request('http://localhost/', {
      method: 'POST',
      body: 'x'.repeat(LIMIT + 1),
      headers: { 'transfer-encoding': 'chunked', 'content-length': '1' },
    })

    expect((await app.request(request)).status).toBe(413)
  })

  it('counts the bytes itself when a body arrives with neither header', async () => {
    const { app } = harness()
    const request = new Request('http://localhost/', {
      method: 'POST',
      body: 'x'.repeat(LIMIT + 1),
    })
    expect(request.headers.has('content-length')).toBe(false)

    expect((await app.request(request)).status).toBe(413)
  })

  it('passes a request that has no body', async () => {
    const { app } = harness({}, (inner) => inner.get('/', (c) => c.text('read')))

    expect((await app.request('/')).status).toBe(200)
  })

  it('hands a chunked handler the same bytes and headers it was sent', async () => {
    const { app } = harness({}, (inner) =>
      inner.post('/', async (c) =>
        c.json({ body: await c.req.text(), tenant: c.req.header('x-tenant') }),
      ),
    )
    const res = await app.request(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'transfer-encoding': 'chunked', 'x-tenant': 'acme' },
        body: new Blob(['{"caf\u00e9":', '1}']).stream(),
        duplex: 'half',
      } as RequestInit),
    )

    expect(await res.json()).toEqual({ body: '{"caf\u00e9":1}', tenant: 'acme' })
  })

  it('keeps the abort signal of a chunked request', async () => {
    const client = new AbortController()
    let aborted = false
    const { app } = harness({}, (inner) =>
      inner.post('/', async (c) => {
        const { signal } = c.req.raw
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve()
          })
          client.abort()
        })
        return c.text('ok')
      }),
    )

    await app.request(chunked([10], client.signal))

    expect(aborted).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Refusal bodies
// ---------------------------------------------------------------------------

describe('refusal bodies', () => {
  it('answers a JSON-RPC door with an id-less error', async () => {
    const { app } = harness({ refusalBody: jsonRpcRefusal, budget: new BodyBudget(LIMIT, 1) })

    const tooLarge = await app.request(declared(LIMIT + 1))
    const overloaded = await app.request(declared(10))

    expect(tooLarge.status).toBe(413)
    expect(await tooLarge.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Request body too large' },
    })
    expect(overloaded.status).toBe(503)
    expect(overloaded.headers.get('retry-after')).toBe('1')
    expect(await overloaded.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Too many request bytes in flight, retry shortly' },
    })
  })

  it('answers 400 when a body cannot be read to its end', async () => {
    const { app, budget, lines } = harness({ refusalBody: jsonRpcRefusal })
    const broken = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked' },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10))
        },
        pull(controller) {
          controller.error(new Error('client went away'))
        },
      }),
      duplex: 'half',
    } as RequestInit)

    const res = await app.request(broken)

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'invalid JSON' },
    })
    expect(budget.inFlight).toBe(0)
    expect(lines).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Bytes in flight
// ---------------------------------------------------------------------------

describe('BodyBudget', () => {
  it('gives large bodies twice the limit and small ones a fixed 2 MiB', () => {
    const budget = BodyBudget.forMaxBody(LIMIT)
    const large = [budget.lease(), budget.lease(), budget.lease()]
    const small = Array.from({ length: 33 }, () => budget.lease())

    expect(large.map((lease) => lease.resize(LIMIT))).toEqual([true, true, false])
    expect(small.map((lease) => lease.resize(SMALL_BODY_BYTES))).toEqual([
      ...Array<boolean>(32).fill(true),
      false,
    ])
  })

  it('leaves a refused lease holding what it held before', () => {
    const budget = new BodyBudget(LARGE, 2_000)
    const lease = budget.lease()
    expect(lease.resize(2_000)).toBe(true)
    expect(lease.resize(2_001)).toBe(false)
    expect(budget.inFlight).toBe(2_000)

    lease.release()
    lease.release()
    expect(budget.inFlight).toBe(0)
  })

  it('counts a waiting call as 1 KiB at least, so about 2,000 can wait at once', () => {
    const budget = BodyBudget.forMaxBody(LIMIT)
    const admitted = Array.from({ length: 3_000 }, () => budget.lease().resize(60))
    expect(admitted.filter(Boolean)).toHaveLength(2_048)
  })
})

describe('createBodyGate budget', () => {
  it('refuses a body past its share and admits it once the share is free', async () => {
    const { app, budget, seen, release } = holding()
    const held = [send(app, declared(LIMIT)), send(app, declared(LIMIT))]
    await until(() => {
      expect(seen).toHaveLength(2)
    })

    const refused = await app.request(declared(LARGE))
    expect(refused.status).toBe(503)
    expect(await refused.json()).toEqual({ error: 'too_many_request_bytes_in_flight' })
    expect(budget.inFlight).toBe(LIMIT * 2)

    release()
    await Promise.all(held)
    expect(budget.inFlight).toBe(0)
    expect((await app.request(declared(LARGE))).status).toBe(200)
  })

  it('keeps the large and small shares apart, in both directions', async () => {
    const large = holding()
    const heldLarge = [send(large.app, declared(LIMIT)), send(large.app, declared(LIMIT))]
    await until(() => {
      expect(large.seen).toHaveLength(2)
    })
    const smallCall = large.app.request(declared(SMALL_BODY_BYTES))
    await until(() => {
      expect(large.seen).toHaveLength(3)
    })
    large.release()
    expect((await smallCall).status).toBe(200)
    await Promise.all(heldLarge)

    const small = holding()
    const heldSmall = [
      send(small.app, declared(SMALL_BODY_BYTES)),
      send(small.app, declared(SMALL_BODY_BYTES)),
    ]
    await until(() => {
      expect(small.seen).toHaveLength(2)
    })
    expect((await small.app.request(declared(1))).status).toBe(503)
    const largeCall = small.app.request(declared(LARGE))
    await until(() => {
      expect(small.seen).toHaveLength(3)
    })
    small.release()
    expect((await largeCall).status).toBe(200)
    await Promise.all(heldSmall)
  })

  it('moves a chunked body to the large share when it passes 64 KiB', async () => {
    // The small share is full to the byte, so the body can only be admitted
    // if its first 64 KiB are given back when it becomes a large one.
    const budget = new BodyBudget(LIMIT, SMALL_BODY_BYTES)
    const { app, seen, release } = holding({ budget })
    const growing = app.request(chunked([SMALL_BODY_BYTES, 1]))
    await until(() => {
      expect(seen).toEqual([LARGE])
    })
    expect(budget.inFlight).toBe(LARGE)

    const small = app.request(declared(SMALL_BODY_BYTES))
    await until(() => {
      expect(seen).toHaveLength(2)
    })
    release()
    expect((await growing).status).toBe(200)
    expect((await small).status).toBe(200)
    expect(budget.inFlight).toBe(0)
  })

  it('refuses a chunked body as soon as its share runs out', async () => {
    const budget = new BodyBudget(LARGE, SMALL_BODY_BYTES)
    const { app } = harness({ budget })

    expect((await app.request(chunked([SMALL_BODY_BYTES, 1, 1]))).status).toBe(503)
    expect(budget.inFlight).toBe(0)
  })

  it('releases on success, on both refusals and when the handler throws', async () => {
    const { app, budget } = harness({}, (inner) => {
      inner.onError((_err, c) => c.text('failed', 500))
      inner.post('/', async (c) => {
        if ((await c.req.text()).length === 10) throw new Error('handler failed')
        return c.text('ok')
      })
    })

    expect((await app.request(declared(20))).status).toBe(200)
    expect(budget.inFlight).toBe(0)
    expect((await app.request(declared(LIMIT + 1))).status).toBe(413)
    expect(budget.inFlight).toBe(0)
    expect((await app.request(chunked([LIMIT, 1]))).status).toBe(413)
    expect(budget.inFlight).toBe(0)
    expect((await app.request(declared(10))).status).toBe(500)
    expect(budget.inFlight).toBe(0)
  })

  it.each(['resolves', 'rejects'])(
    'keeps a body counted after its response until the held work %s',
    async (outcome) => {
      let settle = (): void => undefined
      const work = new Promise<void>((resolve, reject) => {
        settle = () => {
          if (outcome === 'resolves') resolve()
          else reject(new Error('upstream failed'))
        }
      })
      const { app, budget } = harness({}, (inner) =>
        inner.post('/', async (c) => {
          await c.req.text()
          holdBodyUntil(c, work)
          return c.body(null, 202)
        }),
      )

      expect((await app.request(declared(LARGE))).status).toBe(202)
      expect(budget.inFlight).toBe(LARGE)

      settle()
      await until(() => {
        expect(budget.inFlight).toBe(0)
      })
    },
  )

  it('applies only the limit when it is given no budget', async () => {
    const { app } = harness({ budget: undefined })

    expect((await app.request(declared(LIMIT))).status).toBe(200)
    expect((await app.request(declared(LIMIT + 1))).status).toBe(413)
  })
})

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

describe('createBodyGate logging', () => {
  it('logs the first refusal, then one line per 10 s with running counts', async () => {
    let now = 0
    const { app, lines } = harness({ now: () => now, budget: new BodyBudget(LIMIT, 1) })
    const tooLarge = async (): Promise<void> => {
      await app.request(declared(LIMIT + 1))
    }

    await tooLarge()
    expect(lines).toEqual([
      '[helio] /test refused a request body (413). So far: 1 over the 262144-byte limit, 0 while too many body bytes were in flight.',
    ])

    await tooLarge()
    await app.request(declared(10))
    now = 9_999
    await tooLarge()
    expect(lines).toHaveLength(1)

    now = 10_000
    await tooLarge()
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('4 over the 262144-byte limit, 1 while')
  })
})
