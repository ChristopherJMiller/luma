import { decodeMe, type Me } from '@luma/protocol'
import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, CLIENT_COPY } from './api'

/** C1's return_to rule: a conversation, the profile, or home. Core applies it too. */
const RETURN_TO = /^\/(c\/ses_[0-9A-HJKMNP-TV-Z]{26}|profile)?$/

/** Where the sign-in button goes: Core's login, back to this page when Core would allow it. */
export function loginHref(path: string): string {
  return `/auth/login?return_to=${encodeURIComponent(RETURN_TO.test(path) ? path : '/')}`
}

export interface MeState {
  me: Me | null
  loading: boolean
  /** Any failure but sign-in: offline, Core down, a bad body. */
  error: ApiError | null
  retry: () => void
}

/** GET /v1/me. A 401 leaves me null with no error: the app shows sign-in. */
export function useMe(): MeState {
  const [state, setState] = useState<Omit<MeState, 'retry'>>({ me: null, loading: true, error: null })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setState((s) => ({ ...s, loading: true }))
    api<unknown>('/v1/me').then(
      (raw) => {
        if (!live) return
        try {
          setState({ me: decodeMe(raw), loading: false, error: null })
        } catch {
          setState({ me: null, loading: false, error: new ApiError(200, 'unknown', CLIENT_COPY.unknown) })
        }
      },
      (e: unknown) => {
        if (!live) return
        const err = e instanceof ApiError ? e : new ApiError(0, 'unknown', CLIENT_COPY.unknown)
        setState({ me: null, loading: false, error: err.code === 'unauthenticated' ? null : err })
      },
    )
    return () => {
      live = false
    }
  }, [attempt])
  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  return { ...state, retry }
}
