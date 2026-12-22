import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/app/api'
import { interrupt, sendUserMessage } from '@/runtime/send'
import { ROOT, userMessage } from './events'

type Answer = (() => never) | { status: number; body: string; type?: string }
const calls: { url: string; method: string | undefined; body: unknown }[] = []
function answers(...as: Answer[]) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) })
    const a = as.shift()
    if (a === undefined) throw new Error('no answer left')
    if (typeof a === 'function') a()
    const { status, body, type = 'application/json' } = a as { status: number; body: string; type?: string }
    return new Response(body, { status, headers: { 'content-type': type } })
  })
}
const networkDown = () => {
  throw new TypeError('Failed to fetch')
}
afterEach(() => {
  vi.unstubAllGlobals()
  calls.length = 0
})

describe('send', () => {
  it('POST retry reuses client_id', async () => {
    const stored = userMessage('msg_user000001', 'Hello')
    answers(networkDown, { status: 502, body: '<html>Bad gateway</html>', type: 'text/html' }, { status: 201, body: JSON.stringify({ message: stored }) })
    const slept: number[] = []
    const ids = ['3f2a8c1e-0000-4000-8000-000000000001', '3f2a8c1e-0000-4000-8000-000000000002']
    const deps = { sleep: async (ms: number) => void slept.push(ms), newId: () => ids.shift() as string }
    expect(await sendUserMessage(ROOT, 'Hello', [], deps)).toEqual(stored)
    expect(slept).toEqual([1000, 2000])
    expect(calls.map((c) => [c.url, c.method])).toEqual(Array(3).fill([`/v1/sessions/${ROOT}/events`, 'POST']))
    const body = { type: 'user.message', client_id: '3f2a8c1e-0000-4000-8000-000000000001', content: [{ type: 'text', text: 'Hello' }], attachment_ids: [] }
    expect(calls.map((c) => c.body)).toEqual([body, body, body])

    // The next message is a new id.
    answers({ status: 201, body: JSON.stringify({ message: stored }) })
    await sendUserMessage(ROOT, 'Again', [], deps)
    expect(calls.at(-1)?.body).toEqual({ ...body, client_id: '3f2a8c1e-0000-4000-8000-000000000002', content: [{ type: 'text', text: 'Again' }] })
  })

  it('gives up after three retries, and never retries what Core refused', async () => {
    const deps = { sleep: async () => {}, newId: () => '3f2a8c1e-0000-4000-8000-000000000003' }
    answers(networkDown, networkDown, networkDown, networkDown)
    await expect(sendUserMessage(ROOT, 'Hello', [], deps)).rejects.toMatchObject({ code: 'offline' })
    expect(calls).toHaveLength(4)
    for (const [status, code] of [
      [409, 'busy'],
      [503, 'maintenance'],
      [402, 'budget_exhausted'],
    ] as const) {
      calls.length = 0
      answers({ status, body: JSON.stringify({ code, message: 'rendered' }) })
      const e = await sendUserMessage(ROOT, 'Hello', [], deps).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ApiError)
      expect([(e as ApiError).code, calls.length]).toEqual([code, 1])
    }
  })

  it('an answer without a message resolves to undefined', async () => {
    answers({ status: 200, body: '{}' })
    expect(await sendUserMessage(ROOT, 'Hello', [], { sleep: async () => {}, newId: () => 'x' })).toBeUndefined()
  })

  it('interrupt posts user.interrupt', async () => {
    answers({ status: 200, body: '{}' })
    await interrupt(ROOT)
    expect(calls).toEqual([{ url: `/v1/sessions/${ROOT}/events`, method: 'POST', body: { type: 'user.interrupt' } }])
  })
})
