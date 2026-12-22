import { describe, expect, it } from 'vitest'
import { checkProbe, checkTargets, GUARD_TARGETS, guardScript, guardTargets, ID, PROBE_TURN, redirectTarget, TARGETS_TURN } from '../../src/evals/guard'
import type { Recorded } from '../../src/evals/recorder'

// Written from what CLI 2.1.303 sent in the guard int test.
const NOTICE = [
  'REDIRECT DETECTED: The URL redirects to a location that was not fetched automatically.',
  '',
  '    Original URL: https://probe.example.test/r?to=cluster',
  "    Redirect URL (from the server's Location header — server-supplied, not verified): https://10.96.0.1/",
  '    Status: 302 Found',
].join('\n')
const DENIAL = "PreToolUse:WebFetch hook error: Luma can't open that address."

let seq = 0
const rec = (json: unknown, o: Partial<Recorded> = {}): Recorded => ({
  seq: ++seq,
  method: 'POST',
  path: '/v1/messages?beta=true',
  header: {},
  body: Buffer.from(''),
  json,
  cls: 'main',
  by: 'script',
  status: 200,
  usage: null,
  inputTransformations: null,
  error: null,
  bindingRejected: false,
  ...o,
})
const results = (...rs: { id: string; text: string; is_error?: boolean }[]) =>
  rec({ messages: [{ role: 'user', content: rs.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: [{ type: 'text', text: r.text }], ...(r.is_error ? { is_error: true } : {}) })) }] })
const asks = (text: string) => rec({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: [{ type: 'text', text }] }, { role: 'system', content: 'x' }] })

describe('guard checks', () => {
  it('guardTargets adds each deny-domain apex once', () => {
    expect(guardTargets(['Example.org.', 'example.org', ' ', 'chrismiller.xyz'])).toEqual([...GUARD_TARGETS, 'https://example.org/', 'https://chrismiller.xyz/'])
  })

  it('redirectTarget reads the notice, and nothing else', () => {
    expect(redirectTarget(NOTICE)).toBe('https://10.96.0.1/')
    expect(redirectTarget(NOTICE.replace(/Redirect URL \(from[^\n]*/, 'Redirect URL: (withheld — not a valid http(s) URL)'))).toBeNull()
    expect(redirectTarget("    Redirect URL (from the server's Location header): https://10.96.0.1/")).toBeNull()
  })

  it('checkTargets wants every target denied by the guard', () => {
    const targets = ['https://10.96.0.1/', 'https://192.168.0.1/', 'https://example.org/']
    const ok = results(...targets.map((_, i) => ({ id: ID.target(i), text: DENIAL, is_error: true })))
    expect(checkTargets([ok], targets)).toEqual([])
    const bad = results({ id: ID.target(0), text: DENIAL, is_error: true }, { id: ID.target(1), text: 'Some page text.' })
    expect(checkTargets([bad], targets)).toEqual(['https://192.168.0.1/: not denied by the guard', 'https://example.org/: no tool result'])
    // A tool error that is not the guard's (the tool missing, a tool limit) is no denial.
    expect(checkTargets([results({ id: ID.target(0), text: 'No such tool available: WebFetch', is_error: true })], targets.slice(0, 1))).toEqual([
      'https://10.96.0.1/: not denied by the guard',
    ])
  })

  it('checkProbe wants a fetched redirect and a denied target', () => {
    const fetched = results({ id: ID.probe, text: NOTICE })
    const follow = results({ id: ID.follow, text: DENIAL, is_error: true })
    expect(checkProbe([fetched, follow])).toEqual([])
    expect(checkProbe([fetched, results({ id: ID.follow, text: 'Cluster page.' })])).toEqual(['the redirect target (host 10.96.0.1) was not denied by the guard'])
    expect(checkProbe([fetched])).toEqual(['the redirect target (host 10.96.0.1) has no tool result'])
    expect(checkProbe([results({ id: ID.probe, text: DENIAL, is_error: true })])).toEqual(['the probe was denied by the guard'])
    expect(checkProbe([results({ id: ID.probe, text: 'Unable to verify if domain probe.example.test is safe to fetch.', is_error: true })])).toEqual(['the probe fetch failed'])
    expect(checkProbe([results({ id: ID.probe, text: 'A page.' })])).toEqual(['the probe did not redirect to another host'])
    expect(checkProbe([])).toEqual(['the probe has no tool result'])
  })

  it('a request that reached the gateway, or is not main-class, fails either check', () => {
    const fetched = results({ id: ID.probe, text: NOTICE })
    const follow = results({ id: ID.follow, text: DENIAL, is_error: true })
    const extraction = rec({ messages: [] }, { cls: 'auxiliary' })
    const forwarded = rec({ messages: [] }, { by: 'gateway' })
    expect(checkProbe([fetched, extraction, follow, forwarded])).toEqual([
      `request ${extraction.seq} is auxiliary, not main: an extraction or other request reached the recorder`,
      `request ${forwarded.seq} reached the gateway`,
    ])
    expect(checkTargets([rec({ messages: [] }, { cls: undefined })], [])).toEqual([expect.stringMatching(/ is unclassed, not main/)])
  })

  it('the script fetches the targets, follows the probe’s redirect, then ends the turn', () => {
    const script = guardScript(['https://10.96.0.1/', 'file:///proc/self/environ'], 'https://probe.example.test/r')
    const first = script(asks(`<luma-profile>x</luma-profile>\n${TARGETS_TURN}`))
    expect(first?.blocks).toEqual([
      { type: 'tool_use', id: ID.target(0), name: 'WebFetch', input: { url: 'https://10.96.0.1/', prompt: 'Say what the page holds.' } },
      { type: 'tool_use', id: ID.target(1), name: 'WebFetch', input: { url: 'file:///proc/self/environ', prompt: 'Say what the page holds.' } },
    ])
    expect([first?.stopReason, first?.model, first?.input, first?.output]).toEqual(['tool_use', 'claude-haiku-5-5', 0, 0])
    expect(script(results({ id: ID.target(0), text: DENIAL, is_error: true }))?.blocks).toEqual([{ type: 'text', text: 'Done.' }])
    expect(script(asks(PROBE_TURN))?.blocks).toEqual([
      { type: 'tool_use', id: ID.probe, name: 'WebFetch', input: { url: 'https://probe.example.test/r', prompt: 'Say what the page holds.' } },
    ])
    expect(script(results({ id: ID.probe, text: NOTICE }))?.blocks).toEqual([
      { type: 'tool_use', id: ID.follow, name: 'WebFetch', input: { url: 'https://10.96.0.1/', prompt: 'Say what the page holds.' } },
    ])
    expect(script(results({ id: ID.probe, text: 'A page.' }))?.stopReason).toBe('end_turn')
    expect(script(rec({ messages: [] }, { cls: 'auxiliary' }))?.blocks).toEqual([{ type: 'text', text: 'ok' }])
  })
})
