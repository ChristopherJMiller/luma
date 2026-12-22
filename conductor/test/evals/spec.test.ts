import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EvalResult, EvalSpec } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { buildRun, exitCode } from '../../src/evals/report'
import { CoreClient, CoreError, hostSpecFor, loadEvalsConfig, lumaNow } from '../../src/evals/spec'
import { REPO_ROOT } from '../int/support'
import { siteEnv } from '../fixtures'
import { CoreStub, tempDir } from './support'

const SPEC_PATH = '/internal/v1/agents/luma/spec?tier=fast'
const fixtureSpec = (): EvalSpec => JSON.parse(readFileSync(join(REPO_ROOT, 'protocol/fixtures/internal/eval-spec.json'), 'utf8'))

async function client() {
  const core = await CoreStub.start()
  const dir = tempDir('core')
  const tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, 'evals-token-1-not-a-secret\n')
  const waits: number[] = []
  const c = new CoreClient(`${core.url}/`, tokenFile, { sleep: async (ms) => void waits.push(ms) })
  return { core, c, tokenFile, waits, stop: () => core.stop() }
}

describe('CoreClient', () => {
  it('spec is fetched with the projected token, read again for every request', async () => {
    const { core, c, tokenFile, stop } = await client()
    try {
      core.on('GET', SPEC_PATH, { status: 200, body: fixtureSpec() })
      expect(await c.spec('luma', 'fast')).toEqual(fixtureSpec())
      writeFileSync(tokenFile, 'evals-token-2-not-a-secret\n')
      await c.spec('luma', 'fast')
      expect(core.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
        ['GET', SPEC_PATH, 'Bearer evals-token-1-not-a-secret'],
        ['GET', SPEC_PATH, 'Bearer evals-token-2-not-a-secret'],
      ])
    } finally {
      await stop()
    }
  })

  it('spec fetch and report retry a 503 (S43): 1 s doubling, at least Retry-After; a sixth 503 fails', async () => {
    const { core, c, waits, stop } = await client()
    try {
      core.on('GET', SPEC_PATH, { status: 503, retryAfter: '1' }, { status: 503, retryAfter: '1' }, { status: 200, body: fixtureSpec() })
      expect(await c.spec('luma', 'fast')).toEqual(fixtureSpec())
      expect(waits).toEqual([1000, 2000])

      waits.length = 0
      core.on('POST', '/internal/v1/eval-runs', { status: 503, retryAfter: '3' }, { status: 201 })
      await c.postRun(buildRun(info(), []))
      expect(waits).toEqual([3000])

      waits.length = 0
      core.seen.length = 0
      core.on('POST', '/internal/v1/eval-runs', { status: 503 })
      await expect(c.postRun(buildRun(info(), []))).rejects.toThrow(new CoreError('eval-run report', 503))
      expect(waits).toEqual([1000, 2000, 4000, 8000, 16000])
      expect(core.seen).toHaveLength(6)
    } finally {
      await stop()
    }
  })

  it('any other non-2xx fails at once, by status only', async () => {
    const { core, c, waits, stop } = await client()
    try {
      core.on('GET', SPEC_PATH, { status: 403 })
      await expect(c.spec('luma', 'fast')).rejects.toThrow('core: spec fetch answered 403')
      core.on('POST', '/internal/v1/eval-runs', { status: 422, body: { code: 'invalid_request' } })
      await expect(c.postRun(buildRun(info(), []))).rejects.toThrow('core: eval-run report answered 422')
      expect(waits).toEqual([])
    } finally {
      await stop()
    }
  })

  it('a spec missing a key is refused', async () => {
    const { core, c, stop } = await client()
    try {
      const { helper_model: _h, ...bad } = fixtureSpec()
      core.on('GET', SPEC_PATH, { status: 200, body: bad })
      await expect(c.spec('luma', 'fast')).rejects.toThrow(/helper_model/)
    } finally {
      await stop()
    }
  })
})

const info = () => ({
  suite: 'gate',
  sdkVersion: '0.3.303',
  cliVersion: '2.1.303',
  image: 'ghcr.io/example/luma-conductor:0.1.0@sha256:' + '0'.repeat(64),
  startedAt: new Date('2026-12-22T03:00:00.000Z'),
  finishedAt: new Date('2026-12-22T03:04:05.000Z'),
})

describe('report', () => {
  it('buildRun counts, sums and carries LUMA_IMAGE as image', () => {
    const results: EvalResult[] = [
      { id: 'luma-capital', passed: true, failures: [], cost_usd: 0.0012345674 },
      { id: 'luma-greeting', passed: false, failures: ['turn 1: text does not match (?i)hello'], cost_usd: 0.002 },
    ]
    expect(buildRun(info(), results)).toEqual({
      suite: 'gate',
      sdk_version: '0.3.303',
      cli_version: '2.1.303',
      image: 'ghcr.io/example/luma-conductor:0.1.0@sha256:' + '0'.repeat(64),
      started_at: '2026-12-22T03:00:00.000Z',
      finished_at: '2026-12-22T03:04:05.000Z',
      passed: 1,
      failed: 1,
      cost_usd: 0.003235,
      results,
    })
    expect(exitCode(buildRun(info(), results))).toBe(1)
    expect(exitCode(buildRun(info(), [results[0]!]))).toBe(0)
    expect(exitCode(buildRun(info(), []))).toBe(1)
  })
})

describe('specs and config', () => {
  it('hostSpecFor builds what Core would: the tier binding, source and workspace ci, the evals person', () => {
    const spec = fixtureSpec()
    expect(hostSpecFor(spec, 'fast', { session: 'ses_eval1' })).toEqual({
      session_id: 'ses_eval1',
      root_id: 'ses_eval1',
      person: { ref: 'u_0000000000' },
      agent: spec.agent,
      tier: 'fast',
      model: 'claude-haiku-5-5',
      helper_model: 'claude-haiku-5-5',
      effort: 'low',
      cache_ttl: '1h',
      workspace: 'ci',
      source: 'ci',
      timezone: 'UTC',
      profile_context: '',
      webfetch_deny_domains: ['internal.example'],
      resume: null,
    })
    const fork = hostSpecFor(spec, 'fast', { session: 'ses_eval2', root: 'ses_eval1', resume: { sdk_session_id: 'sdk-1', fork: { at_sdk_uuid: 'u-1' } } })
    expect([fork.root_id, fork.resume]).toEqual(['ses_eval1', { sdk_session_id: 'sdk-1', fork: { at_sdk_uuid: 'u-1' } }])
  })

  it("lumaNow is Core's <luma-now> block", () => {
    const at = new Date('2026-10-19T02:30:00Z')
    expect(lumaNow(at, 'America/Los_Angeles')).toBe('<luma-now>2026-10-18 (Sunday) 19:30 PDT</luma-now>')
    expect(lumaNow(at, 'UTC')).toBe('<luma-now>2026-10-19 (Monday) 02:30 UTC</luma-now>')
  })

  it('an empty LUMA_IMAGE is a startup error, named with the other problems', () => {
    const env = { ...siteEnv(), LUMA_GATEWAY_URL: 'http://luma-gateway:8080/ci', LUMA_CORE_TOKEN_FILE: '/var/run/secrets/luma/core/token' }
    expect(() => loadEvalsConfig({ ...env, LUMA_IMAGE: ' ' })).toThrow('evals config: LUMA_IMAGE is required')
    expect(() => loadEvalsConfig({ ...env, LUMA_GATEWAY_TOKEN: '', LUMA_IMAGE: '' })).toThrow(/LUMA_GATEWAY_TOKEN is required; LUMA_IMAGE is required/)
    const c = loadEvalsConfig({ ...env, LUMA_IMAGE: 'luma-conductor:0.1.0@sha256:abc' })
    expect([c.site.workspace, c.coreUrl, c.coreTokenFile, c.image]).toEqual(['ci', 'http://luma-core-internal:8081', '/var/run/secrets/luma/core/token', 'luma-conductor:0.1.0@sha256:abc'])
  })
})
