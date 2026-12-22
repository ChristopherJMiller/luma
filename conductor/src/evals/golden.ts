import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EvalResult, EvalSpec, Tier } from '@luma/protocol'
import { parse } from 'yaml'
import type { EvalHarness, TurnOutcome } from './harness'
import { evalId } from './harness'
import type { SearchResult } from './recorder'
import { hostSpecFor } from './spec'

/** C9. */
export interface GoldenExpect {
  text_matches: string
  /** Distinct emitted tool names; [] means no tool ran. */
  tools_called: string[]
  max_cost_usd: number
  /** Matched against the profile after the turn; null means unchecked. */
  remembered_matches: string | null
}

export interface GoldenTask {
  id: string
  agent: string
  tier: Tier
  stub_web_search: SearchResult[]
  turns: { user: string; expect: GoldenExpect }[]
}

const TIERS: readonly Tier[] = ['fast', 'smart', 'deep']

class GoldenError extends Error {
  constructor(file: string, what: string) {
    super(`${file}: ${what}`)
    this.name = 'GoldenError'
  }
}

/**
 * Golden tasks: every top-level `*.yaml` of each dir, in name order. The
 * chart mounts them as one flat ConfigMap at `/etc/luma/evals` (its `..data`
 * entries are skipped). Unknown keys, a wrong kind, an id that is not the
 * file name and a duplicate id are errors, as in the agents loader (Task 6).
 */
export function loadGolden(dirs: readonly string[]): GoldenTask[] {
  const out: GoldenTask[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names.filter((n) => n.endsWith('.yaml') && !n.startsWith('.')).sort()) {
      const file = join(dir, name)
      const t = parseGolden(file, readFileSync(file, 'utf8'))
      if (t.id !== name.slice(0, -'.yaml'.length)) throw new GoldenError(file, `id ${t.id} does not match the file name`)
      if (seen.has(t.id)) throw new GoldenError(file, `duplicate id ${t.id}`)
      seen.add(t.id)
      out.push(t)
    }
  }
  return out
}

export function parseGolden(file: string, src: string): GoldenTask {
  const raw: unknown = parse(src)
  const o = record(file, raw, 'task', ['id', 'agent', 'tier', 'stub_web_search', 'turns'])
  const id = str(file, o.id, 'id')
  const agent = str(file, o.agent, 'agent')
  const tier = str(file, o.tier, 'tier') as Tier
  if (!TIERS.includes(tier)) throw new GoldenError(file, `tier ${tier} is not one of ${TIERS.join(', ')}`)
  const stub = o.stub_web_search === undefined ? [] : list(file, o.stub_web_search, 'stub_web_search')
  const turns = list(file, o.turns, 'turns')
  if (turns.length === 0) throw new GoldenError(file, 'turns is empty')
  return {
    id,
    agent,
    tier,
    stub_web_search: stub.map((s, i) => {
      const r = record(file, s, `stub_web_search[${i}]`, ['title', 'url', 'snippet'])
      return { title: str(file, r.title, 'title'), url: str(file, r.url, 'url'), snippet: str(file, r.snippet, 'snippet') }
    }),
    turns: turns.map((t, i) => {
      const r = record(file, t, `turns[${i}]`, ['user', 'expect'])
      const e = record(file, r.expect, `turns[${i}].expect`, ['text_matches', 'tools_called', 'max_cost_usd', 'remembered_matches'])
      const where = `turns[${i}].expect`
      const remembered = e.remembered_matches === null || e.remembered_matches === undefined ? null : str(file, e.remembered_matches, `${where}.remembered_matches`)
      const expect: GoldenExpect = {
        text_matches: str(file, e.text_matches, `${where}.text_matches`),
        tools_called: list(file, e.tools_called, `${where}.tools_called`).map((x) => str(file, x, `${where}.tools_called`)),
        max_cost_usd: num(file, e.max_cost_usd, `${where}.max_cost_usd`),
        remembered_matches: remembered,
      }
      compileMatch(expect.text_matches)
      if (remembered !== null) compileMatch(remembered)
      return { user: str(file, r.user, `turns[${i}].user`), expect }
    }),
  }
}

function record(file: string, v: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new GoldenError(file, `${what} must be a mapping`)
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new GoldenError(file, `${what} has unknown key ${k}`)
  return v as Record<string, unknown>
}
function str(file: string, v: unknown, what: string): string {
  if (typeof v !== 'string') throw new GoldenError(file, `${what} must be a string`)
  return v
}
function num(file: string, v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new GoldenError(file, `${what} must be a positive number`)
  return v
}
function list(file: string, v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw new GoldenError(file, `${what} must be a list`)
  return v
}

/**
 * A C9 pattern, written in RE2 syntax (Go reads the same files). A leading
 * flag group such as `(?i)` or `(?is)` becomes JavaScript flags; RE2's `U`,
 * or flags anywhere else, are an error.
 */
export function compileMatch(p: string): RegExp {
  const m = /^\(\?([a-zA-Z]+)\)/.exec(p)
  if (!m) return new RegExp(p)
  const flags = m[1] as string
  if (!/^[ims]+$/.test(flags)) throw new SyntaxError(`unsupported pattern flags (?${flags})`)
  return new RegExp(p.slice(m[0].length), flags)
}

/**
 * One turn against its expectation. Failures name the check and numbers,
 * never the reply's text.
 */
export function checkTurn(n: number, e: GoldenExpect, o: TurnOutcome, profile: string): string[] {
  const f: string[] = []
  const at = `turn ${n}`
  if (o.result === null) return [`${at}: no turn_result`]
  for (const err of o.errors) f.push(`${at}: error ${err.code}${err.detail ? ` (${err.detail})` : ''}`)
  if (!compileMatch(e.text_matches).test(o.text)) f.push(`${at}: text does not match ${e.text_matches}`)
  const got = [...o.tools].sort()
  const want = [...new Set(e.tools_called)].sort()
  if (got.join('\n') !== want.join('\n')) f.push(`${at}: tools called [${got.join(', ')}], expected [${want.join(', ')}]`)
  if (o.costUsd > e.max_cost_usd) f.push(`${at}: cost $${o.costUsd.toFixed(6)} is over $${e.max_cost_usd}`)
  if (e.remembered_matches !== null && !compileMatch(e.remembered_matches).test(profile)) {
    f.push(`${at}: the profile does not match ${e.remembered_matches}`)
  }
  return f
}

/** The spec of each agent and tier, fetched once per run. */
export type SpecSource = (agent: string, tier: Tier) => Promise<EvalSpec>

/**
 * Runs one golden task: a fresh session with an empty profile and the task's
 * stubbed search results, its turns in order, each checked. A failure to
 * start, or a turn with no result, fails the task; later turns are skipped.
 */
export async function runGolden(task: GoldenTask, h: EvalHarness, specs: SpecSource): Promise<EvalResult> {
  const failures: string[] = []
  let cost = 0
  h.rpc.reset()
  h.recorder.webSearch = task.stub_web_search
  try {
    const spec = await specs(task.agent, task.tier)
    const host = h.host(hostSpecFor(spec, task.tier, { session: evalId('ses') }))
    try {
      await host.open()
      for (const [i, turn] of task.turns.entries()) {
        const o = await host.turn(turn.user)
        cost += o.costUsd
        const f = checkTurn(i + 1, turn.expect, o, h.rpc.profile())
        failures.push(...f)
        if (o.result === null) break
      }
    } finally {
      await host.close()
    }
  } catch (e) {
    failures.push(`could not run: ${e instanceof Error ? e.name : 'error'}`)
  } finally {
    h.recorder.webSearch = []
  }
  return { id: task.id, passed: failures.length === 0, failures, cost_usd: round(cost) }
}

export const round = (usd: number) => Math.round(usd * 1e6) / 1e6
