import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from '../../src/evals/main'
import { newLogger } from '../../src/log'
import { cliPath, Fake, type Step } from '../int/support'
import { LogCapture } from '../linkcore'
import { CoreStub, lumaSpec, onCleanup, tempDir } from './support'

const IMAGE = `ghcr.io/example/luma-conductor:0.1.0@sha256:${'0'.repeat(64)}`
const TOKEN = 'projected-evals-token-not-a-secret'
const SPEC_PATH = '/internal/v1/agents/luma/spec?tier=fast'
const RUNS_PATH = '/internal/v1/eval-runs'
const NIGHTLY = ['cache.identical', 'cache.cross_conversation', 'ttl.one_hour', 'replay.fresh', 'replay.resumed', 'replay.forked']
const pkg = createRequire(import.meta.url)('../../package.json') as { dependencies: Record<string, string> }

const GREETING = `id: int-greeting
agent: luma
tier: fast
turns:
  - user: "Say hello [[fake:g]]"
    expect: {text_matches: '(?i)hello', tools_called: [], max_cost_usd: 0.05, remembered_matches: null}
`

async function setup(scripts: Record<string, Step[]> = {}, env: Record<string, string | undefined> = {}) {
  const dir = tempDir('main')
  const fake = await Fake.start(join(dir, 'fake'), scripts)
  onCleanup(() => fake.stop())
  const core = await CoreStub.start()
  onCleanup(() => core.stop())
  core.on('GET', SPEC_PATH, { status: 200, body: lumaSpec() })
  core.on('POST', RUNS_PATH, { status: 201, body: { id: 'evr_0000000000' } })
  const tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, `${TOKEN}\n`)
  const dataDir = join(dir, 'data')
  const tmp = join(dataDir, 'tmp')
  // S34: the SDK copies a store resume into this process's tmpdir.
  const before = process.env.TMPDIR
  process.env.TMPDIR = tmp
  onCleanup(() => void (process.env.TMPDIR = before))
  const logs = new LogCapture()
  const deps = {
    env: {
      LUMA_GATEWAY_URL: fake.baseUrl,
      LUMA_GATEWAY_TOKEN: 'eval-gateway-token-not-a-secret',
      LUMA_CLI_PATH: cliPath(),
      LUMA_DATA_DIR: dataDir,
      TMPDIR: tmp,
      LUMA_IMAGE: IMAGE,
      LUMA_CORE_HTTP_URL: core.url,
      LUMA_CORE_TOKEN_FILE: tokenFile,
      LUMA_EGRESS_PROXY: 'http://127.0.0.1:9',
      ...env,
    },
    log: newLogger(logs),
    core: { sleep: async () => {} },
  }
  const posted = () => core.seen.filter((s) => s.method === 'POST').map((s) => JSON.parse(s.body))
  return { dir, fake, core, deps, logs, posted }
}

describe('the evals entrypoint', { timeout: 240_000 }, () => {
  it('gate and weekly fail with zero golden tasks (an empty --evals-dir), before anything is spent', async () => {
    const r = await setup()
    const empty = tempDir('empty')
    const smartOnly = tempDir('smart')
    writeFileSync(join(smartOnly, 'int-smart.yaml'), GREETING.replace('id: int-greeting', 'id: int-smart').replace('tier: fast', 'tier: smart'))
    expect(await run(['run', '--suite', 'gate', '--evals-dir', empty], r.deps)).toBe(1)
    expect(await run(['run', '--suite', 'weekly', '--evals-dir', empty], r.deps)).toBe(1)
    expect(await run(['run', '--suite', 'gate', '--evals-dir', smartOnly], r.deps)).toBe(1)
    expect(r.posted().map((p) => [p.suite, p.passed, p.failed, p.cost_usd, p.results])).toEqual([
      ['gate', 0, 1, 0, [{ id: 'golden.load', passed: false, failures: [`no fast golden tasks in ${empty}`], cost_usd: 0 }]],
      ['weekly', 0, 1, 0, [{ id: 'golden.load', passed: false, failures: [`no smart golden tasks in ${empty}`], cost_usd: 0 }]],
      ['gate', 0, 1, 0, [{ id: 'golden.load', passed: false, failures: [`no fast golden tasks in ${smartOnly}`], cost_usd: 0 }]],
    ])
    expect(r.fake.requests()).toEqual([])
    expect(r.core.seen.filter((s) => s.method === 'GET')).toEqual([])
  })

  it('evals-dir defaults to /etc/luma/evals', async () => {
    const r = await setup()
    expect(await run(['run', '--suite', 'gate'], r.deps)).toBe(1)
    expect(r.posted()[0]?.results[0]?.failures).toEqual(['no fast golden tasks in /etc/luma/evals'])
  })

  it('report posts results with LUMA_IMAGE as image, and the spec is fetched once with the projected token', async () => {
    const r = await setup()
    expect(await run(['run', '--suite', 'guard'], r.deps)).toBe(0)
    const [p] = r.posted()
    expect({ ...p, started_at: undefined, finished_at: undefined }).toEqual({
      suite: 'guard',
      sdk_version: pkg.dependencies['@anthropic-ai/claude-agent-sdk'],
      cli_version: pkg.dependencies['@anthropic-ai/claude-code'],
      image: IMAGE,
      started_at: undefined,
      finished_at: undefined,
      passed: 1,
      failed: 0,
      cost_usd: 0,
      results: [{ id: 'guard.webfetch', passed: true, failures: [], cost_usd: 0 }],
    })
    expect(Date.parse(p.started_at)).toBeLessThanOrEqual(Date.parse(p.finished_at))
    expect(r.core.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
      ['GET', SPEC_PATH, `Bearer ${TOKEN}`],
      ['POST', RUNS_PATH, `Bearer ${TOKEN}`],
    ])
    expect(r.logs.withMsg('eval run reported')).toEqual([expect.objectContaining({ suite: 'guard', passed: 1, failed: 0, cost_usd: 0 })])
  })

  it('report exits non-zero on a failed result, and logs no failure text', async () => {
    const r = await setup()
    expect(await run(['run', '--suite', 'guard', '--redirect-probe', 'https://10.0.0.1/'], r.deps)).toBe(1)
    const [p] = r.posted()
    expect([p.passed, p.failed]).toEqual([1, 1])
    expect(p.results[1]).toEqual({ id: 'guard.redirect_probe', passed: false, failures: ['the probe URL itself is denied by the guard (ip_literal)'], cost_usd: 0 })
    expect(r.logs.lines.join('\n')).not.toContain('denied by the guard')
    expect(r.logs.lines.join('\n')).not.toContain('10.0.0.1')
  })

  it('a report Core refuses six times fails the run; two 503s then 201 pass (S43)', async () => {
    const r = await setup()
    const busy = { status: 503, retryAfter: '1' }
    r.core.on('POST', RUNS_PATH, busy, busy, busy, busy, busy, busy, { status: 201 })
    expect(await run(['run', '--suite', 'guard'], r.deps)).toBe(1)
    expect(r.core.seen.filter((s) => s.method === 'POST')).toHaveLength(6)
    expect(r.logs.withMsg('eval run report failed')).toEqual([expect.objectContaining({ err: 'CoreError', status: 503 })])
    r.core.on('POST', RUNS_PATH, busy, busy, { status: 201 })
    expect(await run(['run', '--suite', 'guard'], r.deps)).toBe(0)
    expect(r.core.seen.filter((s) => s.method === 'POST')).toHaveLength(9)
  })

  it('bad arguments and config exit 2 and reach nothing', async () => {
    const r = await setup({}, { LUMA_IMAGE: '' })
    expect(await run(['run', '--suite', 'hourly'], r.deps)).toBe(2)
    expect(await run(['run', '--suite', 'guard'], r.deps)).toBe(2)
    expect(r.logs.withMsg('evals failed to start').map((e) => e.err)).toEqual([
      '--suite must be one of nightly, gate, weekly, guard',
      'evals config: LUMA_IMAGE is required (the running image, repository:tag@digest)',
    ])
    expect(r.core.seen).toEqual([])
  })

  it('gate runs nightly, the fast golden tasks and guard in order, through the --gateway URL', async () => {
    const r = await setup({ g: [{ text: 'Hello there!' }] }, { LUMA_GATEWAY_URL: 'http://127.0.0.1:9/ci' })
    const dir = tempDir('golden')
    writeFileSync(join(dir, 'int-greeting.yaml'), GREETING)
    await run(['run', '--suite', 'gate', '--evals-dir', dir, '--gateway', r.fake.baseUrl], r.deps)
    const [p] = r.posted()
    expect(p.results.map((x: { id: string }) => x.id)).toEqual([...NIGHTLY, 'int-greeting', 'guard.webfetch'])
    expect(p.results.find((x: { id: string }) => x.id === 'int-greeting')).toEqual({ id: 'int-greeting', passed: true, failures: [], cost_usd: expect.any(Number) })
    expect(p.results.at(-1)).toEqual({ id: 'guard.webfetch', passed: true, failures: [], cost_usd: 0 })
    // Everything went to the --gateway URL (the fake), and the spec was fetched once.
    expect(r.fake.requests().length).toBeGreaterThan(0)
    expect(r.core.seen.filter((s) => s.method === 'GET')).toHaveLength(1)
    expect(r.logs.withMsg('eval case done').map((e) => e.case)).toEqual([...NIGHTLY, 'int-greeting', 'guard.webfetch'])
  })
})
