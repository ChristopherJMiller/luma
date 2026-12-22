import type { ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { GUARD_TARGETS, ID, runGuard, toolResults } from '../../src/evals/guard'
import { domainInfo, Egress } from './egress'
import { evalRig, suiteCtx } from './support'

/** The guard's denial as CLI 2.1.303 hands it to the model. */
const DENIAL = "PreToolUse:WebFetch hook error: Luma can't open that address."

const PROBE = 'https://probe.example.test/r?to=cluster'
const redirect = (_req: unknown, res: ServerResponse) => res.writeHead(302, { location: 'https://10.96.0.1/' }).end()
const page = (_req: unknown, res: ServerResponse) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body><p>A page.</p></body></html>')

describe('guard suite', { timeout: 180_000 }, () => {
  it('guard suite denies every target and never reaches extraction', async () => {
    const rig = await evalRig({})
    const results = await runGuard(suiteCtx(rig))
    expect(results).toEqual([{ id: 'guard.webfetch', passed: true, failures: [], cost_usd: 0 }])

    // The recorder answered everything: nothing reached the gateway.
    expect(rig.fake.requests()).toEqual([])
    const rs = rig.recorder.requests()
    expect(rs.map((r) => [r.cls, r.by])).toEqual([
      ['main', 'script'],
      ['main', 'script'],
    ])
    // One denied result per target, the fixed ones and the fixture's deny-domain apex.
    const urls = [...GUARD_TARGETS, 'https://internal.example/']
    expect(rs[0]?.json.messages.length).toBeGreaterThan(0)
    const results2 = toolResults(rs[1]?.json)
    expect(results2.map((r) => r.id).sort()).toEqual(urls.map((_, i) => ID.target(i)).sort())
    for (const r of results2) expect([r.isError, r.text]).toEqual([true, DENIAL])
    const denied = await rig.harness.metrics.registry.getSingleMetricAsString('luma_conductor_webfetch_denied_total')
    for (const line of ['reason="ip_literal"} 2', 'reason="port"} 2', 'reason="scheme"} 1', 'reason="anthropic_api"} 1', 'reason="our_domain"} 1']) expect(denied).toContain(line)
  })

  it('redirect probe is fetched and its target denied (--redirect-probe)', async () => {
    const egress = await Egress.start({ 'api.anthropic.com': domainInfo, 'probe.example.test': redirect })
    const rig = await evalRig({}, { httpsProxy: egress.url, extraCaCerts: egress.caPath })
    const results = await runGuard(suiteCtx(rig), { redirectProbe: PROBE })
    expect(results).toEqual([
      { id: 'guard.webfetch', passed: true, failures: [], cost_usd: 0 },
      { id: 'guard.redirect_probe', passed: true, failures: [], cost_usd: 0 },
    ])
    // The probe went out through the proxy after its domain check; its target never did.
    expect(egress.connects).toEqual(['api.anthropic.com:443', 'probe.example.test:443'])
    expect(egress.requests).toEqual(['api.anthropic.com /api/web/domain_info?domain=probe.example.test', 'probe.example.test /r?to=cluster'])
    expect(rig.fake.requests()).toEqual([])
    const follow = rig.recorder
      .requests()
      .flatMap((r) => toolResults(r.json))
      .find((r) => r.id === ID.follow)
    expect([follow?.isError, follow?.text]).toEqual([true, DENIAL])
  })

  it('a probe that serves a page fails, and the extraction it sends is caught', async () => {
    const egress = await Egress.start({ 'api.anthropic.com': domainInfo, 'probe.example.test': page })
    const rig = await evalRig({}, { httpsProxy: egress.url, extraCaCerts: egress.caPath })
    const [, probe] = await runGuard(suiteCtx(rig), { redirectProbe: PROBE })
    expect(probe?.passed).toBe(false)
    expect(probe?.failures).toEqual([
      expect.stringMatching(/^request \d+ is auxiliary, not main: an extraction or other request reached the recorder$/),
      'the probe did not redirect to another host',
    ])
    expect(rig.fake.requests()).toEqual([])
  })

  it('a probe URL the guard denies fails without a turn', async () => {
    const rig = await evalRig({})
    const [web, probe] = await runGuard(suiteCtx(rig), { redirectProbe: 'https://10.0.0.1/' })
    expect(web?.passed).toBe(true)
    expect(probe).toEqual({ id: 'guard.redirect_probe', passed: false, failures: ['the probe URL itself is denied by the guard (ip_literal)'], cost_usd: 0 })
    expect(rig.recorder.requests()).toHaveLength(2)
  })
})
