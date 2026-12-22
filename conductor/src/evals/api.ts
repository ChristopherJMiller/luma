import type { Recorded, Recorder } from './recorder'

/** The preserved-thinking controls beta (S16): input_transformations and block_binding. */
export const BINDING_BETA = 'thinking-binding-controls-2026-08-01'
const ANTHROPIC_VERSION = '2023-06-01'

export interface ApiResult {
  status: number
  json: any
  /** The recorder's record of this request. */
  record: Recorded
}

/** Headers a request built from a captured one never carries again. */
const DROP = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding', 'x-claude-code-request-class'])

/**
 * The runner's own Messages API requests (cache cases, count_tokens, replays),
 * sent through the recorder to the gateway, so they are recorded with the
 * CLIs'. Sequential: each call's record is the first new one on its path.
 */
export class GatewayApi {
  constructor(
    private readonly recorder: Recorder,
    private readonly gatewayToken: string,
  ) {}

  /** A request of the runner's own, with fresh headers. */
  raw(path: string, body: unknown, betas: readonly string[] = []): Promise<ApiResult> {
    return this.send(path, body, {
      authorization: `Bearer ${this.gatewayToken}`,
      'anthropic-version': ANTHROPIC_VERSION,
      ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
    })
  }

  /**
   * A request built from a captured CLI request: the same headers (its betas,
   * version and labels), with `betas` added. It drops the request class: a
   * replay is not a CLI main request, so it never counts toward the
   * main-class SLO or the gateway's main-class 400 alert.
   */
  like(from: Recorded, path: string, body: unknown, betas: readonly string[] = []): Promise<ApiResult> {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(from.header)) if (!DROP.has(k)) headers[k] = v
    const have = (headers['anthropic-beta'] ?? '')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean)
    const all = [...have, ...betas.filter((b) => !have.includes(b))]
    if (all.length > 0) headers['anthropic-beta'] = all.join(',')
    return this.send(path, body, headers)
  }

  private async send(path: string, body: unknown, headers: Record<string, string>): Promise<ApiResult> {
    const mark = this.recorder.mark()
    const res = await fetch(this.recorder.url + path, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    const record = this.recorder.since(mark).find((r) => r.path === path)
    if (!record) throw new Error(`the recorder did not see ${path}`)
    return { status: res.status, json, record }
  }
}
