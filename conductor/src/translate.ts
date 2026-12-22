import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { HostSpec, LinkEvent, MessagePart, Totals } from '@luma/protocol'
import { type ErrorInput, mapError } from './errors'
import { MODEL_SWITCH_SIGNAL, SUBAGENT_TOOL } from './spike-results'
import { turnUsageDelta } from './usage'

export type SloExclusion = 'none' | 'first' | 'cold_resume' | 'post_compaction'

/**
 * A host's translation state. The plan's fields, plus what turn_result needs
 * (baseline, content), the model replies are compared with, the turn's SDK
 * error class, the interrupt flag and the dropped-thinking count.
 */
export interface TranslateCtx {
  spec: HostSpec
  /** API message ids seen this turn: an API message spans several SDK messages. */
  seenApiMessageIds: Set<string>
  /** The next main request's SLO exclusion (P10); set by beginTurn and compact_boundary. */
  pendingExclusion: SloExclusion
  /** message_started was sent this turn. */
  started: boolean
  /** This turn's last main-loop entry: turn_result's sdk_uuid, the fork point. */
  lastMainUuid: string | null
  /** The running totals the next result is measured from (P11, S31). */
  baseline: Totals | null
  /** The model main-loop replies are compared with; starts at spec.model. */
  model: string
  /** This turn's message parts, in order: turn_result's content. */
  content: MessagePart[]
  /** This turn's last assistant `error` (SDKAssistantMessageError). */
  sdkError: string | null
  /** Set by the host on interrupt: the turn's failed result is no error. */
  interrupted: boolean
  /** Thinking blocks the API dropped, running (S16); the host adds increases to the metric. */
  thinkingDropped: number
}

/** The CLI's model name for an entry it wrote itself (an API error), not an API reply. */
export const SYNTHETIC_MODEL = '<synthetic>'

/** C1: summaries are cut at this many code points (a WebFetch URL's limit). */
export const SUMMARY_MAX = 2048

const MEMORY_TOOLS = new Set(['mcp__luma__remember', 'mcp__luma__forget'])

/** `baseline`: the newest cost-state of the transcript the CLI loads (totalsFromEntries), or null. */
export function newTranslateCtx(spec: HostSpec, baseline: Totals | null): TranslateCtx {
  return {
    spec,
    seenApiMessageIds: new Set(),
    pendingExclusion: 'none',
    started: false,
    lastMainUuid: null,
    baseline,
    model: spec.model,
    content: [],
    sdkError: null,
    interrupted: false,
    thinkingDropped: 0,
  }
}

/**
 * Starts a turn. `exclusion` is the host's (19b): `first` for a fresh
 * session's first turn, `cold_resume` after an idle gap past the cache TTL.
 * An exclusion still pending (a turn that failed before any main request, or
 * a compaction that ended a turn) is kept unless this one replaces it.
 */
export function beginTurn(c: TranslateCtx, exclusion: SloExclusion): void {
  c.seenApiMessageIds.clear()
  c.started = false
  c.lastMainUuid = null
  c.content = []
  c.sdkError = null
  c.interrupted = false
  if (exclusion !== 'none') c.pendingExclusion = exclusion
}

/** One SDK message as link events. Pure: mutates only `c`. */
export function translate(m: SDKMessage, c: TranslateCtx): LinkEvent[] {
  switch (m.type) {
    case 'stream_event':
      return streamEvent(m.event as unknown as Loose, m.parent_tool_use_id, c)
    case 'assistant':
      return assistant(m, c)
    case 'user':
      return m.parent_tool_use_id === null ? toolResults(m.message.content, c) : []
    case 'system':
      if (m.subtype === 'compact_boundary') c.pendingExclusion = 'post_compaction'
      return []
    case 'result':
      return result(m, c)
    default:
      return []
  }
}

type Loose = Record<string, unknown>

function streamEvent(ev: Loose, parent: string | null, c: TranslateCtx): LinkEvent[] {
  if (parent !== null) return []
  if (ev.type === 'message_start') {
    const model = (ev.message as Loose | undefined)?.model
    return started(c, typeof model === 'string' ? model : c.model)
  }
  if (ev.type === 'content_block_delta') {
    const d = ev.delta as Loose | undefined
    if (d?.type === 'text_delta' && typeof d.text === 'string' && d.text !== '') return [...started(c, c.model), { type: 'text_delta', text: d.text }]
  }
  return []
}

function started(c: TranslateCtx, model: string): LinkEvent[] {
  if (c.started) return []
  c.started = true
  return [{ type: 'message_started', model }]
}

function assistant(m: Extract<SDKMessage, { type: 'assistant' }>, c: TranslateCtx): LinkEvent[] {
  if (m.error !== undefined) c.sdkError = m.error
  const msg = m.message as unknown as Loose
  const model = typeof msg.model === 'string' ? msg.model : c.model
  // The CLI's own entry for an API error: no request was answered, so it is
  // no usage, no switch, no fork point and no content (the error event and
  // the turn_result tell Core).
  if (model === SYNTHETIC_MODEL) return []
  const id = typeof msg.id === 'string' ? msg.id : m.uuid
  const fresh = !c.seenApiMessageIds.has(id)
  if (fresh) {
    c.seenApiMessageIds.add(id)
    c.thinkingDropped += droppedThinking(msg.input_transformations)
  }
  if (m.parent_tool_use_id !== null) return []

  c.lastMainUuid = m.uuid
  const out = started(c, model)
  if (fresh) {
    const u = (msg.usage ?? {}) as Loose
    out.push({
      type: 'main_request_usage',
      api_message_id: id,
      model,
      slo_exclusion: c.pendingExclusion,
      input: count(u.input_tokens),
      cache_read: count(u.cache_read_input_tokens),
      cache_creation: count(u.cache_creation_input_tokens),
    })
    c.pendingExclusion = 'none'
    if (MODEL_SWITCH_SIGNAL === 'assistantModelField' && !sameModel(model, c.model)) {
      out.push({ type: 'model_switched', from: c.model, to: model })
      c.model = model
    }
  }
  for (const b of (Array.isArray(msg.content) ? msg.content : []) as Loose[]) {
    if (b.type === 'text' && typeof b.text === 'string' && b.text !== '') {
      c.content.push({ type: 'text', text: b.text })
    } else if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
      const { name, summary } = toolSummary(b.name, (b.input ?? {}) as Loose)
      c.content.push({ type: 'tool', tool_use_id: b.id, name, summary, is_error: false })
      out.push({ type: 'tool_started', tool_use_id: b.id, name, summary })
    }
  }
  return out
}

/** C1's tool part name and summary. A SUBAGENT_TOOL call is named by its subagent_type (S13). */
function toolSummary(tool: string, input: Loose): { name: string; summary: string } {
  if (tool === SUBAGENT_TOOL) {
    const t = input.subagent_type
    return { name: typeof t === 'string' && t !== '' ? t : tool, summary: 'thinking' }
  }
  const field = { WebSearch: 'query', WebFetch: 'url', mcp__luma__remember: 'fact', mcp__luma__forget: 'text' }[tool]
  const v = field === undefined ? undefined : input[field]
  return { name: tool, summary: typeof v === 'string' ? cut(v) : '' }
}

function toolResults(content: unknown, c: TranslateCtx): LinkEvent[] {
  if (!Array.isArray(content)) return []
  const out: LinkEvent[] = []
  for (const b of content as Loose[]) {
    if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
    const part = c.content.find((p) => p.type === 'tool' && p.tool_use_id === b.tool_use_id)
    if (part?.type !== 'tool') continue
    const isError = b.is_error === true
    part.is_error = isError
    if (MEMORY_TOOLS.has(part.name)) {
      // S15: the memory card reads the exact Task 18 text; the part keeps it beside the fact as `result`.
      const summary = resultText(b.content)
      part.result = summary
      out.push({ type: 'tool_finished', tool_use_id: b.tool_use_id, is_error: isError, summary })
    } else {
      out.push({ type: 'tool_finished', tool_use_id: b.tool_use_id, is_error: isError })
    }
  }
  return out
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Loose[])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

/** C2: an API failure is the error event, then turn_result (S45); the result's totals become the next baseline. */
function result(r: SDKResultMessage, c: TranslateCtx): LinkEvent[] {
  const out: LinkEvent[] = []
  if ((r.is_error || r.subtype !== 'success') && !c.interrupted) {
    const x: ErrorInput = { resultSubtype: r.subtype }
    if (r.subtype === 'success') {
      x.message = r.result
      if (typeof r.api_error_status === 'number') x.status = r.api_error_status
    } else {
      x.message = r.errors.join('\n')
    }
    if (c.sdkError !== null) x.sdkError = c.sdkError
    out.push({ type: 'error', ...mapError(x) })
  }
  const { delta, totals } = turnUsageDelta(c.baseline, r)
  c.baseline = totals
  const key = Object.keys(r.modelUsage).find((k) => sameModel(k, c.spec.model))
  out.push({
    type: 'turn_result',
    sdk_uuid: c.lastMainUuid ?? '',
    content: c.content.map((p) => ({ ...p })),
    usage: delta,
    totals,
    cost_basis: (key === undefined ? undefined : r.modelUsage[key]?.costBasis) ?? null,
  })
  return out
}

/** The API may answer an alias with its dated snapshot (`claude-haiku-5-5-20261001`): the same model. */
export function sameModel(a: string, b: string): boolean {
  if (a === b) return true
  const [long, short] = a.length > b.length ? [a, b] : [b, a]
  return long.startsWith(`${short}-`) && /^\d{8}$/.test(long.slice(short.length + 1))
}

function droppedThinking(t: unknown): number {
  return Array.isArray(t) ? t.filter((x) => (x as Loose | null)?.type === 'thinking_dropped').length : 0
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

function cut(s: string): string {
  if (s.length <= SUMMARY_MAX) return s
  let out = ''
  let n = 0
  for (const ch of s) {
    if (n++ === SUMMARY_MAX) break
    out += ch
  }
  return out
}
