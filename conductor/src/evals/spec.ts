import { readFileSync } from 'node:fs'
import { decodeEvalSpec, type EvalRun, type EvalSpec, type HostSpec, type Resume, type Tier } from '@luma/protocol'
import { loadSite, type SiteConfig } from '../site'

/** The evals' person (C10): no real person, so no profile and no ledger name. */
export const EVAL_PERSON_REF = 'u_0000000000'

const DEFAULT_CORE_HTTP_URL = 'http://luma-core-internal:8081'
const DEFAULT_CORE_TOKEN_FILE = '/var/run/secrets/luma/core/token'

/** C6's evals environment. */
export interface EvalsConfig {
  /** The `ci` site: its gatewayBaseUrl is the real gateway, which the recorder forwards to. */
  site: SiteConfig
  /** LUMA_CORE_HTTP_URL. */
  coreUrl: string
  /** LUMA_CORE_TOKEN_FILE, re-read at every request. */
  coreTokenFile: string
  /** LUMA_IMAGE (`repository:tag@digest`), reported as the run's `image` (S6). */
  image: string
}

/** Reads C6's evals variables; one error names every problem (names, never values). */
export function loadEvalsConfig(env: NodeJS.ProcessEnv): EvalsConfig {
  const problems: string[] = []
  let site: SiteConfig | undefined
  try {
    site = loadSite(env, 'ci')
  } catch (e) {
    problems.push((e as Error).message.replace(/^conductor config: /, ''))
  }
  const image = (env.LUMA_IMAGE ?? '').trim()
  if (image === '') problems.push('LUMA_IMAGE is required (the running image, repository:tag@digest)')
  if (problems.length > 0 || site === undefined) throw new Error(`evals config: ${problems.join('; ')}`)
  return {
    site,
    coreUrl: env.LUMA_CORE_HTTP_URL || DEFAULT_CORE_HTTP_URL,
    coreTokenFile: env.LUMA_CORE_TOKEN_FILE || DEFAULT_CORE_TOKEN_FILE,
    image,
  }
}

export class CoreError extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
  ) {
    super(`core: ${what} answered ${status}`)
    this.name = 'CoreError'
  }
}

/** Core retries: 5 after the first attempt, so a sixth 503 fails (S43). */
const RETRIES = 5
const BACKOFF_START_MS = 1_000

export interface CoreClientOptions {
  sleep?: (ms: number) => Promise<void>
}

/**
 * Core's C10 endpoints for the evals principal. Every request reads the
 * projected token again. A 503 (TokenReview could not complete) is retried
 * after 1 s, doubling, and at least its Retry-After; any other non-2xx, or a
 * sixth 503, throws CoreError with the status only.
 */
export class CoreClient {
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly baseUrl: string,
    private readonly tokenFile: string,
    o: CoreClientOptions = {},
  ) {
    this.sleep = o.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)))
  }

  async spec(agentId: string, tier: Tier): Promise<EvalSpec> {
    const path = `/internal/v1/agents/${encodeURIComponent(agentId)}/spec?tier=${encodeURIComponent(tier)}`
    const r = await this.request('GET', path, 'spec fetch')
    return decodeEvalSpec(JSON.parse(r.body))
  }

  async postRun(run: EvalRun): Promise<void> {
    const r = await this.request('POST', '/internal/v1/eval-runs', 'eval-run report', JSON.stringify(run))
    if (r.status !== 201) throw new CoreError('eval-run report', r.status)
  }

  private async request(method: 'GET' | 'POST', path: string, what: string, body?: string): Promise<{ status: number; body: string }> {
    const url = this.baseUrl.replace(/\/+$/, '') + path
    let backoff = BACKOFF_START_MS
    for (let attempt = 0; ; attempt++) {
      const token = readFileSync(this.tokenFile, 'utf8').trim()
      const res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body }),
      })
      const text = await res.text()
      if (res.ok) return { status: res.status, body: text }
      if (res.status !== 503 || attempt >= RETRIES) throw new CoreError(what, res.status)
      const after = Number(res.headers.get('retry-after'))
      await this.sleep(Math.max(backoff, Number.isFinite(after) && after > 0 ? after * 1000 : 0))
      backoff *= 2
    }
  }
}

/**
 * The HostSpec Core would build for an eval session (Task 9a's hostSpec):
 * the tier binding's model, effort and cache TTL, source and workspace `ci`,
 * the evals person, and an empty profile (Fence("") is "").
 */
export function hostSpecFor(spec: EvalSpec, tier: Tier, ids: { session: string; root?: string; resume?: Resume | null }): HostSpec {
  const b = spec.agent.tier_binding
  return {
    session_id: ids.session,
    root_id: ids.root ?? ids.session,
    person: { ref: EVAL_PERSON_REF },
    agent: spec.agent,
    tier,
    model: b.model,
    helper_model: spec.helper_model,
    effort: b.effort,
    cache_ttl: b.cache_ttl,
    workspace: 'ci',
    source: 'ci',
    timezone: spec.timezone,
    profile_context: '',
    webfetch_deny_domains: [...spec.webfetch_deny_domains],
    resume: ids.resume ?? null,
  }
}

/** Core's `<luma-now>` block (core/internal/sessions/nowctx.go): "2026-10-18 (Sunday) 19:30 PDT". */
export function lumaNow(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>
  return `<luma-now>${parts.year}-${parts.month}-${parts.day} (${parts.weekday}) ${parts.hour}:${parts.minute} ${parts.timeZoneName}</luma-now>`
}
