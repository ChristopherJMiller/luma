import { decodeErrorInfo, ERROR_COPY, type ErrorCode } from '@luma/protocol'

/**
 * What the PWA meets without a C3 code: the auth layer's status-only 401 and
 * 403 (S41), no network, and anything else (a proxy's 502 page, a body that
 * is not ErrorInfo).
 */
export type ClientErrorCode = 'unauthenticated' | 'forbidden' | 'offline' | 'unknown'

export const CLIENT_COPY: Record<ClientErrorCode, string> = {
  unauthenticated: 'Your sign-in has ended. Sign in again to keep going.',
  forbidden: 'Luma refused that request. Reload the page and try again.',
  offline: "Luma can't be reached. Check your connection and try again.",
  unknown: 'Something went wrong. Try again.',
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | ClientErrorCode,
    /** What the person reads. */
    readonly copy: string,
  ) {
    super(`api: ${status} ${code}`)
    this.name = 'ApiError'
  }
}

const isErrorCode = (c: string): c is ErrorCode => Object.hasOwn(ERROR_COPY, c)
const PLACEHOLDER = /\{[^}]+\}/

/**
 * A failed response as an ApiError. 401 is always `unauthenticated`, so the
 * app shows sign-in whatever the body. A C3 code gets C3's exact copy; where
 * that copy has placeholders only Core can fill (`{max}`, `{pct}`,
 * `{resets_at}`), Core's `message` is the rendered copy (C1) and is used.
 * An unknown code from a newer Core (S37) shows Core's message.
 */
export function errorFrom(status: number, body: unknown): ApiError {
  if (status === 401) return new ApiError(401, 'unauthenticated', CLIENT_COPY.unauthenticated)
  let info: { code: string; message: string } | null = null
  try {
    info = decodeErrorInfo(body)
  } catch {
    info = null
  }
  if (info && isErrorCode(info.code)) {
    const template = ERROR_COPY[info.code]
    if (!PLACEHOLDER.test(template)) return new ApiError(status, info.code, template)
    return new ApiError(status, info.code, info.message !== '' ? info.message : CLIENT_COPY.unknown)
  }
  if (status === 403) return new ApiError(403, 'forbidden', CLIENT_COPY.forbidden)
  return new ApiError(status, 'unknown', info && info.message !== '' ? info.message : CLIENT_COPY.unknown)
}

/**
 * Same-origin JSON requests to Core. The session cookie rides along
 * (`credentials: 'same-origin'`). A request with a body gets
 * `Content-Type: application/json` unless it is FormData, whose multipart
 * type the browser sets; one without a body gets none (C1: the Origin check
 * is the CSRF control). Throws ApiError, `offline` when fetch itself fails.
 * A 204 or an empty body resolves to undefined.
 */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!path.startsWith('/') || path.startsWith('//')) throw new TypeError('api: the path must be same-origin, starting with one /')
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  const body = init.body
  if (body !== undefined && body !== null && !(body instanceof FormData) && !headers.has('content-type')) headers.set('content-type', 'application/json')
  let res: Response
  try {
    res = await fetch(path, { ...init, headers, credentials: 'same-origin' })
  } catch {
    throw new ApiError(0, 'offline', CLIENT_COPY.offline)
  }
  const text = await res.text().catch(() => '')
  let json: unknown
  if (text !== '' && (res.headers.get('content-type') ?? '').includes('json')) {
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
  }
  if (!res.ok) throw errorFrom(res.status, json)
  return (text === '' ? undefined : json) as T
}
