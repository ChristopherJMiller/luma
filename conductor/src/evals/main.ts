import { createRequire } from 'node:module'
import type { EvalResult, EvalSpec, Tier } from '@luma/protocol'
import type { Logger } from 'pino'
import { newLogger } from '../log'
import { prepareTmpDir } from '../tmpdir'
import { GatewayApi } from './api'
import { cacheCrossConversation, cacheIdentical, ttlOneHour } from './cache'
import { runCompaction } from './compaction'
import { type GoldenTask, loadGolden, runGolden, type SpecSource } from './golden'
import { runGuard } from './guard'
import { EvalHarness } from './harness'
import { Recorder } from './recorder'
import { runReplay, type SuiteContext } from './replay'
import { buildRun, exitCode } from './report'
import { CoreClient, type CoreClientOptions, CoreError, loadEvalsConfig } from './spec'

export const SUITES = ['nightly', 'gate', 'weekly', 'guard'] as const
export type Suite = (typeof SUITES)[number]
/** Where the chart mounts the golden tasks (S6). */
export const DEFAULT_EVALS_DIR = '/etc/luma/evals'
const USAGE = 'usage: main.js run --suite nightly|gate|weekly|guard [--evals-dir <dir>]... [--gateway <url>] [--redirect-probe <url>]'

export interface RunArgs {
  suite: Suite
  evalsDirs: string[]
  /** Replaces LUMA_GATEWAY_URL (the gate Job's sidecar). */
  gateway?: string
  redirectProbe?: string
}

export class UsageError extends Error {
  override name = 'UsageError'
}

function httpUrl(flag: string, v: string): string {
  let u: URL
  try {
    u = new URL(v)
  } catch {
    throw new UsageError(`${flag} must be an http(s) URL`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UsageError(`${flag} must be an http(s) URL`)
  return v
}

/** `run --suite <s> [--evals-dir <dir>]... [--gateway <url>] [--redirect-probe <url>]`; flags take their value as the next argument. */
export function parseArgs(argv: readonly string[]): RunArgs {
  const [cmd, ...rest] = argv
  if (cmd !== 'run') throw new UsageError(USAGE)
  let suite: Suite | undefined
  const evalsDirs: string[] = []
  let gateway: string | undefined
  let redirectProbe: string | undefined
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] as string
    const v = rest[i + 1]
    if (!['--suite', '--evals-dir', '--gateway', '--redirect-probe'].includes(flag)) throw new UsageError(`unknown argument ${flag}; ${USAGE}`)
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    if (flag === '--suite') {
      if (!(SUITES as readonly string[]).includes(v)) throw new UsageError(`--suite must be one of ${SUITES.join(', ')}`)
      suite = v as Suite
    } else if (flag === '--evals-dir') evalsDirs.push(v)
    else if (flag === '--gateway') gateway = httpUrl(flag, v)
    else redirectProbe = httpUrl(flag, v)
  }
  if (suite === undefined) throw new UsageError(`--suite is required; ${USAGE}`)
  return {
    suite,
    evalsDirs: evalsDirs.length > 0 ? evalsDirs : [DEFAULT_EVALS_DIR],
    ...(gateway !== undefined ? { gateway } : {}),
    ...(redirectProbe !== undefined ? { redirectProbe } : {}),
  }
}

/** One step of a suite: one or more results (the guard gives two with a probe). */
export interface Case {
  id: string
  run: (ctx: SuiteContext) => Promise<EvalResult[]>
}

const one = (id: string, f: (ctx: SuiteContext) => Promise<EvalResult>): Case => ({ id, run: async (ctx) => [await f(ctx)] })

const NIGHTLY: readonly Case[] = [
  one('cache.identical', (ctx) => cacheIdentical(ctx)),
  one('cache.cross_conversation', (ctx) => cacheCrossConversation(ctx)),
  one('ttl.one_hour', (ctx) => ttlOneHour(ctx)),
  one('replay.fresh', (ctx) => runReplay('fresh', ctx)),
  one('replay.resumed', (ctx) => runReplay('resumed', ctx)),
  one('replay.forked', (ctx) => runReplay('forked', ctx)),
]

/** The golden tier a suite cannot run without: gate's fast tasks, weekly's smart ones (S6). */
export function goldenTier(suite: Suite): Tier | null {
  return suite === 'gate' ? 'fast' : suite === 'weekly' ? 'smart' : null
}

/**
 * A suite's cases, in the order they run (spec 12.1.7, 13.4):
 * nightly = cache and replay; gate = nightly, every fast golden task, guard;
 * weekly = the smart golden tasks, then compaction.forced; guard alone.
 */
export function plan(suite: Suite, tasks: readonly GoldenTask[], o: { redirectProbe?: string } = {}): Case[] {
  const golden = (tier: Tier) => tasks.filter((t) => t.tier === tier).map((t) => one(t.id, (ctx) => runGolden(t, ctx.harness, ctx.specs)))
  const guard: Case = { id: 'guard', run: (ctx) => runGuard(ctx, o.redirectProbe !== undefined ? { redirectProbe: o.redirectProbe } : {}) }
  switch (suite) {
    case 'nightly':
      return [...NIGHTLY]
    case 'gate':
      return [...NIGHTLY, ...golden('fast'), guard]
    case 'weekly':
      return [...golden('smart'), one('compaction.forced', (ctx) => runCompaction(ctx))]
    case 'guard':
      return [guard]
  }
}

/**
 * Runs cases one at a time, in order: each starts after the last has
 * finished, so later gate trials read the cache the earlier ones wrote. A
 * case that throws is a failed result; the next still runs. Logs ids and
 * numbers only.
 */
export async function runCases(cases: readonly Case[], ctx: SuiteContext, log: Logger): Promise<EvalResult[]> {
  const out: EvalResult[] = []
  for (const c of cases) {
    const t0 = Date.now()
    let rs: EvalResult[]
    try {
      rs = await c.run(ctx)
    } catch (e) {
      rs = [{ id: c.id, passed: false, failures: [`could not run: ${e instanceof Error ? e.name : 'error'}`], cost_usd: 0 }]
    }
    for (const r of rs) log.info({ case: r.id, passed: r.passed, cost_usd: r.cost_usd, ms: Date.now() - t0 }, 'eval case done')
    out.push(...rs)
  }
  return out
}

/** One spec fetch per agent and tier for the whole run; a failed fetch fails every case that needs it. */
function cachedSpecs(core: CoreClient): SpecSource {
  const seen = new Map<string, Promise<EvalSpec>>()
  return (agent, tier) => {
    const key = `${agent}\n${tier}`
    let p = seen.get(key)
    if (!p) {
      p = core.spec(agent, tier)
      seen.set(key, p)
    }
    return p
  }
}

/** The golden tasks, or the failed `golden.load` result that stands in for the whole run. */
function load(args: RunArgs): { tasks: GoldenTask[] } | { failed: EvalResult } {
  const fail = (why: string) => ({ failed: { id: 'golden.load', passed: false, failures: [why], cost_usd: 0 } })
  let tasks: GoldenTask[]
  try {
    tasks = loadGolden(args.evalsDirs)
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'the golden tasks could not be read')
  }
  const tier = goldenTier(args.suite)
  if (tier !== null && !tasks.some((t) => t.tier === tier)) return fail(`no ${tier} golden tasks in ${args.evalsDirs.join(', ')}`)
  return { tasks }
}

export interface RunDeps {
  env: NodeJS.ProcessEnv
  log: Logger
  /** Core retries' sleep, for tests. */
  core?: CoreClientOptions
  /** Where `--help` prints; stdout by default. */
  out?: (text: string) => void
}

const pkg = createRequire(import.meta.url)('../../package.json') as { dependencies: Record<string, string> }

/**
 * The evals entrypoint: parse, configure (C6), run the suite's cases in
 * order, report the run to Core (C10) and return the exit code: 2 for bad
 * arguments or config, 1 for any failed result or a failed report, else 0.
 * `--help` prints the usage and returns 0 (Task 25's image test runs it).
 * A missing or empty golden mount fails gate and weekly before anything is
 * spent, and is still reported.
 */
export async function run(argv: readonly string[], deps: RunDeps): Promise<number> {
  const { log } = deps
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    ;(deps.out ?? ((t) => process.stdout.write(t)))(`${USAGE}\n`)
    return 0
  }
  let args: RunArgs
  let cfg: ReturnType<typeof loadEvalsConfig>
  try {
    args = parseArgs(argv)
    cfg = loadEvalsConfig(args.gateway !== undefined ? { ...deps.env, LUMA_GATEWAY_URL: args.gateway } : deps.env)
  } catch (e) {
    // Messages name flags and variables, never values.
    log.error({ err: e instanceof Error ? e.message : 'unknown' }, 'evals failed to start')
    return 2
  }
  const startedAt = new Date()
  const core = new CoreClient(cfg.coreUrl, cfg.coreTokenFile, deps.core)
  const loaded = load(args)
  let results: EvalResult[]
  if ('failed' in loaded) {
    log.error({ case: loaded.failed.id }, 'evals have no golden tasks to run')
    results = [loaded.failed]
  } else {
    prepareTmpDir(cfg.site.tmpDir)
    const recorder = new Recorder(cfg.site.gatewayBaseUrl)
    await recorder.start()
    const harness = new EvalHarness(cfg.site, recorder)
    try {
      await harness.start()
      const ctx: SuiteContext = { harness, specs: cachedSpecs(core), api: new GatewayApi(recorder, cfg.site.gatewayToken) }
      const cases = plan(args.suite, loaded.tasks, args.redirectProbe !== undefined ? { redirectProbe: args.redirectProbe } : {})
      log.info({ suite: args.suite, cases: cases.length }, 'eval run starting')
      results = await runCases(cases, ctx, log)
    } finally {
      await harness.stop()
      await recorder.stop()
    }
  }
  const evalRun = buildRun(
    {
      suite: args.suite,
      sdkVersion: pkg.dependencies['@anthropic-ai/claude-agent-sdk'] as string,
      cliVersion: pkg.dependencies['@anthropic-ai/claude-code'] as string,
      image: cfg.image,
      startedAt,
      finishedAt: new Date(),
    },
    results,
  )
  try {
    await core.postRun(evalRun)
  } catch (e) {
    log.error({ err: e instanceof Error ? e.name : 'error', ...(e instanceof CoreError ? { status: e.status } : {}) }, 'eval run report failed')
    return 1
  }
  log.info({ suite: evalRun.suite, passed: evalRun.passed, failed: evalRun.failed, cost_usd: evalRun.cost_usd }, 'eval run reported')
  return exitCode(evalRun)
}

if (import.meta.main) {
  const log = newLogger()
  // As PID 1, node has no default SIGTERM action; the Job's deadline sends one.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      log.info({ signal: sig }, 'evals stopping')
      process.exit(143)
    })
  }
  run(process.argv.slice(2), { env: process.env, log }).then(
    (code) => process.exit(code),
    (e: unknown) => {
      log.error({ err: e instanceof Error ? e.name : 'error' }, 'evals failed')
      process.exit(1)
    },
  )
}
