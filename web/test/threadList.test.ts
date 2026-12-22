import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/app/api'
import { createNewChatParams } from '@/runtime/newChatParams'
import { createThreadListAdapter } from '@/runtime/threadList'
import { fetchStub, session } from './events'

afterEach(() => vi.unstubAllGlobals())
const adapter = () => createThreadListAdapter(createNewChatParams())

describe('thread list', () => {
  it('list shows roots newest first', async () => {
    const calls = fetchStub([
      {
        status: 200,
        body: {
          sessions: [
            session('ses_b000000000001', { title: 'Green tea', updated_at: '2026-12-22T11:00:00Z' }),
            session('ses_a000000000001', { title: '', updated_at: '2026-12-21T09:30:00Z', archived_at: '2026-12-22T08:00:00Z' }),
          ],
          next: 'cur_1',
        },
      },
      { status: 200, body: { sessions: [session('ses_0000000000001', { title: 'Older', updated_at: '2026-12-01T00:00:00Z' })] } },
    ])
    expect(await adapter().list()).toEqual({
      threads: [
        { status: 'regular', remoteId: 'ses_b000000000001', title: 'Green tea', lastMessageAt: new Date('2026-12-22T11:00:00Z') },
        { status: 'archived', remoteId: 'ses_a000000000001', lastMessageAt: new Date('2026-12-21T09:30:00Z') },
      ],
      nextCursor: 'cur_1',
    })
    expect(await adapter().list({ after: 'cur_1' })).toEqual({
      threads: [{ status: 'regular', remoteId: 'ses_0000000000001', title: 'Older', lastMessageAt: new Date('2026-12-01T00:00:00Z') }],
    })
    // Roots only, archived ones too (each carries archived_at), in Core's order.
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', '/v1/sessions?roots=true&archived=true'],
      ['GET', '/v1/sessions?roots=true&archived=true&after=cur_1'],
    ])
  })

  it('delete removes the thread from the list', async () => {
    const calls = fetchStub([{ status: 204 }, { status: 404, body: { code: 'not_found', message: 'x' } }, { status: 503, body: { code: 'maintenance', message: 'x' } }])
    await adapter().delete('ses_a000000000001')
    // Already gone is gone.
    await adapter().delete('ses_a000000000001')
    await expect(adapter().delete('ses_a000000000001')).rejects.toBeInstanceOf(ApiError)
    expect(calls.map((c) => [c.method, c.url])).toEqual(Array(3).fill(['DELETE', '/v1/sessions/ses_a000000000001']))
  })

  it('rename, archive, unarchive and fetch', async () => {
    const s = session('ses_b000000000001', { title: 'Tea notes' })
    const calls = fetchStub([
      { status: 200, body: s },
      { status: 200, body: { ...s, archived_at: '2026-12-22T12:00:00Z' } },
      { status: 200, body: s },
      { status: 200, body: s },
    ])
    const a = adapter()
    await a.rename('ses_b000000000001', 'Tea notes')
    await a.archive('ses_b000000000001')
    await a.unarchive?.('ses_b000000000001')
    expect(await a.fetch('ses_b000000000001')).toEqual({ status: 'regular', remoteId: 'ses_b000000000001', title: 'Tea notes', lastMessageAt: new Date(s.updated_at) })
    expect(calls).toEqual([
      { url: '/v1/sessions/ses_b000000000001', method: 'PATCH', body: { title: 'Tea notes' } },
      { url: '/v1/sessions/ses_b000000000001/archive', method: 'POST', body: undefined },
      { url: '/v1/sessions/ses_b000000000001/unarchive', method: 'POST', body: undefined },
      { url: '/v1/sessions/ses_b000000000001', method: 'GET', body: undefined },
    ])
  })

  it("a title is Core's (P7): generateTitle streams it, with no model call", async () => {
    const calls = fetchStub([{ status: 200, body: session('ses_b000000000001', { title: 'What is in green tea' }) }, { status: 200, body: session('ses_c000000000001') }])
    const read = async (id: string) => {
      const chunks: { type: string; textDelta?: string }[] = []
      const reader = (await adapter().generateTitle(id, [])).getReader()
      for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value as { type: string; textDelta?: string })
      return chunks.flatMap((c) => (c.type === 'text-delta' ? [c.textDelta] : [])).join('')
    }
    expect(await read('ses_b000000000001')).toBe('What is in green tea')
    expect(await read('ses_c000000000001')).toBe('')
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', '/v1/sessions/ses_b000000000001'],
      ['GET', '/v1/sessions/ses_c000000000001'],
    ])
  })
})
