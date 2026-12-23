import type { PendingAttachment } from '@assistant-ui/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId } from '@/runtime/id'
import { sendUserMessage } from '@/runtime/send'
import { createLumaAttachments } from '@/runtime/attachments'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

afterEach(() => {
  vi.unstubAllGlobals()
})

// crypto.randomUUID exists only in a secure context. The e2e PWA (and any
// plain-http dev page but localhost) is not one: found by Task 28a's
// browser check, where every send threw before reaching Core.
function insecureContext() {
  const { getRandomValues } = globalThis.crypto
  vi.stubGlobal('crypto', { getRandomValues: getRandomValues.bind(globalThis.crypto) })
}

describe('newId', () => {
  it('is a random v4 UUID', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newId()))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(id).toMatch(UUID_V4)
  })

  it('works without crypto.randomUUID (an insecure context)', () => {
    insecureContext()
    expect(globalThis.crypto.randomUUID).toBeUndefined()
    expect(newId()).toMatch(UUID_V4)
  })

  it('a send in an insecure context reaches Core with a client_id', async () => {
    insecureContext()
    const bodies: unknown[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })
    await sendUserMessage('ses_1', 'hi', [])
    expect(bodies).toHaveLength(1)
    expect((bodies[0] as { client_id: string }).client_id).toMatch(UUID_V4)
  })

  it('an attachment added in an insecure context gets an id', async () => {
    insecureContext()
    const upload = async (f: File) => ({ id: 'att_0000000001', media_type: f.type, filename: f.name, size_bytes: 1 })
    const g = createLumaAttachments({ upload }).add({ file: new File(['x'], 'a.png', { type: 'image/png' }) })
    const states: PendingAttachment[] = []
    if (Symbol.asyncIterator in g) for await (const a of g) states.push(a)
    else states.push(await g)
    expect(states.length).toBeGreaterThan(0)
    for (const a of states) expect(a.id).toMatch(UUID_V4)
  })
})
