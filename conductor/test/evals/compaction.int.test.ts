import { describe, expect, it } from 'vitest'
import { runCompaction } from '../../src/evals/compaction'
import { COUNT_TOKENS_PATH, hasSignedThinking, MESSAGES_PATH } from '../../src/evals/replay'
import { COMPACTION_TRIGGER_TOKENS } from '../../src/spike-results'
import { evalRig, suiteCtx } from './support'

const m = (s: string) => `${s} [[fake:p]]`

describe('compaction.forced', { timeout: 240_000 }, () => {
  it('compaction.forced expects one binding 400 and replays the retry and the next thinking request', async () => {
    // Spike S4's shape: the fourth reply reports the trigger, so the fifth turn compacts.
    const steps = ['A.', 'B.', 'C.', 'D.', 'E.', 'F.', 'G.', 'H.', 'I.', 'J.', 'K.', 'L.'].map((text, i) => (i === 3 ? { text, usage: { input: COMPACTION_TRIGGER_TOKENS } } : { text }))
    const rig = await evalRig({ p: steps })
    const result = await runCompaction(suiteCtx(rig), {
      pasteChars: 200,
      warmups: ['One', 'Two', 'Three', 'Four'].map(m),
      paste: m('How many lines?'),
      followups: ['Six', 'Seven', 'Eight'].map(m),
    })
    expect(result).toMatchObject({ id: 'compaction.forced', passed: true, failures: [] })

    const rs = rig.recorder.requests()
    const compaction = rs.findIndex((r) => r.cls === 'compaction')
    const after = rs.slice(compaction + 1).filter((r) => r.cls === 'main')
    const [refused, retry, next] = after
    expect([refused?.status, refused?.bindingRejected, hasSignedThinking(refused?.json)]).toEqual([400, true, true])
    expect([retry?.status, hasSignedThinking(retry?.json)]).toEqual([200, false])
    expect([next?.status, hasSignedThinking(next?.json)]).toEqual([200, true])
    // The follow-up turn sent no compaction, so the run stopped after it.
    expect(after).toHaveLength(3)

    // The runner's requests: the counts, then the replays, of the retry and the next request, never the 400 body.
    const runner = rs.filter((r) => r.cls === undefined)
    expect(runner.map((r) => r.path)).toEqual([COUNT_TOKENS_PATH, COUNT_TOKENS_PATH, MESSAGES_PATH, MESSAGES_PATH])
    expect(runner.map((r) => r.json.messages)).toEqual([retry, next, retry, next].map((r) => r?.json.messages))
    expect(runner.some((r) => JSON.stringify(r.json.messages) === JSON.stringify(refused?.json.messages))).toBe(false)
    expect(runner.every((r) => r.status === 200)).toBe(true)
  })

  it('without a compaction the case fails', async () => {
    const rig = await evalRig({ p: ['A.', 'B.', 'C.', 'D.', 'E.', 'F.', 'G.', 'H.'].map((text) => ({ text })) })
    const result = await runCompaction(suiteCtx(rig), { pasteChars: 200, warmups: ['One', 'Two', 'Three', 'Four'].map(m), paste: m('Lines?'), followups: ['Six'].map(m) })
    expect(result).toMatchObject({ passed: false, failures: ['no compaction happened'] })
  })
})
