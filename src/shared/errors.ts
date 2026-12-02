import { Data } from 'effect'
import type { SerializedWorkerError } from './protocol.js'

export class BunExecutableNotFoundError extends Data.TaggedError('BunExecutableNotFoundError')<{
  readonly message: string
  readonly searchedPaths: readonly string[]
}> {}

export class WorkerStartupError extends Data.TaggedError('WorkerStartupError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class WorkerCrashedError extends Data.TaggedError('WorkerCrashedError')<{
  readonly message: string
  readonly exitCode?: number | null
  readonly signal?: string | null
}> {}

export class WorkerProtocolError extends Data.TaggedError('WorkerProtocolError')<{
  readonly message: string
}> {}

export class WebViewClosedError extends Data.TaggedError('WebViewClosedError')<{
  readonly message: string
  readonly sessionId?: string
}> {}

export class WebViewNavigationError extends Data.TaggedError('WebViewNavigationError')<{
  readonly message: string
  readonly url?: string
}> {}

export class WebViewActionError extends Data.TaggedError('WebViewActionError')<{
  readonly message: string
  readonly method?: string
  readonly code?: string
}> {}

export class WebViewTimeoutError extends Data.TaggedError('WebViewTimeoutError')<{
  readonly message: string
  readonly timeoutMs?: number
}> {}

export class WebViewAbortedError extends Data.TaggedError('WebViewAbortedError')<{
  readonly message: string
}> {}

export class InvalidArgumentsError extends Data.TaggedError('InvalidArgumentsError')<{
  readonly message: string
}> {}

export type WebViewError =
  | BunExecutableNotFoundError
  | WorkerStartupError
  | WorkerCrashedError
  | WorkerProtocolError
  | WebViewClosedError
  | WebViewNavigationError
  | WebViewActionError
  | WebViewTimeoutError
  | WebViewAbortedError
  | InvalidArgumentsError

export function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return String(error)
}

export function serializeWorkerError(error: unknown): SerializedWorkerError {
  if (typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string') {
    const message = 'message' in error && typeof error.message === 'string' ? error.message : error._tag
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    return { tag: error._tag, message, ...(code !== undefined ? { code } : {}) }
  }
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
    return { tag: error.name || 'WebViewActionError', message: error.message, ...(code !== undefined ? { code } : {}) }
  }
  return { tag: 'WebViewActionError', message: String(error) }
}

export function deserializeWorkerError(payload: SerializedWorkerError): WebViewError {
  switch (payload.tag) {
    case 'WebViewClosedError':
      return new WebViewClosedError({ message: payload.message })
    case 'WebViewNavigationError':
      return new WebViewNavigationError({ message: payload.message })
    case 'WebViewTimeoutError':
      return new WebViewTimeoutError({ message: payload.message })
    case 'WebViewAbortedError':
      return new WebViewAbortedError({ message: payload.message })
    case 'InvalidArgumentsError':
      return new InvalidArgumentsError({ message: payload.message })
    default:
      return new WebViewActionError({
        message: payload.message,
        ...(payload.code !== undefined ? { code: payload.code } : {}),
      })
  }
}
