import { describe, expect, it } from 'vitest'
import { checkCompaction, pastedText } from '../../src/evals/compaction'
import type { Recorded } from '../../src/evals/recorder'

let seq = 0
const thinking = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'c2lnbmVk' }, { type: 'text', text: 'A.' }] }
const plain = { role: 'assistant', content: [{ type: 'text', text: 'A.' }] }
const rec = (cls: string, o: { status?: number; binding?: boolean; thinks?: boolean } = {}): Recorded => ({
  seq: ++seq,
  method: 'POST',
  path: '/v1/messages?beta=true',
  header: {},
  body: Buffer.from(''),
  json: { messages: [{ role: 'user', content: 'x' }, o.thinks ? thinking : plain, { role: 'user', content: 'y' }] },
  cls,
  by: 'gateway',
  status: o.status ?? (o.binding ? 400 : 200),
  usage: null,
  inputTransformations: null,
  error: null,
  bindingRejected: o.binding ?? false,
})

describe('checkCompaction (S36)', () => {
  it('one binding 400 after the compaction passes, and the replays are the retry and the next thinking request', () => {
    const warm = [[rec('main')], [rec('main', { thinks: true })]]
    const compaction = rec('compaction')
    const refused = rec('main', { binding: true, thinks: true })
    const retry = rec('main')
    const compacting = [compaction, refused, retry]
    const plainNext = rec('main')
    const next = rec('main', { thinks: true })
    const c = checkCompaction([...warm, compacting, [plainNext, next]])
    expect(c.failures).toEqual([])
    expect(c.replay).toEqual([retry, next])
    expect(c.replay).not.toContain(refused)
  })

  it('zero or two binding 400s for one compaction fail', () => {
    const none = checkCompaction([[rec('main')], [rec('compaction'), rec('main')], [rec('main', { thinks: true })]])
    expect(none.failures).toEqual(['compaction 1 was followed by 0 main-class binding 400s, not 1'])
    const two = checkCompaction([[rec('main')], [rec('compaction'), rec('main', { binding: true }), rec('main', { binding: true }), rec('main')], [rec('main', { thinks: true })]])
    expect(two.failures).toEqual(['compaction 1 was followed by 2 main-class binding 400s, not 1'])
  })

  it('each of two compactions needs its own 400; no compaction, or no later thinking request, fails', () => {
    const twice = checkCompaction([
      [rec('compaction'), rec('main', { binding: true }), rec('main')],
      [rec('compaction'), rec('main', { binding: true }), rec('main')],
      [rec('main', { thinks: true })],
    ])
    expect(twice.failures).toEqual([])
    expect(checkCompaction([[rec('main')], [rec('main')]]).failures).toEqual(['no compaction happened'])
    expect(checkCompaction([[rec('compaction'), rec('main', { binding: true }), rec('main')], [rec('main')]]).failures).toEqual([
      'no later turn sent a main request carrying a signed thinking block',
    ])
  })

  it('a 400 that is not the first main request after the compaction fails', () => {
    const c = checkCompaction([[rec('compaction'), rec('main'), rec('main', { binding: true }), rec('main')], [rec('main', { thinks: true })]])
    expect(c.failures).toEqual(["compaction 1's binding 400 was not its first main request"])
  })

  it('pastedText is deterministic and at least as long as asked', () => {
    expect(pastedText(300)).toBe(pastedText(300))
    expect(pastedText(300).length).toBeGreaterThanOrEqual(300)
    expect(pastedText(300).length).toBeLessThan(300 + 80)
  })
})
