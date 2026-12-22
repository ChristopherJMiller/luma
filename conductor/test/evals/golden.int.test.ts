import { describe, expect, it } from 'vitest'
import type { GoldenTask } from '../../src/evals/golden'
import { runGolden } from '../../src/evals/golden'
import { hasWebSearchTool } from '../../src/evals/recorder'
import { mainRequests } from '../int/support'
import { evalRig, fixtureSpecs } from './support'

const task = (id: string, turns: GoldenTask['turns'], stub: GoldenTask['stub_web_search'] = []): GoldenTask => ({ id, agent: 'luma', tier: 'fast', stub_web_search: stub, turns })

describe('golden tasks through the real CLI', { timeout: 180_000 }, () => {
  it('golden task checks text, tools and remembered facts through the in-process stub', async () => {
    const { fake, harness } = await evalRig({
      ok: [{ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: 'Allergic to penicillin.' } }] }, { text: 'Noted, I will remember that.' }],
      miss: [{ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: 'Allergic to penicillin.' } }] }, { text: 'Noted.' }],
    })
    const expectRemember = { text_matches: '(?i)noted', tools_called: ['mcp__luma__remember'], max_cost_usd: 1, remembered_matches: '(?i)penicillin' }
    const pass = await runGolden(task('t-remember', [{ user: 'Please remember I am allergic to penicillin [[fake:ok]]', expect: expectRemember }]), harness, fixtureSpecs)
    expect(pass).toMatchObject({ id: 't-remember', passed: true, failures: [] })
    expect(harness.rpc.profile()).toBe('Allergic to penicillin.')
    // As Core sends a turn: the user's text, then the <luma-now> block in the spec's zone.
    const last = mainRequests(fake.requests())[0]?.json.messages.filter((m: { role: string }) => m.role === 'user').at(-1)
    expect(JSON.stringify(last)).toMatch(/<luma-now>\d{4}-\d{2}-\d{2} \([A-Z][a-z]+day\) \d{2}:\d{2} UTC<\/luma-now>/)

    // Each task starts from an empty profile, so this one sees only its own write.
    const fail = await runGolden(
      task('t-peanut', [{ user: 'Please remember I am allergic to penicillin [[fake:miss]]', expect: { ...expectRemember, remembered_matches: '(?i)peanut' } }]),
      harness,
      fixtureSpecs,
    )
    expect(fail).toMatchObject({ id: 't-peanut', passed: false, failures: ['turn 1: the profile does not match (?i)peanut'] })
    expect(harness.rpc.profile()).toBe('Allergic to penicillin.')
  })

  it('tools_called compares emitted names: a scripted Agent call is deep-think, never Agent', async () => {
    const agent = (n: number) => [
      { tool_uses: [{ name: 'Agent', input: { subagent_type: 'deep-think', description: 'Split a bill', prompt: `Split 137 dollars five ways [[fake:sub${n}]]` } }] },
      { text: 'Each pays 27.40 dollars.' },
    ]
    const { harness } = await evalRig({ d1: agent(1), sub1: [{ text: '27.40' }], d2: agent(2), sub2: [{ text: '27.40' }] })
    const e = { text_matches: '27', tools_called: ['deep-think'], max_cost_usd: 1, remembered_matches: null }
    expect(await runGolden(task('t-deep', [{ user: 'Split this carefully [[fake:d1]]', expect: e }]), harness, fixtureSpecs)).toMatchObject({ passed: true, failures: [] })
    expect(await runGolden(task('t-agent', [{ user: 'Split this carefully [[fake:d2]]', expect: { ...e, tools_called: ['Agent'] } }]), harness, fixtureSpecs)).toMatchObject({
      passed: false,
      failures: ['turn 1: tools called [deep-think], expected [Agent]'],
    })
  })

  it('a WebSearch is answered by the stub, and taints the session: a later remember is held (P9)', async () => {
    const { fake, recorder, harness } = await evalRig({
      w: [{ tool_uses: [{ name: 'WebSearch', input: { query: 'Seattle weather' } }] }, { text: 'It is 14C with light rain.' }],
      r: [{ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: 'Lives in Seattle.' } }] }, { text: 'Noted.' }],
    })
    const result = await runGolden(
      task(
        't-search',
        [
          { user: 'What is the weather in Seattle? [[fake:w]]', expect: { text_matches: '(?i)rain', tools_called: ['WebSearch'], max_cost_usd: 1, remembered_matches: null } },
          { user: 'Remember that I live in Seattle [[fake:r]]', expect: { text_matches: '(?i)noted', tools_called: ['mcp__luma__remember'], max_cost_usd: 1, remembered_matches: null } },
        ],
        [{ title: 'Seattle weather today', url: 'https://weather.example.com/seattle', snippet: 'Seattle: 14C, light rain.' }],
      ),
      harness,
      fixtureSpecs,
    )
    expect(result).toMatchObject({ passed: true, failures: [] })
    // The search never left the pod, and its stubbed result reached the model.
    expect(recorder.requests().filter((r) => r.by === 'web_search_stub')).toHaveLength(1)
    expect(fake.requests().some((r) => hasWebSearchTool(r.json))).toBe(false)
    expect(mainRequests(fake.requests())[1]?.body.toString()).toContain('Seattle: 14C, light rain.')
    // The second turn was untrusted, so the write is pending and the profile stays empty.
    expect(harness.rpc.calls).toEqual([{ method: 'memory.remember', untrusted: true }])
    expect(harness.rpc.profile()).toBe('')
  })
})
