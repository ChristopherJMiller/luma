import { describe, expect, it } from 'vitest'
import { buildEnv } from '../src/env'
import { loadSite } from '../src/site'
import { lumaFast, site, siteEnv } from './fixtures'

// Every key the CLI is given (Task 16): nothing else, and never process.env.
const ALLOWED = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
  'HOME',
  'TMPDIR',
  'PATH',
  'TZ',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'DISABLE_AUTOUPDATER',
  'DISABLE_TELEMETRY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'CLAUDE_CODE_GATEWAY_HINT_HEADERS',
  'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS',
  'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_PROMPT_CACHE_TTL',
  'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'ANTHROPIC_BETAS',
].sort()

describe('buildEnv', () => {
  it('env has exactly the allowed keys', () => {
    expect(Object.keys(buildEnv(lumaFast(), site())).sort()).toEqual(ALLOWED)
  })

  it('env has every value the plan fixes', () => {
    expect(buildEnv(lumaFast(), site())).toEqual({
      CLAUDE_CONFIG_DIR: '/var/lib/luma/config/u_0a1b2c3d4e',
      CLAUDE_CODE_PROJECT_DIR_NAME: 'ses_01J9ZQ3M5K7N8P2R4T6V8W0XYA',
      HOME: '/var/lib/luma/home/u_0a1b2c3d4e',
      TMPDIR: '/var/lib/luma/tmp',
      PATH: '/usr/bin:/bin',
      TZ: 'UTC',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'luma',
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
      CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      ANTHROPIC_BASE_URL: 'http://luma-gateway:8080/interactive',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_CUSTOM_HEADERS: 'x-luma-person: u_0a1b2c3d4e\nx-luma-agent: luma\nx-luma-tier: fast\nx-luma-source: web',
      CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000',
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85',
      HTTPS_PROXY: 'http://luma-egress-web:4750',
      HTTP_PROXY: 'http://luma-egress-web:4750',
      NO_PROXY: 'luma-gateway,127.0.0.1,localhost',
      ANTHROPIC_BETAS: 'thinking-binding-controls-2026-08-01',
    })
  })

  it('env runs subagents in the foreground and does not scrub', () => {
    const env = buildEnv(lumaFast(), site())
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1')
    expect('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB' in env).toBe(false)
  })

  it('env TMPDIR is the site tmpDir', () => {
    expect(buildEnv(lumaFast(), { ...site(), tmpDir: '/var/lib/luma/scratch' }).TMPDIR).toBe('/var/lib/luma/scratch')
  })

  it('env never contains process secrets', () => {
    const saved = { ...process.env }
    try {
      process.env.PGPASSWORD = 'synthetic-pg-password'
      process.env.LUMA_GATEWAY_TOKEN_OTHER = 'synthetic-other-token'
      process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1'
      const env = buildEnv(lumaFast(), site())
      const text = JSON.stringify(env)
      for (const k of ['PGPASSWORD', 'LUMA_GATEWAY_TOKEN_OTHER', 'KUBERNETES_SERVICE_HOST']) expect(k in env).toBe(false)
      for (const v of ['synthetic-pg-password', 'synthetic-other-token', '10.0.0.1']) expect(text).not.toContain(v)
    } finally {
      process.env = saved
    }
  })

  it('env sets TZ from the host spec', () => {
    expect(buildEnv({ ...lumaFast(), timezone: 'America/Los_Angeles' }, site()).TZ).toBe('America/Los_Angeles')
  })

  it('env uses the person ref, never a name', () => {
    const env = buildEnv(lumaFast(), site())
    const withRef = Object.entries(env).filter(([, v]) => v?.includes('u_0a1b2c3d4e')).map(([k]) => k).sort()
    expect(withRef).toEqual(['ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CONFIG_DIR', 'HOME'])
    // A ref that is not a single safe path segment or header value is refused.
    for (const ref of ['../u_0a1b2c3d4e', 'u_0a1b\nx-luma-tier: deep', 'Synthetic Erin', '']) {
      expect(() => buildEnv({ ...lumaFast(), person: { ref } }, site()), ref).toThrow(/person ref/)
    }
  })

  it('env pins sonnet and opus aliases to the session model', () => {
    const env = buildEnv({ ...lumaFast(), tier: 'smart', model: 'claude-sonnet-5-5' }, site())
    expect([env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL]).toEqual([
      'claude-sonnet-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-4-5',
    ])
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-luma-person: u_0a1b2c3d4e\nx-luma-agent: luma\nx-luma-tier: smart\nx-luma-source: web')
  })

  it('cache ttl follows the tier binding', () => {
    const spec = lumaFast()
    spec.cache_ttl = '5m'
    spec.agent.tier_binding = { model: 'claude-haiku-5-5', effort: 'low', cache_ttl: '5m', pdf_max_pages: 20 }
    const env = buildEnv(spec, site())
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m')
    expect(env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('5m')
    // A binding without compaction settings leaves the CLI's defaults.
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in env).toBe(false)
    expect('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' in env).toBe(false)
  })

  it('env sets NODE_EXTRA_CA_CERTS only when the site has one', () => {
    expect('NODE_EXTRA_CA_CERTS' in buildEnv(lumaFast(), site())).toBe(false)
    expect(buildEnv(lumaFast(), { ...site(), extraCaCerts: '/etc/luma/e2e-ca.crt' }).NODE_EXTRA_CA_CERTS).toBe('/etc/luma/e2e-ca.crt')
  })

  it('env refuses a spec for the other workspace', () => {
    // An evals session on the interactive route would bill the wrong key class.
    expect(() => buildEnv({ ...lumaFast(), workspace: 'ci', source: 'ci' }, site())).toThrow(/workspace/)
  })

  it('env refuses an unsafe root id or header value', () => {
    expect(() => buildEnv({ ...lumaFast(), root_id: '../../etc' }, site())).toThrow(/root id/)
    const spec = lumaFast()
    spec.agent.id = 'luma\nx-luma-tier: deep'
    expect(() => buildEnv(spec, site())).toThrow(/agent id/)
  })
})

describe('loadSite', () => {
  it('reads C6, with the egress default and the gateway host in NO_PROXY', () => {
    const env = siteEnv()
    delete env.LUMA_EGRESS_PROXY
    delete env.LUMA_DATA_DIR
    expect(loadSite(env, 'interactive')).toEqual(site())
    expect(loadSite({ ...siteEnv(), LUMA_EXTRA_CA_CERTS: '/etc/luma/e2e-ca.crt' }, 'ci')).toEqual({
      ...site(),
      workspace: 'ci',
      extraCaCerts: '/etc/luma/e2e-ca.crt',
    })
  })

  it('loadSite refuses an empty gateway token', () => {
    expect(() => loadSite({ ...siteEnv(), LUMA_GATEWAY_TOKEN: '' }, 'interactive')).toThrow(/LUMA_GATEWAY_TOKEN/)
    const env = siteEnv()
    delete env.LUMA_GATEWAY_TOKEN
    expect(() => loadSite(env, 'interactive')).toThrow(/LUMA_GATEWAY_TOKEN/)
  })

  it('loadSite refuses an empty LUMA_CLI_PATH, or the claude.exe stub (S35)', () => {
    expect(() => loadSite({ ...siteEnv(), LUMA_CLI_PATH: '' }, 'interactive')).toThrow(/LUMA_CLI_PATH/)
    const stub = '/app/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
    expect(() => loadSite({ ...siteEnv(), LUMA_CLI_PATH: stub }, 'interactive')).toThrow(/LUMA_CLI_PATH/)
  })

  it('loadSite refuses a TMPDIR that is unset or outside LUMA_DATA_DIR (S34)', () => {
    const unset = siteEnv()
    delete unset.TMPDIR
    for (const [env, why] of [
      [unset, 'unset'],
      [{ ...siteEnv(), TMPDIR: '/tmp' }, 'outside'],
      [{ ...siteEnv(), TMPDIR: '/var/lib/luma-other/tmp' }, 'a sibling prefix'],
      [{ ...siteEnv(), TMPDIR: '/var/lib/luma/../tmp' }, 'escapes'],
      [{ ...siteEnv(), TMPDIR: '/var/lib/luma' }, 'the data dir itself'],
      [{ ...siteEnv(), TMPDIR: 'tmp' }, 'relative'],
    ] as const) {
      expect(() => loadSite(env, 'interactive'), why).toThrow(/TMPDIR/)
    }
  })

  it('loadSite names every problem, and never a value', () => {
    let msg = ''
    try {
      loadSite({ LUMA_GATEWAY_URL: 'ftp://gw', LUMA_GATEWAY_TOKEN: 'synthetic-secret-value' }, 'interactive')
    } catch (e) {
      msg = (e as Error).message
    }
    for (const name of ['LUMA_GATEWAY_URL', 'LUMA_CLI_PATH', 'TMPDIR']) expect(msg).toContain(name)
    expect(msg).not.toContain('synthetic-secret-value')
  })
})
