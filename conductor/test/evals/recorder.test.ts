import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Recorder } from '../../src/evals/recorder'
import { Fake } from '../int/support'
import { tempDir } from './support'

const AUTH = 'Bearer eval-gateway-token-not-a-secret'

async function rig() {
  const fake = await Fake.start(join(tempDir('rec'), 'fake'), {
    r: [{ text: 'Recorded.', usage: { input: 1200, output: 30, cache_read: 900, cache_creation: 100, ephemeral_1h: 60 } }, { text: 'Again.', usage: { input: 5, output: 2 } }],
  })
  const recorder = new Recorder(fake.baseUrl)
  await recorder.start()
  return { fake, recorder, stop: async () => (await recorder.stop(), await fake.stop()) }
}

const post = (url: string, body: unknown, path = '/v1/messages?beta=true') =>
  fetch(url + path, { method: 'POST', headers: { authorization: AUTH, 'content-type': 'application/json', 'x-claude-code-request-class': 'main' }, body: JSON.stringify(body) })

/** The data of each SSE event, in order. */
const events = (sse: string) =>
  sse
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)))

describe('Recorder', () => {
  it('recorder stubs web search and records the rest (P19)', async () => {
    const { fake, recorder, stop } = await rig()
    try {
      recorder.webSearch = [{ title: 'Seattle weather today', url: 'https://weather.example.com/seattle', snippet: 'Seattle: 14C, light rain.' }]
      const search = {
        model: 'claude-haiku-5-5',
        stream: true,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Perform a web search for the query: Seattle weather' }] }],
      }
      const res = await post(recorder.url, search)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const ev = events(await res.text())
      expect(ev.map((e) => e.type)).toEqual([
        'message_start',
        'ping',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'content_block_start',
        'content_block_stop',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ])
      expect(ev[2].content_block).toEqual({ type: 'server_tool_use', id: 'srvtoolu_eval_1', name: 'web_search', input: {} })
      expect(JSON.parse(ev[3].delta.partial_json)).toEqual({ query: 'Perform a web search for the query: Seattle weather' })
      expect(ev[5].content_block).toEqual({
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_eval_1',
        content: [{ type: 'web_search_result', title: 'Seattle weather today', url: 'https://weather.example.com/seattle', encrypted_content: 'Seattle: 14C, light rain.', page_age: null }],
      })
      expect(ev[8].delta.text).toBe('Seattle weather today (https://weather.example.com/seattle): Seattle: 14C, light rain.')
      expect(ev[10].usage.server_tool_use).toEqual({ web_search_requests: 1 })

      // Not a search: forwarded unchanged, and recorded with the response's usage.
      const main = { model: 'claude-haiku-5-5', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Hello [[fake:r]]' }] }
      const fwd = await post(recorder.url, main)
      expect(fwd.status).toBe(200)
      expect(fwd.headers.get('request-id')).toBe('req_fake_1')
      expect(events(await fwd.text()).find((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta')?.delta.text).toBe('Recorded.')
      const json = await post(recorder.url, { ...main, stream: false })
      expect(((await json.json()) as { content: { type: string; text?: string }[] }).content.at(-1)?.text).toBe('Again.')

      // The search never reached the gateway; the others did, byte for byte.
      const got = fake.requests()
      expect(got.map((r) => r.path)).toEqual(['/v1/messages?beta=true', '/v1/messages?beta=true'])
      expect(got[0]?.body.toString()).toBe(JSON.stringify(main))
      expect(got[0]?.header.Authorization).toEqual([AUTH])

      const rec = recorder.requests()
      expect(rec.map((r) => [r.seq, r.by, r.status, r.cls])).toEqual([
        [1, 'web_search_stub', 200, 'main'],
        [2, 'gateway', 200, 'main'],
        [3, 'gateway', 200, 'main'],
      ])
      expect(rec[1]?.usage).toEqual({ input: 1200, output: 30, cache_read: 900, cache_creation: 100, ephemeral_1h: 60, web_search_requests: 0 })
      expect(rec[2]?.usage).toEqual({ input: 5, output: 2, cache_read: 0, cache_creation: 0, ephemeral_1h: 0, web_search_requests: 0 })
      expect(rec[1]?.json).toEqual(main)
      expect(recorder.since(2).map((r) => r.seq)).toEqual([3])
    } finally {
      await stop()
    }
  })

  it('a binding 400 is recorded as one; input_transformations are kept', async () => {
    const { recorder, stop } = await rig()
    try {
      const forged = {
        model: 'claude-haiku-5-5',
        stream: true,
        messages: [
          { role: 'user', content: 'One [[fake:r]]' },
          { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: randomBytes(32).toString('base64') }, { type: 'text', text: 'A.' }] },
          { role: 'user', content: 'Two [[fake:r]]' },
        ],
      }
      const res = await post(recorder.url, forged)
      expect(res.status).toBe(400)
      const ok = await fetch(`${recorder.url}/v1/messages?beta=true`, {
        method: 'POST',
        headers: { authorization: AUTH, 'content-type': 'application/json', 'anthropic-beta': 'thinking-binding-controls-2026-08-01' },
        body: JSON.stringify({ model: 'claude-haiku-5-5', stream: true, messages: [{ role: 'user', content: 'Three [[fake:r]]' }] }),
      })
      expect(ok.status).toBe(200)
      await ok.text()
      const [bad, good] = recorder.requests()
      expect([bad?.status, bad?.bindingRejected, bad?.usage]).toEqual([400, true, null])
      expect(bad?.error).toMatch(/^messages\.1\.content\.0: /)
      expect([good?.bindingRejected, good?.inputTransformations, good?.cls]).toEqual([false, [], undefined])
    } finally {
      await stop()
    }
  })
})
