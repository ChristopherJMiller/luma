import { ERROR_COPY, type ErrorCode } from '@luma/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, CLIENT_COPY, errorFrom } from '../src/app/api'
import { loginHref } from '../src/app/auth'

const calls: { url: string; init: RequestInit }[] = []
function answer(status: number, body: string, contentType = 'application/json') {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(status === 204 ? null : body, { status, headers: { 'content-type': contentType } })
  })
}
afterEach(() => {
  vi.unstubAllGlobals()
  calls.length = 0
})
const thrown = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x)
  expect(e).toBeInstanceOf(ApiError)
  const a = e as ApiError
  return { status: a.status, code: a.code, copy: a.copy }
}

describe('api', () => {
  it('api maps 401 to unauthenticated, whatever the body', async () => {
    answer(401, 'Unauthorized', 'text/plain; charset=utf-8')
    expect(await thrown(api('/v1/me'))).toEqual({ status: 401, code: 'unauthenticated', copy: CLIENT_COPY.unauthenticated })
    answer(401, JSON.stringify({ code: 'not_found', message: 'x' }))
    expect((await thrown(api('/v1/me'))).code).toBe('unauthenticated')
  })

  it('api maps error codes to ERROR_COPY', async () => {
    for (const code of Object.keys(ERROR_COPY) as ErrorCode[]) {
      const template = ERROR_COPY[code]
      // Core renders the copy; where it has placeholders, its filled-in message is what the person reads.
      const rendered = template.replace('{max}', '100').replace('{pct}', '80').replace('{resets_at, local date}', 'January 1')
      answer(409, JSON.stringify({ code, message: `${rendered}` }))
      const e = await thrown(api('/v1/x', { method: 'POST', body: '{}' }))
      expect(e, code).toEqual({ status: 409, code, copy: rendered })
    }
    // Without placeholders, the copy is the PWA's own C3 text, not whatever Core said.
    expect(errorFrom(409, { code: 'busy', message: 'Something else.' }).copy).toBe(ERROR_COPY.busy)
    expect(errorFrom(400, { code: 'pdf_too_long', message: 'That PDF has more than 100 pages, the most Luma reads in this mode.' }).copy).toBe(
      'That PDF has more than 100 pages, the most Luma reads in this mode.',
    )
  })

  it('an unknown code shows Core’s message; status-only and unreadable errors get the client copy', () => {
    expect(errorFrom(400, { code: 'brand_new_code', message: 'A newer Core says this.' })).toMatchObject({ code: 'unknown', copy: 'A newer Core says this.' })
    expect(errorFrom(403, undefined)).toMatchObject({ status: 403, code: 'forbidden', copy: CLIENT_COPY.forbidden })
    expect(errorFrom(415, undefined)).toMatchObject({ code: 'unknown', copy: CLIENT_COPY.unknown })
    expect(errorFrom(502, { code: 'busy' })).toMatchObject({ code: 'unknown', copy: CLIENT_COPY.unknown })
  })

  it('a network failure is offline', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(await thrown(api('/v1/me'))).toEqual({ status: 0, code: 'offline', copy: CLIENT_COPY.offline })
  })

  it('api sends JSON content type on unsafe methods with a body, and none without one', async () => {
    answer(200, '{"ok":true}')
    expect(await api('/v1/sessions', { method: 'POST', body: JSON.stringify({ agent_id: 'luma' }) })).toEqual({ ok: true })
    answer(204, '')
    expect(await api('/v1/sessions/ses_x/archive', { method: 'POST' })).toBeUndefined()
    await api('/v1/attachments', { method: 'POST', body: new FormData() })
    await api('/v1/me')
    const h = calls.map((c) => new Headers(c.init.headers))
    expect(h.map((x) => x.get('content-type'))).toEqual(['application/json', null, null, null])
    expect(calls.map((c) => [c.url, c.init.credentials])).toEqual([
      ['/v1/sessions', 'same-origin'],
      ['/v1/sessions/ses_x/archive', 'same-origin'],
      ['/v1/attachments', 'same-origin'],
      ['/v1/me', 'same-origin'],
    ])
  })

  it('api refuses another origin', async () => {
    answer(200, '{}')
    await expect(api('https://evil.example/v1/me')).rejects.toThrow(TypeError)
    await expect(api('//evil.example/v1/me')).rejects.toThrow(TypeError)
    expect(calls).toEqual([])
  })
})

describe('sign-in', () => {
  it('returns to a conversation or the profile, and anywhere else to home (C1)', () => {
    expect(loginHref('/c/ses_01J9ZQ3M5K7N8P2R4T6V8W0XYA')).toBe('/auth/login?return_to=%2Fc%2Fses_01J9ZQ3M5K7N8P2R4T6V8W0XYA')
    expect(loginHref('/profile')).toBe('/auth/login?return_to=%2Fprofile')
    for (const p of ['/', '//evil.example', '/c/ses_short', '/v1/me', 'https://evil.example/']) expect(loginHref(p)).toBe('/auth/login?return_to=%2F')
  })
})
