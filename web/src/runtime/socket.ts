import { decodeEvent, type Event as LumaEvent } from '@luma/protocol'

export type SocketState = 'open' | 'reconnecting' | 'closed'
/**
 * Why a stream closed for good (C1 close codes): 4401 the web session ended
 * (sign in again), 4404 the tree was deleted (drop the thread), 1011 a stored
 * event cannot be read and never will be.
 */
export type SocketEnd = 'signed_out' | 'gone' | 'unreadable'

const ENDS: Record<number, SocketEnd> = { 4401: 'signed_out', 4404: 'gone', 1011: 'unreadable' }
const FIRST_DELAY_MS = 1000
const MAX_DELAY_MS = 30_000
/** A connection open this long counts as healthy: the next drop waits FIRST_DELAY_MS again. */
const HEALTHY_MS = 5000

interface WebSocketLike {
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: { code: number }) => void) | null
  onerror: ((e: unknown) => void) | null
  close(code?: number): void
}

/** What the socket needs from the browser; tests pass their own. */
export interface SocketEnv {
  WebSocket: new (url: string) => WebSocketLike
  url(sessionId: string, since: number): string
  /** Fires `online`. */
  win: EventTarget
  /** Fires `visibilitychange`. */
  doc: EventTarget & { readonly visibilityState: DocumentVisibilityState }
}

/** C1's stream: the page's own origin, ws or wss to match it, every event after `since`. */
export function streamUrl(loc: { protocol: string; host: string }, sessionId: string, since: number): string {
  const scheme = loc.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${loc.host}/v1/sessions/${encodeURIComponent(sessionId)}/stream?since=${since}`
}

const browserEnv = (): SocketEnv => ({
  WebSocket: globalThis.WebSocket as unknown as SocketEnv['WebSocket'],
  url: (id, since) => streamUrl(globalThis.location, id, since),
  win: globalThis.window,
  doc: globalThis.document,
})

export interface SocketOptions {
  sessionId: string
  /** The newest event id the caller holds for the session. */
  since: number
  onEvent(e: LumaEvent): void
  onState(s: SocketState): void
  onEnd?(why: SocketEnd): void
  env?: SocketEnv
}

/**
 * One session's event stream (C1 `GET /v1/sessions/{id}/stream`). Delivers
 * each event once, in id order, and resumes after the newest one delivered:
 * a drop reconnects with `since` after 1 s, doubling to 30 s, and at once when
 * the page becomes visible or the browser goes online. 4401, 4404 and 1011
 * end it (`onEnd`); so does `close()`. States are reported on change:
 * `open`, `reconnecting` after a drop, `closed` at the end.
 */
export class SessionSocket {
  private readonly env: SocketEnv
  private since: number
  private ws: WebSocketLike | null = null
  private state: SocketState | null = null
  private attempt = 0
  private retry: ReturnType<typeof setTimeout> | null = null
  private healthy: ReturnType<typeof setTimeout> | null = null
  private ended = false

  constructor(private readonly o: SocketOptions) {
    this.env = o.env ?? browserEnv()
    this.since = o.since
    this.env.doc.addEventListener('visibilitychange', this.wake)
    this.env.win.addEventListener('online', this.wake)
    this.connect()
  }

  close(): void {
    this.end(null)
  }

  private readonly wake = () => {
    if (this.ended || this.retry === null) return
    if (this.env.doc.visibilityState !== 'visible') return
    clearTimeout(this.retry)
    this.retry = null
    this.connect()
  }

  private setState(s: SocketState) {
    if (this.state === s) return
    this.state = s
    this.o.onState(s)
  }

  private connect() {
    let ws: WebSocketLike
    try {
      ws = new this.env.WebSocket(this.env.url(this.o.sessionId, this.since))
    } catch {
      this.dropped()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.setState('open')
      this.healthy = setTimeout(() => {
        this.attempt = 0
        this.healthy = null
      }, HEALTHY_MS)
    }
    ws.onmessage = (m) => {
      if (this.ws === ws) this.frame(m.data)
    }
    ws.onclose = (c) => {
      if (this.ws !== ws) return
      this.ws = null
      if (this.healthy !== null) clearTimeout(this.healthy)
      this.healthy = null
      const end = ENDS[c.code]
      if (end !== undefined) this.end(end)
      else this.dropped()
    }
    ws.onerror = () => {} // a close event follows
  }

  private frame(data: unknown) {
    let raw: unknown
    try {
      raw = JSON.parse(String(data))
    } catch {
      return
    }
    let e: LumaEvent
    try {
      e = decodeEvent(raw)
    } catch {
      // An event this build cannot read (a newer Core): skip it, but keep its place in the log.
      const id = (raw as { id?: unknown } | null)?.id
      if (Number.isSafeInteger(id) && (id as number) > this.since) this.since = id as number
      return
    }
    if (e.id <= this.since) return
    this.since = e.id
    this.o.onEvent(e)
  }

  private dropped() {
    if (this.ended) return
    this.setState('reconnecting')
    const delay = Math.min(FIRST_DELAY_MS * 2 ** this.attempt, MAX_DELAY_MS)
    this.attempt++
    this.retry = setTimeout(() => {
      this.retry = null
      this.connect()
    }, delay)
  }

  private end(why: SocketEnd | null) {
    if (this.ended) return
    this.ended = true
    this.env.doc.removeEventListener('visibilitychange', this.wake)
    this.env.win.removeEventListener('online', this.wake)
    for (const t of [this.retry, this.healthy]) if (t !== null) clearTimeout(t)
    const ws = this.ws
    this.ws = null
    ws?.close(1000)
    this.setState('closed')
    if (why !== null) this.o.onEnd?.(why)
  }
}
