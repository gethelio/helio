import { describe, it, expect } from 'vitest'
import { ResponseBudget, SMALL_RESPONSE_BYTES } from './response-budget.js'

const KIB = 1_024

/** A budget with a 200 KiB large share, a 64 KiB small share and a fast tick. */
function budget(log: (line: string) => void = () => undefined): ResponseBudget {
  return new ResponseBudget({
    largeShareBytes: 200 * KIB,
    smallShareBytes: 64 * KIB,
    tickMs: 2,
    log,
  })
}

/** Whether a promise is still pending once every ready callback has run. */
async function isPending(work: Promise<unknown>): Promise<boolean> {
  const pending = Symbol('pending')
  const settled = work.then(
    () => undefined,
    () => undefined,
  )
  const first = await Promise.race([
    settled,
    new Promise((resolve) => setImmediate(resolve, pending)),
  ])
  return first === pending
}

describe('ResponseBudget', () => {
  it('sizes the large share for two answers of the largest limit, and never below 64 MiB', () => {
    const MIB = 1_024 * 1_024
    expect(ResponseBudget.forMaxResponse(8 * MIB).largeShareBytes).toBe(64 * MIB)
    expect(ResponseBudget.forMaxResponse(64 * MIB).largeShareBytes).toBe(128 * MIB)
  })

  it('holds small answers in the small share and gives them back on release', async () => {
    const shared = budget()
    const lease = shared.lease()
    await lease.hold(10 * KIB, 100 * KIB)
    expect(shared.inFlight).toBe(10 * KIB)
    await lease.hold(20 * KIB, 100 * KIB)
    expect(shared.inFlight).toBe(20 * KIB)
    lease.release()
    lease.release()
    expect(shared.inFlight).toBe(0)
  })

  it('reserves the whole size for a large answer and shrinks to the real one', async () => {
    const shared = budget()
    const lease = shared.lease()
    await lease.hold(10 * KIB, 150 * KIB)
    await lease.hold(SMALL_RESPONSE_BYTES + 1, 150 * KIB)
    expect(shared.inFlight).toBe(150 * KIB)
    lease.settle(70 * KIB)
    expect(shared.inFlight).toBe(70 * KIB)
  })

  it('makes a large answer wait for room, first come first served', async () => {
    const shared = budget()
    const first = shared.lease()
    await first.hold(150 * KIB, 150 * KIB)
    const order: string[] = []
    const second = shared.lease()
    const third = shared.lease()
    const secondHeld = second.hold(90 * KIB, 90 * KIB).then(() => order.push('second'))
    // Small enough to fit beside the first, but it may not overtake.
    const thirdHeld = third.hold(40 * KIB + SMALL_RESPONSE_BYTES, 0).then(() => order.push('third'))
    expect(await isPending(secondHeld)).toBe(true)
    expect(shared.waiting).toBe(2)
    first.release()
    await Promise.all([secondHeld, thirdHeld])
    expect(order).toEqual(['second', 'third'])
  })

  it('queues a small answer for the large share once the small one is full', async () => {
    const shared = budget()
    const small = shared.lease()
    await small.hold(60 * KIB, 60 * KIB)
    const next = shared.lease()
    await next.hold(10 * KIB, 10 * KIB)
    expect(shared.inFlight).toBe(70 * KIB)
    next.release()
    small.release()
    expect(shared.inFlight).toBe(0)
  })

  it('never makes a large holder wait a second time', async () => {
    const shared = budget()
    const a = shared.lease()
    const b = shared.lease()
    await a.hold(100 * KIB, 100 * KIB)
    await b.hold(100 * KIB, 100 * KIB)
    const grown = a.hold(120 * KIB, 120 * KIB)
    expect(await isPending(grown)).toBe(false)
    expect(shared.inFlight).toBe(220 * KIB)
    a.release()
    b.release()
    expect(shared.inFlight).toBe(0)
  })

  it('grants an answer larger than the whole share once the share is empty', async () => {
    const shared = budget()
    const lease = shared.lease()
    await lease.hold(500 * KIB, 500 * KIB)
    lease.release()
    expect(shared.inFlight).toBe(0)
  })

  it('leaves the queue when the caller aborts, and keeps nothing', async () => {
    const shared = budget()
    const first = shared.lease()
    await first.hold(200 * KIB, 200 * KIB)
    const abort = new AbortController()
    const second = shared.lease()
    const held = second.hold(100 * KIB, 100 * KIB, abort.signal)
    const reason = new Error('client left')
    abort.abort(reason)
    await expect(held).rejects.toBe(reason)
    expect(shared.waiting).toBe(0)
    second.release()
    first.release()
    expect(shared.inFlight).toBe(0)
  })

  it('refuses to wait on a signal that has already fired', async () => {
    const shared = budget()
    const first = shared.lease()
    await first.hold(200 * KIB, 200 * KIB)
    await expect(
      shared.lease().hold(100 * KIB, 100 * KIB, AbortSignal.abort(new Error('gone'))),
    ).rejects.toThrow('gone')
    expect(shared.waiting).toBe(0)
  })

  it('leaves the queue when the lease is released while it waits', async () => {
    const shared = budget()
    const first = shared.lease()
    await first.hold(200 * KIB, 200 * KIB)
    const second = shared.lease()
    const held = second.hold(100 * KIB, 100 * KIB)
    second.release()
    await expect(held).rejects.toThrow('the call has already ended')
    first.release()
    expect(shared.inFlight).toBe(0)
  })

  it('takes nothing for an answer that arrives after its call ended', async () => {
    const shared = budget()
    const lease = shared.lease()
    lease.release()
    await expect(lease.hold(10, 10)).rejects.toThrow('the call has already ended')
    expect(lease.tryHold(10)).toBe(false)
    expect(shared.inFlight).toBe(0)
  })

  it('moves a hold between leases, and drops it when the target has ended', async () => {
    const shared = budget()
    const stream = shared.lease()
    await stream.hold(100 * KIB, 100 * KIB)
    const call = shared.lease()
    call.adopt(stream)
    stream.release()
    expect(shared.inFlight).toBe(100 * KIB)
    call.release()
    expect(shared.inFlight).toBe(0)

    const late = shared.lease()
    await late.hold(100 * KIB, 100 * KIB)
    call.adopt(late)
    expect(shared.inFlight).toBe(0)
  })

  it('moves a hold between two budgets without losing either count', async () => {
    const one = budget()
    const two = budget()
    const from = one.lease()
    await from.hold(100 * KIB, 100 * KIB)
    const to = two.lease()
    to.adopt(from)
    expect(one.inFlight).toBe(0)
    expect(two.inFlight).toBe(100 * KIB)
    to.release()
    expect(two.inFlight).toBe(0)
  })

  it('keeps an unread answer for as long as nobody waits', async () => {
    const shared = budget()
    let dropped = false
    const lease = shared.lease()
    await lease.send(150 * KIB, () => {
      dropped = true
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(dropped).toBe(false)
    lease.release()
  })

  it('drops a client that takes nothing for 40 ticks while others wait, and says so once', async () => {
    const lines: string[] = []
    const shared = budget((line) => lines.push(line))
    const dropped: number[] = []
    for (const n of [1, 2]) {
      await shared.lease().send(95 * KIB, () => dropped.push(n))
    }
    const waiting = shared.lease()
    await waiting.hold(200 * KIB, 200 * KIB)
    expect(dropped.sort()).toEqual([1, 2])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('did not take its answer')
    waiting.release()
    expect(shared.inFlight).toBe(0)
  })

  it('keeps a client that is still taking slices while others wait', async () => {
    const shared = budget()
    let dropped = false
    const reader = shared.lease()
    await reader.send(150 * KIB, () => {
      dropped = true
    })
    const reading = setInterval(() => {
      reader.progress()
    }, 1)
    const waiting = shared.lease()
    const held = waiting.hold(150 * KIB, 150 * KIB)
    await new Promise((resolve) => setTimeout(resolve, 150))
    clearInterval(reading)
    expect(dropped).toBe(false)
    reader.release()
    await held
    waiting.release()
  })

  it('drops a client that has not finished after 240 ticks however steadily it reads', async () => {
    const shared = budget()
    let dropped = false
    const reader = shared.lease()
    await reader.send(150 * KIB, () => {
      dropped = true
    })
    const reading = setInterval(() => {
      reader.progress()
    }, 1)
    const waiting = shared.lease()
    await waiting.hold(150 * KIB, 150 * KIB)
    clearInterval(reading)
    expect(dropped).toBe(true)
    waiting.release()
    expect(shared.inFlight).toBe(0)
  })

  it('goes on dropping and granting when a drop callback throws', async () => {
    const shared = budget()
    await shared.lease().send(150 * KIB, () => {
      throw new Error('socket already gone')
    })
    const waiting = shared.lease()
    await waiting.hold(150 * KIB, 150 * KIB)
    waiting.release()
    expect(shared.inFlight).toBe(0)
  })
})
