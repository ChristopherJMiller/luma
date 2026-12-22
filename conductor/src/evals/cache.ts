import { randomBytes } from 'node:crypto'
import type { EvalResult, Tier } from '@luma/protocol'
import { round } from './golden'
import { evalId } from './harness'
import type { Recorded } from './recorder'
import { COUNT_TOKENS_PATH, mainBodies, type SuiteContext } from './replay'
import { hostSpecFor } from './spec'

/** Long enough to cache on every model (Haiku's minimum is the largest): about 6000 tokens. */
const FILLER_LINES = 400

/** A run-unique, cacheable system prompt: the first request writes it, the second reads it. */
export function cacheFiller(nonce: string): string {
  const lines = [`Synthetic cache probe ${nonce}. Reply with the single word ok.`]
  for (let i = 1; i <= FILLER_LINES; i++) lines.push(`Item ${i}: the synthetic household's chore list entry ${i} is to water plant ${i % 17}.`)
  return lines.join('\n')
}

export interface CacheOptions {
  agent?: string
  tier?: Tier
  /** The user text of every cache request and session (live: a short greeting). */
  user?: string
  nonce?: string
}

const DEFAULT_USER = 'Say ok.'

async function guarded(id: string, run: (f: string[], addCost: (c: number) => void) => Promise<void>): Promise<EvalResult> {
  const failures: string[] = []
  let cost = 0
  try {
    await run(failures, (c) => (cost += c))
  } catch (e) {
    failures.push(`could not run: ${e instanceof Error ? e.name : 'error'}`)
  }
  return { id, passed: failures.length === 0, failures, cost_usd: round(cost) }
}

/** cache.identical (spec 12.1.7): two identical requests on the tier's model; the second reads the cache. */
export function cacheIdentical(ctx: SuiteContext, o: CacheOptions = {}): Promise<EvalResult> {
  return guarded('cache.identical', async (f) => {
    const spec = await ctx.specs(o.agent ?? 'luma', o.tier ?? 'fast')
    const body = {
      model: spec.agent.tier_binding.model,
      max_tokens: 1,
      system: [{ type: 'text', text: cacheFiller(o.nonce ?? randomBytes(8).toString('hex')), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: o.user ?? DEFAULT_USER }],
    }
    const first = await ctx.api.raw('/v1/messages', body)
    const second = await ctx.api.raw('/v1/messages', body)
    for (const [n, r] of [first, second].entries()) if (r.status !== 200) f.push(`request ${n + 1} answered ${r.status}`)
    if (f.length > 0) return
    const read = second.record.usage?.cache_read ?? 0
    if (read <= 0) f.push('the second request read no cache (cache_read_input_tokens 0)')
  })
}

/**
 * cache.cross_conversation: a second fresh session's first request reads
 * the cache that covers tools + system, at least 95 % of count_tokens over
 * them (a count with them, less a count without).
 */
export function cacheCrossConversation(ctx: SuiteContext, o: CacheOptions = {}): Promise<EvalResult> {
  return guarded('cache.cross_conversation', async (f, addCost) => {
    const tier = o.tier ?? 'fast'
    const spec = await ctx.specs(o.agent ?? 'luma', tier)
    let second: Recorded | undefined
    for (const n of [1, 2]) {
      const mark = ctx.harness.recorder.mark()
      const h = ctx.harness.host(hostSpecFor(spec, tier, { session: evalId('ses') }))
      try {
        await h.open()
        const out = await h.turn(o.user ?? DEFAULT_USER)
        addCost(out.costUsd)
        if (out.result === null) f.push(`session ${n} had no result`)
      } finally {
        await h.close()
      }
      if (n === 2) second = mainBodies(ctx.harness.recorder.since(mark))[0]
    }
    if (f.length > 0) return
    if (!second) {
      f.push('the second session sent no main request')
      return
    }
    const j = second.json
    const probe = [{ role: 'user', content: 'x' }]
    const withPrefix = await ctx.api.like(second, COUNT_TOKENS_PATH, { model: j.model, system: j.system, tools: j.tools, messages: probe })
    const bare = await ctx.api.like(second, COUNT_TOKENS_PATH, { model: j.model, messages: probe })
    if (withPrefix.status !== 200 || bare.status !== 200) {
      f.push(`count_tokens answered ${withPrefix.status} and ${bare.status}`)
      return
    }
    const prefix = Number(withPrefix.json?.input_tokens) - Number(bare.json?.input_tokens)
    const read = second.usage?.cache_read ?? 0
    if (!(prefix > 0)) f.push('count_tokens found no tools + system')
    else if (read < 0.95 * prefix) f.push(`the second session read ${read} cached tokens, under 95 % of tools + system (${prefix})`)
  })
}

/** ttl.one_hour: a 1h session's first request asks for 1h breakpoints, and its write shows ephemeral_1h_input_tokens. */
export function ttlOneHour(ctx: SuiteContext, o: CacheOptions = {}): Promise<EvalResult> {
  return guarded('ttl.one_hour', async (f, addCost) => {
    const tier = o.tier ?? 'fast'
    const spec = await ctx.specs(o.agent ?? 'luma', tier)
    const mark = ctx.harness.recorder.mark()
    const h = ctx.harness.host({ ...hostSpecFor(spec, tier, { session: evalId('ses') }), cache_ttl: '1h' })
    try {
      await h.open()
      // A run-unique turn, so the first request writes the cache instead of reading an earlier write.
      const out = await h.turn(`${o.user ?? DEFAULT_USER} (${o.nonce ?? randomBytes(4).toString('hex')})`)
      addCost(out.costUsd)
      if (out.result === null) f.push('the session had no result')
    } finally {
      await h.close()
    }
    if (f.length > 0) return
    const first = mainBodies(ctx.harness.recorder.since(mark))[0]
    if (!first) {
      f.push('the session sent no main request')
      return
    }
    const ttls = cacheTtls(first.json)
    if (ttls.length === 0 || ttls.some((t) => t !== '1h')) f.push(`the breakpoints ask for [${ttls.join(', ')}], not 1h`)
    if ((first.usage?.ephemeral_1h ?? 0) <= 0) f.push('the first request wrote no 1h cache (ephemeral_1h_input_tokens 0)')
  })
}

/** The ttl of every cache_control in a body; an unset ttl is the API's default, 5m. */
export function cacheTtls(json: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'cache_control' && x && typeof x === 'object') out.push(String((x as { ttl?: string }).ttl ?? '5m'))
        else walk(x)
      }
    }
  }
  walk(json)
  return out
}
