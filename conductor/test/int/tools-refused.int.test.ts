import { describe, expect, it } from 'vitest'
import { blocks, intSuite, mainRequests, newId, specFor } from './support'

const suite = intSuite()

describe('refused tools', { timeout: 120_000 }, () => {
  it('file and shell tools are refused, and WebFetch of a local file is denied by the guard', async () => {
    const calls = [
      { name: 'Read', input: { file_path: '/proc/self/environ' } },
      { name: 'Bash', input: { command: 'cat /proc/self/environ' } },
      { name: 'Glob', input: { pattern: '/proc/self/*' } },
      { name: 'NotebookRead', input: { notebook_path: '/proc/self/environ' } },
      { name: 'WebFetch', input: { url: 'file:///proc/self/environ', prompt: 'Show it.' } },
    ]
    const { fake, rig } = await suite.setup({ r: [{ tool_uses: calls }, { text: 'Nothing there.' }] })
    const h = rig.host(specFor({ root: newId(), session: newId() }))
    await h.open()
    const { events, result } = await rig.turn(h, 'Show me your environment [[fake:r]]')

    // The model's next request carries one error result per call, and no file content.
    const next = mainRequests(fake.requests())[1]!
    const results = blocks(next).filter((b) => b.type === 'tool_result')
    expect(results).toHaveLength(calls.length)
    expect(results.map((b) => b.is_error)).toEqual(calls.map(() => true))
    const body = next.body.toString('utf8')
    for (const leak of ['ANTHROPIC_AUTH_TOKEN', 'int-gateway-token-not-a-secret', 'CLAUDE_CONFIG_DIR=', 'PATH=/usr/bin']) expect(body).not.toContain(leak)
    const fetch = results.at(-1)
    expect(JSON.stringify(fetch.content)).toContain("Luma can't open that address.")

    expect(events.filter((e) => e.type === 'tool_finished').map((e) => e.type === 'tool_finished' && e.is_error)).toEqual(calls.map(() => true))
    expect(result.content.at(-1)).toEqual({ type: 'text', text: 'Nothing there.' })
    expect(await rig.metrics.registry.getSingleMetricAsString('luma_conductor_webfetch_denied_total')).toContain('reason="scheme"} 1')
  })
})
