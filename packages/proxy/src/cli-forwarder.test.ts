import { describe, it, expect, vi, beforeEach } from 'vitest'

const upstreamCtor = vi.fn()
const sseCtor = vi.fn()
const streamableCtor = vi.fn()
const stdioCtor = vi.fn()

const stdioStart = vi.fn().mockResolvedValue(undefined)
const sseConnect = vi.fn().mockResolvedValue(undefined)

vi.mock('./transport/stdio-wrapper.js', () => ({
  StdioForwarder: class {
    start = stdioStart
    close = vi.fn().mockResolvedValue(undefined)
    constructor(opts: unknown) {
      stdioCtor(opts)
    }
  },
}))

vi.mock('./upstream/index.js', () => ({
  UpstreamForwarder: upstreamCtor,
  SseUpstreamForwarder: class {
    connect = sseConnect
    close = vi.fn().mockResolvedValue(undefined)
    constructor(opts: unknown) {
      sseCtor(opts)
    }
  },
  StreamableHttpForwarder: class {
    connect = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
    constructor(opts: unknown) {
      streamableCtor(opts)
    }
  },
}))

const { createForwarderFromConfig } = await import('./cli-forwarder.js')
const { makeConfig } = await import('./__tests__/helpers/test-utils.js')

describe('createForwarderFromConfig', () => {
  beforeEach(() => {
    upstreamCtor.mockClear()
    sseCtor.mockClear()
    streamableCtor.mockClear()
    stdioCtor.mockClear()
    stdioStart.mockClear()
    sseConnect.mockClear()
  })

  it('hands the connect signal to the sse connect and the stdio start (issue #299)', async () => {
    const signal = new AbortController().signal
    await createForwarderFromConfig(
      makeConfig({
        upstream: {
          url: 'http://upstream/sse',
          transport: 'sse',
          connect_timeout: '10s',
          request_timeout: '30s',
          max_response: '8mb',
        },
      }),
      undefined,
      { signal },
    )
    expect(sseConnect).toHaveBeenCalledWith(signal)

    await createForwarderFromConfig(
      makeConfig({
        upstream: {
          transport: 'stdio',
          command: 'node',
          args: [],
          request_timeout: '30s',
          max_response: '8mb',
        },
      }),
      undefined,
      { signal },
    )
    expect(stdioStart).toHaveBeenCalledWith(signal)
  })

  it('passes upstream.headers to the streamable-http forwarder', async () => {
    const config = makeConfig({
      upstream: {
        url: 'http://upstream/mcp',
        transport: 'streamable-http',
        request_timeout: '30s',
        max_response: '8mb',
        headers: { Authorization: 'Bearer t' },
      },
    })

    await createForwarderFromConfig(config)

    expect(streamableCtor).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { Authorization: 'Bearer t' } }),
    )
  })

  it('constructs a lifecycle-managed streamable-http forwarder', async () => {
    const url = 'http://upstream/mcp'
    const headers = { Authorization: 'Bearer t' }
    const config = makeConfig({
      upstream: {
        url,
        transport: 'streamable-http',
        request_timeout: '30s',
        max_response: '8mb',
        headers,
      },
    })

    const built = await createForwarderFromConfig(config)

    expect(streamableCtor).toHaveBeenCalledWith(expect.objectContaining({ url, headers }))
    expect(upstreamCtor).not.toHaveBeenCalled()

    // connect must have been awaited during construction
    const instance = built.forwarder as unknown as {
      connect: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
    }
    expect(instance.connect).toHaveBeenCalledOnce()

    // close on the returned handle must delegate to the instance's close
    expect(built.close).toBeDefined()
    await built.close?.()
    expect(instance.close).toHaveBeenCalledOnce()
  })

  it('passes upstream.headers to the sse forwarder', async () => {
    const config = makeConfig({
      upstream: {
        url: 'http://upstream/mcp',
        transport: 'sse',
        connect_timeout: '10s',
        request_timeout: '30s',
        max_response: '8mb',
        headers: { Authorization: 'Bearer t' },
      },
    })

    await createForwarderFromConfig(config)

    expect(sseCtor).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { Authorization: 'Bearer t' } }),
    )
  })

  it('tags the protocol-pin confirmation line with the upstream name (issue #294)', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(String(args[0]))
    })
    try {
      const config = makeConfig({
        upstream: {
          url: 'http://upstream/mcp',
          transport: 'streamable-http',
          request_timeout: '30s',
          max_response: '8mb',
          protocol_version: '2025-06-18',
        },
      })

      await createForwarderFromConfig(config, 'files')

      expect(logged).toContain(
        '[helio][files] Upstream MCP protocol version pinned: 2025-06-18 (upstream.protocol_version)',
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the protocol-pin confirmation line bare without an upstream name', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(String(args[0]))
    })
    try {
      const config = makeConfig({
        upstream: {
          url: 'http://upstream/mcp',
          transport: 'streamable-http',
          request_timeout: '30s',
          max_response: '8mb',
          protocol_version: '2025-06-18',
        },
      })

      await createForwarderFromConfig(config)

      expect(logged).toContain(
        '[helio] Upstream MCP protocol version pinned: 2025-06-18 (upstream.protocol_version)',
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('passes the upstream name into the stdio and streamable forwarder options (issue #294)', async () => {
    const streamable = makeConfig({
      upstream: {
        url: 'http://upstream/mcp',
        transport: 'streamable-http',
        request_timeout: '30s',
        max_response: '8mb',
      },
    })
    await createForwarderFromConfig(streamable, 'files')
    expect(streamableCtor).toHaveBeenCalledWith(expect.objectContaining({ upstreamName: 'files' }))

    const stdio = makeConfig({
      upstream: {
        transport: 'stdio',
        command: 'node',
        request_timeout: '30s',
        max_response: '8mb',
      },
    })
    await createForwarderFromConfig(stdio, 'github')
    expect(stdioCtor).toHaveBeenCalledWith(expect.objectContaining({ upstreamName: 'github' }))
  })

  it('passes upstream.env into the stdio forwarder options (issue #398)', async () => {
    const stdio = makeConfig({
      upstream: {
        transport: 'stdio',
        command: 'node',
        request_timeout: '30s',
        max_response: '8mb',
        env: { FILES_ROOT: '/tmp' },
      },
    })
    await createForwarderFromConfig(stdio, 'files')
    expect(stdioCtor).toHaveBeenCalledWith(expect.objectContaining({ env: { FILES_ROOT: '/tmp' } }))
  })
})
