import type { Event as LumaEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { fromTree, reduce, type TreeState } from '@/runtime/reducer'
import { assistantMessage, emptyTree, numbered, ROOT, T0, userMessage, wholeTurn, write } from './events'

const apply = (s: TreeState, es: readonly LumaEvent[]) => es.reduce(reduce, s)
/** wholeTurn's 41 deltas, typed out. */
const TEXT = 'w0 w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 w14 w15 w16 w17 w18 w19 w20 w21 w22 w23 w24 w25 w26 w27 w28 w29 w30 w31 w32 w33 w34 w35 w36 w37 w38 w39 w40 '
const fresh = () => fromTree(emptyTree(), ROOT)

describe('reducer', () => {
  it('reducer is idempotent by event id', () => {
    const turn = wholeTurn()
    expect(turn).toHaveLength(50)
    const once = apply(fresh(), turn)
    expect(apply(once, turn)).toEqual(once)
    expect(apply(fresh(), [...turn, ...turn])).toEqual(once)
    // An event at or below the session's last id changes nothing, even with new content.
    const stale = { id: 7, session_id: ROOT, created_at: T0, type: 'message.text_delta', message_id: 'msg_asst000001', text: 'again' } as const
    expect(reduce(once, stale)).toBe(once)
    expect(once.lastEventId).toEqual({ [ROOT]: 50 })
  })

  it('a memory tool keeps its fact; the result text goes beside it', () => {
    const s = apply(
      fresh(),
      numbered([
        { type: 'message.started', message_id: 'msg_asst000001', model: 'claude-haiku-5-5' },
        { type: 'tool.started', message_id: 'msg_asst000001', tool_use_id: 'toolu_01', name: 'mcp__luma__remember', summary: 'Likes kites.' },
        { type: 'tool.finished', message_id: 'msg_asst000001', tool_use_id: 'toolu_01', is_error: false, summary: 'Saved.' },
        { type: 'tool.started', message_id: 'msg_asst000001', tool_use_id: 'toolu_02', name: 'WebSearch', summary: 'kite wind' },
        { type: 'tool.finished', message_id: 'msg_asst000001', tool_use_id: 'toolu_02', is_error: false, summary: '' },
      ]),
    )
    expect(s.messages.msg_asst000001?.content).toEqual([
      { type: 'tool', tool_use_id: 'toolu_01', name: 'mcp__luma__remember', summary: 'Likes kites.', result: 'Saved.', is_error: false },
      { type: 'tool', tool_use_id: 'toolu_02', name: 'WebSearch', summary: 'kite wind', is_error: false },
    ])
  })

  it('message.started, deltas and completed produce one assistant message', () => {
    const turn = wholeTurn()
    // Through the last delta (event 44): one user and one running assistant message.
    const streaming = apply(fresh(), turn.slice(0, 44))
    expect(Object.keys(streaming.messages)).toEqual(['msg_user000001', 'msg_asst000001'])
    expect(streaming.messages.msg_asst000001).toEqual({
      id: 'msg_asst000001',
      session_id: ROOT,
      parent_message_id: 'msg_user000001',
      turn_id: 'turn_0000000001',
      role: 'assistant',
      content: [{ type: 'text', text: TEXT }],
      sdk_uuid: null,
      model: 'claude-haiku-5-5',
      status: 'running',
      error_code: null,
      created_at: T0,
      finished: [],
    })
    expect(streaming.parentOf).toEqual({ msg_user000001: null, msg_asst000001: 'msg_user000001' })
    expect(streaming.sessionOf).toEqual({ msg_user000001: ROOT, msg_asst000001: ROOT })
    expect([streaming.headId, streaming.running]).toEqual(['msg_asst000001', true])

    // The tool starts as Core's actor appends it, then finishes.
    const tool = apply(streaming, turn.slice(44, 46))
    expect(tool.messages.msg_asst000001?.content.at(-1)).toEqual({ type: 'tool', tool_use_id: 'toolu_01', name: 'WebSearch', summary: 'green tea', is_error: false })
    expect(tool.messages.msg_asst000001?.finished).toEqual(['toolu_01'])

    // message.completed is authoritative; still one assistant message; idle ends the run.
    const done = apply(fresh(), turn)
    expect(Object.keys(done.messages)).toEqual(['msg_user000001', 'msg_asst000001'])
    expect(done.messages.msg_asst000001?.status).toBe('complete')
    expect(done.messages.msg_asst000001?.sdk_uuid).toBe('a3c1f9de-0000-4000-8000-000000000001')
    expect(done.messages.msg_asst000001?.content.map((p) => p.type)).toEqual(['text', 'tool'])
    expect([done.headId, done.running, done.error]).toEqual(['msg_asst000001', false, null])
  })

  it('replay after reconnect continues without duplicates', () => {
    const turn = wholeTurn()
    const whole = apply(fresh(), turn)
    // The socket dropped after event 30 and reconnected with since=20: events 21… arrive again.
    const replayed = apply(apply(fresh(), turn.slice(0, 30)), turn.slice(20))
    expect(replayed).toEqual(whole)
    // A tree read mid-turn holds the text so far (Core's actor snapshot); the stream replays the rest.
    const snapshot = fromTree(
      emptyTree({
        messages: [
          { message: userMessage('msg_user000001', 'Hello'), parent_id: null, session_id: ROOT },
          { message: assistantMessage('msg_asst000001', { content: [{ type: 'text', text: 'w0 w1 w2 ' }] }), parent_id: 'msg_user000001', session_id: ROOT },
        ],
        head_id: 'msg_asst000001',
        last_event_ids: { [ROOT]: 6 },
      }),
      ROOT,
    )
    expect(snapshot.running).toBe(true)
    const resumed = apply(snapshot, turn.slice(3, 44))
    expect(resumed.messages.msg_asst000001?.content).toEqual([{ type: 'text', text: TEXT }])
    expect(Object.keys(resumed.messages)).toEqual(['msg_user000001', 'msg_asst000001'])
    expect(apply(resumed, turn.slice(44))).toEqual({ ...whole, lastEventId: { [ROOT]: 50 } })
  })

  it('memory.write pending adds to pendingWrites and a decided write removes it', () => {
    const tree = emptyTree({ pending_writes: [write('mw_0000000001', 'pending')] })
    const s = fromTree(tree, ROOT)
    expect(Object.keys(s.pendingWrites)).toEqual(['mw_0000000001'])
    const [add, accept, reject] = numbered([
      { type: 'memory.write', write: write('mw_0000000002', 'pending', { op: 'forget', text: 'tea' }) },
      { type: 'memory.write', write: write('mw_0000000001', 'applied') },
      { type: 'memory.write', write: write('mw_0000000002', 'rejected', { op: 'forget', text: 'tea' }) },
    ]) as [LumaEvent, LumaEvent, LumaEvent]
    const added = reduce(s, add)
    expect(Object.keys(added.pendingWrites)).toEqual(['mw_0000000001', 'mw_0000000002'])
    expect(added.pendingWrites.mw_0000000002?.text).toBe('tea')
    expect(Object.keys(reduce(added, accept).pendingWrites)).toEqual(['mw_0000000002'])
    expect(reduce(reduce(added, accept), reject).pendingWrites).toEqual({})
    // The tree read the write after the event ids: its replay as pending again is harmless.
    expect(Object.keys(reduce(s, { ...add, write: write('mw_0000000001', 'pending') } as LumaEvent).pendingWrites)).toEqual(['mw_0000000001'])
  })

  it('error event sets the copy', () => {
    const [running, user, started, err, completed, idle] = numbered([
      { type: 'session.status', status: 'running' },
      { type: 'message.user', message: userMessage('msg_user000001', 'Hello') },
      { type: 'message.started', message_id: 'msg_asst000001', model: 'claude-haiku-5-5' },
      { type: 'error', code: 'overloaded', retryable: true },
      { type: 'message.completed', message: assistantMessage('msg_asst000001', { status: 'error', error_code: 'overloaded' }) },
      { type: 'session.status', status: 'idle' },
    ]) as LumaEvent[] as [LumaEvent, LumaEvent, LumaEvent, LumaEvent, LumaEvent, LumaEvent]
    const s = apply(fresh(), [running, user, started, err])
    expect(s.error).toEqual({ code: 'overloaded' })
    // As Core's markError does, the turn's message is an error at once.
    expect([s.messages.msg_asst000001?.status, s.messages.msg_asst000001?.error_code]).toEqual(['error', 'overloaded'])
    const ended = apply(s, [completed, idle])
    expect([ended.error, ended.running]).toEqual([{ code: 'overloaded' }, false])
    // The next message clears it.
    const next = reduce(ended, { id: 7, session_id: ROOT, created_at: T0, type: 'message.user', message: userMessage('msg_user000002', 'Again', { turn_id: 'turn_0000000002', parent_message_id: 'msg_asst000001' }) })
    expect(next.error).toBeNull()
    expect(next.headId).toBe('msg_user000002')
  })

  it('a tree loads its branches, and a fork’s events are numbered per session', () => {
    const FORK = 'ses_fork0000000001'
    const s = fromTree(
      emptyTree({
        messages: [
          { message: userMessage('msg_user000001', 'Hello'), parent_id: null, session_id: ROOT },
          { message: assistantMessage('msg_asst000001', { status: 'complete', content: [{ type: 'tool', tool_use_id: 'toolu_01', name: 'WebFetch', summary: 'https://example.com/', is_error: true }] }), parent_id: 'msg_user000001', session_id: ROOT },
          { message: userMessage('msg_user000002', 'Hi', { session_id: FORK, parent_message_id: 'msg_asst000001' }), parent_id: 'msg_asst000001', session_id: FORK },
        ],
        head_id: 'msg_user000002',
        last_event_ids: { [ROOT]: 9, [FORK]: 2 },
      }),
      ROOT,
    )
    expect(s.sessionOf).toEqual({ msg_user000001: ROOT, msg_asst000001: ROOT, msg_user000002: FORK })
    expect([s.headId, s.running]).toEqual(['msg_user000002', false])
    // A finished message's tools are all finished.
    expect(s.messages.msg_asst000001?.finished).toEqual(['toolu_01'])
    // Event 3 is new for the fork, though the root is at 9.
    const started = reduce(s, { id: 3, session_id: FORK, created_at: T0, type: 'message.started', message_id: 'msg_asst000002', model: 'claude-haiku-5-5' })
    expect(started.messages.msg_asst000002?.parent_message_id).toBe('msg_user000002')
    expect(started.sessionOf.msg_asst000002).toBe(FORK)
    expect(started.lastEventId).toEqual({ [ROOT]: 9, [FORK]: 3 })
  })
})
