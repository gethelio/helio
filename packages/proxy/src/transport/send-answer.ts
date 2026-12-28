import type { Context } from 'hono'
import { SMALL_RESPONSE_BYTES } from '../upstream/response-budget.js'
import type { ResponseLease } from '../upstream/response-budget.js'

/** What is used of the Node response that the HTTP server puts on the context. */
interface Outgoing {
  readonly destroyed: boolean
  readonly destroy: () => unknown
  readonly once: (event: 'finish' | 'close', listener: () => void) => unknown
}

/** Cut an answer into the slices it is written in. */
export function* slicesOf(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += SMALL_RESPONSE_BYTES) {
    yield bytes.subarray(at, at + SMALL_RESPONSE_BYTES)
  }
}

/**
 * Answer an HTTP request with JSON text, keeping it counted on `lease` until
 * the client has taken it or left. A large answer goes out in slices, so a
 * client that is reading can be told from one that is not.
 */
export async function sendAnswer(
  c: Context,
  bytes: Buffer,
  lease: ResponseLease,
): Promise<Response> {
  c.header('content-type', 'application/json')
  // Absent when the app is called in process, where nothing is left to wait for.
  const outgoing = (c.env as { outgoing?: Outgoing } | undefined)?.outgoing
  if (!outgoing) {
    lease.release()
    return c.body(new Uint8Array(bytes), 200)
  }

  await lease.send(bytes.length, () => {
    outgoing.destroy()
  })
  const release = (): void => {
    lease.release()
  }
  outgoing.once('finish', release)
  outgoing.once('close', release)
  if (outgoing.destroyed) release()

  if (bytes.length <= SMALL_RESPONSE_BYTES) return c.body(new Uint8Array(bytes), 200)

  c.header('content-length', String(bytes.length))
  const slices = slicesOf(bytes)
  const stream = new ReadableStream<Uint8Array>(
    {
      // Asked for one slice at a time, once the client has room for it.
      pull(controller) {
        lease.progress()
        const slice = slices.next()
        if (slice.done === true) controller.close()
        else controller.enqueue(slice.value)
      },
    },
    { highWaterMark: 0 },
  )
  return c.body(stream, 200)
}
