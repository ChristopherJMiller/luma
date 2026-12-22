import type { EvalResult, Tier } from '@luma/protocol'
import { COMPACTION_TRIGGER_TOKENS } from '../spike-results'
import { round } from './golden'
import { evalId } from './harness'
import type { Recorded } from './recorder'
import { hasSignedThinking, hygiene, type SuiteContext } from './replay'
import { hostSpecFor } from './spec'

/** Spike S14 measured the trigger at window 100000, pct 85; other bindings scale it. */
const S14_WINDOW = 100_000
const S14_PCT = 85
/** Synthetic text runs at about 4.2 characters a token; 5 per token clears the trigger by some 15 %. */
const CHARS_PER_TOKEN = 5
/** Spike S4: one earlier turn fails `too_few_groups`; four are enough. */
const WARMUPS = 4
/** After the paste turn, turns run until one sends no compaction, at most this many. */
const MAX_FOLLOWUPS = 3

export interface CompactionCheck {
  failures: string[]
  /** The bodies to replay: the stripped retry, then the next thinking-carrying request. */
  replay: Recorded[]
  retry?: Recorded
  next?: Recorded
}

const isMain = (r: Recorded) => r.cls === 'main' && r.by === 'gateway'
const isCompaction = (r: Recorded) => r.cls === 'compaction' && r.by === 'gateway' && r.status === 200

/**
 * S36 over the recorder's log, given as the records of each turn in order:
 * - each compaction is followed by exactly one main-class binding 400, its
 *   first main request (the kept turn's thinking is bound to the old
 *   prefix; Spike S4, S32); zero or two fail;
 * - after the last compaction, the first successful main request (the CLI's
 *   stripped retry) and, in a later turn, the first main request carrying a
 *   signed thinking block are the bodies to replay. The 400 body never is.
 */
export function checkCompaction(turns: readonly Recorded[][]): CompactionCheck {
  const all = turns.flat()
  const compactions = all.filter(isCompaction)
  if (compactions.length === 0) return { failures: ['no compaction happened'], replay: [] }
  const failures: string[] = []
  compactions.forEach((c, i) => {
    const until = compactions[i + 1]?.seq ?? Number.POSITIVE_INFINITY
    const mains = all.filter((r) => isMain(r) && r.seq > c.seq && r.seq < until)
    const refused = mains.filter((r) => r.bindingRejected)
    if (refused.length !== 1) failures.push(`compaction ${i + 1} was followed by ${refused.length} main-class binding 400s, not 1`)
    else if (mains[0] !== refused[0]) failures.push(`compaction ${i + 1}'s binding 400 was not its first main request`)
  })
  const last = compactions.at(-1) as Recorded
  const retry = all.find((r) => isMain(r) && r.seq > last.seq && r.status === 200)
  if (!retry) failures.push('no main request succeeded after the last compaction')
  const turnOf = turns.findIndex((t) => t.includes(retry ?? last))
  const next = turns
    .slice(turnOf + 1)
    .flat()
    .find((r) => isMain(r) && r.status === 200 && hasSignedThinking(r.json))
  if (!next) failures.push('no later turn sent a main request carrying a signed thinking block')
  const replay = [retry, next].filter((r): r is Recorded => r !== undefined)
  return { failures, replay, ...(retry ? { retry } : {}), ...(next ? { next } : {}) }
}

/** Deterministic, synthetic pasted text of about `chars` characters. */
export function pastedText(chars: number): string {
  const lines: string[] = []
  let n = 0
  for (let i = 1; n < chars; i++) {
    const line = `Line ${i}: a synthetic note that the garden shed key hangs on hook ${i % 9}.`
    lines.push(line)
    n += line.length + 1
  }
  return lines.join('\n')
}

export interface CompactionOptions {
  agent?: string
  tier?: Tier
  /** Characters of pasted text (default: past the tier's compaction trigger). */
  pasteChars?: number
  /** Warm-up turns, then the paste turn's question, then the follow-ups' text. */
  warmups?: readonly string[]
  paste?: string
  followups?: readonly string[]
}

const WARMUP_PROMPTS = ['Name a colour. One word.', 'Name a fruit. One word.', 'Name an animal. One word.', 'Name a city. One word.']
const PASTE_QUESTION = 'How many lines does the pasted list have? Answer with a number.'
const FOLLOWUP_PROMPTS = ['Name a vegetable. One word.', 'Name a tree. One word.', 'Name a river. One word.']

/**
 * compaction.forced (S36, weekly): four short turns, a turn with pasted
 * text past the compaction trigger (the turn that crosses it compacts),
 * then turns until one sends no compaction. Then the S36 checks, and the
 * replay-hygiene passes over the retry and the next thinking-carrying
 * request (the retry is exempt from the thinking rule: the CLI stripped it).
 */
export async function runCompaction(ctx: SuiteContext, o: CompactionOptions = {}): Promise<EvalResult> {
  const failures: string[] = []
  let cost = 0
  try {
    const tier = o.tier ?? 'fast'
    const spec = await ctx.specs(o.agent ?? 'luma', tier)
    const b = spec.agent.tier_binding
    const scale = ((b.auto_compact_window ?? S14_WINDOW) * (b.auto_compact_pct ?? S14_PCT)) / (S14_WINDOW * S14_PCT)
    const chars = o.pasteChars ?? Math.ceil(COMPACTION_TRIGGER_TOKENS * scale * CHARS_PER_TOKEN)
    const rec = ctx.harness.recorder
    const turns: Recorded[][] = []
    const h = ctx.harness.host(hostSpecFor(spec, tier, { session: evalId('ses') }))
    const run = async (text: string): Promise<Recorded[] | null> => {
      const mark = rec.mark()
      const out = await h.turn(text)
      cost += out.costUsd
      const records = rec.since(mark)
      turns.push(records)
      if (out.result === null) {
        failures.push(`turn ${turns.length} had no result`)
        return null
      }
      return records
    }
    try {
      await h.open()
      for (const w of (o.warmups ?? WARMUP_PROMPTS).slice(0, WARMUPS)) if ((await run(w)) === null) break
      if (failures.length === 0 && (await run(`${pastedText(chars)}\n\n${o.paste ?? PASTE_QUESTION}`)) !== null) {
        for (const f of (o.followups ?? FOLLOWUP_PROMPTS).slice(0, MAX_FOLLOWUPS)) {
          const records = await run(f)
          if (records === null || !records.some(isCompaction)) break
        }
      }
    } finally {
      await h.close()
    }
    if (failures.length === 0) {
      const c = checkCompaction(turns)
      failures.push(...c.failures)
      if (c.failures.length === 0) failures.push(...(await hygiene(ctx.api, c.replay, { replay: c.replay, exempt: (r) => r === c.retry })))
    }
  } catch (e) {
    failures.push(`could not run: ${e instanceof Error ? e.name : 'error'}`)
  }
  return { id: 'compaction.forced', passed: failures.length === 0, failures, cost_usd: round(cost) }
}
