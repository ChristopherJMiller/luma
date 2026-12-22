import type { AppendMessage } from '@assistant-ui/react'
import { decodeSession, type ForkRequest, type Message } from '@luma/protocol'
import { api } from '@/app/api'
import type { TreeState, UiMessage } from './reducer'
import { type SendDeps, sendUserMessage } from './send'

/** POST /v1/sessions/{id}/fork: a new session of the tree whose history is everything before `at` (P4). */
async function fork(sessionId: string, at: string): Promise<string> {
  const body: ForkRequest = { at_message: at }
  const s = decodeSession(await api<unknown>(`/v1/sessions/${encodeURIComponent(sessionId)}/fork`, { method: 'POST', body: JSON.stringify(body) }))
  return s.id
}

/** A user message of the tree, the only kind of fork point (P4). */
function forkPoint(s: TreeState, id: string | null): UiMessage {
  const m = id === null ? undefined : s.messages[id]
  if (m?.role !== 'user') throw new Error('branches: a fork point must be a user message of this tree')
  return m
}

const textOf = (m: UiMessage) => m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('')
const attachmentsOf = (m: UiMessage) => m.content.flatMap((p) => (p.type === 'attachment' ? [p.id] : []))

/**
 * An edit (P4): fork at the edited user message, from the session that
 * holds it, then send the new text there. Core parents the new message on
 * the edited one's parent, so the two are sibling branches. Returns the
 * stored message when Core sends it back.
 */
export async function editAsFork(s: TreeState, m: AppendMessage, deps: SendDeps = {}): Promise<Message | undefined> {
  const at = forkPoint(s, m.sourceId)
  const session = await fork(at.session_id, at.id)
  const text = m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n')
  return sendUserMessage(session, text, (m.attachments ?? []).map((a) => a.id), deps)
}

/**
 * A regenerate (P4): fork at the user message the reply answered and send it
 * again unchanged, with its attachments (they count again, S57).
 */
export async function regenerateAsFork(s: TreeState, parentId: string | null, deps: SendDeps = {}): Promise<Message | undefined> {
  const at = forkPoint(s, parentId)
  const session = await fork(at.session_id, at.id)
  return sendUserMessage(session, textOf(at), attachmentsOf(at), deps)
}

/**
 * A branch switch: the head becomes the last visible message the tree
 * holds, and with it the active session (`sessionOf`). Ids the tree does not
 * hold (assistant-ui's optimistic ones) are passed over.
 */
export function switchBranch(s: TreeState, visibleIds: readonly string[]): TreeState {
  const head = visibleIds.findLast((id) => Object.hasOwn(s.messages, id))
  return head === undefined || head === s.headId ? s : { ...s, headId: head }
}
