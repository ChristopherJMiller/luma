import { readFileSync } from 'node:fs'
import { type ContentBlock, decodeLinkFrame, type Hello, type HostSpec, type HostState, type LinkEvent, type LinkFrame, type MemoryResult } from '@luma/protocol'
import type { Logger } from 'pino'
import WebSocket from 'ws'
import { type Clock, realClock } from './coalesce'
import type { ContentBlockParam } from './context'
import type { CloseReason, ConversationHost } from './host'
import type { CoreRpc } from './mcp/server'
import { CapacityError } from './pool'

/** What the link drives: the HostPool (tests pass spies). */
export interface LinkPool {
  ensure(spec: HostSpec): Promise<unknown>
  get(sessionId: string): Pick<ConversationHost, 'state' | 'send' | 'interrupt'> | undefined
  close(sessionId: string, reason: CloseReason): Promise<void>
  purgeTree(rootId: string, personRef: string): Promise<void>
  closeAll(reason: 'shutdown' | 'link_lost' | 'maintenance'): Promise<void>
}

export interface LinkHandlers {
  pool: LinkPool
  hello: Omit<Hello, 'type'>
  log: Logger
  /** Retry, ping and rpc timers (tests drive them). */
  clock?: Clock
  /** How long a dial may take to upgrade (tests shorten it); HANDSHAKE_TIMEOUT_MS. */
  handshakeTimeoutMs?: number
}

const BACKOFF_MIN_MS = 1_000
const BACKOFF_MAX_MS = 30_000
/** Core pings every 10 s (P30); a link with no ping for this long is lost. */
const PING_TIMEOUT_MS = 30_000
/**
 * A dial that has not upgraded by then is abandoned and retried. Found by
 * e2e (Task 28a): after a Core restart, a dial to the old pod's address
 * hung for the kernel's SYN retries (138 s) with no timeout.
 */
const HANDSHAKE_TIMEOUT_MS = 10_000
/** A memory rpc Core has not answered by then fails the tool call (upstream_error). */
const RPC_TIMEOUT_MS = 30_000
/** Core's readLimit is 1 MiB of frame; Core → conductor frames carry attachments inline. */
const MAX_PAYLOAD = 64 * 1024 * 1024

interface Pending {
  resolve: (r: MemoryResult) => void
  reject: (e: Error) => void
  timer: unknown
}

/**
 * The conductor's one link to Core (P2): it dials Core with the projected
 * ServiceAccount token, re-read at every connect, and maps every C2 frame
 * both ways (S14). It is also the memory tools' CoreRpc (Task 18).
 *
 * Logs are metadata only: frame types, ids, statuses and close codes.
 */
export class CoreLink implements CoreRpc {
  private ws: WebSocket | null = null
  private open = false
  private stopped = false
  private failures = 0
  private retryTimer: unknown = null
  private pingTimer: unknown = null
  private rpcSeq = 0
  private readonly pending = new Map<string, Pending>()
  /** Each session's host.open still in flight: its turn.send and turn.interrupt wait for it. */
  private readonly opening = new Map<string, Promise<void>>()
  private readonly clock: Clock

  constructor(
    private readonly url: string,
    private readonly tokenFile: string,
    private readonly h: LinkHandlers,
  ) {
    this.clock = h.clock ?? realClock
  }

  /** The link is up: hello sent, frames flow. */
  get up(): boolean {
    return this.open
  }

  /** Starts dialing; reconnects with backoff until stop(). */
  connect(): void {
    if (this.stopped || this.ws !== null || this.retryTimer !== null) return
    this.dial()
  }

  /** Sends a frame if the link is up; otherwise it is dropped (the hosts close on link loss). */
  send(f: LinkFrame): void {
    if (this.open && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(f))
  }

  /** HostDeps.emit and onState for the session's host: event and host.state frames. */
  hostDeps(sessionId: string): { emit: (turnId: string, e: LinkEvent) => void; onState: (s: HostState) => void } {
    return {
      emit: (turnId, event) => this.send({ type: 'event', session_id: sessionId, turn_id: turnId, event }),
      onState: (s) => this.send(s),
    }
  }

  memory(sessionId: string, turnId: string, method: 'memory.remember' | 'memory.forget', params: { text: string; untrusted: boolean }): Promise<MemoryResult> {
    if (!this.open) return Promise.reject(new Error('core link is down'))
    const rpcId = `rpc_${++this.rpcSeq}`
    return new Promise<MemoryResult>((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        this.pending.delete(rpcId)
        reject(new Error('rpc timed out'))
      }, RPC_TIMEOUT_MS)
      this.pending.set(rpcId, { resolve, reject, timer })
      this.send({ type: 'rpc', rpc_id: rpcId, session_id: sessionId, turn_id: turnId, method, params })
    })
  }

  /** Stops reconnecting and closes the link (shutdown). */
  stop(): void {
    this.stopped = true
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.ws?.close(1001, 'conductor stopping')
  }

  private dial(): void {
    this.retryTimer = null
    let token: string
    try {
      token = readFileSync(this.tokenFile, 'utf8').trim()
    } catch {
      this.h.log.warn('core token file unreadable')
      this.retry()
      return
    }
    const ws = new WebSocket(this.url, {
      headers: { authorization: `Bearer ${token}` },
      perMessageDeflate: false,
      maxPayload: MAX_PAYLOAD,
      handshakeTimeout: this.h.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    })
    this.ws = ws
    let settled = false
    ws.on('unexpected-response', (req, res) => {
      // S43: 401, 403 and 503 are status-only; a 503 means TokenReview could not complete, and says when to retry.
      settled = true
      const status = res.statusCode ?? 0
      this.h.log.warn({ status }, 'core link refused')
      const after = Number(res.headers['retry-after'])
      req.destroy()
      res.resume()
      if (this.ws === ws) this.ws = null
      this.retry(Number.isFinite(after) && after > 0 ? after * 1000 : 0)
    })
    ws.on('open', () => {
      if (this.ws !== ws) return
      this.open = true
      this.failures = 0
      this.send({ type: 'hello', ...this.h.hello })
      this.h.log.info('core link up')
      this.armPing()
    })
    ws.on('ping', () => {
      if (this.ws === ws) this.armPing()
    })
    ws.on('message', (data, isBinary) => {
      if (this.ws === ws) this.receive(data, isBinary)
    })
    ws.on('error', (e: Error) => {
      // 'close' follows; the error text may hold the URL's details, so it is not logged.
      if (e.message === 'Opening handshake has timed out') this.h.log.warn('core link handshake timed out')
    })
    ws.on('close', (code) => {
      if (settled || this.ws !== ws) return
      settled = true
      this.ws = null
      if (this.open) this.lost(code)
      this.retry()
    })
  }

  /** P2: on link loss every CLI goes at once, and pending rpcs fail. */
  private lost(code: number): void {
    this.open = false
    if (this.pingTimer !== null) this.clock.clearTimeout(this.pingTimer)
    this.pingTimer = null
    this.h.log.warn({ code }, 'core link lost')
    for (const [id, p] of this.pending) {
      this.clock.clearTimeout(p.timer)
      p.reject(new Error('core link lost'))
      this.pending.delete(id)
    }
    void this.h.pool.closeAll('link_lost').catch(() => this.h.log.warn('closing hosts after link loss failed'))
  }

  private retry(atLeastMs = 0): void {
    if (this.stopped) return
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.failures)
    this.failures++
    this.retryTimer = this.clock.setTimeout(() => this.dial(), Math.max(backoff, atLeastMs))
  }

  private armPing(): void {
    if (this.pingTimer !== null) this.clock.clearTimeout(this.pingTimer)
    const ws = this.ws
    this.pingTimer = this.clock.setTimeout(() => {
      this.pingTimer = null
      if (this.ws !== ws || ws === null) return
      this.h.log.warn('no ping from core; the link is lost')
      ws.terminate()
    }, PING_TIMEOUT_MS)
  }

  /** Runs fn now, or once the session's host.open in flight has settled (frames keep their order). */
  private afterOpen(sessionId: string, fn: () => void): void {
    const p = this.opening.get(sessionId)
    if (p === undefined) fn()
    else void p.then(fn)
  }

  private receive(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) {
      this.h.log.warn('binary frame from core dropped')
      return
    }
    let f: LinkFrame
    try {
      f = decodeLinkFrame(JSON.parse(data.toString()))
    } catch {
      this.h.log.warn('undecodable frame from core dropped')
      return
    }
    const { pool, log } = this.h
    switch (f.type) {
      case 'host.open': {
        const id = f.session_id
        const p = pool.ensure(f.spec).then(
          () => undefined,
          (e: unknown) => {
            if (e instanceof CapacityError) this.send({ type: 'host.state', session_id: id, state: 'closed', reason: 'capacity' })
            else log.warn({ session_id: id }, 'host open failed')
          },
        )
        this.opening.set(id, p)
        void p.finally(() => {
          if (this.opening.get(id) === p) this.opening.delete(id)
        })
        return
      }
      case 'turn.send': {
        // Core sends a session's first turn.send right behind its host.open
        // (Task 10's lazy open): the turn waits for that open, then goes to the
        // host if it is ready. The idle-eviction race (Task 10): a turn.send for
        // a session with no open host is dropped, never answered.
        this.afterOpen(f.session_id, () => {
          const h = pool.get(f.session_id)
          if (h === undefined || h.state !== 'ready') {
            log.warn({ session_id: f.session_id, turn_id: f.turn_id }, 'turn.send dropped: no ready host')
            return
          }
          try {
            h.send({ turnId: f.turn_id, content: toParams(f.content), untrusted: f.untrusted })
          } catch {
            log.warn({ session_id: f.session_id, turn_id: f.turn_id }, 'turn.send dropped: the host refused it')
          }
        })
        return
      }
      case 'turn.interrupt':
        // Behind an open in flight, as its turn.send is: never before it.
        this.afterOpen(f.session_id, () => {
          pool
            .get(f.session_id)
            ?.interrupt()
            .catch(() => log.warn({ session_id: f.session_id }, 'interrupt failed'))
        })
        return
      case 'host.close':
        pool.close(f.session_id, f.reason).catch(() => log.warn({ session_id: f.session_id }, 'host close failed'))
        return
      case 'tree.purge': {
        // S39: the ack goes after the purge settles, also when it failed (logged).
        const { root_id: rootId, person_ref: personRef } = f
        pool
          .purgeTree(rootId, personRef)
          .catch(() => log.warn({ root_id: rootId }, 'tree purge failed'))
          .finally(() => this.send({ type: 'tree.purged', root_id: rootId }))
        return
      }
      case 'rpc.result': {
        const p = this.pending.get(f.rpc_id)
        if (p === undefined) {
          log.warn({ rpc_id: f.rpc_id }, 'rpc.result for no pending rpc')
          return
        }
        this.pending.delete(f.rpc_id)
        this.clock.clearTimeout(p.timer)
        if (f.ok && f.result) p.resolve(f.result)
        else p.reject(new Error(f.error?.code ?? 'upstream_error'))
        return
      }
      case 'shutdown':
        pool.closeAll(f.reason === 'maintenance' ? 'maintenance' : 'shutdown').catch(() => log.warn('closing hosts for shutdown failed'))
        return
      default:
        log.warn({ frame: f.type }, 'unexpected frame from core dropped')
    }
  }
}

/** C2 turn.send content as query() takes it: the same blocks. */
export function toParams(content: ContentBlock[]): ContentBlockParam[] {
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text }
    return { type: b.type, source: { type: 'base64', media_type: b.source.media_type, data: b.source.data } } as ContentBlockParam
  })
}
