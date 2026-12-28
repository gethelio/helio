import type { McpResponse } from '../mcp/types.js'
import { readBounded } from './bounded-reader.js'
import type { BoundedReadOptions } from './bounded-reader.js'

/**
 * Parse a native fetch Response into an McpResponse.
 *
 * Reads the full body, up to the limit it is given, as JSON when the content-type indicates JSON,
 * otherwise falls back to plain text. Captures all response headers
 * and preserves the full body for later audit capture.
 */
export async function parseUpstreamResponse(
  res: Response,
  options: BoundedReadOptions,
): Promise<McpResponse> {
  const headers: Record<string, string> = {}
  res.headers.forEach((value, key) => {
    headers[key] = value
  })

  const contentType = res.headers.get('content-type') ?? ''
  const text = await readBounded(res, options)
  let body: unknown = text
  if (contentType.includes('application/json')) {
    try {
      body = JSON.parse(text)
    } catch {
      // Upstream claimed JSON but sent an invalid body: keep the raw text.
    }
  }

  return { status: res.status, headers, body }
}
