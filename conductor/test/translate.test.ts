import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { LinkEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { coalescedEmitter } from '../src/coalesce'
import { beginTurn, newTranslateCtx, translate, type TranslateCtx } from '../src/translate'
import { lumaFast } from './fixtures'

const fixture = (name: string): SDKMessage[] => JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures/sdk', name), 'utf8'))

function run(msgs: SDKMessage[], c: TranslateCtx): LinkEvent[] {
  return msgs.flatMap((m) => translate(m, c))
}

function fresh(exclusion: 'none' | 'first' | 'cold_resume' = 'first'): TranslateCtx {
  const c = newTranslateCtx(lumaFast(), null)
  beginTurn(c, exclusion)
  return c
}

const HAIKU_TOTALS = {
  models: { 'claude-haiku-5-5': { input: 32, output: 80, cache_read: 8300, cache_creation: 350, web_search_requests: 1, cost_usd: 0.012 } },
  cost_usd: 0.012,
}

describe('translate', () => {
  it('a tool-using turn yields message_started once, coalesced deltas, tool events and one turn_result', () => {
    const c = fresh()
    const out: LinkEvent[] = []
    // The host's path: deltas coalesce (a timer that never fires here), and
    // every other event flushes them first.
    const e = coalescedEmitter((ev) => out.push(ev), 100, { setTimeout: () => 0, clearTimeout: () => {} })
    for (const m of fixture('tool-turn.json')) for (const ev of translate(m, c)) e.emit(ev)
    expect(out).toEqual([
      { type: 'message_started', model: 'claude-haiku-5-5' },
      { type: 'text_delta', text: 'Let me check.' },
      { type: 'main_request_usage', api_message_id: 'msg_A', model: 'claude-haiku-5-5', slo_exclusion: 'first', input: 12, cache_read: 4000, cache_creation: 300 },
      { type: 'tool_started', tool_use_id: 'tu_1', name: 'WebSearch', summary: 'kite festival 2027' },
      { type: 'tool_finished', tool_use_id: 'tu_1', is_error: false },
      { type: 'text_delta', text: 'It is in May.' },
      { type: 'main_request_usage', api_message_id: 'msg_B', model: 'claude-haiku-5-5', slo_exclusion: 'none', input: 20, cache_read: 4300, cache_creation: 50 },
      {
        type: 'turn_result',
        sdk_uuid: 'a4',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool', tool_use_id: 'tu_1', name: 'WebSearch', summary: 'kite festival 2027', is_error: false },
          { type: 'text', text: 'It is in May.' },
        ],
        usage: HAIKU_TOTALS,
        totals: HAIKU_TOTALS,
        cost_basis: 'list',
      },
    ])
  })

  it('turn_result sdk_uuid is the last main-loop entry', () => {
    // tools-turn.json ends on b3; the subagent's s1 comes later than b2 but is not main-loop.
    const events = run(fixture('tools-turn.json'), fresh())
    const result = events.at(-1)!
    expect(result.type === 'turn_result' && result.sdk_uuid).toBe('b3')
    const c = fresh()
    run(fixture('tool-turn.json').slice(0, 7), c) // through a3, the tool_use entry of msg_A
    expect(c.lastMainUuid).toBe('a3')
  })

  it('assistant messages are deduped by message.id', () => {
    const c = fresh()
    const msgs = fixture('tool-turn.json')
    const usage = (evs: LinkEvent[]) => evs.filter((e) => e.type === 'main_request_usage').map((e) => e.type === 'main_request_usage' && e.api_message_id)
    expect(usage(run(msgs.slice(0, 7), c))).toEqual(['msg_A'])
    // A replayed entry of msg_A adds nothing but moves the fork point.
    const replay = { ...(msgs[5] as object), uuid: 'a2-replay' } as unknown as SDKMessage
    expect(usage(translate(replay, c))).toEqual([])
    expect(c.lastMainUuid).toBe('a2-replay')
  })

  it('first main request is excluded as first', () => {
    const evs = run(fixture('tools-turn.json'), fresh('first'))
    expect(evs.filter((e) => e.type === 'main_request_usage').map((e) => e.type === 'main_request_usage' && e.slo_exclusion)).toEqual(['first', 'none', 'none'])
  })

  it('post-compaction request is excluded', () => {
    const c = fresh('none')
    const compact = { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', session_id: 'sdk-1', compact_metadata: { trigger: 'auto', pre_tokens: 90000 } } as unknown as SDKMessage
    expect(translate(compact, c)).toEqual([])
    const evs = run(fixture('tools-turn.json'), c)
    expect(evs.filter((e) => e.type === 'main_request_usage').map((e) => e.type === 'main_request_usage' && e.slo_exclusion)).toEqual([
      'post_compaction',
      'none',
      'none',
    ])
  })

  it('cold resume is excluded when signalled', () => {
    const evs = run(fixture('tools-turn.json'), fresh('cold_resume'))
    expect(evs.find((e) => e.type === 'main_request_usage')).toMatchObject({ slo_exclusion: 'cold_resume' })
  })

  it('model field change emits model_switched once', () => {
    const c = fresh('none')
    const reply = (id: string, uuid: string, model: string) =>
      ({
        type: 'assistant',
        parent_tool_use_id: null,
        uuid,
        session_id: 'sdk-1',
        message: { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 } },
      }) as unknown as SDKMessage
    const switches = (evs: LinkEvent[]) => evs.filter((e) => e.type === 'model_switched')
    // A dated snapshot of the session's model is the same model.
    expect(switches(translate(reply('m1', 'u1', 'claude-haiku-5-5-20261001'), c))).toEqual([])
    expect(switches(translate(reply('m2', 'u2', 'claude-sonnet-5-5'), c))).toEqual([{ type: 'model_switched', from: 'claude-haiku-5-5', to: 'claude-sonnet-5-5' }])
    expect(switches(translate(reply('m3', 'u3', 'claude-sonnet-5-5'), c))).toEqual([])
    // A subagent's reply on another model is not a switch.
    const sub = { ...(reply('m4', 'u4', 'claude-opus-5-5') as object), parent_tool_use_id: 'tu_s' } as unknown as SDKMessage
    expect(translate(sub, c)).toEqual([])
  })

  it('subagent call is named by its subagent_type', () => {
    const evs = run(fixture('tools-turn.json'), fresh())
    expect(evs.filter((e) => e.type === 'tool_started' || e.type === 'tool_finished')).toEqual([
      { type: 'tool_started', tool_use_id: 'tu_m', name: 'mcp__luma__remember', summary: 'Likes kites.' },
      { type: 'tool_finished', tool_use_id: 'tu_m', is_error: false, summary: 'Saved for review: the person will confirm it in Luma.' },
      { type: 'tool_started', tool_use_id: 'tu_f', name: 'WebFetch', summary: 'https://example.com/kites?page=2' },
      { type: 'tool_started', tool_use_id: 'tu_s', name: 'deep-think', summary: 'thinking' },
      { type: 'tool_finished', tool_use_id: 'tu_f', is_error: true },
      { type: 'tool_finished', tool_use_id: 'tu_s', is_error: false },
    ])
  })

  it('memory tool_finished carries the exact result text', () => {
    const evs = run(fixture('tools-turn.json'), fresh())
    const finished = evs.find((e) => e.type === 'tool_finished' && e.tool_use_id === 'tu_m')
    expect(finished?.type === 'tool_finished' && finished.summary).toBe('Saved for review: the person will confirm it in Luma.')
    // The stored part keeps the fact and carries the result text beside it, as Core's tool_finished handling does.
    const result = evs.at(-1)!
    expect(result.type === 'turn_result' && result.content).toEqual([
      { type: 'tool', tool_use_id: 'tu_m', name: 'mcp__luma__remember', summary: 'Likes kites.', result: 'Saved for review: the person will confirm it in Luma.', is_error: false },
      { type: 'tool', tool_use_id: 'tu_f', name: 'WebFetch', summary: 'https://example.com/kites?page=2', is_error: true },
      { type: 'tool', tool_use_id: 'tu_s', name: 'deep-think', summary: 'thinking', is_error: false },
      { type: 'text', text: 'Done.' },
    ])
  })

  it('a WebFetch summary is the URL, cut at 2048 characters', () => {
    const c = fresh()
    const url = `https://example.com/${'a'.repeat(3000)}`
    const m = {
      type: 'assistant',
      parent_tool_use_id: null,
      uuid: 'w1',
      session_id: 'sdk-1',
      message: { id: 'msg_W', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'tu_w', name: 'WebFetch', input: { url } }], usage: { input_tokens: 1 } },
    } as unknown as SDKMessage
    const started = translate(m, c).find((e) => e.type === 'tool_started')
    expect(started?.type === 'tool_started' && started.summary).toBe(url.slice(0, 2048))
  })

  it('a failed result sends error, then turn_result; the CLI-written error entry is no request', () => {
    const c = fresh()
    const evs = run(fixture('rate-limited.json'), c)
    // No message_started, usage or model_switched for the <synthetic> entry,
    // its API error text is not content, and it is no fork point ('' makes
    // Core look further back).
    expect(evs).toEqual([
      { type: 'error', code: 'rate_limited', retryable: true },
      { type: 'turn_result', sdk_uuid: '', content: [], usage: { models: {}, cost_usd: 0 }, totals: { models: {}, cost_usd: 0 }, cost_basis: null },
    ])
    // The session's first request has still not happened: the next turn's is excluded as first.
    beginTurn(c, 'none')
    const next = run(fixture('tools-turn.json'), c)
    expect(next.find((e) => e.type === 'main_request_usage')).toMatchObject({ slo_exclusion: 'first' })
  })

  it('an interrupted turn ends on its turn_result with no error', () => {
    const c = fresh()
    run(fixture('tool-turn.json').slice(0, 7), c)
    c.interrupted = true
    const r = {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['synthetic interrupt'],
      total_cost_usd: 0.001,
      modelUsage: {},
      session_id: 'sdk-1',
      uuid: 'r9',
    } as unknown as SDKMessage
    expect(translate(r, c).map((e) => e.type)).toEqual(['turn_result'])
    // The same result without the flag is an upstream error.
    beginTurn(c, 'none')
    expect(translate(r, c).map((e) => e.type)).toEqual(['error', 'turn_result'])
  })

  it('dropped thinking is counted once per API message, subagents included', () => {
    const c = fresh()
    const dropped = { type: 'thinking_dropped', path: 'messages.2.content.0', reason: 'prefix_binding_mismatch' }
    const reply = (id: string, uuid: string, parent: string | null, t: unknown[]) =>
      ({
        type: 'assistant',
        parent_tool_use_id: parent,
        uuid,
        session_id: 'sdk-1',
        message: { id, model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'x' }], usage: {}, input_transformations: t },
      }) as unknown as SDKMessage
    translate(reply('m1', 'u1', null, [dropped, dropped]), c)
    translate(reply('m1', 'u2', null, [dropped, dropped]), c) // the same API message's next block
    translate(reply('m2', 'u3', 'tu_s', [dropped]), c)
    translate(reply('m3', 'u4', null, [{ type: 'something_else' }]), c)
    expect(c.thinkingDropped).toBe(3)
  })

  it('results are running totals: the next turn is measured from this one', () => {
    const c = fresh()
    run(fixture('tool-turn.json'), c)
    expect(c.baseline).toEqual(HAIKU_TOTALS)
    beginTurn(c, 'none')
    const evs = run(fixture('tool-turn.json'), c)
    const r = evs.at(-1)!
    // The same running totals again: nothing new was spent.
    expect(r.type === 'turn_result' && r.usage).toEqual({ models: {}, cost_usd: 0 })
  })
})
