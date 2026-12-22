import { randomBytes } from 'node:crypto'
import { InMemorySessionStore, type SessionStore } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, LinkEvent, MessagePart } from '@luma/protocol'
import { ConversationHost } from '../host'
import { MemoryMcpServer } from '../mcp/server'
import { createMetrics, type Metrics } from '../metrics'
import type { SiteConfig } from '../site'
import { InProcessCoreRpc } from './corerpc-stub'
import type { Recorder } from './recorder'
import { lumaNow } from './spec'

/** A golden turn's wall-clock cap. */
export const TURN_TIMEOUT_MS = 5 * 60_000

type TurnResult = Extract<LinkEvent, { type: 'turn_result' }>
type LinkErrorEvent = Extract<LinkEvent, { type: 'error' }>

/** What one turn produced, as Core would see it on the link. */
export interface TurnOutcome {
  turnId: string
  events: LinkEvent[]
  /** null when no turn_result came within the cap. */
  result: TurnResult | null
  errors: LinkErrorEvent[]
  /** The reply's text parts, joined with newlines. */
  text: string
  /** Distinct emitted tool names (tool_started.name, Task 19a): deep-think, WebSearch, mcp__luma__remember… */
  tools: string[]
  /** The turn's cost from its usage delta; 0 without a result. */
  costUsd: number
}

/** Ids with Core's prefix shape, unique per run. */
export const evalId = (prefix: 'ses' | 'turn') => `${prefix}_eval${randomBytes(8).toString('hex')}`

/**
 * The evals' conductor: hosts as the conductor runs them, with the SDK's
 * InMemorySessionStore (no database), memory through InProcessCoreRpc, and
 * every CLI's ANTHROPIC_BASE_URL pointed at the recorder.
 */
export class EvalHarness {
  readonly rpc = new InProcessCoreRpc()
  readonly metrics: Metrics = createMetrics()
  readonly site: SiteConfig
  readonly mcp: MemoryMcpServer
  private readonly hosts = new Set<EvalHost>()

  constructor(
    site: SiteConfig,
    readonly recorder: Recorder,
    readonly store: SessionStore = new InMemorySessionStore(),
  ) {
    this.site = { ...site, gatewayBaseUrl: recorder.url }
    this.mcp = new MemoryMcpServer(this.rpc, { host: '127.0.0.1', port: 0 })
  }

  async start(): Promise<void> {
    await this.mcp.start()
  }

  host(spec: HostSpec): EvalHost {
    const h = new EvalHost(spec, this)
    this.hosts.add(h)
    return h
  }

  forget(h: EvalHost): void {
    this.hosts.delete(h)
  }

  async stop(): Promise<void> {
    await Promise.all([...this.hosts].map((h) => h.close().catch(() => undefined)))
    await this.mcp.stop()
  }
}

/** One eval conversation: a ConversationHost and its events, by turn. */
export class EvalHost {
  readonly host: ConversationHost
  private readonly events = new Map<string, LinkEvent[]>()
  private readonly waiters = new Map<string, () => void>()
  /** P9: a WebSearch or WebFetch taints the session, so later turns are untrusted, as Core sends them. */
  private tainted = false

  constructor(
    readonly spec: HostSpec,
    private readonly h: EvalHarness,
  ) {
    this.host = new ConversationHost(spec, {
      site: h.site,
      store: h.store,
      mcp: h.mcp,
      emit: (turnId, e) => {
        const list = this.events.get(turnId) ?? []
        list.push(e)
        this.events.set(turnId, list)
        if (e.type === 'tool_started' && (e.name === 'WebSearch' || e.name === 'WebFetch')) this.tainted = true
        if (e.type === 'turn_result') this.waiters.get(turnId)?.()
      },
      onState: () => undefined,
      metrics: h.metrics,
    })
  }

  get sdkSessionId(): string | null {
    return this.host.sdkSessionId
  }

  open(): Promise<void> {
    return this.host.open()
  }

  /** Sends one user turn, with Core's `<luma-now>` block, and waits for its turn_result. */
  async turn(user: string, o: { timeoutMs?: number; now?: Date } = {}): Promise<TurnOutcome> {
    const turnId = evalId('turn')
    const done = new Promise<void>((ok) => this.waiters.set(turnId, ok))
    this.host.send({
      turnId,
      content: [
        { type: 'text', text: user },
        { type: 'text', text: lumaNow(o.now ?? new Date(), this.spec.timezone) },
      ],
      untrusted: this.tainted,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([done, new Promise<void>((ok) => (timer = setTimeout(ok, o.timeoutMs ?? TURN_TIMEOUT_MS)))])
    clearTimeout(timer)
    this.waiters.delete(turnId)
    return outcome(turnId, this.events.get(turnId) ?? [])
  }

  async close(): Promise<void> {
    await this.host.close('shutdown')
    this.h.forget(this)
  }
}

export function outcome(turnId: string, events: LinkEvent[]): TurnOutcome {
  const result = (events.find((e) => e.type === 'turn_result') as TurnResult | undefined) ?? null
  const text = (result?.content ?? [])
    .filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
  const tools = [...new Set(events.filter((e) => e.type === 'tool_started').map((e) => (e as Extract<LinkEvent, { type: 'tool_started' }>).name))]
  return {
    turnId,
    events,
    result,
    errors: events.filter((e): e is LinkErrorEvent => e.type === 'error'),
    text,
    tools,
    costUsd: result?.usage.cost_usd ?? 0,
  }
}
