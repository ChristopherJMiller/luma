import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type SocketEnv, SessionSocket, type SocketState, streamUrl } from '@/runtime/socket'
import { numbered, ROOT } from './events'

class MockWS {
  static all: MockWS[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  closedWith: number | null = null
  constructor(readonly url: string) {
    MockWS.all.push(this)
  }
  close(code = 1000) {
    this.closedWith = code
  }
  open() {
    this.onopen?.({})
  }
  frame(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) })
  }
  drop(code: number) {
    this.onclose?.({ code })
  }
}

const sinceOf = (ws: MockWS | undefined) => new URL(ws?.url ?? 'ws://x/').searchParams.get('since')
const last = () => MockWS.all.at(-1)

function rig(since = 0) {
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState })
  const env: SocketEnv = {
    WebSocket: MockWS as unknown as SocketEnv['WebSocket'],
    url: (id, s) => streamUrl({ protocol: 'https:', host: 'luma.example.test' }, id, s),
    win,
    doc,
  }
  const events: number[] = []
  const states: SocketState[] = []
  const ends: string[] = []
  const socket = new SessionSocket({ sessionId: ROOT, since, onEvent: (e) => events.push(e.id), onState: (s) => states.push(s), onEnd: (why) => ends.push(why), env })
  const visible = (v: DocumentVisibilityState) => {
    doc.visibilityState = v
    doc.dispatchEvent(new Event('visibilitychange'))
  }
  return { socket, events, states, ends, win, visible }
}

const [e5, e6, e7] = numbered(
  [
    { type: 'session.status', status: 'running' },
    { type: 'message.text_delta', message_id: 'msg_asst000001', text: 'a' },
    { type: 'message.text_delta', message_id: 'msg_asst000001', text: 'b' },
  ],
  ROOT,
  5,
)

beforeEach(() => {
  MockWS.all = []
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('SessionSocket', () => {
  it('opens the stream URL with since, on the page’s own origin', () => {
    expect(streamUrl({ protocol: 'https:', host: 'luma.example.test' }, ROOT, 4)).toBe(`wss://luma.example.test/v1/sessions/${ROOT}/stream?since=4`)
    expect(streamUrl({ protocol: 'http:', host: 'localhost:8080' }, 'ses_a/b', 0)).toBe('ws://localhost:8080/v1/sessions/ses_a%2Fb/stream?since=0')
  })

  it('socket reconnects with since=lastEventId after close and after visibilitychange', () => {
    const r = rig(4)
    expect(MockWS.all).toHaveLength(1)
    expect(sinceOf(last())).toBe('4')
    last()?.open()
    last()?.frame(e5)
    last()?.frame(e6)
    last()?.frame(e6) // a duplicate is dropped
    expect(r.events).toEqual([5, 6])

    // A dropped connection waits 1 s, then resumes after the last event delivered.
    last()?.drop(1006)
    expect(r.states).toEqual(['open', 'reconnecting'])
    vi.advanceTimersByTime(999)
    expect(MockWS.all).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(MockWS.all).toHaveLength(2)
    expect(sinceOf(last())).toBe('6')

    // It fails again: 2 s.
    last()?.drop(1006)
    vi.advanceTimersByTime(1999)
    expect(MockWS.all).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(MockWS.all).toHaveLength(3)

    // Waiting 4 s now, but the page comes back into view: at once.
    last()?.drop(1006)
    r.visible('hidden')
    expect(MockWS.all).toHaveLength(3)
    r.visible('visible')
    expect(MockWS.all).toHaveLength(4)
    expect(sinceOf(last())).toBe('6')

    // Going online does the same.
    last()?.drop(1006)
    r.win.dispatchEvent(new Event('online'))
    expect(MockWS.all).toHaveLength(5)

    // While open, neither starts another connection.
    last()?.open()
    last()?.frame(e7)
    r.visible('visible')
    r.win.dispatchEvent(new Event('online'))
    expect(MockWS.all).toHaveLength(5)
    expect(r.events).toEqual([5, 6, 7])
    expect(r.states).toEqual(['open', 'reconnecting', 'open'])
  })

  it('backs off 1 s to 30 s, and a connection that holds resets it', () => {
    rig()
    const delays: number[] = []
    for (let i = 0; i < 7; i++) {
      const n = MockWS.all.length
      last()?.drop(1006)
      let waited = 0
      while (MockWS.all.length === n) {
        vi.advanceTimersByTime(250)
        waited += 250
      }
      delays.push(waited)
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    // Open for 5 s: the next drop waits 1 s again.
    last()?.open()
    vi.advanceTimersByTime(5000)
    last()?.drop(1006)
    vi.advanceTimersByTime(1000)
    expect(MockWS.all).toHaveLength(9)
  })

  it('4401 close goes to sign-in, not reconnect', () => {
    const r = rig()
    last()?.open()
    last()?.drop(4401)
    expect(r.states).toEqual(['open', 'closed'])
    expect(r.ends).toEqual(['signed_out'])
    vi.advanceTimersByTime(120_000)
    r.visible('visible')
    r.win.dispatchEvent(new Event('online'))
    expect(MockWS.all).toHaveLength(1)
  })

  it('4404 drops the thread, 1011 never retries, 1013 resumes', () => {
    const gone = rig()
    last()?.drop(4404)
    expect([gone.ends, gone.states]).toEqual([['gone'], ['closed']])
    MockWS.all = []
    const broken = rig()
    last()?.drop(1011)
    expect(broken.ends).toEqual(['unreadable'])
    vi.advanceTimersByTime(60_000)
    expect(MockWS.all).toHaveLength(1)
    MockWS.all = []
    const behind = rig(9)
    last()?.open()
    last()?.drop(1013)
    vi.advanceTimersByTime(1000)
    expect(MockWS.all).toHaveLength(2)
    expect(sinceOf(last())).toBe('9')
    expect(behind.ends).toEqual([])
  })

  it('close() ends it for good', () => {
    const r = rig()
    const ws = last()
    ws?.open()
    r.socket.close()
    expect(ws?.closedWith).toBe(1000)
    // The browser's own close event after ours starts nothing.
    ws?.drop(1000)
    vi.advanceTimersByTime(60_000)
    r.visible('visible')
    expect(MockWS.all).toHaveLength(1)
    expect(r.states).toEqual(['open', 'closed'])
    expect(r.ends).toEqual([])
  })

  it('skips frames it cannot read, but not their place in the log', () => {
    const r = rig()
    last()?.open()
    last()?.frame('not json')
    last()?.frame(e6)
    last()?.frame({ id: 7, session_id: ROOT, created_at: '2026-12-22T10:00:00Z', type: 'from.a.newer.core' })
    expect(r.events).toEqual([6])
    last()?.drop(1006)
    vi.advanceTimersByTime(1000)
    expect(sinceOf(last())).toBe('7')
  })
})
