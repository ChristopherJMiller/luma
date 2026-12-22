// The conductor's integration rig: the real CLI (the platform package's
// native claude, S35) driven by the real ConversationHost and HostPool,
// against the fakeanthropic binary (`make fakeanthropic`) and pgtest. The
// fake records every request with its thinking-binding verdict.
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SessionStore } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, HostState, LinkEvent, MemoryResult, Resume } from '@luma/protocol'
import pg from 'pg'
import { afterAll, afterEach, beforeAll } from 'vitest'
import { ConversationHost } from '../../src/host'
import { type CoreRpc, MemoryMcpServer } from '../../src/mcp/server'
import { createMetrics, type Metrics } from '../../src/metrics'
import { pgConfigFromEnv } from '../../src/pgconfig'
import { HostPool, type PoolOptions } from '../../src/pool'
import { PgSessionStore } from '../../src/sessionstore/pg'
import type { SiteConfig } from '../../src/site'
import { lumaFast } from '../fixtures'
import { startPg, type TestPg } from '../pgtest'

export const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const FAKE_BIN = join(REPO_ROOT, 'bin/fakeanthropic')
/** The fake's thinking-signature key: a fixed test value, not a secret. */
const BINDING_KEY_HEX = Buffer.from('luma conductor int binding key, not a secret').toString('hex')

/** The native CLI of the direct @anthropic-ai/claude-code pin (S19, S35), never bin/claude.exe. */
export function cliPath(): string {
  const pkg = createRequire(import.meta.url).resolve('@anthropic-ai/claude-code/package.json')
  const native = createRequire(pkg).resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)
  return join(dirname(native), 'claude')
}

// ---------------------------------------------------------------------------
// The fake

/** One step of a fakeanthropic script (test/fakeanthropic README "Scripts"). */
export interface Step {
  text?: string
  tool_uses?: { name: string; input?: Record<string, unknown> }[]
  no_thinking?: boolean
  usage?: { input?: number; output?: number; cache_read?: number; cache_creation?: number; ephemeral_1h?: number; web_search_requests?: number }
  status?: number
  model?: string
  stop_reason?: string
  input_transformations?: { type: string; path: string; reason: string }[]
}

export interface FakeRequest {
  seq: number
  path: string
  header: Record<string, string[]>
  bindingOk: boolean
  body: Buffer
  json: any
}

export class Fake {
  private constructor(
    private readonly proc: ChildProcess,
    readonly baseUrl: string,
    private readonly recordDir: string,
  ) {}

  static async start(dir: string, scripts: Record<string, Step[]>): Promise<Fake> {
    mkdirSync(dir, { recursive: true })
    const scriptsPath = join(dir, 'scripts.json')
    writeFileSync(scriptsPath, JSON.stringify(scripts))
    const recordDir = join(dir, 'rec')
    const proc = spawn(FAKE_BIN, ['--listen', '127.0.0.1:0', '--scripts', scriptsPath, '--record-dir', recordDir, '--binding-key-hex', BINDING_KEY_HEX], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    proc.stderr?.resume()
    const addr = await new Promise<string>((ok, fail) => {
      let out = ''
      proc.once('error', fail)
      proc.once('exit', (code) => fail(new Error(`fakeanthropic exited ${code} (run make fakeanthropic)`)))
      proc.stdout?.on('data', (d: Buffer) => {
        out += d.toString()
        const m = /fakeanthropic listening on (\S+)\n/.exec(out)
        if (m) ok(m[1] as string)
      })
    })
    return new Fake(proc, `http://${addr}`, recordDir)
  }

  /** Every request so far, in Seq order. */
  requests(): FakeRequest[] {
    if (!existsSync(this.recordDir)) return []
    return readdirSync(this.recordDir)
      .filter((f) => f.endsWith('.meta.json'))
      .sort()
      .map((f) => {
        const meta = JSON.parse(readFileSync(join(this.recordDir, f), 'utf8'))
        const body = readFileSync(join(this.recordDir, f.replace('.meta.json', '.body')))
        let json: unknown
        try {
          json = JSON.parse(body.toString('utf8'))
        } catch {
          json = undefined
        }
        return { seq: meta.seq, path: meta.path, header: meta.header ?? {}, bindingOk: meta.binding_ok, body, json }
      })
  }

  async stop(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return
    const exited = new Promise((ok) => this.proc.once('exit', ok))
    this.proc.kill('SIGTERM')
    await exited
  }
}

export function header(r: FakeRequest, name: string): string | undefined {
  const k = Object.keys(r.header).find((h) => h.toLowerCase() === name.toLowerCase())
  return k === undefined ? undefined : r.header[k]?.[0]
}
export const isMessages = (r: FakeRequest) => r.path.split('?')[0] === '/v1/messages'
export const requestClass = (r: FakeRequest) => header(r, 'x-claude-code-request-class')
export const mainRequests = (rs: FakeRequest[]) => rs.filter((r) => isMessages(r) && requestClass(r) === 'main')

/** The raw body with its one metadata member emptied (the session and device ids live there). */
export function withoutMetadata(r: FakeRequest): string {
  const re = /"metadata":\{"user_id":"(?:[^"\\]|\\.)*"\}/g
  const s = r.body.toString('utf8')
  if ((s.match(re)?.length ?? 0) !== 1) throw new Error(`request ${r.seq}: not one metadata member`)
  return s.replace(re, '"metadata":{}')
}

export const sessionIdOf = (r: FakeRequest): string => JSON.parse(r.json.metadata.user_id).session_id

export const blocks = (r: FakeRequest): any[] => (r.json?.messages ?? []).flatMap((m: any) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]))

// ---------------------------------------------------------------------------
// Core's side: an rpc that can hold a turn open, and a recorder

/** Core's memory rpc: answers `applied`, or holds every call until release(). */
export class HeldRpc implements CoreRpc {
  calls: Parameters<CoreRpc['memory']>[] = []
  private held: (() => void)[] | null = null
  hold(): void {
    this.held = []
  }
  release(): void {
    const h = this.held ?? []
    this.held = null
    for (const ok of h) ok()
  }
  async memory(...args: Parameters<CoreRpc['memory']>): Promise<MemoryResult> {
    this.calls.push(args)
    if (this.held) await new Promise<void>((ok) => this.held?.push(ok))
    return { status: 'applied', write_id: `mw_${this.calls.length}` }
  }
}

export interface RigOptions {
  fake: Fake
  store: SessionStore
  dataDir: string
}

/** One test's conductor: site, metrics, memory server, and every event and state the hosts report. */
export class Rig {
  readonly site: SiteConfig
  readonly metrics: Metrics = createMetrics()
  readonly rpc = new HeldRpc()
  readonly mcp: MemoryMcpServer
  readonly events: { turnId: string; e: LinkEvent }[] = []
  readonly states: HostState[] = []
  private readonly hosts: ConversationHost[] = []
  private readonly pools: HostPool[] = []
  private turnSeq = 0

  private constructor(readonly o: RigOptions) {
    this.site = {
      gatewayBaseUrl: o.fake.baseUrl,
      gatewayToken: 'int-gateway-token-not-a-secret',
      workspace: 'interactive',
      httpsProxy: 'http://127.0.0.1:9',
      noProxy: '127.0.0.1,localhost',
      cliPath: cliPath(),
      dataDir: o.dataDir,
      tmpDir: join(o.dataDir, 'tmp'),
    }
    mkdirSync(this.site.tmpDir, { recursive: true })
    // S34: a store resume copies the transcript into the SDK process's tmpdir.
    process.env.TMPDIR = this.site.tmpDir
    this.mcp = new MemoryMcpServer(this.rpc, { host: '127.0.0.1', port: 0 })
  }

  static async start(o: RigOptions): Promise<Rig> {
    const r = new Rig(o)
    await r.mcp.start()
    return r
  }

  host(spec: HostSpec, store: SessionStore = this.o.store): ConversationHost {
    const h = new ConversationHost(spec, {
      site: this.site,
      store,
      mcp: this.mcp,
      emit: (turnId, e) => this.events.push({ turnId, e }),
      onState: (s) => this.states.push(s),
      metrics: this.metrics,
    })
    this.hosts.push(h)
    return h
  }

  pool(o: Partial<PoolOptions> = {}): HostPool {
    const p = new HostPool({ max: 4, idleMs: 600_000, dataDir: this.site.dataDir, factory: (s) => this.host(s), ...o })
    this.pools.push(p)
    return p
  }

  eventsOf(turnId: string): LinkEvent[] {
    return this.events.filter((x) => x.turnId === turnId).map((x) => x.e)
  }

  statesOf(sessionId: string): Omit<HostState, 'type' | 'session_id'>[] {
    return this.states.filter((s) => s.session_id === sessionId).map(({ type: _t, session_id: _s, ...rest }) => rest)
  }

  /** Sends a turn without waiting; returns its turn id. */
  send(h: ConversationHost, text: string): string {
    const turnId = `turn_${++this.turnSeq}`
    h.send({ turnId, content: [{ type: 'text', text }], untrusted: false })
    return turnId
  }

  /** Sends a turn and waits for its turn_result. */
  async turn(h: ConversationHost, text: string): Promise<{ turnId: string; events: LinkEvent[]; result: Extract<LinkEvent, { type: 'turn_result' }> }> {
    const turnId = this.send(h, text)
    const result = await this.resultOf(turnId)
    return { turnId, events: this.eventsOf(turnId), result }
  }

  async resultOf(turnId: string): Promise<Extract<LinkEvent, { type: 'turn_result' }>> {
    await until(() => this.eventsOf(turnId).some((e) => e.type === 'turn_result'))
    return this.eventsOf(turnId).find((e) => e.type === 'turn_result') as Extract<LinkEvent, { type: 'turn_result' }>
  }

  async cleanup(): Promise<void> {
    for (const p of this.pools) p.stop()
    await Promise.all(this.hosts.map((h) => h.close('shutdown').catch(() => undefined)))
    await this.mcp.stop()
    process.env.TMPDIR = BASE_TMP
  }
}

/** Waits until pred holds, polling. */
export async function until(pred: () => boolean, timeoutMs = 60_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((ok) => setTimeout(ok, 25))
  }
}

let ids = 0
/** A fresh synthetic id with Core's prefix shape. */
export const newId = (prefix = 'ses') => `${prefix}_int${process.pid}x${Date.now().toString(36)}x${++ids}`

/** lumaFast() for one session of one tree. */
export function specFor(o: { root: string; session: string; resume?: Resume | null; limits?: Partial<HostSpec['agent']['limits']> }): HostSpec {
  const s = lumaFast()
  s.root_id = o.root
  s.session_id = o.session
  s.resume = o.resume ?? null
  if (o.limits) s.agent.limits = { ...s.agent.limits, ...o.limits }
  return s
}

/** The temp dir the tests started with: a rig points TMPDIR into its data dir (S34). */
const BASE_TMP = tmpdir()

/** A fresh temp dir for one test. */
export const tempDir = (name: string) => mkdtempSync(join(BASE_TMP, `luma-int-${name}-`))

/** The CLI processes this process spawned for one tree (their env names the tree). */
export function cliPids(rootId: string): number[] {
  const marker = `CLAUDE_CODE_PROJECT_DIR_NAME=${rootId}`
  const pids: number[] = []
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue
    try {
      const stat = readFileSync(`/proc/${p}/stat`, 'utf8')
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
      if (ppid !== process.pid) continue
      if (readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(marker)) pids.push(Number(p))
    } catch {
      // gone, or not ours
    }
  }
  return pids
}

export function removeDir(d: string): void {
  rmSync(d, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// One test file's suite: one pgtest cluster, and per test a fake, a rig and a
// data dir, all removed after the test.

export interface IntSuite {
  /** The conductor's store over the suite's database. */
  store(): PgSessionStore
  db(): TestPg
  setup(scripts: Record<string, Step[]>): Promise<{ fake: Fake; rig: Rig; dataDir: string }>
  /** Transcript rows of one tree. */
  rowsOf(projectKey: string): Promise<number>
}

export function intSuite(): IntSuite {
  let db: TestPg | undefined
  let pool: pg.Pool | undefined
  let store: PgSessionStore | undefined
  let cleanups: (() => Promise<void> | void)[] = []
  beforeAll(async () => {
    db = await startPg()
    pool = new pg.Pool(pgConfigFromEnv(db.env))
    store = new PgSessionStore(pool)
  })
  afterAll(async () => {
    await pool?.end()
    await db?.stop()
  })
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c()
    cleanups = []
  })
  const need = <T>(v: T | undefined): T => {
    if (v === undefined) throw new Error('intSuite: used outside a test')
    return v
  }
  return {
    store: () => need(store),
    db: () => need(db),
    async setup(scripts) {
      const dir = tempDir('int')
      const fake = await Fake.start(join(dir, 'fake'), scripts)
      const dataDir = join(dir, 'data')
      const rig = await Rig.start({ fake, store: need(store), dataDir })
      cleanups.push(
        () => removeDir(dir),
        () => fake.stop(),
        () => rig.cleanup(),
      )
      return { fake, rig, dataDir }
    },
    async rowsOf(projectKey) {
      const r = await need(db).admin.query('select count(*) from sdk_transcript_entries where project_key = $1', [projectKey])
      return Number(r.rows[0].count)
    },
  }
}

// ---------------------------------------------------------------------------
// The CLI transcript fixtures (make transcript-fixture)

/** The tree the fixture conversation ran in: its store rows' projectKey. */
export const FIXTURE_ROOT = 'ses_transcriptfixture'
export const FIXTURE_DIR = join(REPO_ROOT, 'test/fixtures/transcripts')
