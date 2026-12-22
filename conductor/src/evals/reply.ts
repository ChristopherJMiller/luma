import type { ServerResponse } from 'node:http'

/** A Messages API content block the recorder answers with itself. */
export type ReplyBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use' | 'server_tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'web_search_tool_result'
      tool_use_id: string
      content: { type: 'web_search_result'; title: string; url: string; encrypted_content: string; page_age: null }[]
    }

/** One answer the recorder gives without the gateway: a web search stub, or a guard turn. */
export interface Reply {
  id: string
  model: string
  blocks: ReplyBlock[]
  stopReason: 'end_turn' | 'tool_use'
  input: number
  output: number
  webSearches?: number
}

/**
 * Writes a reply as the API does (fakeanthropic's sse.go): SSE when the
 * request streams, otherwise one JSON message. Server tool results arrive
 * whole in content_block_start; text and tool input come as one delta each.
 */
export function writeReply(res: ServerResponse, r: Reply, stream: boolean): void {
  const serverToolUse = r.webSearches ? { web_search_requests: r.webSearches } : undefined
  const usage = (output: number) => ({
    input_tokens: r.input,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    output_tokens: output,
    ...(serverToolUse ? { server_tool_use: serverToolUse } : {}),
    service_tier: 'standard',
  })
  const message = (content: ReplyBlock[], stop: string | null, output: number) => ({
    id: r.id,
    type: 'message',
    role: 'assistant',
    model: r.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: usage(output),
  })
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message(r.blocks, r.stopReason, r.output)))
    return
  }
  const events: [string, unknown][] = []
  const start = message([], null, 0)
  delete (start.usage as { server_tool_use?: unknown }).server_tool_use
  events.push(['message_start', { type: 'message_start', message: start }], ['ping', { type: 'ping' }])
  r.blocks.forEach((b, index) => {
    let first: unknown = b
    let delta: unknown = null
    if (b.type === 'text') {
      first = { type: 'text', text: '' }
      delta = { type: 'text_delta', text: b.text }
    } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
      first = { ...b, input: {} }
      delta = { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }
    }
    events.push(['content_block_start', { type: 'content_block_start', index, content_block: first }])
    if (delta !== null) events.push(['content_block_delta', { type: 'content_block_delta', index, delta }])
    events.push(['content_block_stop', { type: 'content_block_stop', index }])
  })
  events.push(
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: r.stopReason, stop_sequence: null },
        usage: {
          input_tokens: r.input,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: r.output,
          ...(serverToolUse ? { server_tool_use: serverToolUse } : {}),
        },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  )
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  res.end(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
}
