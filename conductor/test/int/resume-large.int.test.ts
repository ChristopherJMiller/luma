import { describe, expect, it } from 'vitest'
import { blocks, intSuite, mainRequests, newId, specFor, type Step } from './support'

const suite = intSuite()
const ROUNDS = 60

describe('resume-large', { timeout: 240_000 }, () => {
  it(`a resume carries all ${ROUNDS} tool_use/tool_result pairs (#289)`, async () => {
    const steps: Step[] = []
    for (let i = 0; i < ROUNDS; i++) steps.push({ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: `Synthetic fact ${i}.` } }] })
    steps.push({ text: 'Saved them all.' })
    const { fake, rig } = await suite.setup({ big: steps, after: [{ text: 'Still here.' }] })
    const root = newId()
    const session = newId()
    const limits = { max_turns: 100, max_tool_calls: 100 }
    const h1 = rig.host(specFor({ root, session, limits }))
    await h1.open()
    const t1 = await rig.turn(h1, 'Remember all of these [[fake:big]]')
    expect(t1.result.content.filter((p) => p.type === 'tool')).toHaveLength(ROUNDS)
    expect(rig.rpc.calls).toHaveLength(ROUNDS)
    const sid = h1.sdkSessionId!
    await h1.close('idle')

    const h2 = rig.host(specFor({ root, session, resume: { sdk_session_id: sid }, limits }))
    await h2.open()
    const t2 = await rig.turn(h2, 'Anything else? [[fake:after]]')
    expect(t2.result.content).toEqual([{ type: 'text', text: 'Still here.' }])
    const resumed = mainRequests(fake.requests()).at(-1)!
    const uses = blocks(resumed).filter((b) => b.type === 'tool_use')
    const results = blocks(resumed).filter((b) => b.type === 'tool_result')
    expect(uses).toHaveLength(ROUNDS)
    expect(results.map((b) => b.tool_use_id)).toEqual(uses.map((b) => b.id))
    expect(uses.map((b) => b.input.fact)).toEqual(steps.slice(0, ROUNDS).map((s) => s.tool_uses?.[0]?.input?.fact))
    expect(fake.requests().every((r) => r.bindingOk)).toBe(true)
  })
})
