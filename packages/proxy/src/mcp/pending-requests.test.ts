import { describe, it, expect, vi, afterEach } from 'vitest'
import { PendingRequests } from './pending-requests.js'
import type { CallIdentity } from './pending-requests.js'
import { ResponseBudget } from '../upstream/response-budget.js'
import type { JsonRpcResponse, McpRequest } from './types.js'

const budget = new ResponseBudget({ largeShareBytes: 1_000_000 })

/** A call the way a door makes it: with a lease, and a session when it has one. */
function callOf(id: CallIdentity['id'], session?: string): CallIdentity {
  return {
    id,
    responseLease: budget.lease(),
    ...(session !== undefined && { session: { id: session, source: 'header' } }),
  }
}

function answer(id: string | number | null, text: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result: { text } }
}

describe('PendingRequests', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives each of two calls with the same id its own answer', async () => {
    const pending = new PendingRequests()
    const a = pending.add(callOf(1, 'a'))
    const b = pending.add(callOf(1, 'b'))

    expect(pending.size).toBe(2)
    expect(a.wireId).not.toBe(b.wireId)
    expect(pending.resolve(b.wireId, answer(b.wireId, 'for b'))).toBe(true)
    expect(pending.resolve(a.wireId, answer(a.wireId, 'for a'))).toBe(true)

    expect(await a.response).toEqual(answer(1, 'for a'))
    expect(await b.response).toEqual(answer(1, 'for b'))
    expect(pending.size).toBe(0)
  })

  it('gives every id back exactly as the client sent it', async () => {
    const pending = new PendingRequests()
    const ids = [1, '1', 0, '', null, 'abc', 1.5, -7]
    const calls = ids.map((id) => pending.add(callOf(id)))
    for (const { wireId } of calls) pending.resolve(wireId, answer(wireId, 'x'))

    const responses = await Promise.all(calls.map((call) => call.response))
    expect(responses.map((response) => response.id)).toEqual(ids)
  })

  it('returns false when resolving an unknown id', () => {
    const pending = new PendingRequests()
    pending.add(callOf(null)).response.catch(() => {})
    expect(pending.resolve(-1, answer(-1, 'x'))).toBe(false)
    expect(pending.resolve(null, answer(null, 'x'))).toBe(false)
    pending.rejectAll(new Error('cleanup'))
  })

  it('double-resolve is a no-op', async () => {
    const pending = new PendingRequests()
    const { wireId, response } = pending.add(callOf(1))

    expect(pending.resolve(wireId, answer(wireId, 'first'))).toBe(true)
    expect(pending.resolve(wireId, answer(wireId, 'second'))).toBe(false)

    expect(await response).toEqual(answer(1, 'first'))
  })

  it("rejects on timeout, naming the client's id", async () => {
    vi.useFakeTimers()
    const pending = new PendingRequests(100)
    const { response } = pending.add(callOf(1))

    vi.advanceTimersByTime(100)

    await expect(response).rejects.toThrow('request 1 timed out after 100ms')
    expect(pending.size).toBe(0)
  })

  it('drops the late answer to a call that timed out, also when its id is used again', async () => {
    vi.useFakeTimers()
    const pending = new PendingRequests(100)
    const first = pending.add(callOf(1, 'a'))
    const timedOut = expect(first.response).rejects.toThrow('timed out')
    vi.advanceTimersByTime(100)
    await timedOut

    const second = pending.add(callOf(1, 'a'))
    expect(pending.resolve(first.wireId, answer(first.wireId, 'late'))).toBe(false)
    pending.resolve(second.wireId, answer(second.wireId, 'own'))
    expect(await second.response).toEqual(answer(1, 'own'))
  })

  it('rejects only the call it is told to', async () => {
    const pending = new PendingRequests()
    const a = pending.add(callOf(1))
    const b = pending.add(callOf(1))

    expect(pending.reject(a.wireId, new Error('refused'))).toBe(true)
    await expect(a.response).rejects.toThrow('refused')
    pending.resolve(b.wireId, answer(b.wireId, 'for b'))
    expect(await b.response).toEqual(answer(1, 'for b'))
  })

  it('rejectAll rejects all pending requests', async () => {
    const pending = new PendingRequests()
    const calls = [1, 2, 3].map((id) => pending.add(callOf(id)).response)

    expect(pending.size).toBe(3)
    pending.rejectAll(new Error('shutdown'))

    for (const call of calls) await expect(call).rejects.toThrow('shutdown')
    expect(pending.size).toBe(0)
  })

  it('starts each instance at a different number, with room below 2^31', () => {
    const starts = Array.from({ length: 5 }, () => {
      const pending = new PendingRequests()
      const { wireId, response } = pending.add(callOf(1))
      response.catch(() => {})
      pending.rejectAll(new Error('cleanup'))
      return wireId
    })
    expect(new Set(starts).size).toBeGreaterThan(1)
    for (const start of starts) {
      expect(Number.isInteger(start)).toBe(true)
      expect(start).toBeGreaterThan(0)
      expect(start).toBeLessThanOrEqual(2 ** 30)
    }
  })

  it("moves the bytes held for an answer to its own call's lease", async () => {
    const own = new ResponseBudget({ largeShareBytes: 1_000_000 })
    const pending = new PendingRequests()
    const [leaseA, leaseB] = [own.lease(), own.lease()]
    const a = pending.add({ id: 1, responseLease: leaseA })
    const b = pending.add({ id: 1, responseLease: leaseB })
    const held = own.lease()
    await held.hold(200_000, 200_000)

    pending.resolve(a.wireId, answer(a.wireId, 'x'), held)
    held.release()
    leaseB.release()
    expect(own.inFlight).toBe(200_000)
    leaseA.release()
    expect(own.inFlight).toBe(0)

    pending.resolve(b.wireId, answer(b.wireId, 'x'))
    await Promise.all([a.response, b.response])
  })
})

describe('PendingRequests.translateCancellation', () => {
  function cancel(params: unknown, session?: string): McpRequest {
    return {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params,
      ...(session !== undefined && { session: { id: session, source: 'header' } }),
    }
  }

  function waiting(...calls: CallIdentity[]): { pending: PendingRequests; wireIds: number[] } {
    const pending = new PendingRequests()
    const wireIds = calls.map((call) => {
      const { wireId, response } = pending.add(call)
      response.catch(() => {})
      return wireId
    })
    return { pending, wireIds }
  }

  const pendings: PendingRequests[] = []
  const track = (made: ReturnType<typeof waiting>): ReturnType<typeof waiting> => {
    pendings.push(made.pending)
    return made
  }

  afterEach(() => {
    for (const pending of pendings.splice(0)) pending.rejectAll(new Error('cleanup'))
  })

  it("names the client's own waiting call by its wire id, and keeps the rest", () => {
    const { pending, wireIds } = track(waiting(callOf(1, 'a'), callOf(1, 'b')))
    const request = cancel({ requestId: 1, reason: 'enough' }, 'a')
    expect(pending.translateCancellation(request)).toEqual({
      ...request,
      params: { requestId: wireIds[0], reason: 'enough' },
    })
    expect(request.params).toEqual({ requestId: 1, reason: 'enough' })
  })

  it.each([0, '', null])('finds a call whose id is %j', (id) => {
    const { pending, wireIds } = track(waiting(callOf(id, 'a')))
    expect(pending.translateCancellation(cancel({ requestId: id }, 'a'))?.params).toEqual({
      requestId: wireIds[0],
    })
  })

  it('drops one from another session, or from a client without one', () => {
    const { pending } = track(waiting(callOf(1, 'a')))
    expect(pending.translateCancellation(cancel({ requestId: 1 }, 'b'))).toBeUndefined()
    expect(pending.translateCancellation(cancel({ requestId: 1 }))).toBeUndefined()
  })

  it('drops one that names no waiting call, the wire id included', () => {
    const { pending, wireIds } = track(waiting(callOf(1, 'a')))
    expect(pending.translateCancellation(cancel({ requestId: 2 }, 'a'))).toBeUndefined()
    expect(pending.translateCancellation(cancel({ requestId: wireIds[0] }, 'a'))).toBeUndefined()
  })

  it('drops one that names two waiting calls', () => {
    const { pending } = track(waiting(callOf(1, 'a'), callOf(1, 'a')))
    expect(pending.translateCancellation(cancel({ requestId: 1 }, 'a'))).toBeUndefined()
  })

  it('tells the number 1 from the string "1"', () => {
    const { pending, wireIds } = track(waiting(callOf(1, 'a'), callOf('1', 'a')))
    expect(pending.translateCancellation(cancel({ requestId: '1' }, 'a'))?.params).toEqual({
      requestId: wireIds[1],
    })
  })

  it.each([
    { params: undefined },
    { params: null },
    { params: [1] },
    { params: 'requestId' },
    { params: 1 },
    { params: {} },
    { params: { requestId: { id: 1 } } },
  ])('drops one that names no id at all: $params', ({ params }) => {
    const { pending } = track(waiting(callOf(1, 'a'), callOf(null, 'a')))
    expect(pending.translateCancellation(cancel(params, 'a'))).toBeUndefined()
  })

  it('passes on one between two clients that both send no session', () => {
    const { pending, wireIds } = track(waiting(callOf(1)))
    expect(pending.translateCancellation(cancel({ requestId: 1 }))?.params).toEqual({
      requestId: wireIds[0],
    })
  })

  it('finds a call that brought no lease', () => {
    const { pending, wireIds } = track(waiting({ id: 1 }))
    expect(pending.translateCancellation(cancel({ requestId: 1 }))?.params).toEqual({
      requestId: wireIds[0],
    })
  })

  it("never names one of Helio's own calls", () => {
    // No client may stop the tool list Helio reads.
    const { pending } = track(waiting({ id: 'helio-prime-annotations', internal: true }))
    expect(
      pending.translateCancellation(cancel({ requestId: 'helio-prime-annotations' })),
    ).toBeUndefined()
  })
})
