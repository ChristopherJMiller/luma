import type { RemoteThreadListAdapter } from '@assistant-ui/react'
import { type CreateSession, decodeSession, decodeSessionList, type Session } from '@luma/protocol'
import { createAssistantStream } from 'assistant-stream'
import { api, ApiError } from '@/app/api'
import { newChatParams as defaultParams, type NewChatParamsStore } from './newChatParams'

/** The agent every PWA chat talks to in phase 1. */
export const AGENT = 'luma'

const path = (id: string, rest = '') => `/v1/sessions/${encodeURIComponent(id)}${rest}`
const session = async (p: string, init?: RequestInit) => decodeSession(await api<unknown>(p, init))

/** A root as the list shows it; an empty title falls back to the list's own. */
type RemoteThreadMetadata = Awaited<ReturnType<RemoteThreadListAdapter['fetch']>>

export const toMetadata = (s: Session): RemoteThreadMetadata => ({
  status: s.archived_at === null ? 'regular' : 'archived',
  remoteId: s.id,
  ...(s.title !== '' ? { title: s.title } : {}),
  lastMessageAt: new Date(s.updated_at),
})

/**
 * assistant-ui's thread list over C1's sessions: the person's roots, newest
 * first, a page at a time. Archived roots come in the same list, so the
 * archive section has them. A new thread is created on its first message
 * with the new-chat params; Core derives `source`.
 */
export function createThreadListAdapter(params: NewChatParamsStore = defaultParams): RemoteThreadListAdapter {
  return {
    async list(o) {
      const q = new URLSearchParams({ roots: 'true', archived: 'true' })
      if (o?.after !== undefined) q.set('after', o.after)
      const page = decodeSessionList(await api<unknown>(`/v1/sessions?${q}`))
      return { threads: page.sessions.map(toMetadata), ...(page.next !== undefined ? { nextCursor: page.next } : {}) }
    },
    async rename(id, title) {
      await session(path(id), { method: 'PATCH', body: JSON.stringify({ title }) })
    },
    async archive(id) {
      await session(path(id, '/archive'), { method: 'POST' })
    },
    async unarchive(id) {
      await session(path(id, '/unarchive'), { method: 'POST' })
    },
    async delete(id) {
      try {
        await api(path(id), { method: 'DELETE' })
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e
      }
    },
    async initialize() {
      const { tier, incognito } = params.get()
      const body: CreateSession = { agent: AGENT, params: { tier, incognito } }
      const s = await session('/v1/sessions', { method: 'POST', body: JSON.stringify(body) })
      params.set({ incognito: false })
      return { remoteId: s.id }
    },
    async fetch(id) {
      return toMetadata(await session(path(id)))
    },
    async generateTitle(id) {
      // P7: Core titles a conversation from its first message; no model call.
      const { title } = await session(path(id))
      return createAssistantStream((c) => {
        if (title !== '') c.appendText(title)
      })
    },
  }
}

export const threadListAdapter = createThreadListAdapter()
