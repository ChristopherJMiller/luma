import type { HookCallbackMatcher, HookEvent, HookInput, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, LinkEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { makeHooks } from '../src/hooks'
import { createMetrics, type Metrics } from '../src/metrics'
import { TurnState } from '../src/turnstate'
import { lumaFast } from './fixtures'

type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>

const base = { session_id: 'sdk-1', transcript_path: '/var/lib/luma/x.jsonl', cwd: '/var/lib/luma/conv/x' }

/** Runs an event's hooks as the CLI does: a matcher is an anchored regex on the tool name or source. */
async function fire(hooks: Hooks, event: HookEvent, input: HookInput, on: string): Promise<HookJSONOutput[]> {
  const out: HookJSONOutput[] = []
  for (const m of hooks[event] ?? []) {
    if (m.matcher !== undefined && !new RegExp(`^(?:${m.matcher})$`).test(on)) continue
    for (const h of m.hooks) out.push(await h(input, undefined, { signal: new AbortController().signal }))
  }
  return out
}

const pre = (hooks: Hooks, tool: string, toolInput: unknown) =>
  fire(hooks, 'PreToolUse', { ...base, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput, tool_use_id: 'tu_1' }, tool)
const post = (hooks: Hooks, tool: string, toolResponse: unknown) =>
  fire(
    hooks,
    'PostToolUse',
    { ...base, hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: toolResponse, tool_use_id: 'tu_1' },
    tool,
  )
const denial = (reason: string): HookJSONOutput[] => [
  { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } },
]
const ALLOW: HookJSONOutput[] = [{}]
const SEARCH_LIMIT = 'Web search limit reached for this turn (3) or conversation (15). Answer with what you have.'

function setup(spec: HostSpec = lumaFast(), results?: Parameters<typeof makeHooks>[3]) {
  const ts = new TurnState()
  ts.beginTurn('turn_1', false)
  const events: LinkEvent[] = []
  const metrics = createMetrics()
  const hooks = makeHooks(ts, spec, { profileContext: spec.profile_context, emit: (e) => events.push(e), metrics }, results) as Hooks
  return { ts, events, metrics, hooks }
}

async function count(m: Metrics, name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = (await m.registry.getMetricsAsJSON()).find((x) => x.name === name)!
  const v = metric.values.find((x) => Object.entries(labels).every(([k, want]) => x.labels[k as never] === want))
  return v?.value ?? 0
}

describe('makeHooks: PreToolUse', () => {
  it('WebFetch to a private address is denied before any fetch', async () => {
    const { hooks, metrics } = setup()
    expect(await pre(hooks, 'WebFetch', { url: 'https://10.96.0.1/', prompt: 'x' })).toEqual(denial("Luma can't open that address."))
    expect(await count(metrics, 'luma_conductor_webfetch_denied_total', { reason: 'ip_literal' })).toBe(1)
    expect(await pre(hooks, 'WebFetch', { url: 'https://home.internal.example/' })).toEqual(denial("Luma can't open that address."))
    expect(await count(metrics, 'luma_conductor_webfetch_denied_total', { reason: 'our_domain' })).toBe(1)
    expect(await pre(hooks, 'WebFetch', { prompt: 'no url' })).toEqual(denial("Luma can't open that address."))
    expect(await pre(hooks, 'WebFetch', { url: 'https://example.com/' })).toEqual(ALLOW)
  })

  it('fourth search in a turn is denied', async () => {
    const { hooks, metrics } = setup()
    for (let i = 0; i < 3; i++) {
      expect(await pre(hooks, 'WebSearch', { query: `q${i}` })).toEqual(ALLOW)
      await post(hooks, 'WebSearch', { searchCount: 1 })
    }
    expect(await pre(hooks, 'WebSearch', { query: 'q3' })).toEqual(denial(SEARCH_LIMIT))
    expect(await count(metrics, 'luma_conductor_web_search_denied_total', { scope: 'turn' })).toBe(1)
    expect(await count(metrics, 'luma_conductor_web_search_denied_total', { scope: 'session' })).toBe(0)
  })

  it('sixteenth search in a session is denied', async () => {
    const { hooks, ts, metrics } = setup()
    for (let turn = 0; turn < 5; turn++) {
      ts.beginTurn(`turn_${turn}`, false)
      for (let i = 0; i < 3; i++) {
        expect(await pre(hooks, 'WebSearch', { query: 'q' })).toEqual(ALLOW)
        await post(hooks, 'WebSearch', { searchCount: 1 })
      }
    }
    ts.beginTurn('turn_6', false)
    expect(await pre(hooks, 'WebSearch', { query: 'q' })).toEqual(denial(SEARCH_LIMIT))
    expect(await count(metrics, 'luma_conductor_web_search_denied_total', { scope: 'session' })).toBe(1)
  })

  it('counters reset per turn', async () => {
    const { hooks, ts } = setup()
    await pre(hooks, 'WebSearch', { query: 'q' })
    await post(hooks, 'WebSearch', { searchCount: 2 })
    expect([ts.searches.turn, ts.searches.session, ts.toolCallsThisTurn]).toEqual([2, 2, 1])
    ts.beginTurn('turn_2', true)
    expect([ts.turnId, ts.searches.turn, ts.searches.session, ts.toolCallsThisTurn, ts.untrusted]).toEqual(['turn_2', 0, 2, 0, true])
  })

  it('one call reporting 8 searches counts 8', async () => {
    const { hooks, ts } = setup()
    await post(hooks, 'WebSearch', { searchCount: 8 })
    expect(ts.searches).toEqual({ turn: 8, session: 8 })
    // A response without a count adds nothing.
    await post(hooks, 'WebSearch', { results: [] })
    expect(ts.searches).toEqual({ turn: 8, session: 8 })
  })

  it('subagent call without subagent_type is denied', async () => {
    const { hooks, metrics } = setup()
    const only = denial('Only the deep-think helper is available.')
    expect(await pre(hooks, 'Agent', { description: 'x', prompt: 'y' })).toEqual(only)
    expect(await pre(hooks, 'Agent', { subagent_type: 'general-purpose', description: 'x', prompt: 'y' })).toEqual(only)
    expect(await count(metrics, 'luma_conductor_subagent_denied_total')).toBe(2)
  })

  it('subagent call with a model argument is denied', async () => {
    const { hooks, metrics } = setup()
    expect(await pre(hooks, 'Agent', { subagent_type: 'deep-think', model: 'opus', description: 'x', prompt: 'y' })).toEqual(
      denial('Only the deep-think helper is available.'),
    )
    expect(await count(metrics, 'luma_conductor_subagent_denied_total')).toBe(1)
  })

  it('deep-think call is allowed', async () => {
    const { hooks, metrics } = setup()
    expect(await pre(hooks, 'Agent', { subagent_type: 'deep-think', description: 'x', prompt: 'y' })).toEqual(ALLOW)
    expect(await count(metrics, 'luma_conductor_subagent_denied_total')).toBe(0)
  })

  it('tool calls past max_tool_calls are denied', async () => {
    const spec = lumaFast()
    spec.agent.limits.max_tool_calls = 3
    const { hooks } = setup(spec)
    for (const tool of ['mcp__luma__remember', 'WebFetch', 'WebSearch']) {
      expect(await pre(hooks, tool, { url: 'https://example.com/', fact: 'x', query: 'q' }), tool).toEqual(ALLOW)
    }
    expect(await pre(hooks, 'mcp__luma__forget', { text: 'abc' })).toEqual(denial('Tool call limit reached for this turn (3). Answer with what you have.'))
  })
})

describe('makeHooks: PostToolUse', () => {
  it('WebFetch result marks the turn untrusted', async () => {
    const { hooks, ts } = setup()
    await post(hooks, 'mcp__luma__remember', { content: [] })
    expect(ts.untrusted).toBe(false)
    await post(hooks, 'WebFetch', { result: 'page text' })
    expect(ts.untrusted).toBe(true)
    // It stays so for the rest of the turn; the next turn takes Core's flag.
    ts.beginTurn('turn_2', false)
    expect(ts.untrusted).toBe(false)
    await post(hooks, 'WebSearch', { searchCount: 1 })
    expect(ts.untrusted).toBe(true)
  })
})

describe('makeHooks: SessionStart and PostModelSwitch', () => {
  const start = (hooks: Hooks, source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork') =>
    fire(hooks, 'SessionStart', { ...base, hook_event_name: 'SessionStart', source }, source)

  it('SessionStart adds context only for startup and compact', async () => {
    const { hooks } = setup(lumaFast(), { contextDelivery: 'session-start', modelSwitchSignal: 'assistantModelField' })
    const ctx = [{ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '<luma-context>\n- Likes kites.\n</luma-context>' } }]
    expect(await start(hooks, 'startup')).toEqual(ctx)
    expect(await start(hooks, 'compact')).toEqual(ctx)
    for (const source of ['resume', 'clear', 'fork'] as const) expect(await start(hooks, source), source).toEqual([])
  })

  it('no SessionStart hook with the taken first-user-turn delivery, or an empty profile', () => {
    // Spike S5: CONTEXT_DELIVERY = 'first-user-turn'; Task 19b injects instead.
    expect(setup().hooks.SessionStart).toBeUndefined()
    const empty = { ...lumaFast(), profile_context: '' }
    expect(setup(empty, { contextDelivery: 'session-start', modelSwitchSignal: 'assistantModelField' }).hooks.SessionStart).toBeUndefined()
  })

  it('PostModelSwitch emits model_switched', async () => {
    const { hooks, events } = setup(lumaFast(), { contextDelivery: 'first-user-turn', modelSwitchSignal: 'postModelSwitchHook' })
    await fire(
      hooks,
      'PostModelSwitch',
      {
        ...base,
        hook_event_name: 'PostModelSwitch',
        from_model: 'claude-haiku-5-5',
        to_model: 'claude-sonnet-5-5',
        requested_model: null,
        source: 'auto',
        context_tokens: 1000,
      } as HookInput,
      'auto',
    )
    expect(events).toEqual([{ type: 'model_switched', from: 'claude-haiku-5-5', to: 'claude-sonnet-5-5' }])
    // Spike S11 took the reply's model field instead: no hook then.
    expect(setup().hooks.PostModelSwitch).toBeUndefined()
  })
})
