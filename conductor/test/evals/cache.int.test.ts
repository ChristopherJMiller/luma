import { describe, expect, it } from 'vitest'
import { cacheCrossConversation, cacheFiller, cacheIdentical, cacheTtls, ttlOneHour } from '../../src/evals/cache'
import { evalRig, suiteCtx } from './support'

describe('cache suites', { timeout: 180_000 }, () => {
  it('cache.identical sends two identical requests and passes when the second reads the cache', async () => {
    const rig = await evalRig({
      ok: [{ text: 'ok', usage: { input: 10, cache_creation: 6000 } }, { text: 'ok', usage: { input: 10, cache_read: 6000 } }],
      cold: [{ text: 'ok', usage: { input: 10, cache_creation: 6000 } }, { text: 'ok', usage: { input: 10, cache_creation: 6000 } }],
    })
    const ctx = suiteCtx(rig)
    expect(await cacheIdentical(ctx, { user: 'Say ok [[fake:ok]]', nonce: 'n1' })).toMatchObject({ id: 'cache.identical', passed: true, failures: [] })
    const [a, b] = rig.fake.requests()
    expect(a?.body.equals(b!.body)).toBe(true)
    expect(a?.json.model).toBe('claude-haiku-5-5')
    expect(a?.json.system).toEqual([{ type: 'text', text: cacheFiller('n1'), cache_control: { type: 'ephemeral' } }])
    expect(await cacheIdentical(ctx, { user: 'Say ok [[fake:cold]]' })).toMatchObject({
      passed: false,
      failures: ['the second request read no cache (cache_read_input_tokens 0)'],
    })
  })

  it('cache.cross_conversation compares the second session’s cache read with count_tokens over tools + system', async () => {
    const rig = await evalRig({
      ok: [{ text: 'Hi.' }, { text: 'Hi.', usage: { input: 50, cache_read: 1_000_000 } }],
      short: [{ text: 'Hi.' }, { text: 'Hi.', usage: { input: 50, cache_read: 10 } }],
    })
    const ctx = suiteCtx(rig)
    expect(await cacheCrossConversation(ctx, { user: 'Hello [[fake:ok]]' })).toMatchObject({ id: 'cache.cross_conversation', passed: true, failures: [] })
    // Two sessions, then the two counts: with tools + system, and without.
    const counts = rig.recorder.requests().filter((r) => r.path.startsWith('/v1/messages/count_tokens'))
    expect(counts.map((r) => Object.keys(r.json).sort())).toEqual([['messages', 'model', 'system', 'tools'], ['messages', 'model']])
    const short = await cacheCrossConversation(ctx, { user: 'Hello [[fake:short]]' })
    expect(short.passed).toBe(false)
    expect(short.failures).toEqual([expect.stringMatching(/^the second session read 10 cached tokens, under 95 % of tools \+ system \(\d+\)$/)])
  })

  it('ttl.one_hour needs 1h breakpoints and a 1h cache write', async () => {
    const rig = await evalRig({ ok: [{ text: 'ok', usage: { cache_creation: 500, ephemeral_1h: 500 } }], none: [{ text: 'ok', usage: { cache_creation: 500 } }] })
    const ctx = suiteCtx(rig)
    expect(await ttlOneHour(ctx, { user: 'Say ok [[fake:ok]]' })).toMatchObject({ id: 'ttl.one_hour', passed: true, failures: [] })
    expect(cacheTtls(rig.fake.requests()[0]?.json)).not.toEqual([])
    expect(await ttlOneHour(ctx, { user: 'Say ok [[fake:none]]' })).toMatchObject({
      passed: false,
      failures: ['the first request wrote no 1h cache (ephemeral_1h_input_tokens 0)'],
    })
  })

  it('cacheTtls reads every breakpoint, an unset ttl being 5m', () => {
    expect(cacheTtls({ system: [{ cache_control: { type: 'ephemeral', ttl: '1h' } }], messages: [{ content: [{ cache_control: { type: 'ephemeral' } }] }] })).toEqual(['1h', '5m'])
  })
})
