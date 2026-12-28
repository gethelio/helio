/** Why an answer the upstream gave never reached the client. */
export type DiscardReason = 'upstream_response_too_large' | 'upstream_response_unserializable'

/**
 * The upstream answered and Helio discarded the answer. Unlike a failure to
 * forward, the tool may already have acted, so this must never read as a
 * refusal or as a call that did not happen.
 */
export class ResponseDiscardedError extends Error {
  readonly failureClass: DiscardReason
  /** The limit the answer exceeded, in bytes. Unset when size was not the reason. */
  readonly limitBytes?: number

  private constructor(failureClass: DiscardReason, message: string, limitBytes?: number) {
    super(message)
    this.name = 'ResponseDiscardedError'
    this.failureClass = failureClass
    if (limitBytes !== undefined) this.limitBytes = limitBytes
  }

  /** The answer is larger than `upstream.max_response`. */
  static tooLarge(limitBytes: number): ResponseDiscardedError {
    return new ResponseDiscardedError(
      'upstream_response_too_large',
      `upstream response discarded: larger than the ${String(limitBytes)}-byte limit ` +
        '(upstream.max_response)',
      limitBytes,
    )
  }

  /** The answer cannot be written as JSON again, which in practice means it is nested too deeply. */
  static unserializable(): ResponseDiscardedError {
    return new ResponseDiscardedError(
      'upstream_response_unserializable',
      'upstream response discarded: nested too deeply to relay',
    )
  }
}

/** The JSON-RPC error message of every discarded answer. */
export const DISCARDED_MESSAGE = 'upstream response discarded'

/**
 * The `error.data` a client gets for a discarded answer. Never `blocked`: no
 * rule refused the call, and it was forwarded. DTO: snake_case.
 */
export function discardedResponseData(error: ResponseDiscardedError): Record<string, unknown> {
  return {
    failure_class: error.failureClass,
    failure_reason: error.message,
    forwarded: true,
    retry_allowed: false,
    ...(error.limitBytes !== undefined && { limit_bytes: error.limitBytes }),
    suggestion:
      'The call reached the tool and may have taken effect. Ask for less data; ' +
      'do not repeat it blindly.',
  }
}

/**
 * Serialize an answer once, for the client and the audit trail alike. V8
 * parses nesting far deeper than it can write back, and gives up by throwing.
 */
export function serializeAnswer(body: unknown): Buffer {
  let text: string | undefined
  try {
    // Undefined for a body that is itself undefined, which the type hides.
    text = JSON.stringify(body) as string | undefined
  } catch {
    throw ResponseDiscardedError.unserializable()
  }
  return Buffer.from(text ?? 'null')
}
