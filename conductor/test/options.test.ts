import type { HookCallbackMatcher, HookEvent, SessionStore } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { buildEnv } from '../src/env'
import { buildQueryOptions, type QueryDeps } from '../src/options'
import { DEEP_THINK_PROMPT, lumaFast, site } from './fixtures'

const store: SessionStore = {
  append: async () => {},
  load: async () => null,
}

function deps(over: Partial<QueryDeps> = {}): QueryDeps & { stderrBytes: number[] } {
  const stderrBytes: number[] = []
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { PostToolUse: [{ hooks: [async () => ({})] }] }
  return {
    sessionStore: store,
    hooks,
    mcp: { url: 'http://127.0.0.1:41000/mcp', token: 'synthetic-mcp-token' },
    abortController: new AbortController(),
    onStderr: (n) => stderrBytes.push(n),
    stderrBytes,
    ...over,
  }
}

const LUMA_TOOLS = ['Agent', 'WebFetch', 'WebSearch', 'mcp__luma__forget', 'mcp__luma__remember']

describe('buildQueryOptions', () => {
  it('options for luma/fast', () => {
    const d = deps()
    const o = buildQueryOptions(lumaFast(), site(), d)
    expect(Object.keys(o).sort()).toEqual(
      [
        'abortController',
        'agents',
        'allowedTools',
        'cwd',
        'effort',
        'env',
        'hooks',
        'includePartialMessages',
        'maxTurns',
        'mcpServers',
        'model',
        'pathToClaudeCodeExecutable',
        'permissionMode',
        'sessionStore',
        'settingSources',
        'settings',
        'stderr',
        'strictMcpConfig',
        'systemPrompt',
        'tools',
      ].sort(),
    )
    expect(o.systemPrompt).toBe('You are Luma, a synthetic test assistant.')
    expect(o.model).toBe('claude-haiku-5-5')
    expect(o.effort).toBe('low')
    expect(o.maxTurns).toBe(30)
    expect(o.permissionMode).toBe('default')
    expect(o.settingSources).toEqual([])
    expect(o.strictMcpConfig).toBe(true)
    expect(o.mcpServers).toEqual({
      luma: { type: 'http', url: 'http://127.0.0.1:41000/mcp', headers: { Authorization: 'Bearer synthetic-mcp-token' } },
    })
    expect(o.env).toEqual(buildEnv(lumaFast(), site()))
    expect(o.cwd).toBe('/var/lib/luma/conv/ses_01J9ZQ3M5K7N8P2R4T6V8W0XYA')
    expect(o.includePartialMessages).toBe(true)
    expect(o.sessionStore).toBe(store)
    expect(o.hooks).toBe(d.hooks)
    expect(o.abortController).toBe(d.abortController)
    // A fresh session: no resume of any kind.
    for (const k of ['resume', 'forkSession', 'resumeSessionAt']) expect(k in o, k).toBe(false)
  })

  it('it never sets persistSession, continue, enableFileCheckpointing or extraArgs', () => {
    const fork = lumaFast()
    fork.resume = { sdk_session_id: '0f7c2a4e-1b3d-4c5e-8f9a-0b1c2d3e4f5a', fork: { at_sdk_uuid: 'a1b2c3d4-0000-4000-8000-000000000001' } }
    for (const spec of [lumaFast(), fork]) {
      const o = buildQueryOptions(spec, site(), deps())
      for (const k of ['persistSession', 'continue', 'enableFileCheckpointing', 'extraArgs']) expect(k in o, k).toBe(false)
    }
  })

  it('options for a resume', () => {
    const spec = lumaFast()
    spec.resume = { sdk_session_id: '0f7c2a4e-1b3d-4c5e-8f9a-0b1c2d3e4f5a', baseline_totals: { models: {}, cost_usd: 0.25 } }
    const o = buildQueryOptions(spec, site(), deps())
    expect(o.resume).toBe('0f7c2a4e-1b3d-4c5e-8f9a-0b1c2d3e4f5a')
    expect('forkSession' in o).toBe(false)
    expect('resumeSessionAt' in o).toBe(false)
  })

  it('options for a fork', () => {
    const spec = lumaFast()
    spec.resume = { sdk_session_id: '0f7c2a4e-1b3d-4c5e-8f9a-0b1c2d3e4f5a', fork: { at_sdk_uuid: 'a1b2c3d4-0000-4000-8000-000000000001' } }
    const o = buildQueryOptions(spec, site(), deps())
    expect(o.resume).toBe('0f7c2a4e-1b3d-4c5e-8f9a-0b1c2d3e4f5a')
    expect(o.forkSession).toBe(true)
    expect(o.resumeSessionAt).toBe('a1b2c3d4-0000-4000-8000-000000000001')
  })

  it('settings are passed inline, not as extraArgs', () => {
    const o = buildQueryOptions(lumaFast(), site(), deps())
    expect(o.settings).toEqual({ switchModelsOnFlag: true, idleCompaction: false, precomputeCompactionEnabled: false })
    expect('extraArgs' in o).toBe(false)
  })

  it('pathToClaudeCodeExecutable is the site cliPath', () => {
    const o = buildQueryOptions(lumaFast(), { ...site(), cliPath: '/opt/other/claude' }, deps())
    expect(o.pathToClaudeCodeExecutable).toBe('/opt/other/claude')
  })

  it('tools and allowedTools are AgentSpec.tools verbatim', () => {
    const spec = lumaFast()
    const o = buildQueryOptions(spec, site(), deps())
    expect(o.tools).toEqual(LUMA_TOOLS)
    expect(o.allowedTools).toEqual(LUMA_TOOLS)
    // Copies: the SDK may not mutate the spec Core sent.
    expect(o.tools).not.toBe(spec.agent.tools)
    expect(o.allowedTools).not.toBe(o.tools)
  })

  it('deep-think gets tools []', () => {
    const o = buildQueryOptions(lumaFast(), site(), deps())
    expect(o.agents).toEqual({
      'deep-think': {
        description: 'Works through a hard problem.',
        prompt: DEEP_THINK_PROMPT,
        tools: [],
        model: 'claude-sonnet-5-5',
        effort: 'medium',
      },
    })
  })

  it('no agents when the agent has no subagents', () => {
    const spec = lumaFast()
    spec.agent.subagents = {}
    spec.agent.tools = ['WebFetch', 'WebSearch', 'mcp__luma__forget', 'mcp__luma__remember']
    expect('agents' in buildQueryOptions(spec, site(), deps())).toBe(false)
  })

  it('no mcpServers when the agent has no mcp', () => {
    const spec = lumaFast()
    spec.agent.mcp = []
    spec.agent.tools = ['Agent', 'WebFetch', 'WebSearch']
    expect('mcpServers' in buildQueryOptions(spec, site(), deps())).toBe(false)
    expect('mcpServers' in buildQueryOptions(spec, site(), deps({ mcp: null }))).toBe(false)
    // An agent with memory tools and no server would lose them silently.
    expect(() => buildQueryOptions(lumaFast(), site(), deps({ mcp: null }))).toThrow(/mcp/)
  })

  it('stderr is counted, not forwarded', () => {
    const d = deps()
    const o = buildQueryOptions(lumaFast(), site(), d)
    o.stderr!('héllo\n')
    o.stderr!('')
    expect(d.stderrBytes).toEqual([7, 0])
  })

  it('refuses an effort the SDK does not know', () => {
    expect(() => buildQueryOptions({ ...lumaFast(), effort: 'extreme' }, site(), deps())).toThrow(/effort/)
    const spec = lumaFast()
    spec.agent.subagents['deep-think']!.effort = 'extreme'
    expect(() => buildQueryOptions(spec, site(), deps())).toThrow(/effort/)
  })
})
