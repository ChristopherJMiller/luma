import type { AppendMessage } from '@assistant-ui/react'
import { type ClientEvent, decodeSendResult, type Message, type UserMessage } from '@luma/protocol'
import { api, ApiError } from '@/app/api'
import { attachmentIdsOf } from './attachments'
import { newId } from './id'

/** The waits before each retry of a send that may not have reached Core. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000] as const

const eventsPath = (sessionId: string) => `/v1/sessions/${encodeURIComponent(sessionId)}/events`
const post = async (sessionId: string, e: ClientEvent) => {
  const raw = await api<unknown>(eventsPath(sessionId), { method: 'POST', body: JSON.stringify(e) })
  return raw === undefined ? undefined : decodeSendResult(raw)
}

/**
 * Whether the request may not have reached Core, or Core may not have
 * answered it: no network, or a 5xx without a C3 code (a proxy's page). Core's
 * own refusals (409 busy, 503 maintenance, 402 budget_exhausted, …) are
 * final.
 */
const mayRetry = (e: unknown) => e instanceof ApiError && (e.code === 'offline' || (e.code === 'unknown' && e.status >= 500))

export interface SendDeps {
  sleep?: (ms: number) => Promise<void>
  newId?: () => string
}

/**
 * Posts a `user.message` (C1) and returns the stored message when Core sends
 * it back. Its `client_id` is made once and every retry reuses it, so Core
 * starts the turn at most once. Throws the last ApiError.
 */
export async function sendUserMessage(sessionId: string, text: string, attachmentIds: readonly string[], deps: SendDeps = {}): Promise<Message | undefined> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)))
  const e: UserMessage = {
    type: 'user.message',
    client_id: (deps.newId ?? newId)(),
    content: [{ type: 'text', text }],
    attachment_ids: [...attachmentIds],
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return (await post(sessionId, e))?.message
    } catch (err) {
      const wait = RETRY_DELAYS_MS[attempt]
      if (!mayRetry(err) || wait === undefined) throw err
      await sleep(wait)
    }
  }
}

/** A composer's message: its text, and its attachments' server ids in order (S15). */
export function sendAppended(sessionId: string, m: AppendMessage, deps: SendDeps = {}): Promise<Message | undefined> {
  const text = m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n')
  return sendUserMessage(sessionId, text, attachmentIdsOf(m.attachments ?? []), deps)
}

/** Asks Core to stop the running turn (C1 `user.interrupt`). */
export async function interrupt(sessionId: string): Promise<void> {
  await post(sessionId, { type: 'user.interrupt' })
}
