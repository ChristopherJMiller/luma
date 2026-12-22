import type { AppendMessage, PendingAttachment } from '@assistant-ui/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLumaAttachments, type Upload } from '@/runtime/attachments'
import { sendAppended } from '@/runtime/send'
import { fetchStub, ROOT } from './events'

afterEach(() => vi.unstubAllGlobals())

describe('onNew', () => {
  it('onNew sends attachment_ids', async () => {
    let n = 0
    const upload: Upload = async (f) => ({ id: `att_000000000${++n}`, media_type: f.type, filename: f.name, size_bytes: 1 })
    const a = createLumaAttachments({ upload, newId: () => `local-${n}` })
    const complete = async (name: string, type: string) => {
      const states: PendingAttachment[] = []
      for await (const s of a.add({ file: new File(['x'], name, { type }) }) as AsyncGenerator<PendingAttachment>) states.push(s)
      return a.send(states.at(-1) as PendingAttachment)
    }
    const attachments = [await complete('leaf.png', 'image/png'), await complete('recipe.pdf', 'application/pdf')]
    const m = { role: 'user', content: [{ type: 'text', text: 'What are these?' }], attachments, parentId: null, sourceId: null, runConfig: undefined } as unknown as AppendMessage
    const calls = fetchStub([{ status: 201, body: {} }])
    await sendAppended(ROOT, m, { newId: () => '3f2a8c1e-0000-4000-8000-0000000000bb' })
    expect(calls).toEqual([
      {
        url: `/v1/sessions/${ROOT}/events`,
        method: 'POST',
        body: {
          type: 'user.message',
          client_id: '3f2a8c1e-0000-4000-8000-0000000000bb',
          content: [{ type: 'text', text: 'What are these?' }],
          attachment_ids: ['att_0000000001', 'att_0000000002'],
        },
      },
    ])
  })
})
