// The evals' offline rig: fakeanthropic stands in for the gateway, a stub
// answers Core's C10 endpoints, and the real CLI runs every eval host.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EvalSpec } from '@luma/protocol'
import { afterEach } from 'vitest'
import { GatewayApi } from '../../src/evals/api'
import { EvalHarness } from '../../src/evals/harness'
import { Recorder } from '../../src/evals/recorder'
import type { SuiteContext } from '../../src/evals/replay'
import type { SiteConfig } from '../../src/site'
import { lumaFast } from '../fixtures'
import { cliPath, Fake, type Step } from '../int/support'

/** Core's spec of the fixture agent (luma, with deep-think and memory), as GET .../spec returns it. */
export function lumaSpec(): EvalSpec {
  const s = lumaFast()
  return { agent: s.agent, helper_model: s.helper_model, timezone: 'UTC', webfetch_deny_domains: ['internal.example'] }
}

interface StubRoute {
  status: number
  body?: unknown
  retryAfter?: string
}

/** Core's C10 endpoints: scripted answers per route, and every request seen. */
export class CoreStub {
  readonly seen: { method: string; path: string; auth: string | undefined; body: string }[] = []
  /** Answers by `METHOD path`, used in order; the last one repeats. */
  readonly routes = new Map<string, StubRoute[]>()
  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<CoreStub> {
    let stub: CoreStub | undefined
    const server = createServer(async (req: IncomingMessage, res) => {
      let body = ''
      for await (const c of req) body += String(c)
      const s = stub as CoreStub
      const key = `${req.method} ${req.url}`
      s.seen.push({ method: req.method ?? '', path: req.url ?? '', auth: req.headers.authorization, body })
      const list = s.routes.get(key)
      const r = list && list.length > 1 ? list.shift() : list?.[0]
      if (!r) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found')
        return
      }
      res.writeHead(r.status, { 'content-type': 'application/json', ...(r.retryAfter ? { 'retry-after': r.retryAfter } : {}) })
      res.end(r.body === undefined ? '' : JSON.stringify(r.body))
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    stub = new CoreStub(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    return stub
  }

  on(method: string, path: string, ...answers: StubRoute[]): void {
    this.routes.set(`${method} ${path}`, answers)
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((ok) => this.server.close(ok))
  }
}

const BASE_TMP = tmpdir()
let cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.reverse()) await c()
  cleanups = []
})

/** Runs after the test, before the earlier cleanups. */
export function onCleanup(c: () => Promise<void> | void): void {
  cleanups.push(c)
}

/** A temp dir removed after the test. */
export function tempDir(name: string): string {
  const d = mkdtempSync(join(BASE_TMP, `luma-evals-${name}-`))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function evalSite(gateway: string, dataDir: string): SiteConfig {
  return {
    gatewayBaseUrl: gateway,
    gatewayToken: 'eval-gateway-token-not-a-secret',
    workspace: 'ci',
    httpsProxy: 'http://127.0.0.1:9',
    noProxy: '127.0.0.1,localhost',
    cliPath: cliPath(),
    dataDir,
    tmpDir: join(dataDir, 'tmp'),
  }
}

export interface EvalRig {
  fake: Fake
  recorder: Recorder
  harness: EvalHarness
  dataDir: string
}

/** The fake as the gateway, the recorder in front of it, and a started harness; all stopped after the test. */
export async function evalRig(scripts: Record<string, Step[]>, egress: Partial<Pick<SiteConfig, 'httpsProxy' | 'extraCaCerts'>> = {}): Promise<EvalRig> {
  const dir = tempDir('rig')
  const fake = await Fake.start(join(dir, 'fake'), scripts)
  cleanups.push(() => fake.stop())
  const recorder = new Recorder(fake.baseUrl)
  await recorder.start()
  cleanups.push(() => recorder.stop())
  const dataDir = join(dir, 'data')
  const site = { ...evalSite(fake.baseUrl, dataDir), ...egress }
  mkdirSync(site.tmpDir, { recursive: true })
  // S34: a store resume copies the transcript into the process's tmpdir.
  process.env.TMPDIR = site.tmpDir
  cleanups.push(() => void (process.env.TMPDIR = BASE_TMP))
  const harness = new EvalHarness(site, recorder)
  await harness.start()
  cleanups.push(() => harness.stop())
  return { fake, recorder, harness, dataDir }
}

/** Every spec fetch answered with the fixture agent. */
export const fixtureSpecs = async () => lumaSpec()

/** A suite's context over a rig: the fixture spec, and the runner's API through the recorder. */
export function suiteCtx(rig: EvalRig): SuiteContext {
  return { harness: rig.harness, specs: fixtureSpecs, api: new GatewayApi(rig.recorder, rig.harness.site.gatewayToken) }
}
