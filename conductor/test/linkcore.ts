// A test Core for the conductor's link: an HTTP server that refuses an
// upgrade with a scripted status (S43) or accepts it, records each attempt's
// Authorization header, and keeps every frame the conductor sends.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import type { LinkFrame } from '@luma/protocol'
import { type WebSocket, WebSocketServer } from 'ws'
import type { Clock } from '../src/coalesce'

export interface Attempt {
  auth: string | undefined
  /** The test clock's time at the attempt, when the core has one. */
  at: number
}

export class TestCore {
  readonly attempts: Attempt[] = []
  readonly received: LinkFrame[] = []
  /** Statuses the next upgrades get instead of a link, in order. */
  refuse: { status: number; retryAfter?: number }[] = []
  /** Answers every rpc with `applied` (the int tests); off, the test answers. */
  answerRpcs = false
  /** Called at each upgrade attempt, before it is answered. */
  onAttempt: (() => void) | null = null
  sock: WebSocket | null = null
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly pinger: ReturnType<typeof setInterval>

  private constructor(
    private readonly http: Server,
    readonly url: string,
    private readonly now: () => number,
  ) {
    http.on('upgrade', (req, socket, head) => {
      this.attempts.push({ auth: req.headers.authorization, at: this.now() })
      this.onAttempt?.()
      const r = this.refuse.shift()
      if (r) {
        const after = r.retryAfter === undefined ? '' : `Retry-After: ${r.retryAfter}\r\n`
        socket.end(`HTTP/1.1 ${r.status} Refused\r\n${after}Content-Length: 0\r\nConnection: close\r\n\r\n`)
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sock = ws
        ws.on('message', (d) => {
          const f = JSON.parse(d.toString()) as LinkFrame
          this.received.push(f)
          if (this.answerRpcs && f.type === 'rpc') {
            ws.send(JSON.stringify({ type: 'rpc.result', rpc_id: f.rpc_id, ok: true, result: { status: 'applied', write_id: `mw_${f.rpc_id}` } }))
          }
        })
      })
    })
    // Core pings every 10 s (P30).
    this.pinger = setInterval(() => this.sock?.ping(), 10_000)
    this.pinger.unref()
  }

  static async start(clock?: { now: number }): Promise<TestCore> {
    const http = createServer((_req, res) => res.writeHead(404).end())
    await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
    const port = (http.address() as AddressInfo).port
    return new TestCore(http, `ws://127.0.0.1:${port}/internal/v1/conductor`, () => clock?.now ?? Date.now())
  }

  send(f: LinkFrame | Record<string, unknown>): void {
    if (!this.sock) throw new Error('no link')
    this.sock.send(JSON.stringify(f))
  }

  ofType<T extends LinkFrame['type']>(t: T): Extract<LinkFrame, { type: T }>[] {
    return this.received.filter((f): f is Extract<LinkFrame, { type: T }> => f.type === t)
  }

  async stop(): Promise<void> {
    clearInterval(this.pinger)
    for (const c of this.wss.clients) c.terminate()
    await new Promise((ok) => this.http.close(ok))
  }
}

/** Timers the test runs by hand: runNext() moves `now` to the earliest timer and fires it. */
export class ManualClock implements Clock {
  now = 0
  private seq = 0
  private readonly timers = new Map<number, { at: number; fn: () => void }>()

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.timers.set(id, { at: this.now + ms, fn })
    return id
  }

  clearTimeout(h: unknown): void {
    this.timers.delete(h as number)
  }

  /** When each pending timer fires. */
  dues(): number[] {
    return [...this.timers.values()].map((t) => t.at).sort((a, b) => a - b)
  }

  runNext(): void {
    const next = [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!next) throw new Error('no timer pending')
    this.timers.delete(next[0])
    this.now = Math.max(this.now, next[1].at)
    next[1].fn()
  }
}

/** A pino destination that keeps every line. */
export class LogCapture extends Writable {
  readonly lines: string[] = []
  override _write(chunk: Buffer, _enc: string, done: () => void): void {
    this.lines.push(...chunk.toString().split('\n').filter(Boolean))
    done()
  }
  entries(): Record<string, unknown>[] {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>)
  }
  withMsg(msg: string): Record<string, unknown>[] {
    return this.entries().filter((e) => e.msg === msg)
  }
}

export async function waitFor(pred: () => boolean, timeoutMs = 10_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((ok) => setTimeout(ok, 10))
  }
}
