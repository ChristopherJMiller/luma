import { createServer, type IncomingHttpHeaders, type IncomingMessage, request as httpRequest, type OutgoingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { BINDING_TEXT } from '../errors'
import { type Reply, writeReply } from './reply'

/** One stubbed search result (C9 `stub_web_search`). */
export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** A response's usage, from message_start and message_delta (or one JSON body). */
export interface ResponseUsage {
  input: number
  output: number
  cache_read: number
  cache_creation: number
  ephemeral_1h: number
  web_search_requests: number
}

export interface Recorded {
  seq: number
  method: string
  /** Path and query as the CLI sent them, e.g. /v1/messages?beta=true. */
  path: string
  /** Lower-cased names; repeated headers joined with ", ". */
  header: Record<string, string>
  body: Buffer
  /** The parsed body, or null when it is not JSON. */
  json: any
  /** x-claude-code-request-class: main, auxiliary, compaction or subagent. */
  cls: string | undefined
  /** Who answered: the gateway, the web search stub, or a suite's script (guard). */
  by: 'gateway' | 'web_search_stub' | 'script'
  status: number
  usage: ResponseUsage | null
  /** The response's input_transformations, or null when it had none. */
  inputTransformations: unknown[] | null
  /** The error message of a non-2xx response, or of an SSE error event. */
  error: string | null
  /** A 400 whose message holds the binding text (S9, Spike S4). */
  bindingRejected: boolean
}

/** A suite that answers some requests itself (guard): a reply, or null to forward. */
export type Script = (r: Recorded) => Reply | null

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host', 'content-length'])

/**
 * The evals' recorder (P19): each eval CLI's ANTHROPIC_BASE_URL. It forwards
 * every request to the gateway unchanged and records it with its response's
 * status, usage and input_transformations. A request carrying a
 * `web_search_*` server tool never leaves the pod: it gets a canned answer
 * built from the current task's `stub_web_search`. A suite's `script` may
 * answer other requests itself.
 *
 * One change on the way: `accept-encoding: identity`, so the recorder can
 * read the response's usage.
 */
export class Recorder {
  /** The current task's stubbed search results. */
  webSearch: SearchResult[] = []
  script: Script | null = null
  private readonly log: Recorded[] = []
  private server: Server | null = null
  private seq = 0
  private _url = ''

  /** @param upstream the gateway route, e.g. http://luma-gateway:8080/ci */
  constructor(private readonly upstream: string) {}

  get url(): string {
    return this._url
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    this.server = server
    this._url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = null
    if (!s) return
    s.closeAllConnections()
    await new Promise((ok) => s.close(ok))
  }

  /** Every request so far, in arrival order. */
  requests(): Recorded[] {
    return [...this.log]
  }

  /** The seq of the latest request: pass it to since() to see only what follows. */
  mark(): number {
    return this.seq
  }

  since(mark: number): Recorded[] {
    return this.log.filter((r) => r.seq > mark)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    let json: any = null
    try {
      json = JSON.parse(body.toString('utf8'))
    } catch {
      json = null
    }
    const r: Recorded = {
      seq: ++this.seq,
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      header: flat(req.headers),
      body,
      json,
      cls: flat(req.headers)['x-claude-code-request-class'],
      by: 'gateway',
      status: 0,
      usage: null,
      inputTransformations: null,
      error: null,
      bindingRejected: false,
    }
    this.log.push(r)
    const stream = json?.stream === true

    if (hasWebSearchTool(json)) {
      r.by = 'web_search_stub'
      const reply = this.searchReply(r)
      r.status = 200
      r.usage = { input: reply.input, output: reply.output, cache_read: 0, cache_creation: 0, ephemeral_1h: 0, web_search_requests: 1 }
      writeReply(res, reply, stream)
      return
    }
    const scripted = this.script?.(r) ?? null
    if (scripted) {
      r.by = 'script'
      r.status = 200
      r.usage = { input: scripted.input, output: scripted.output, cache_read: 0, cache_creation: 0, ephemeral_1h: 0, web_search_requests: 0 }
      writeReply(res, scripted, stream)
      return
    }
    await this.forward(req, res, r)
  }

  private searchReply(r: Recorded): Reply {
    const id = `srvtoolu_eval_${r.seq}`
    const results = this.webSearch
    const text =
      results.length === 0 ? 'No results.' : results.map((x) => `${x.title} (${x.url}): ${x.snippet}`).join('\n')
    return {
      id: `msg_eval_${r.seq}`,
      model: typeof r.json?.model === 'string' ? r.json.model : 'unknown',
      stopReason: 'end_turn',
      input: 0,
      output: 0,
      webSearches: 1,
      blocks: [
        { type: 'server_tool_use', id, name: 'web_search', input: { query: lastUserText(r.json) } },
        {
          type: 'web_search_tool_result',
          tool_use_id: id,
          content: results.map((x) => ({ type: 'web_search_result', title: x.title, url: x.url, encrypted_content: x.snippet, page_age: null })),
        },
        { type: 'text', text },
      ],
    }
  }

  private forward(req: IncomingMessage, res: ServerResponse, r: Recorded): Promise<void> {
    const target = new URL(this.upstream.replace(/\/+$/, '') + r.path)
    const headers: OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k) && v !== undefined) headers[k] = v
    headers['accept-encoding'] = 'identity'
    headers['content-length'] = String(r.body.length)
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise<void>((done, fail) => {
      const up = send(target, { method: r.method, headers }, (upRes) => {
        r.status = upRes.statusCode ?? 0
        const out: OutgoingHttpHeaders = {}
        for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_BY_HOP.has(k) && v !== undefined) out[k] = v
        res.writeHead(r.status, out)
        const got: Buffer[] = []
        upRes.on('data', (c: Buffer) => {
          got.push(c)
          res.write(c)
        })
        upRes.on('end', () => {
          res.end()
          readResponse(r, Buffer.concat(got).toString('utf8'), String(upRes.headers['content-type'] ?? ''))
          done()
        })
        upRes.on('error', fail)
      })
      up.on('error', fail)
      up.end(r.body)
    })
  }
}

function flat(h: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v
  return out
}

export function hasWebSearchTool(json: any): boolean {
  return Array.isArray(json?.tools) && json.tools.some((t: any) => typeof t?.type === 'string' && t.type.startsWith('web_search_'))
}

export function lastUserText(json: any): string {
  const msgs: any[] = Array.isArray(json?.messages) ? json.messages : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    const t = (Array.isArray(m.content) ? m.content : []).filter((b: any) => b?.type === 'text').map((b: any) => b.text)
    if (t.length > 0) return t.join('\n')
  }
  return ''
}

/** Fills status-dependent fields from the response body: usage, transformations and errors. */
export function readResponse(r: Recorded, body: string, contentType: string): void {
  const usage: ResponseUsage = { input: 0, output: 0, cache_read: 0, cache_creation: 0, ephemeral_1h: 0, web_search_requests: 0 }
  let sawUsage = false
  const take = (u: any) => {
    if (!u || typeof u !== 'object') return
    sawUsage = true
    if (typeof u.input_tokens === 'number') usage.input = u.input_tokens
    if (typeof u.output_tokens === 'number') usage.output = u.output_tokens
    if (typeof u.cache_read_input_tokens === 'number') usage.cache_read = u.cache_read_input_tokens
    if (typeof u.cache_creation_input_tokens === 'number') usage.cache_creation = u.cache_creation_input_tokens
    if (typeof u.cache_creation?.ephemeral_1h_input_tokens === 'number') usage.ephemeral_1h = u.cache_creation.ephemeral_1h_input_tokens
    if (typeof u.server_tool_use?.web_search_requests === 'number') usage.web_search_requests = u.server_tool_use.web_search_requests
  }
  const takeError = (e: any) => {
    if (typeof e?.error?.message === 'string') r.error = e.error.message
  }
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split('\n')) {
      if (!line.startsWith('data:')) continue
      let ev: any
      try {
        ev = JSON.parse(line.slice(5).trim())
      } catch {
        continue
      }
      if (ev?.type === 'message_start') {
        take(ev.message?.usage)
        if (Array.isArray(ev.message?.input_transformations)) r.inputTransformations = ev.message.input_transformations
      } else if (ev?.type === 'message_delta') {
        take(ev.usage)
      } else if (ev?.type === 'error') {
        takeError(ev)
      }
    }
  } else {
    let j: any = null
    try {
      j = JSON.parse(body)
    } catch {
      j = null
    }
    if (j?.type === 'error') takeError(j)
    else {
      take(j?.usage)
      if (Array.isArray(j?.input_transformations)) r.inputTransformations = j.input_transformations
    }
  }
  if (sawUsage) r.usage = usage
  r.bindingRejected = r.status === 400 && (r.error ?? '').includes(BINDING_TEXT)
}
