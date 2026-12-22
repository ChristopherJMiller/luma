import type { PendingAttachment } from '@assistant-ui/react'
import { type Attachment, ERROR_COPY, MAX_ATTACHMENT_BYTES } from '@luma/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, CLIENT_COPY, errorFrom } from '@/app/api'
import { attachmentIdsOf, createLumaAttachments, refusalsOf, type Upload } from '@/runtime/attachments'
import { fetchStub } from './events'

afterEach(() => vi.unstubAllGlobals())

/** A File with any size, without allocating it. */
function file(name: string, type: string, size = 2048): File {
  const f = new File(['x'], name, { type })
  Object.defineProperty(f, 'size', { value: size })
  return f
}
const stored = (id: string, media_type: string, filename: string): Attachment => ({ id, media_type, filename, size_bytes: 2048 })
async function all(g: ReturnType<ReturnType<typeof createLumaAttachments>['add']>): Promise<PendingAttachment[]> {
  const out: PendingAttachment[] = []
  if (!(Symbol.asyncIterator in g)) return [await g]
  for await (const a of g) out.push(a)
  return out
}
const statuses = (as: PendingAttachment[]) => as.map((a) => a.status)
let n = 0
const newId = () => `local-${++n}`

describe('attachments', () => {
  it('over 20 MB is refused without upload', async () => {
    const upload = vi.fn<Upload>(async (f) => stored('att_0000000001', f.type, f.name))
    const a = createLumaAttachments({ upload, newId })
    const big = file('video.pdf', 'application/pdf', MAX_ATTACHMENT_BYTES + 1)
    const refused = await all(a.add({ file: big }))
    expect(statuses(refused)).toEqual([{ type: 'incomplete', reason: 'error', message: 'That file is over 20 MB.' }])
    expect(upload).not.toHaveBeenCalled()
    const ok = await all(a.add({ file: file('scan.pdf', 'application/pdf', MAX_ATTACHMENT_BYTES) }))
    expect(upload).toHaveBeenCalledTimes(1)
    expect(ok.at(-1)?.status).toEqual({ type: 'requires-action', reason: 'composer-send' })
  })

  it('upload yields progress then requires-action with the server id', async () => {
    const upload: Upload = async (f, onProgress) => {
      onProgress(0.5)
      onProgress(1)
      return { ...stored('att_0000000001', 'image/jpeg', f.name), width: 640, height: 480 }
    }
    const photo = file('garden.jpg', 'image/jpeg')
    const states = await all(createLumaAttachments({ upload, newId: () => 'local-photo' }).add({ file: photo }))
    expect(statuses(states)).toEqual([
      { type: 'running', reason: 'uploading', progress: 0 },
      { type: 'running', reason: 'uploading', progress: 0.5 },
      { type: 'running', reason: 'uploading', progress: 1 },
      { type: 'requires-action', reason: 'composer-send' },
    ])
    // assistant-ui needs one id for every state; the server's id travels in the part's URL.
    expect(new Set(states.map((s) => s.id))).toEqual(new Set(['local-photo']))
    expect(states.at(-1)).toEqual({
      id: 'local-photo',
      type: 'image',
      name: 'garden.jpg',
      contentType: 'image/jpeg',
      file: photo,
      status: { type: 'requires-action', reason: 'composer-send' },
      content: [{ type: 'image', image: '/v1/attachments/att_0000000001', filename: 'garden.jpg' }],
    })
    expect(attachmentIdsOf(states.slice(-1))).toEqual(['att_0000000001'])
  })

  it('server error codes show their copy', async () => {
    const failing = (e: unknown): Upload => async () => {
      throw e
    }
    const copyOf = async (e: unknown) => {
      const states = await all(createLumaAttachments({ upload: failing(e), newId, sleep: async () => {} }).add({ file: file('x.png', 'image/png') }))
      const last = states.at(-1)?.status
      return last?.type === 'incomplete' ? last.message : `not refused: ${JSON.stringify(last)}`
    }
    expect(await copyOf(errorFrom(413, { code: 'image_too_large', message: 'rendered' }))).toBe(ERROR_COPY.image_too_large)
    expect(await copyOf(errorFrom(413, { code: 'attachment_too_large', message: 'rendered' }))).toBe('That file is over 20 MB.')
    expect(await copyOf(errorFrom(415, { code: 'unsupported_attachment', message: 'rendered' }))).toBe('Luma can read photos, PDFs and text files.')
    // pdf_too_long's copy has {max}: Core's message is the rendered copy.
    expect(await copyOf(errorFrom(413, { code: 'pdf_too_long', message: 'That PDF has more than 100 pages, the most Luma reads in this mode.' }))).toBe(
      'That PDF has more than 100 pages, the most Luma reads in this mode.',
    )
    expect(await copyOf(new ApiError(0, 'offline', CLIENT_COPY.offline))).toBe(CLIENT_COPY.offline)
    expect(await copyOf(new TypeError('boom'))).toBe(CLIENT_COPY.unknown)
    // The composer lists each refusal with its file's name; uploads in progress and uploaded files are not refusals.
    const shown = refusalsOf([
      { name: 'scan.pdf', status: { type: 'incomplete', reason: 'error', message: 'That file is over 20 MB.' } },
      { name: 'leaf.png', status: { type: 'running', reason: 'uploading', progress: 0.5 } },
      { name: 'menu.pdf', status: { type: 'requires-action', reason: 'composer-send' } },
      { name: 'old.png', status: { type: 'complete' } },
      { name: 'odd.txt', status: { type: 'incomplete', reason: 'error' } },
    ])
    expect(shown).toEqual(['scan.pdf: That file is over 20 MB.', `odd.txt: ${CLIENT_COPY.unknown}`])
  })

  it('send maps image to an image part and pdf to a file part', async () => {
    const upload: Upload = async (f) => stored(f.type === 'image/png' ? 'att_0000000001' : 'att_0000000002', f.type === '' ? 'text/plain' : f.type, f.name)
    const a = createLumaAttachments({ upload, newId })
    const done = async (f: File) => a.send((await all(a.add({ file: f }))).at(-1) as PendingAttachment)
    const png = await done(file('leaf.png', 'image/png'))
    expect([png.status, png.type, png.content]).toEqual([{ type: 'complete' }, 'image', [{ type: 'image', image: '/v1/attachments/att_0000000001', filename: 'leaf.png' }]])
    const pdf = await done(file('recipe card.pdf', 'application/pdf'))
    expect([pdf.status, pdf.type, pdf.content]).toEqual([
      { type: 'complete' },
      'file',
      [{ type: 'file', filename: 'recipe card.pdf', data: '/v1/attachments/att_0000000002', mimeType: 'application/pdf', sourceType: 'url' }],
    ])
    // A .md file has no browser type; Core sniffs it as text.
    const md = await done(file('notes.md', ''))
    expect(md.content?.[0]).toEqual({ type: 'file', filename: 'notes.md', data: '/v1/attachments/att_0000000002', mimeType: 'text/plain', sourceType: 'url' })
    // A refused attachment stops the send with its own copy, which assistant-ui shows on it.
    const refused = (await all(a.add({ file: file('huge.pdf', 'application/pdf', MAX_ATTACHMENT_BYTES + 1) }))).at(-1) as PendingAttachment
    await expect(a.send(refused)).rejects.toThrow(/^That file is over 20 MB\.$/)
  })

  it('remove calls DELETE', async () => {
    const calls = fetchStub([{ status: 204 }, { status: 204 }, { status: 204 }])
    let finish: (a: Attachment) => void = () => {}
    let aborted = false
    const upload: Upload = (f, _p, signal) =>
      new Promise((ok) => {
        signal?.addEventListener('abort', () => (aborted = true))
        finish = ok
      })
    const quick: Upload = async (f) => stored('att_0000000001', f.type, f.name)
    const a = createLumaAttachments({ upload: quick, newId })
    const uploaded = (await all(a.add({ file: file('leaf.png', 'image/png') }))).at(-1) as PendingAttachment
    await a.remove(uploaded)
    expect(calls).toEqual([{ url: '/v1/attachments/att_0000000001', method: 'DELETE', body: undefined }])
    // Removed while uploading: the upload is aborted, and if it lands anyway it is deleted.
    const slow = createLumaAttachments({ upload, newId: () => 'local-slow' })
    const it = slow.add({ file: file('big.png', 'image/png') }) as AsyncGenerator<PendingAttachment>
    const first = (await it.next()).value as PendingAttachment
    const rest = it.next()
    await slow.remove(first)
    expect(aborted).toBe(true)
    finish(stored('att_0000000009', 'image/png', 'big.png'))
    await rest
    await vi.waitFor(() => expect(calls.at(-1)).toEqual({ url: '/v1/attachments/att_0000000009', method: 'DELETE', body: undefined }))
    // The composer stops reading a removed file's states (return() at a progress yield): a late landing is still deleted.
    let land: (a: Attachment) => void = () => {}
    let tick: ((f: number) => void) | undefined
    const stuck = createLumaAttachments({
      upload: (_f, p) => {
        tick = p
        return new Promise((ok) => (land = ok))
      },
      newId: () => 'local-stuck',
    })
    const g = stuck.add({ file: file('late.png', 'image/png') }) as AsyncGenerator<PendingAttachment>
    const s0 = (await g.next()).value as PendingAttachment
    const s1 = g.next()
    await vi.waitFor(() => expect(tick).toBeTypeOf('function'))
    tick?.(0.4)
    expect(((await s1).value as PendingAttachment).status).toEqual({ type: 'running', reason: 'uploading', progress: 0.4 })
    await stuck.remove(s0)
    await g.return(undefined)
    land(stored('att_0000000010', 'image/png', 'late.png'))
    await vi.waitFor(() => expect(calls.at(-1)).toEqual({ url: '/v1/attachments/att_0000000010', method: 'DELETE', body: undefined }))
    // A refused one has nothing on the server.
    const refused = (await all(a.add({ file: file('huge.pdf', 'application/pdf', MAX_ATTACHMENT_BYTES + 1) }))).at(-1) as PendingAttachment
    await a.remove(refused)
    expect(calls).toHaveLength(3)
  })

  it('two uploads at a time, and a busy server is retried after 5 s', async () => {
    const waiting: (() => void)[] = []
    let running = 0
    let most = 0
    const upload: Upload = async (f) => {
      running++
      most = Math.max(most, running)
      await new Promise<void>((ok) => waiting.push(ok))
      running--
      return stored(`att_${f.name}`, f.type, f.name)
    }
    const started: string[] = []
    const counted: Upload = (f, p, signal) => (started.push(f.name), upload(f, p, signal))
    let k = 0
    const a = createLumaAttachments({ upload: counted, newId: () => `local-q${++k}` })
    const gens = ['p1.png', 'p2.png', 'p3.png', 'p4.png'].map((name) => a.add({ file: file(name, 'image/png') }) as AsyncGenerator<PendingAttachment>)
    const firsts = await Promise.all(gens.map(async (g) => (await g.next()).value as PendingAttachment))
    const four = gens.map(async (g, i) => {
      const out = [firsts[i] as PendingAttachment]
      for await (const s of g) out.push(s)
      return out
    })
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    expect(running).toBe(2)
    // p4 is removed while it waits for a slot: it is never sent.
    await a.remove(firsts[3] as PendingAttachment)
    waiting.shift()?.()
    await vi.waitFor(() => expect(waiting).toHaveLength(2))
    for (const go of waiting.splice(0)) go()
    await vi.waitFor(() => expect(waiting).toHaveLength(0))
    const done = await Promise.all(four)
    expect(done.map((s) => attachmentIdsOf(s.slice(-1)))).toEqual([['att_p1.png'], ['att_p2.png'], ['att_p3.png'], []])
    expect([most, started]).toEqual([2, ['p1.png', 'p2.png', 'p3.png']])

    const slept: number[] = []
    let tries = 0
    const busyOnce: Upload = async (f) => {
      if (++tries === 1) throw errorFrom(503, { code: 'rate_limited', message: 'x' })
      return stored('att_0000000001', f.type, f.name)
    }
    const b = createLumaAttachments({ upload: busyOnce, newId, sleep: async (ms) => void slept.push(ms) })
    expect((await all(b.add({ file: file('p.png', 'image/png') }))).at(-1)?.status).toEqual({ type: 'requires-action', reason: 'composer-send' })
    expect([tries, slept]).toEqual([2, [5000]])
  })
})
