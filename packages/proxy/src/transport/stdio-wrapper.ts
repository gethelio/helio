import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'
import { PendingRequests } from '../mcp/pending-requests.js'
import { LineReader } from '../upstream/bounded-reader.js'
import type { LinePart } from '../upstream/bounded-reader.js'
import { MessageInbox } from '../upstream/message-inbox.js'
import { DEFAULT_MAX_RESPONSE_BYTES, ResponseBudget } from '../upstream/response-budget.js'
import { helioLogTag } from '../util/log-label.js'
import type { McpForwarder, McpRequest, McpResponse, ForwardResult } from '../mcp/types.js'

const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY_MS = 1000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const KILL_TIMEOUT_MS = 5000

/** Options for constructing a StdioForwarder. */
export interface StdioForwarderOptions {
  /** The command to spawn (e.g. "node", "python"). */
  command: string
  /** Arguments to pass to the command. */
  args?: string[]
  /**
   * Variables set in the child's environment on top of the proxy's own
   * (`{ ...process.env, ...env }`): an entry overrides the proxy, and the
   * proxy's `PATH` survives (issue #398).
   */
  env?: Record<string, string>
  /** Maximum number of auto-restart attempts on crash. */
  maxRetries?: number
  /** Delay in milliseconds between restart attempts. */
  retryDelayMs?: number
  /** Timeout in milliseconds for individual requests. */
  requestTimeoutMs?: number
  /** Largest accepted line of output, in bytes. Default: 8 MiB. */
  maxResponseBytes?: number
  /** Answer bytes in flight, shared with every other upstream and door. Default: its own. */
  responseBudget?: ResponseBudget
  /**
   * The operator-chosen upstream entry name (multi-upstream mode). Unset in
   * singular mode — the death line then keeps its bare `[helio]` tag.
   */
  upstreamName?: string
}

/**
 * Forward MCP requests to an upstream server via stdio.
 *
 * Spawns a child process and communicates using newline-delimited
 * JSON-RPC on stdin/stdout.
 */
export class StdioForwarder implements McpForwarder {
  private readonly command: string
  private readonly args: string[]
  private readonly env: Record<string, string> | undefined
  private readonly maxRetries: number
  private readonly retryDelayMs: number
  private readonly pending: PendingRequests
  private readonly logTag: string
  private readonly maxResponseBytes: number
  private readonly responseBudget: ResponseBudget

  private child: ChildProcess | null = null
  private retryCount = 0
  private dead = false
  private closing = false

  constructor(options: StdioForwarderOptions) {
    this.command = options.command
    this.args = options.args ?? []
    this.env = options.env
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
    this.pending = new PendingRequests(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    this.logTag = helioLogTag(options.upstreamName)
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.responseBudget =
      options.responseBudget ?? ResponseBudget.forMaxResponse(this.maxResponseBytes)
  }

  /**
   * Spawn the child process and set up event handlers. An optional caller
   * signal covers the spawn window (issue #299): an abort marks the forwarder
   * closing (so the child's exit schedules no restart), kills the child and
   * rejects; an already-aborted signal rejects without spawning. The signal
   * is a connect abort only: once `start()` has settled it is not read again,
   * and `close()` owns the child from there.
   */
  start(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      this.closing = true
      return Promise.reject(new Error('stdio forwarder start aborted'))
    }
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(this.env === undefined ? {} : { env: { ...process.env, ...this.env } }),
      })
      this.child = child

      let settled = false
      const onAbort = (): void => {
        this.closing = true
        const killTimer = setTimeout(() => {
          child.kill('SIGKILL')
        }, KILL_TIMEOUT_MS)
        killTimer.unref()
        child.once('close', () => {
          clearTimeout(killTimer)
        })
        child.kill('SIGTERM')
        if (!settled) {
          settled = true
          reject(new Error('stdio forwarder start aborted'))
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const settle = (): void => {
        settled = true
        signal?.removeEventListener('abort', onAbort)
      }

      this.readMessages(child.stdout)

      child.on('spawn', () => {
        this.retryCount = 0
        if (!settled) {
          settle()
          resolve()
        }
      })

      child.on('error', (err: Error) => {
        if (!settled) {
          settle()
          reject(err)
        }
      })

      child.on('close', () => {
        this.child = null
        if (!this.closing) {
          this.onUnexpectedExit()
        }
      })
    })
  }

  async forward(request: McpRequest): Promise<ForwardResult> {
    if (this.dead) {
      throw new Error('stdio forwarder is dead (max retries exceeded)')
    }
    const stdin = this.child?.stdin
    if (!stdin) {
      throw new Error('stdio forwarder not started')
    }

    const line = (message: McpRequest, id?: number): string => {
      // Build clean JSON-RPC body (strip MCP-level fields)
      const body: Record<string, unknown> = {
        jsonrpc: message.jsonrpc,
        method: message.method,
      }
      if (id !== undefined) body['id'] = id
      if (message.params !== undefined) body['params'] = message.params
      return JSON.stringify(body) + '\n'
    }

    const relayed = this.pending.toRelay(request)

    // Notifications (missing id) — fire and forget
    if (request.id === undefined || !relayed) {
      const start = performance.now()
      if (relayed) stdin.write(line(relayed))
      const durationMs = performance.now() - start
      const response: McpResponse = {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { jsonrpc: '2.0' },
      }
      return { response, durationMs }
    }

    const start = performance.now()
    const { wireId, response: answer } = this.pending.add({
      ...request,
      id: request.id,
    })
    stdin.write(line(relayed, wireId))

    const jsonRpcResponse = await answer
    const durationMs = performance.now() - start

    const response: McpResponse = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: jsonRpcResponse,
    }
    return { response, durationMs }
  }

  /** Gracefully close the child process. */
  close(): Promise<void> {
    this.closing = true
    this.pending.rejectAll(new Error('forwarder closing'))

    const child = this.child
    if (!child) {
      return Promise.resolve()
    }

    return new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL')
      }, KILL_TIMEOUT_MS)
      killTimer.unref()

      child.on('close', () => {
        clearTimeout(killTimer)
        this.child = null
        resolve()
      })

      child.kill('SIGTERM')
    })
  }

  /**
   * Read a child's stdout line by line. An answer that has to wait for room
   * pauses the stream, and what already arrived is read after it, in order.
   * Many calls share this stream, so nothing thrown over one line may leave
   * here: it would end the process, or strand the lines behind it.
   */
  private readMessages(stdout: Readable): void {
    const lines = new LineReader(this.maxResponseBytes)
    const inbox = new MessageInbox({
      pending: this.pending,
      budget: this.responseBudget,
      maxBytes: this.maxResponseBytes,
      logTag: this.logTag,
    })
    const chunks: Buffer[] = []
    let reading = false

    const fail = (error: unknown): void => {
      // eslint-disable-next-line no-console -- operational error logging
      console.error(`${this.logTag} Could not handle a line of stdio output: ${String(error)}`)
    }
    const handle = async (part: LinePart): Promise<void> => {
      try {
        const waiting = receive(inbox, part)
        if (!waiting) return
        stdout.pause()
        await waiting
      } catch (error) {
        fail(error)
      } finally {
        if (stdout.isPaused()) stdout.resume()
      }
    }
    const read = async (): Promise<void> => {
      if (reading) return
      reading = true
      for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
        try {
          for (const part of lines.push(chunk)) await handle(part)
        } catch (error) {
          // The splitter itself: it could not get the memory for a line.
          fail(error)
        }
      }
      reading = false
    }

    stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      void read()
    })
  }

  /** Handle unexpected child process exit (crash). */
  private onUnexpectedExit(): void {
    this.retryCount++
    if (this.retryCount <= this.maxRetries) {
      setTimeout(() => {
        if (!this.closing) {
          this.start().catch(() => {
            this.dead = true
            this.pending.rejectAll(new Error('stdio forwarder restart failed'))
          })
        }
      }, this.retryDelayMs)
    } else {
      this.dead = true
      // eslint-disable-next-line no-console -- operational error logging
      console.error(
        `${this.logTag} Stdio forwarder: max retries (${String(this.maxRetries)}) exceeded`,
      )
      this.pending.rejectAll(new Error('stdio forwarder is dead (max retries exceeded)'))
    }
  }
}

/** Hand one part of the output on. A returned promise means there is no room for it yet. */
function receive(inbox: MessageInbox, part: LinePart): Promise<void> | undefined {
  switch (part.kind) {
    case 'line':
      return part.bytes.length === 0 ? undefined : inbox.deliver(part.bytes)
    case 'overflow':
      inbox.overflowed(part.head)
      return undefined
    case 'dropped':
      inbox.dropped(part.tail)
      return undefined
  }
}
