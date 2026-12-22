import type { Event as LumaEvent, MemoryWrite, Message, Session, Tree } from '@luma/protocol'
import { vi } from 'vitest'

/** Synthetic C1 events and trees for the runtime tests. Ids follow Core's prefixes; nothing here is real data. */
export const ROOT = 'ses_root0000000001'
export const T0 = '2026-12-22T10:00:00Z'

type Body = LumaEvent extends infer E ? (E extends LumaEvent ? Omit<E, 'id' | 'session_id' | 'created_at'> : never) : never

/** Numbers events 1, 2, … for one session. */
export function numbered(bodies: Body[], session = ROOT, from = 1): LumaEvent[] {
  return bodies.map((b, i) => ({ ...b, id: from + i, session_id: session, created_at: T0 }) as LumaEvent)
}

export function userMessage(id: string, text: string, o: Partial<Message> = {}): Message {
  return {
    id,
    session_id: ROOT,
    parent_message_id: null,
    turn_id: 'turn_0000000001',
    role: 'user',
    content: [{ type: 'text', text }],
    sdk_uuid: null,
    model: null,
    status: 'complete',
    error_code: null,
    created_at: T0,
    ...o,
  }
}

export function assistantMessage(id: string, o: Partial<Message> = {}): Message {
  return {
    id,
    session_id: ROOT,
    parent_message_id: 'msg_user000001',
    turn_id: 'turn_0000000001',
    role: 'assistant',
    content: [],
    sdk_uuid: null,
    model: 'claude-haiku-5-5',
    status: 'running',
    error_code: null,
    created_at: T0,
    ...o,
  }
}

export function write(id: string, status: MemoryWrite['status'], o: Partial<MemoryWrite> = {}): MemoryWrite {
  return {
    id,
    session_id: ROOT,
    turn_id: 'turn_0000000001',
    op: 'remember',
    text: 'Likes green tea',
    matched: null,
    untrusted: true,
    status,
    created_at: T0,
    decided_at: status === 'pending' ? null : T0,
    ...o,
  }
}

export const emptyTree = (o: Partial<Tree> = {}): Tree => ({ messages: [], head_id: null, last_event_ids: { [ROOT]: 0 }, pending_writes: [], ...o })

/**
 * One whole turn, 50 events: running, the user message, the assistant's
 * start, 41 deltas ("w0 " … "w40 "), a WebSearch, its completion with the
 * final content, usage, a held remember, then idle.
 */
export function wholeTurn(): LumaEvent[] {
  const deltas: Body[] = Array.from({ length: 41 }, (_, i) => ({ type: 'message.text_delta', message_id: 'msg_asst000001', text: `w${i} ` }))
  const text = Array.from({ length: 41 }, (_, i) => `w${i} `).join('')
  return numbered([
    { type: 'session.status', status: 'running' },
    { type: 'message.user', message: userMessage('msg_user000001', 'Hello') },
    { type: 'message.started', message_id: 'msg_asst000001', model: 'claude-haiku-5-5' },
    ...deltas,
    { type: 'tool.started', message_id: 'msg_asst000001', tool_use_id: 'toolu_01', name: 'WebSearch', summary: 'green tea' },
    { type: 'tool.finished', message_id: 'msg_asst000001', tool_use_id: 'toolu_01', is_error: false, summary: '' },
    {
      type: 'message.completed',
      message: assistantMessage('msg_asst000001', {
        status: 'complete',
        sdk_uuid: 'a3c1f9de-0000-4000-8000-000000000001',
        content: [
          { type: 'text', text },
          { type: 'tool', tool_use_id: 'toolu_01', name: 'WebSearch', summary: 'green tea', is_error: false },
        ],
      }),
    },
    { type: 'usage', turn_id: 'turn_0000000001', cost_usd: 0.0021 },
    { type: 'memory.write', write: write('mw_0000000001', 'pending') },
    { type: 'session.status', status: 'idle' },
  ])
}

export function session(id: string, o: Partial<Session> = {}): Session {
  return {
    id,
    root_id: id,
    parent_id: null,
    fork_at_message_id: null,
    agent_id: 'luma',
    agent_version: 'sha256:0000000000000000',
    title: '',
    tier: 'fast',
    model: 'claude-haiku-5-5',
    effort: 'low',
    incognito: false,
    workspace: 'none',
    source: 'web',
    status: 'idle',
    tainted: false,
    archived_at: null,
    created_at: T0,
    updated_at: T0,
    last_activity_at: T0,
    ...o,
  }
}

/** A fetch stub: each call takes the next answer and is recorded with its parsed body. */
export interface Call {
  url: string
  method: string
  body: unknown
}
export function fetchStub(answers: { status: number; body?: unknown }[]): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(String(init.body)) })
    const a = answers.shift()
    if (a === undefined) throw new Error(`no answer left for ${url}`)
    return new Response(a.status === 204 || a.body === undefined ? null : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } })
  })
  return calls
}
