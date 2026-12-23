import type { AttachmentAdapter, CompleteAttachment, PendingAttachment } from '@assistant-ui/react'
import { type Attachment as Stored, decodeAttachment, ERROR_COPY, MAX_ATTACHMENT_BYTES } from '@luma/protocol'
import { api, ApiError, CLIENT_COPY, errorFrom } from '@/app/api'
import { attachmentUrl } from './convert'
import { newId } from './id'

/** What Core takes (C1 `POST /v1/attachments`; S57 sniffs the bytes). */
export const ACCEPT = 'image/*,application/pdf,text/plain,.md'
export const ACCEPT_PHOTO = 'image/*'
export const ACCEPT_FILE = 'application/pdf,text/plain,.md'
/** Core takes 2 uploads at a time from one person (S57); more get 503 rate_limited. */
const MAX_UPLOADS = 2
/** C1: a 503 rate_limited upload carries `Retry-After: 5`. */
const BUSY_RETRY_MS = 5000
const BUSY_RETRIES = 3

/**
 * Sends one file to Core, reporting progress as a fraction; rejects with
 * ApiError. An abort stops a body still being sent; once Core has the whole
 * body it may store the file, so the upload is left to land and the caller
 * deletes it.
 */
export type Upload = (file: File, onProgress: (fraction: number) => void, signal?: AbortSignal) => Promise<Stored>

type Part = NonNullable<PendingAttachment['content']>[number]

/**
 * The browser upload: multipart `file` to `/v1/attachments`, same origin
 * with the cookie, over XHR because fetch reports no upload progress.
 */
export const xhrUpload: Upload = (file, onProgress, signal) =>
  new Promise((ok, fail) => {
    const x = new XMLHttpRequest()
    let sent = false
    x.upload.onload = () => (sent = true)
    x.open('POST', '/v1/attachments')
    x.setRequestHeader('accept', 'application/json')
    x.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total)
    }
    x.onload = () => {
      let body: unknown
      try {
        body = (x.getResponseHeader('content-type') ?? '').includes('json') ? JSON.parse(x.responseText) : undefined
      } catch {
        body = undefined
      }
      if (x.status < 200 || x.status >= 300) return fail(errorFrom(x.status, body))
      try {
        ok(decodeAttachment(body))
      } catch {
        fail(new ApiError(x.status, 'unknown', CLIENT_COPY.unknown))
      }
    }
    x.onerror = () => fail(new ApiError(0, 'offline', CLIENT_COPY.offline))
    x.onabort = () => fail(new DOMException('upload aborted', 'AbortError'))
    signal?.addEventListener('abort', () => {
      if (!sent) x.abort()
    })
    const form = new FormData()
    form.append('file', file, file.name)
    x.send(form)
  })

const URL_ID = /^\/v1\/attachments\/([^/?#]+)$/

/** The server id of an attachment: its part's URL (`/v1/attachments/<id>`), for uploads and stored messages alike. */
export function attachmentIdOf(a: { readonly content?: readonly Part[] | undefined }): string | undefined {
  for (const p of a.content ?? []) {
    const url = p.type === 'image' ? p.image : p.type === 'file' ? p.data : undefined
    const m = url === undefined ? null : URL_ID.exec(url)
    if (m?.[1] !== undefined) return decodeURIComponent(m[1])
  }
  return undefined
}

/** The server ids of a message's attachments, in order: its `attachment_ids` (S15). */
export const attachmentIdsOf = (as: readonly { readonly content?: readonly Part[] | undefined }[] = []): string[] =>
  as.flatMap((a) => {
    const id = attachmentIdOf(a)
    return id === undefined ? [] : [id]
  })

const kindOf = (mediaType: string) => (mediaType.startsWith('image/') ? 'image' : 'file')

/** The part a stored upload becomes: images as `image` parts, everything else as `file` parts. */
function partOf(s: Stored): Part {
  const url = attachmentUrl(s.id)
  return kindOf(s.media_type) === 'image'
    ? { type: 'image', image: url, filename: s.filename }
    : { type: 'file', filename: s.filename, data: url, mimeType: s.media_type, sourceType: 'url' }
}

function copyOf(e: unknown): string {
  return e instanceof ApiError ? e.copy : CLIENT_COPY.unknown
}

/** At most `n` at a time; a finished one hands its slot to the next in line. */
function limiter(n: number) {
  let active = 0
  const line: (() => void)[] = []
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (active < n) active++
    else await new Promise<void>((ok) => line.push(ok))
    try {
      return await f()
    } finally {
      const next = line.shift()
      if (next) next()
      else active--
    }
  }
}

export interface AttachmentDeps {
  upload?: Upload
  sleep?: (ms: number) => Promise<void>
  newId?: () => string
}

/**
 * assistant-ui's attachments over Core's uploads (C1, S15). `add` checks the
 * size before anything is sent, then yields `running` with progress while
 * it uploads (two at a time; a busy server is retried after 5 s), then
 * `requires-action` with the part. assistant-ui needs one id for every
 * state, so the id is the client's and the server's travels in the part's
 * URL (`attachmentIdOf`). A refusal is an `incomplete` attachment with C3
 * copy. `remove` deletes an upload of this adapter; one already in a
 * message is only dropped from the composer.
 */
export function createLumaAttachments(deps: AttachmentDeps = {}): AttachmentAdapter {
  const upload = deps.upload ?? xhrUpload
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)))
  const makeId = deps.newId ?? newId
  const limit = limiter(MAX_UPLOADS)
  const inflight = new Map<string, { ctrl: AbortController; removed: boolean }>()
  const mine = new Set<string>()

  const deleteUpload = async (id: string) => {
    mine.delete(id)
    try {
      await api(`/v1/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' })
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e
    }
  }

  async function* add({ file }: { file: File }): AsyncGenerator<PendingAttachment, void> {
    const id = makeId()
    const base = { id, type: kindOf(file.type), name: file.name, ...(file.type !== '' ? { contentType: file.type } : {}), file }
    const refused = (message: string): PendingAttachment => ({ ...base, status: { type: 'incomplete', reason: 'error', message } })
    if (file.size > MAX_ATTACHMENT_BYTES) {
      yield refused(ERROR_COPY.attachment_too_large)
      return
    }
    const entry = { ctrl: new AbortController(), removed: false }
    inflight.set(id, entry)
    yield { ...base, status: { type: 'running', reason: 'uploading', progress: 0 } }

    const progress: number[] = []
    let wake = () => {}
    const onProgress = (f: number) => {
      progress.push(f)
      wake()
    }
    const attempt = async (): Promise<Stored> => {
      for (let i = 0; ; i++) {
        try {
          // A file removed while it waited for a slot is never sent.
          return await limit(() => (entry.ctrl.signal.aborted ? Promise.reject(new DOMException('removed', 'AbortError')) : upload(file, onProgress, entry.ctrl.signal)))
        } catch (e) {
          const busy = e instanceof ApiError && e.code === 'rate_limited'
          if (!busy || i >= BUSY_RETRIES || entry.ctrl.signal.aborted) throw e
          await sleep(BUSY_RETRY_MS)
        }
      }
    }
    const result = attempt().then(
      (stored) => ({ ok: true as const, stored }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    // Settled apart from the generator: the composer stops reading it (return()) once the file is removed.
    void result.then((r) => {
      inflight.delete(id)
      if (!r.ok) return
      if (entry.removed) void deleteUpload(r.stored.id).catch(() => {})
      else mine.add(r.stored.id)
    })
    let out: Awaited<typeof result> | null = null
    while (out === null) {
      const moved = new Promise<null>((ok) => (wake = () => ok(null)))
      for (const f of progress.splice(0)) yield { ...base, status: { type: 'running', reason: 'uploading', progress: f } }
      out = await Promise.race([result, moved])
    }
    if (entry.removed) return
    if (!out.ok) {
      yield refused(copyOf(out.error))
      return
    }
    yield {
      ...base,
      type: kindOf(out.stored.media_type),
      contentType: out.stored.media_type,
      status: { type: 'requires-action', reason: 'composer-send' },
      content: [partOf(out.stored)],
    }
  }

  return {
    accept: ACCEPT,
    add,
    async send(a): Promise<CompleteAttachment> {
      // A refused file stops the send; assistant-ui shows this message on it, so it is the refusal's copy.
      if (a.status.type !== 'requires-action' || attachmentIdOf(a) === undefined)
        throw new Error(a.status.type === 'incomplete' ? (a.status.message ?? CLIENT_COPY.unknown) : CLIENT_COPY.unknown)
      return { ...a, status: { type: 'complete' }, content: a.content ?? [] }
    },
    async remove(a) {
      const entry = inflight.get(a.id)
      if (entry !== undefined) {
        entry.removed = true
        entry.ctrl.abort()
        return
      }
      const id = attachmentIdOf(a)
      if (id !== undefined && mine.has(id)) await deleteUpload(id)
    },
  }
}

export const lumaAttachments = createLumaAttachments()

/** The composer's refused files, as lines to show under its attachments (`name: copy`). */
export function refusalsOf(as: readonly { readonly name: string; readonly status: PendingAttachment['status'] | { type: 'complete' } }[]): string[] {
  return as.flatMap((a) => (a.status.type === 'incomplete' && a.status.reason === 'error' ? [`${a.name}: ${a.status.message ?? CLIENT_COPY.unknown}`] : []))
}
