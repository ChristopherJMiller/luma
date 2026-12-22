import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/app/api'
import { createNewChatParams, OFFERED_TIERS } from '@/runtime/newChatParams'
import { createThreadListAdapter } from '@/runtime/threadList'
import { fetchStub, session } from './events'
import { memoryStorage } from './storage-stub'

afterEach(() => vi.unstubAllGlobals())

describe('new-chat params', () => {
  it('initialize sends the chosen tier and incognito', async () => {
    vi.stubGlobal('localStorage', memoryStorage())
    const params = createNewChatParams()
    expect(params.get()).toEqual({ tier: 'fast', incognito: false })
    params.set({ tier: 'smart' })
    params.set({ incognito: true })
    const calls = fetchStub([{ status: 201, body: session('ses_new0000000001', { tier: 'smart', incognito: true }) }])
    expect(await createThreadListAdapter(params).initialize('__LOCALID_1')).toEqual({ remoteId: 'ses_new0000000001' })
    // No source: Core derives it (C1, S1).
    expect(calls).toEqual([{ url: '/v1/sessions', method: 'POST', body: { agent: 'luma', params: { tier: 'smart', incognito: true } } }])
  })

  it('incognito resets after a new chat; tier persists', async () => {
    const storage = memoryStorage({ 'luma.ui': JSON.stringify({ theme: 'dark' }) })
    vi.stubGlobal('localStorage', storage)
    const params = createNewChatParams()
    const seen: unknown[] = []
    const stop = params.subscribe(() => seen.push(params.get()))
    params.set({ tier: 'smart', incognito: true })
    // A refused create (503 maintenance) keeps the choice for the retry, and says why.
    fetchStub([{ status: 503, body: { code: 'maintenance', message: 'Luma is down for maintenance. Try again later.' } }])
    const err = await createThreadListAdapter(params)
      .initialize('__LOCALID_1')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).copy).toBe('Luma is down for maintenance. Try again later.')
    expect(params.get()).toEqual({ tier: 'smart', incognito: true })
    fetchStub([{ status: 201, body: session('ses_new0000000001') }])
    await createThreadListAdapter(params).initialize('__LOCALID_1')
    expect(params.get()).toEqual({ tier: 'smart', incognito: false })
    expect(seen).toEqual([
      { tier: 'smart', incognito: true },
      { tier: 'smart', incognito: false },
    ])
    stop()
    // The tier is in luma.ui beside the theme; incognito never is.
    expect(JSON.parse(storage.getItem('luma.ui') ?? '')).toEqual({ theme: 'dark', tier: 'smart' })
    expect(createNewChatParams().get()).toEqual({ tier: 'smart', incognito: false })
    params.set({ incognito: true })
    expect(seen).toHaveLength(2)
  })

  it('deep is never offered', () => {
    expect(OFFERED_TIERS).toEqual(['fast', 'smart'])
    vi.stubGlobal('localStorage', memoryStorage({ 'luma.ui': JSON.stringify({ tier: 'deep' }) }))
    const params = createNewChatParams()
    expect(params.get().tier).toBe('fast')
    params.set({ tier: 'deep' as never })
    expect(params.get().tier).toBe('fast')
  })
})
