import type { BudgetStatus, ErrorCode, Event as LumaEvent, MemoryWrite, Message, MessagePart, Tree } from '@luma/protocol'

/**
 * A message as Core stores it, plus the tool calls known to have finished. A
 * stored tool part has no finished flag, so the client keeps one: every tool
 * of a message that is no longer running, and each `tool.finished` seen.
 */
export interface UiMessage extends Message {
  readonly finished: readonly string[]
}

/**
 * One conversation tree on the client (C1 /tree plus its event streams).
 * `messages`, `parentOf` and `sessionOf` are keyed by message id, in the
 * order messages appeared (oldest first: a parent always comes before its
 * children). `lastEventId` is per session: each session numbers its own
 * events.
 */
export interface TreeState {
  rootId: string
  messages: Record<string, UiMessage>
  parentOf: Record<string, string | null>
  sessionOf: Record<string, string>
  headId: string | null
  lastEventId: Record<string, number>
  running: boolean
  error: { code: ErrorCode } | null
  budget: BudgetStatus | null
  pendingWrites: Record<string, MemoryWrite>
}

const toolIds = (content: readonly MessagePart[]) => content.flatMap((p) => (p.type === 'tool' ? [p.tool_use_id] : []))

/**
 * A stored message as a UiMessage. A running message read from a tree has
 * finished the tools that something came after: the model saw their results.
 */
function ui(m: Message): UiMessage {
  if (m.status !== 'running') return { ...m, finished: toolIds(m.content) }
  const lastOther = m.content.findLastIndex((p) => p.type !== 'tool')
  return { ...m, finished: toolIds(m.content.slice(0, Math.max(lastOther, 0))) }
}

/** The state of a tree just read; a stream opened since each `lastEventId` replays what it does not show yet. */
export function fromTree(t: Tree, rootId: string): TreeState {
  const messages: Record<string, UiMessage> = {}
  const parentOf: Record<string, string | null> = {}
  const sessionOf: Record<string, string> = {}
  for (const { message, parent_id, session_id } of t.messages) {
    messages[message.id] = ui(message)
    parentOf[message.id] = parent_id
    sessionOf[message.id] = session_id
  }
  return {
    rootId,
    messages,
    parentOf,
    sessionOf,
    headId: t.head_id,
    lastEventId: { ...t.last_event_ids },
    running: Object.values(messages).some((m) => m.status === 'running'),
    error: null,
    budget: null,
    pendingWrites: Object.fromEntries(t.pending_writes.map((w) => [w.id, w])),
  }
}

/** Adds a message, or replaces it in place. A new message is the head. */
export function withMessage(s: TreeState, m: Message): TreeState {
  const known = Object.hasOwn(s.messages, m.id)
  return {
    ...s,
    messages: { ...s.messages, [m.id]: ui(m) },
    parentOf: { ...s.parentOf, [m.id]: m.parent_message_id },
    sessionOf: { ...s.sessionOf, [m.id]: m.session_id },
    headId: known ? s.headId : m.id,
  }
}

function update(s: TreeState, id: string, f: (m: UiMessage) => UiMessage): TreeState {
  const m = s.messages[id]
  return m === undefined ? s : { ...s, messages: { ...s.messages, [id]: f(m) } }
}

/** The newest user message of a session: the one its next assistant message answers. */
function lastUser(s: TreeState, session: string): UiMessage | undefined {
  return Object.values(s.messages).findLast((m) => m.role === 'user' && m.session_id === session)
}

/** The newest running assistant message of a session: its turn's. */
function turnMessage(s: TreeState, session: string): UiMessage | undefined {
  return Object.values(s.messages).findLast((m) => m.role === 'assistant' && m.session_id === session && m.status === 'running')
}

/**
 * Applies one event, as Core's session actor applied it to the stored
 * message (core/internal/sessions/actor.go), so the state after a replay
 * equals a fresh tree read. Pure. An event at or below its session's
 * `lastEventId` is ignored, which makes replay after a reconnect, and the
 * same event twice, harmless.
 */
export function reduce(s: TreeState, e: LumaEvent): TreeState {
  if (e.id <= (s.lastEventId[e.session_id] ?? 0)) return s
  const n: TreeState = { ...s, lastEventId: { ...s.lastEventId, [e.session_id]: e.id } }
  switch (e.type) {
    case 'session.status':
      return { ...n, running: e.status === 'running' }
    case 'message.user':
      return { ...withMessage(n, e.message), error: null }
    case 'message.started': {
      if (Object.hasOwn(n.messages, e.message_id)) return n
      const user = lastUser(n, e.session_id)
      return withMessage(n, {
        id: e.message_id,
        session_id: e.session_id,
        parent_message_id: user?.id ?? n.headId,
        turn_id: user?.turn_id ?? '',
        role: 'assistant',
        content: [],
        sdk_uuid: null,
        model: e.model,
        status: 'running',
        error_code: null,
        created_at: e.created_at,
      })
    }
    case 'message.text_delta':
      return update(n, e.message_id, (m) => {
        const tail = m.content.at(-1)
        const content: MessagePart[] =
          tail?.type === 'text' ? [...m.content.slice(0, -1), { type: 'text', text: tail.text + e.text }] : [...m.content, { type: 'text', text: e.text }]
        return { ...m, content }
      })
    case 'tool.started':
      return update(n, e.message_id, (m) => ({
        ...m,
        content: [...m.content, { type: 'tool', tool_use_id: e.tool_use_id, name: e.name, summary: e.summary, is_error: false }],
      }))
    case 'tool.finished':
      return update(n, e.message_id, (m) => ({
        ...m,
        content: m.content.map((p) =>
          p.type === 'tool' && p.tool_use_id === e.tool_use_id ? { ...p, is_error: e.is_error, ...(e.summary !== '' ? { result: e.summary } : {}) } : p,
        ),
        finished: m.finished.includes(e.tool_use_id) ? m.finished : [...m.finished, e.tool_use_id],
      }))
    case 'message.completed':
      return withMessage(n, e.message)
    case 'model.switched':
      return update(n, e.message_id, (m) => ({ ...m, model: e.to }))
    case 'memory.write': {
      const { [e.write.id]: _, ...rest } = n.pendingWrites
      return { ...n, pendingWrites: e.write.status === 'pending' ? { ...rest, [e.write.id]: e.write } : rest }
    }
    case 'usage':
      return n
    case 'error': {
      // Core's markError: the turn's message is an error from now on.
      const m = turnMessage(n, e.session_id)
      const marked = m === undefined ? n : update(n, m.id, (x) => ({ ...x, status: 'error', error_code: e.code }))
      return { ...marked, error: { code: e.code } }
    }
  }
}

/** The budget from GET /v1/me, for copy that names the reset date. */
export const withBudget = (s: TreeState, budget: BudgetStatus): TreeState => ({ ...s, budget })

/** The session new messages go to: the head's, or the root's in an empty tree. */
export const activeSession = (s: TreeState): string => (s.headId !== null ? (s.sessionOf[s.headId] ?? s.rootId) : s.rootId)
