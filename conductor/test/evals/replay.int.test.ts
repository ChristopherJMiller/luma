import { describe, expect, it } from 'vitest'
import { BINDING_BETA } from '../../src/evals/api'
import { COUNT_TOKENS_PATH, MESSAGES_PATH, runReplay } from '../../src/evals/replay'
import { evalRig, suiteCtx } from './support'

const prompts = (s: string) => [`One [[fake:${s}]]`, `Two [[fake:${s}]]`, `Three [[fake:${s}]]`]
/** Three replies, then the replay's. */
const steps = (o: { no_thinking?: boolean; replay?: object } = {}) => [
  { text: 'A.', ...(o.no_thinking ? { no_thinking: true } : {}) },
  { text: 'B.', ...(o.no_thinking ? { no_thinking: true } : {}) },
  { text: 'C.', ...(o.no_thinking ? { no_thinking: true } : {}) },
  { text: 'R.', ...o.replay },
]

describe('thinking replays', { timeout: 180_000 }, () => {
  it('replay runs the count_tokens pre-pass first, then replays the last body (replay.fresh)', async () => {
    const rig = await evalRig({ r: steps() })
    const result = await runReplay('fresh', suiteCtx(rig), { prompts: prompts('r') })
    expect(result).toMatchObject({ id: 'replay.fresh', passed: true, failures: [] })
    const rs = rig.recorder.requests()
    // Three CLI turns, a free count of each body with history (turns 2 and 3), then one replay of the last.
    expect(rs.map((r) => [r.path, r.cls ?? 'runner'])).toEqual([
      [MESSAGES_PATH, 'main'],
      [MESSAGES_PATH, 'main'],
      [MESSAGES_PATH, 'main'],
      [COUNT_TOKENS_PATH, 'runner'],
      [COUNT_TOKENS_PATH, 'runner'],
      [MESSAGES_PATH, 'runner'],
    ])
    expect(rs[3]?.json.messages).toEqual(rs[1]?.json.messages)
    expect(rs[4]?.json.messages).toEqual(rs[2]?.json.messages)
    expect(rs[5]?.json.messages).toEqual(rs[2]?.json.messages)
    expect(rig.fake.requests().every((r) => r.bindingOk)).toBe(true)
  })

  it('replay adds the beta and block_binding, asks for no tool and 16 tokens', async () => {
    const rig = await evalRig({ r: steps() })
    await runReplay('fresh', suiteCtx(rig), { prompts: prompts('r') })
    const rs = rig.recorder.requests()
    const captured = rs[2]!
    for (const r of rs.slice(3)) {
      expect(r.header['anthropic-beta']?.split(',')).toContain(BINDING_BETA)
      expect(r.header['x-claude-code-request-class']).toBeUndefined()
      expect(r.header.authorization).toBe(captured.header.authorization)
      expect(r.json.thinking).toEqual({ ...captured.json.thinking, block_binding: { prefix_mismatch_behavior: 'error' } })
    }
    const count = rs[3]!.json
    expect(Object.keys(count).sort()).toEqual(['context_management', 'messages', 'model', 'system', 'thinking', 'tools'])
    const replay = rs[5]!.json
    expect([replay.tool_choice, replay.max_tokens, replay.stream]).toEqual([{ type: 'none' }, 16, false])
    expect({ ...replay, thinking: captured.json.thinking, tool_choice: undefined, max_tokens: captured.json.max_tokens, stream: captured.json.stream }).toEqual({
      ...captured.json,
      tool_choice: undefined,
    })
  })

  it('a replay whose thinking is dropped fails (input_transformations)', async () => {
    const rig = await evalRig({ r: steps({ replay: { input_transformations: [{ type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' }] } }) })
    const result = await runReplay('fresh', suiteCtx(rig), { prompts: prompts('r') })
    expect(result).toMatchObject({ passed: false, failures: [expect.stringMatching(/^request \d+: replay dropped 1 input block\(s\)$/)] })
  })

  it('replay fails a capture without a signed thinking block, and spends nothing more', async () => {
    const rig = await evalRig({ r: steps({ no_thinking: true }) })
    const result = await runReplay('fresh', suiteCtx(rig), { prompts: prompts('r') })
    expect(result.passed).toBe(false)
    expect(result.failures).toEqual([expect.stringMatching(/^request 2: no signed thinking block$/), expect.stringMatching(/^request 3: no signed thinking block$/)])
    expect(rig.recorder.requests().filter((r) => r.cls === undefined)).toEqual([])
  })

  it('replay.resumed and replay.forked produce bodies the fake binding check accepts', async () => {
    const rig = await evalRig({ a: steps(), b: steps() })
    const resumed = await runReplay('resumed', suiteCtx(rig), { prompts: prompts('a') })
    expect(resumed).toMatchObject({ id: 'replay.resumed', passed: true, failures: [] })
    const mark = rig.recorder.mark()
    const forked = await runReplay('forked', suiteCtx(rig), { prompts: prompts('b') })
    expect(forked).toMatchObject({ id: 'replay.forked', passed: true, failures: [] })
    // The fork's turn sees only the first turn of its source: a branch, not a continuation.
    const fork = rig.recorder.since(mark).filter((r) => r.cls === 'main').at(-1)!
    expect(fork.json.messages.filter((m: { role: string }) => m.role === 'assistant')).toHaveLength(1)
    expect(rig.fake.requests().every((r) => r.bindingOk)).toBe(true)
  })
})
