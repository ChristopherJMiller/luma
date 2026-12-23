import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type Query, query, type SDKMessage, type SDKUserMessage, type SessionKey, type SessionStore, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, HostState, LinkEvent } from '@luma/protocol'
import { coalescedEmitter } from './coalesce'
import { type ContentBlockParam, ContextInjector } from './context'
import { makeHooks } from './hooks'
import type { MemoryMcpServer } from './mcp/server'
import type { Metrics } from './metrics'
import { buildQueryOptions } from './options'
import { AsyncQueue } from './queue'
import { totalsFromEntries } from './sessionstore/totals'
import type { SiteConfig } from './site'
import { CONTEXT_DELIVERY } from './spike-results'
import { beginTurn, newTranslateCtx, type SloExclusion, type TranslateCtx, translate } from './translate'
import { TurnState } from './turnstate'

export interface HostDeps {
  site: SiteConfig
  store: SessionStore
  /** The conductor's one memory MCP server; it holds Core's rpc (Task 18). */
  mcp: MemoryMcpServer
  emit: (turnId: string, e: LinkEvent) => void
  /**
   * → host.state frames (S2). Every host reports `closed` once, a failed
   * open included, except a close for link loss, which reports nothing.
   */
  onState: (s: HostState) => void
  metrics: Metrics
}

/** `error`: Core gave up on a stuck turn (host.close, S48), or the CLI died. */
export type CloseReason = 'idle' | 'evicted' | 'shutdown' | 'deleted' | 'link_lost' | 'maintenance' | 'error'

/**
 * The client error of a turn a close cuts short (C3), or null where none is
 * owed: an idle or evicted host is never running, a deleted session has no
 * reader, and after link loss or Core's own `error` close Core fails the
 * turn itself.
 */
export function closeErrorCode(reason: CloseReason): 'conductor_restarted' | 'maintenance' | null {
  switch (reason) {
    case 'shutdown':
      return 'conductor_restarted'
    case 'maintenance':
      return 'maintenance'
    default:
      return null
  }
}

/** How long the MCP server may take to connect before the open fails (Spike S10). */
const MCP_CONNECT_MS = 20_000
/** A close under a running turn interrupts it and waits this long for its result. */
const INTERRUPT_GRACE_MS = 10_000
/** After the input ends, the CLI gets this long to exit (it writes its cost-state) before close() kills it. */
const EXIT_GRACE_MS = 30_000
/**
 * Link loss and Core giving up on a stuck turn: no result can be delivered,
 * so no interrupt, and the CLI gets this long to exit before it is killed
 * (P2: every CLI goes at once on link loss).
 */
const FAST_EXIT_MS = 3_000

/**
 * One conversation's CLI: one long-lived query() over a held-open input
 * (#348), configured by Task 16's builders, with Task 18's hooks and memory
 * tools and Task 19a's translation.
 */
export class ConversationHost {
  private _state: 'starting' | 'ready' | 'running' | 'closed' = 'starting'
  private _lastActivityMs = Date.now()
  private _sdkSessionId: string | null
  private reportedSessionId: string | null = null
  private q: Query | null = null
  private readonly input = new AsyncQueue<SDKUserMessage>()
  private readonly ts = new TurnState()
  private readonly abort = new AbortController()
  private readonly tctx: TranslateCtx
  private readonly emitter: ReturnType<typeof coalescedEmitter>
  private readonly injector: ContextInjector
  private readonly store: ReturnType<typeof trackingStore>
  private turnId: string | null = null
  private turns = 0
  /** The newest API reply in the loaded transcript, for the cold-resume rule. */
  private lastReplyMs: number | null = null
  private mcpRegistered = false
  private closingP: Promise<void> | null = null
  private openP: Promise<void> | null = null
  private streamEnded = false
  private readonly streamEnd: Promise<void>
  private endStream!: () => void
  private turnWaiters: (() => void)[] = []

  constructor(
    readonly spec: HostSpec,
    private readonly deps: HostDeps,
  ) {
    this._sdkSessionId = spec.resume && !spec.resume.fork ? spec.resume.sdk_session_id : null
    this.tctx = newTranslateCtx(spec, null)
    this.emitter = coalescedEmitter((e) => {
      if (this.turnId !== null) deps.emit(this.turnId, e)
    })
    this.injector = new ContextInjector({ delivery: CONTEXT_DELIVERY, profileContext: spec.profile_context, fresh: spec.resume === null })
    this.store = trackingStore(deps.store)
    this.streamEnd = new Promise((ok) => (this.endStream = ok))
  }

  get state(): 'starting' | 'ready' | 'running' | 'closed' {
    return this._state
  }

  get lastActivityMs(): number {
    return this._lastActivityMs
  }

  get sdkSessionId(): string | null {
    return this._sdkSessionId
  }

  /** Closing or closed: it takes no turn. */
  get closing(): boolean {
    return this.closingP !== null
  }

  /** Starts the CLI and reports `ready` once its MCP server is connected. Throws (after reporting `closed`) if it cannot. */
  open(): Promise<void> {
    this.openP ??= this.doOpen()
    return this.openP
  }

  private async doOpen(): Promise<void> {
    const { spec, deps } = this
    try {
      const d = deps.site.dataDir
      for (const dir of [join(d, 'conv', spec.root_id), join(d, 'config', spec.person.ref), join(d, 'home', spec.person.ref), deps.site.tmpDir]) {
        mkdirSync(dir, { recursive: true })
      }
      if (spec.resume) {
        // P11, S31: the baseline is the transcript the CLI will load (a fork's is its source's), never resume.baseline_totals.
        const entries = (await deps.store.load({ projectKey: spec.root_id, sessionId: spec.resume.sdk_session_id })) ?? []
        this.tctx.baseline = totalsFromEntries(entries)
        this.lastReplyMs = newestReply(entries)
      }
      if (this.closingP) throw new Error('closed while opening')
      const mcp = spec.agent.mcp.length > 0 ? deps.mcp.register(spec.session_id, this.ts) : null
      this.mcpRegistered = mcp !== null
      const hooks = makeHooks(this.ts, spec, { profileContext: spec.profile_context, emit: (e) => this.emitter.emit(e), metrics: deps.metrics })
      const options = buildQueryOptions(spec, deps.site, {
        sessionStore: this.store.store,
        hooks,
        mcp,
        abortController: this.abort,
        onStderr: (bytes) => deps.metrics.cliStderrBytes.inc(bytes),
      })
      this.q = query({ prompt: this.input, options })
      deps.metrics.cliSpawns.inc({ reason: spec.resume === null ? 'start' : spec.resume.fork ? 'fork' : 'resume' })
      this.setState('starting')
      void this.pump(this.q)
      if (options.mcpServers) await this.waitMcp(this.q)
      if (this.closingP) throw new Error('closed while opening')
      this.setState('ready')
      this._lastActivityMs = Date.now()
      this.report({ state: 'ready', ...(this._sdkSessionId === null ? {} : { sdk_session_id: this._sdkSessionId }) })
      this.reportedSessionId = this._sdkSessionId
    } catch (e) {
      if (!this.closingP) void this.closeWith('error')
      await this.closingP
      throw e
    }
  }

  /** Spike S10: every server connected before the first prompt, so the first request lists the memory tools. */
  private async waitMcp(q: Query): Promise<void> {
    const deadline = Date.now() + MCP_CONNECT_MS
    for (;;) {
      if (this.closingP || this.streamEnded) throw new Error('host ended before its MCP server connected')
      const st = await q.mcpServerStatus()
      if (st.length > 0 && st.every((s) => s.status === 'connected')) return
      if (st.some((s) => s.status === 'failed')) throw new Error('MCP server failed to connect')
      if (Date.now() > deadline) throw new Error('MCP server did not connect in time')
      await new Promise((ok) => setTimeout(ok, 100))
    }
  }

  /**
   * Starts a turn. Synchronous, so the host is `running` before anything
   * else can close it as idle (the idle-eviction race). Throws on a host that
   * is not ready: the link drops that turn.send (Task 19c).
   */
  send(t: { turnId: string; content: ContentBlockParam[]; untrusted: boolean }): void {
    if (this._state !== 'ready' || this.closingP) throw new Error(`host is ${this.closingP ? 'closing' : this._state}`)
    const now = Date.now()
    this.setState('running')
    this.turnId = t.turnId
    this.ts.beginTurn(t.turnId, t.untrusted)
    beginTurn(this.tctx, this.exclusion(now))
    this.turns++
    this._lastActivityMs = now
    this.input.push({ type: 'user', message: { role: 'user', content: this.injector.apply(t.content) }, parent_tool_use_id: null })
  }

  /**
   * P10: a fresh session's first request is `first`. A request after a gap
   * longer than the cache TTL, since the host's last turn or, for the first
   * turn after a resume, since the transcript's newest reply, is
   * `cold_resume`: nothing in band marks it (SLO_SIGNALS.coldResume).
   */
  private exclusion(now: number): SloExclusion {
    if (this.turns === 0 && this.spec.resume === null) return 'first'
    const last = this.turns === 0 ? this.lastReplyMs : this._lastActivityMs
    return last !== null && now - last > ttlMs(this.spec.cache_ttl) ? 'cold_resume' : 'none'
  }

  /** Interrupts the running turn; it still ends on its turn_result, with no error. */
  async interrupt(): Promise<void> {
    if (this._state !== 'running' || this.q === null) return
    this.tctx.interrupted = true
    await this.q.interrupt()
  }

  close(reason: CloseReason): Promise<void> {
    return this.closeWith(reason)
  }

  private closeWith(reason: CloseReason): Promise<void> {
    this.closingP ??= this.doClose(reason)
    return this.closingP
  }

  /**
   * Ends a running turn by interrupt (it may still send its turn_result),
   * after the error that says why when the conductor is going away
   * (closeErrorCode): an interrupted turn's result carries no error, so
   * Core would store the cut turn as complete. Then it
   * ends the input so the CLI exits cleanly and writes its cost-state, then
   * closes the query, waits for the host's store appends to settle (S39) and
   * removes the fresh session's local transcript (P18). A store-resumed
   * CLI's copy is the SDK's claude-resume dir, which close() removes (S34).
   */
  private async doClose(reason: CloseReason): Promise<void> {
    const q = this.q
    const fast = reason === 'link_lost' || reason === 'error'
    if (q !== null && !this.streamEnded) {
      if (this._state === 'running' && !fast) {
        const code = closeErrorCode(reason)
        if (code !== null) this.emitter.emit({ type: 'error', code, retryable: true })
        this.tctx.interrupted = true
        await within(
          q.interrupt().then(
            () => this.turnEnded(),
            () => undefined,
          ),
          INTERRUPT_GRACE_MS,
        )
      }
      this.input.end()
      await within(this.streamEnd, fast ? FAST_EXIT_MS : EXIT_GRACE_MS)
    }
    this.input.end()
    q?.close()
    await this.store.settle()
    if (this.mcpRegistered) this.deps.mcp.unregister(this.spec.session_id)
    if (this._sdkSessionId !== null) {
      const project = join(this.deps.site.dataDir, 'config', this.spec.person.ref, 'projects', this.spec.root_id)
      rmSync(join(project, `${this._sdkSessionId}.jsonl`), { force: true })
      rmSync(join(project, this._sdkSessionId), { recursive: true, force: true })
    }
    this.turnId = null
    this.setState('closed')
    // After link loss there is no Core to tell: a newer link's Core never opened this host.
    if (reason !== 'link_lost') this.report({ state: 'closed', reason })
  }

  private turnEnded(): Promise<void> {
    if (this._state !== 'running') return Promise.resolve()
    return new Promise((ok) => this.turnWaiters.push(ok))
  }

  private async pump(q: Query): Promise<void> {
    try {
      for await (const m of q) this.handle(m)
    } catch {
      // The CLI died or was killed; the close below reports it. Its stderr is not read (metadata-only logging).
    } finally {
      this.streamEnded = true
      this.endStream()
      // A stream that ends on its own (a crash, SIGKILL): no result will come (S48).
      if (!this.closingP && this.openP) void this.closeWith('error')
    }
  }

  private handle(m: SDKMessage): void {
    if (m.type === 'system') {
      if (m.subtype === 'init') this.onInit(m.session_id)
      else if (m.subtype === 'compact_boundary') this.injector.onCompactBoundary()
      else if (m.subtype === 'mirror_error') this.deps.metrics.mirrorErrors.inc()
    }
    const before = this.tctx.thinkingDropped
    const events = translate(m, this.tctx)
    if (this.tctx.thinkingDropped > before) this.deps.metrics.thinkingDropped.inc(this.tctx.thinkingDropped - before)
    for (const e of events) this.emitter.emit(e)
    if (m.type === 'result') {
      this.emitter.flush()
      this.turnId = null
      this._lastActivityMs = Date.now()
      if (this._state === 'running') this.setState('ready')
      for (const w of this.turnWaiters.splice(0)) w()
    }
  }

  /** S2: a fresh session's (or a fork's) id is known once the SDK reports it; Core is told at once. */
  private onInit(sessionId: string): void {
    this._sdkSessionId = sessionId
    if (this.reportedSessionId === sessionId || this._state === 'closed' || this._state === 'starting') return
    this.reportedSessionId = sessionId
    this.report({ state: 'ready', sdk_session_id: sessionId })
  }

  private report(s: Omit<HostState, 'type' | 'session_id'>): void {
    this.deps.onState({ type: 'host.state', session_id: this.spec.session_id, ...s })
  }

  /** The hosts gauge counts this host under its state from the CLI's start until it closes. */
  private setState(s: 'starting' | 'ready' | 'running' | 'closed'): void {
    const g = this.deps.metrics.hosts
    if (this.counted) g.dec({ state: this._state })
    this._state = s
    this.counted = s !== 'closed'
    if (this.counted) g.inc({ state: s })
  }

  private counted = false
}

/**
 * The host's view of the store: every append is tracked, so a close can wait
 * for the last one to settle (S39: Core deletes a purged tree's rows on the
 * ack that follows). A plain object holding only the methods the store has:
 * the SDK looks for the optional ones.
 */
function trackingStore(inner: SessionStore): { store: SessionStore; settle(): Promise<void> } {
  const inflight = new Set<Promise<void>>()
  const store: SessionStore = {
    append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
      const p = inner.append(key, entries)
      const settled = p.then(
        () => undefined,
        () => undefined,
      )
      inflight.add(settled)
      void settled.then(() => inflight.delete(settled))
      return p
    },
    load: (key) => inner.load(key),
  }
  if (inner.delete) store.delete = inner.delete.bind(inner)
  if (inner.listSubkeys) store.listSubkeys = inner.listSubkeys.bind(inner)
  return {
    store,
    async settle() {
      while (inflight.size > 0) await Promise.all([...inflight])
    },
  }
}

function newestReply(entries: SessionStoreEntry[]): number | null {
  let newest: number | null = null
  for (const e of entries as Record<string, unknown>[]) {
    if (e.type !== 'assistant' || typeof e.timestamp !== 'string') continue
    const t = Date.parse(e.timestamp)
    if (Number.isFinite(t) && (newest === null || t > newest)) newest = t
  }
  return newest
}

/** HostSpec.cache_ttl: `5m` or `1h`. */
export function ttlMs(ttl: string): number {
  const m = /^(\d+)([mh])$/.exec(ttl)
  if (!m) throw new Error(`cache_ttl ${JSON.stringify(ttl)} is not like 5m or 1h`)
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000)
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([p, new Promise((ok) => (timer = setTimeout(ok, ms)))])
  clearTimeout(timer)
}
