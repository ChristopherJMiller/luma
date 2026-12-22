import { existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostSpec } from '@luma/protocol'
import type { CloseReason, ConversationHost } from './host'

/** Every host slot is starting or running: the link answers host.state{closed, reason: "capacity"}. */
export class CapacityError extends Error {
  constructor(max: number) {
    super(`all ${max} hosts are busy`)
    this.name = 'CapacityError'
  }
}

export interface PoolOptions {
  /** C6 LUMA_MAX_HOSTS: 4. */
  max: number
  /** LUMA_IDLE_MINUTES × 60 000 (S4); an idle host closes as `idle` after it. */
  idleMs: number
  dataDir: string
  factory: (s: HostSpec) => ConversationHost
  /** The transcript rows of a purged tree go too (PgSessionStore.deleteProject). */
  store?: { deleteProject(projectKey: string): Promise<void> }
}

/**
 * The conductor's hosts, one per open session, at most `max`. A full pool
 * evicts its least recently active idle host; with none idle, ensure throws
 * CapacityError.
 */
export class HostPool {
  private readonly hosts = new Map<string, ConversationHost>()
  /** Hosts still closing, by session: a new host for the session waits for the old one (S51). */
  private readonly closing = new Map<string, Promise<void>>()
  private readonly opening = new Map<string, Promise<ConversationHost>>()
  private readonly sweep: ReturnType<typeof setInterval>

  constructor(private readonly o: PoolOptions) {
    this.sweep = setInterval(() => this.closeIdle(), Math.min(Math.max(o.idleMs / 4, 25), 15_000))
    this.sweep.unref()
  }

  /** The session's open host, or a new one, opened. */
  ensure(spec: HostSpec): Promise<ConversationHost> {
    const id = spec.session_id
    const pending = this.opening.get(id)
    if (pending) return pending
    const live = this.get(id)
    if (live) return Promise.resolve(live)

    // The slot is taken synchronously, so concurrent ensures cannot overfill the pool.
    let evicted: ConversationHost | undefined
    if (this.hosts.size >= this.o.max) {
      evicted = [...this.hosts.values()].filter((h) => h.state === 'ready' && !h.closing).sort((a, b) => a.lastActivityMs - b.lastActivityMs)[0]
      if (!evicted) return Promise.reject(new CapacityError(this.o.max))
    }
    const evicting = evicted ? this.retire(evicted, 'evicted') : Promise.resolve()
    const host = this.o.factory(spec)
    this.hosts.set(id, host)
    const p = (async () => {
      await evicting
      await this.closing.get(id)
      try {
        await host.open()
      } catch (e) {
        if (this.hosts.get(id) === host) this.hosts.delete(id)
        throw e
      }
      return host
    })().finally(() => this.opening.delete(id))
    this.opening.set(id, p)
    return p
  }

  /** The session's host unless it has closed (a CLI that died closes itself). */
  get(id: string): ConversationHost | undefined {
    const h = this.hosts.get(id)
    if (h && h.state === 'closed') {
      this.hosts.delete(id)
      return undefined
    }
    return h
  }

  /**
   * S14, S39: closes the tree's hosts and waits for their streams to end and
   * their store appends to settle, then removes the tree's project dirs, any
   * claude-resume copy of its transcripts left in TMPDIR, and its rows. Runs
   * the same with no host of the tree open.
   */
  async purgeTree(rootId: string, personRef: string): Promise<void> {
    const tree = [...this.hosts.values()].filter((h) => h.spec.root_id === rootId)
    await Promise.all(tree.map((h) => this.retire(h, 'deleted')))
    await Promise.all([...this.opening.entries()].filter(([id]) => this.hosts.get(id)?.spec.root_id === rootId).map(([, p]) => p.catch(() => undefined)))
    rmSync(join(this.o.dataDir, 'conv', rootId), { recursive: true, force: true })
    rmSync(join(this.o.dataDir, 'config', personRef, 'projects', rootId), { recursive: true, force: true })
    // The SDK removes a resumed host's copy on close (S34); this catches one it left.
    const tmp = tmpdir()
    for (const d of existsSync(tmp) ? readdirSync(tmp) : []) {
      if (d.startsWith('claude-resume-') && existsSync(join(tmp, d, 'projects', rootId))) rmSync(join(tmp, d), { recursive: true, force: true })
    }
    await this.o.store?.deleteProject(rootId)
  }

  /** host.close from Core: closes the session's host, if one is open. */
  async close(sessionId: string, reason: CloseReason): Promise<void> {
    const h = this.hosts.get(sessionId)
    if (h) await this.retire(h, reason)
  }

  /**
   * Closes every host at once, opening ones included (an opening host sees
   * the close and gives up; P2: on link loss no CLI waits for another).
   */
  async closeAll(reason: 'shutdown' | 'link_lost' | 'maintenance'): Promise<void> {
    const opening = [...this.opening.values()]
    await Promise.all([...this.hosts.values()].map((h) => this.retire(h, reason)))
    await Promise.all(opening.map((p) => p.catch(() => undefined)))
  }

  /** Stops the idle sweep (tests; the conductor's pool lives as long as the process). */
  stop(): void {
    clearInterval(this.sweep)
  }

  /** Every open host, for the link's status and metrics. */
  list(): ConversationHost[] {
    return [...this.hosts.values()].filter((h) => h.state !== 'closed')
  }

  private closeIdle(): void {
    const now = Date.now()
    for (const h of this.hosts.values()) {
      if (h.state === 'ready' && !h.closing && now - h.lastActivityMs >= this.o.idleMs) void this.retire(h, 'idle')
    }
  }

  /** Takes the host out of the pool and closes it. */
  private retire(h: ConversationHost, reason: CloseReason): Promise<void> {
    const id = h.spec.session_id
    if (this.hosts.get(id) === h) this.hosts.delete(id)
    const p = h.close(reason)
    this.closing.set(id, p)
    void p.finally(() => {
      if (this.closing.get(id) === p) this.closing.delete(id)
    })
    return p
  }
}
