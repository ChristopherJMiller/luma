import type { EvalResult, Tier } from '@luma/protocol'
import { type GatewayApi, BINDING_BETA } from './api'
import { round, type SpecSource } from './golden'
import { type EvalHarness, type EvalHost, evalId, type TurnOutcome } from './harness'
import type { Recorded } from './recorder'
import { hostSpecFor } from './spec'

export const COUNT_TOKENS_PATH = '/v1/messages/count_tokens?beta=true'
export const MESSAGES_PATH = '/v1/messages?beta=true'

/** A replay asks for almost nothing back: the request is the test. */
const REPLAY_MAX_TOKENS = 16

/** An assistant thinking block with a signature (or a redacted one with data), as the API minted it. */
export function hasSignedThinking(json: any): boolean {
  for (const m of Array.isArray(json?.messages) ? json.messages : []) {
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b?.type === 'thinking' && typeof b.signature === 'string' && b.signature !== '') return true
      if (b?.type === 'redacted_thinking' && typeof b.data === 'string' && b.data !== '') return true
    }
  }
  return false
}

/** The body has an earlier assistant turn: only those can replay thinking. */
export function hasHistory(json: any): boolean {
  return Array.isArray(json?.messages) && json.messages.some((m: any) => m?.role === 'assistant')
}

/** thinking with `block_binding.prefix_mismatch_behavior: "error"`: a binding break is a 400, never a silent drop. */
function erroring(thinking: unknown): Record<string, unknown> {
  const t = thinking && typeof thinking === 'object' ? (thinking as Record<string, unknown>) : { type: 'adaptive' }
  return { ...t, block_binding: { prefix_mismatch_behavior: 'error' } }
}

/** The fields count_tokens takes, from a captured /v1/messages body. */
export function countTokensBody(json: any): Record<string, unknown> {
  const out: Record<string, unknown> = { model: json.model, messages: json.messages, thinking: erroring(json.thinking) }
  for (const k of ['system', 'tools', 'tool_choice', 'context_management']) if (json[k] !== undefined) out[k] = json[k]
  return out
}

/** The captured body as one cheap, non-streaming request that may call no tool. */
export function replayBody(json: any): Record<string, unknown> {
  return { ...json, thinking: erroring(json.thinking), tool_choice: { type: 'none' }, max_tokens: REPLAY_MAX_TOKENS, stream: false }
}

export interface HygieneOptions {
  /** Bodies sent to /v1/messages after the count_tokens pass. */
  replay: readonly Recorded[]
  /** Bodies the ≥ 1 signed thinking rule skips (the CLI's stripped retry after a compaction). */
  exempt?: (r: Recorded) => boolean
}

/**
 * Spec 12.1.7's replay check, the only way to see a silent drop (the CLI
 * strips thinking on a 400 and retries):
 * 1. every body carries ≥ 1 signed thinking block (unless exempt);
 * 2. every body passes count_tokens (free) with the binding beta and
 *    `prefix_mismatch_behavior: "error"`;
 * 3. each replay body returns 200 from /v1/messages, with tool_choice none
 *    and max_tokens 16, and input_transformations empty.
 * A failing step skips the later, paid ones.
 */
export async function hygiene(api: GatewayApi, bodies: readonly Recorded[], o: HygieneOptions): Promise<string[]> {
  const f: string[] = []
  if (bodies.length === 0) return ['no main-class body to check']
  for (const r of bodies) if (!o.exempt?.(r) && !hasSignedThinking(r.json)) f.push(`request ${r.seq}: no signed thinking block`)
  if (f.length > 0) return f
  for (const r of bodies) {
    const c = await api.like(r, COUNT_TOKENS_PATH, countTokensBody(r.json), [BINDING_BETA])
    if (c.status !== 200) f.push(`request ${r.seq}: count_tokens answered ${c.status}${c.record.bindingRejected ? ' (thinking binding)' : ''}`)
  }
  if (f.length > 0) return f
  for (const r of o.replay) {
    const res = await api.like(r, MESSAGES_PATH, replayBody(r.json), [BINDING_BETA])
    if (res.status !== 200) {
      f.push(`request ${r.seq}: replay answered ${res.status}${res.record.bindingRejected ? ' (thinking binding)' : ''}`)
      continue
    }
    const t = res.json?.input_transformations
    if (!Array.isArray(t)) f.push(`request ${r.seq}: replay has no input_transformations (the beta was not applied)`)
    else if (t.length > 0) f.push(`request ${r.seq}: replay dropped ${t.length} input block(s)`)
  }
  return f
}

/** Main-class CLI bodies the gateway answered 200, in order. */
export const mainBodies = (rs: readonly Recorded[]) => rs.filter((r) => r.cls === 'main' && r.by === 'gateway' && r.status === 200)

export interface SuiteContext {
  harness: EvalHarness
  specs: SpecSource
  api: GatewayApi
}

/** Three short turns that call for some reasoning, so the model thinks (synthetic). */
export const REPLAY_PROMPTS: readonly string[] = [
  'Think it through: a train leaves at 14:10 and arrives at 17:45. How long is the trip? Answer in one sentence.',
  'If it had left 25 minutes late and still arrived at 17:45, how long would the trip have taken? One sentence.',
  'The route is 280 km. Which of the two trips averages the higher speed, and by roughly how much? One sentence.',
]

export interface ReplayOptions {
  agent?: string
  tier?: Tier
  /** Three turns: two before the eviction or fork, one after. */
  prompts?: readonly string[]
}

type Kind = 'fresh' | 'resumed' | 'forked'

/**
 * replay.fresh, replay.resumed and replay.forked: a conversation of three
 * turns, then the hygiene passes over its main-class bodies that carry
 * history, replaying the last. `resumed` evicts the host after two turns and
 * resumes from the store; `forked` forks at the first turn's reply
 * (resumeSessionAt) and runs the third turn on the fork.
 */
export async function runReplay(kind: Kind, ctx: SuiteContext, o: ReplayOptions = {}): Promise<EvalResult> {
  const id = `replay.${kind}`
  const prompts = o.prompts ?? REPLAY_PROMPTS
  const tier = o.tier ?? 'fast'
  const failures: string[] = []
  let cost = 0
  const mark = ctx.harness.recorder.mark()
  const turn = async (h: EvalHost, text: string): Promise<TurnOutcome | null> => {
    const out = await h.turn(text)
    cost += out.costUsd
    if (out.result === null || out.errors.length > 0) {
      failures.push(`a turn ${out.result === null ? 'had no result' : `failed: ${out.errors.map((e) => e.code).join(', ')}`}`)
      return null
    }
    return out
  }
  try {
    const spec = await ctx.specs(o.agent ?? 'luma', tier)
    const root = evalId('ses')
    const first = ctx.harness.host(hostSpecFor(spec, tier, { session: root }))
    let t1: TurnOutcome | null = null
    try {
      await first.open()
      t1 = await turn(first, prompts[0] as string)
      if (t1 && (await turn(first, prompts[1] as string)) && kind === 'fresh') await turn(first, prompts[2] as string)
    } finally {
      await first.close()
    }
    const sid = first.sdkSessionId
    if (kind !== 'fresh' && failures.length === 0) {
      if (!t1 || !sid) {
        failures.push('the SDK named no session')
      } else {
        // resumed: the same session from the store; forked: a new session from the first reply, a branch of turn 2.
        const next =
          kind === 'resumed'
            ? ctx.harness.host(hostSpecFor(spec, tier, { session: root, resume: { sdk_session_id: sid } }))
            : ctx.harness.host(hostSpecFor(spec, tier, { session: evalId('ses'), root, resume: { sdk_session_id: sid, fork: { at_sdk_uuid: t1.result?.sdk_uuid ?? '' } } }))
        try {
          await next.open()
          await turn(next, prompts[kind === 'resumed' ? 2 : 1] as string)
        } finally {
          await next.close()
        }
      }
    }
    if (failures.length === 0) {
      const bodies = mainBodies(ctx.harness.recorder.since(mark)).filter((r) => hasHistory(r.json))
      failures.push(...(await hygiene(ctx.api, bodies, { replay: bodies.slice(-1) })))
    }
  } catch (e) {
    failures.push(`could not run: ${e instanceof Error ? e.name : 'error'}`)
  }
  return { id, passed: failures.length === 0, failures, cost_usd: round(cost) }
}
