import type { SessionKey, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pgConfigFromEnv } from '../src/pgconfig'
import { PgSessionStore } from '../src/sessionstore/pg'
import { totalsFromEntries } from '../src/sessionstore/totals'
import { startPg, type TestPg } from './pgtest'

let db: TestPg
let pool: pg.Pool

beforeAll(async () => {
  db = await startPg()
  pool = new pg.Pool(pgConfigFromEnv(db.env))
}, 120_000)

afterAll(async () => {
  await pool?.end()
  await db?.stop()
})

let n = 0
/** A fresh tree per test: no test sees another's rows. */
const tree = () => `ses_tree${++n}`
const user = (uuid: string, text: string): SessionStoreEntry => ({ type: 'user', uuid, message: { role: 'user', content: text } })
const plain = (type: string, value: string): SessionStoreEntry => ({ type, value }) // no uuid: titles, tags, mode markers

describe('PgSessionStore: store semantics', () => {
  it('append then load preserves order', async () => {
    const s = new PgSessionStore(pool)
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    const batches = [
      Array.from({ length: 150 }, (_, i) => user(`u${i}`, `m${i}`)),
      [plain('title', 'A title'), plain('tag', 'x')],
      Array.from({ length: 100 }, (_, i) => user(`v${i}`, `n${i}`)),
    ]
    for (const b of batches) await s.append(key, b)
    expect(await s.load(key)).toEqual(batches.flat())
  })

  it('re-append of the same uuid is a no-op', async () => {
    const s = new PgSessionStore(pool)
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    await s.append(key, [user('a', '1'), user('b', '2')])
    await s.append(key, [user('b', '2'), user('c', '3'), user('c', '3')])
    // Entries without a uuid are appended without dedup (the SDK's contract).
    await s.append(key, [plain('tag', 'x')])
    await s.append(key, [plain('tag', 'x')])
    expect(await s.load(key)).toEqual([user('a', '1'), user('b', '2'), user('c', '3'), plain('tag', 'x'), plain('tag', 'x')])
  })

  it('subpaths are isolated', async () => {
    const s = new PgSessionStore(pool)
    const projectKey = tree()
    const main = { projectKey, sessionId: 'sdk-1' }
    const sub = { projectKey, sessionId: 'sdk-1', subpath: 'subagents/agent-a1' }
    const sub2 = { projectKey, sessionId: 'sdk-1', subpath: 'subagents/agent-a2' }
    // The same uuid under two subpaths is two entries.
    await s.append(main, [user('a', 'main')])
    await s.append(sub, [user('a', 'sub')])
    await s.append(sub2, [user('b', 'sub2')])
    expect(await s.load(main)).toEqual([user('a', 'main')])
    expect(await s.load(sub)).toEqual([user('a', 'sub')])
    expect(await s.listSubkeys({ projectKey, sessionId: 'sdk-1' })).toEqual(['subagents/agent-a1', 'subagents/agent-a2'])
    expect(await s.listSubkeys({ projectKey, sessionId: 'sdk-2' })).toEqual([])
  })

  it('load of an unknown key is null', async () => {
    const s = new PgSessionStore(pool)
    const projectKey = tree()
    expect(await s.load({ projectKey, sessionId: 'never' })).toBeNull()
    await s.append({ projectKey, sessionId: 'sdk-1' }, [user('a', '1')])
    expect(await s.load({ projectKey, sessionId: 'sdk-1', subpath: 'subagents/none' })).toBeNull()
    expect(await s.load({ projectKey: tree(), sessionId: 'sdk-1' })).toBeNull()
  })

  it('an empty append writes nothing', async () => {
    const s = new PgSessionStore(pool)
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    await s.append(key, [])
    expect(await s.load(key)).toBeNull()
  })
})

describe('PgSessionStore: deletion', () => {
  it("delete removes one session's subpaths, not its siblings'", async () => {
    const s = new PgSessionStore(pool)
    const projectKey = tree()
    const a = { projectKey, sessionId: 'sdk-a' }
    const aSub = { ...a, subpath: 'subagents/agent-1' }
    const b = { projectKey, sessionId: 'sdk-b' }
    const bSub = { ...b, subpath: 'subagents/agent-1' }
    for (const k of [a, aSub, b, bSub] as SessionKey[]) await s.append(k, [user('x', `${k.sessionId}${k.subpath ?? ''}`)])
    await s.delete(a)
    expect(await s.load(a)).toBeNull()
    expect(await s.load(aSub)).toBeNull()
    expect(await s.load(b)).toEqual([user('x', 'sdk-b')])
    expect(await s.load(bSub)).toEqual([user('x', 'sdk-bsubagents/agent-1')])
    // With a subpath, only that subpath goes.
    await s.delete(bSub)
    expect(await s.load(bSub)).toBeNull()
    expect(await s.load(b)).toEqual([user('x', 'sdk-b')])
  })

  it('deleteProject removes the tree', async () => {
    const s = new PgSessionStore(pool)
    const p = tree()
    const q = tree()
    const keys: SessionKey[] = [
      { projectKey: p, sessionId: 'sdk-1' },
      { projectKey: p, sessionId: 'sdk-2', subpath: 'subagents/agent-1' },
      { projectKey: q, sessionId: 'sdk-1' },
    ]
    for (const k of keys) await s.append(k, [user('x', 'y')])
    await s.deleteProject(p)
    expect(await s.load(keys[0]!)).toBeNull()
    expect(await s.load(keys[1]!)).toBeNull()
    expect(await s.load(keys[2]!)).toEqual([user('x', 'y')])
    const left = await db.admin.query('select count(*)::int as n from sdk_transcript_entries where project_key = $1', [p])
    expect(left.rows[0].n).toBe(0)
  })
})

describe('PgSessionStore: concurrency and fidelity', () => {
  it('concurrent appends to two sessions do not interleave', async () => {
    const s = new PgSessionStore(pool)
    const projectKey = tree()
    const a = { projectKey, sessionId: 'sdk-a' }
    const b = { projectKey, sessionId: 'sdk-b' }
    // Not awaited one by one: the store keeps each key's append-call order
    // (the SDK's contract), whichever pooled connection runs a batch.
    const calls: Promise<void>[] = []
    for (let i = 0; i < 20; i++) {
      calls.push(s.append(a, [user(`a${i}`, `a${i}`), plain('tag', `a${i}`)]))
      calls.push(s.append(b, [user(`b${i}`, `b${i}`)]))
    }
    await Promise.all(calls)
    expect(await s.load(a)).toEqual(Array.from({ length: 20 }, (_, i) => [user(`a${i}`, `a${i}`), plain('tag', `a${i}`)]).flat())
    expect(await s.load(b)).toEqual(Array.from({ length: 20 }, (_, i) => user(`b${i}`, `b${i}`)))
  })

  it('a failed append does not stop the next one for its key', async () => {
    const s = new PgSessionStore(pool)
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    const cyclic: Record<string, unknown> = { type: 'user', uuid: 'bad' }
    cyclic.self = cyclic
    const bad = s.append(key, [cyclic as SessionStoreEntry])
    const good = s.append(key, [user('ok', 'ok')])
    await expect(bad).rejects.toThrow()
    await good
    expect(await s.load(key)).toEqual([user('ok', 'ok')])
  })

  it('round-trip is deep-equal with identical key order and unicode', async () => {
    const s = new PgSessionStore(pool)
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    const entry = {
      type: 'assistant',
      uuid: 'u-1',
      zeta: 1,
      alpha: { m: [3, 1, 2], b: null, a: true },
      text: 'héllo — 日本語 🎉 "quoted" \\ back\nslash\ttab \u0000 nul \ud800 lone',
      big: 1.5e300,
      neg: -0.000001,
    }
    await s.append(key, [entry])
    const [got] = (await s.load(key))!
    expect(got).toEqual(entry)
    expect(JSON.stringify(got)).toBe(JSON.stringify(entry))
    expect(Object.keys(got!)).toEqual(['type', 'uuid', 'zeta', 'alpha', 'text', 'big', 'neg'])
  })
})

describe('PgSessionStore: wiring', () => {
  it('onAppend observes entries', async () => {
    const seen: [SessionKey, SessionStoreEntry[]][] = []
    const s = new PgSessionStore(pool, { onAppend: (k, e) => seen.push([k, e]) })
    const key = { projectKey: tree(), sessionId: 'sdk-1' }
    const entries = [user('a', '1'), plain('tag', 'x')]
    await s.append(key, entries)
    expect(seen).toEqual([[key, entries]])
    // After the write: the entries are loadable when onAppend runs.
    expect(await s.load(key)).toEqual(entries)
  })

  it('connects over TLS with PGSSLMODE=require', async () => {
    const r = await pool.query<{ ssl: boolean }>('select ssl from pg_stat_ssl where pid = pg_backend_pid()')
    expect(r.rows[0]!.ssl).toBe(true)
    // The test server rejects plain TCP, so this is not a fallback.
    const plainPool = new pg.Pool(pgConfigFromEnv({ ...db.env, PGSSLMODE: 'disable' }))
    await expect(plainPool.query('select 1')).rejects.toThrow(/no encryption|pg_hba/)
    await plainPool.end()
  })

  it('the conductor role cannot read the rest of the schema', async () => {
    await expect(pool.query('select count(*) from sessions')).rejects.toThrow(/permission denied/)
  })
})

describe('totalsFromEntries', () => {
  // Shaped as Spike S6 recorded a clean close's cost-state entry.
  const costState = (total: number, haikuCost: number, input: number, output: number) => ({
    type: 'cost-state',
    sessionId: 'sdk-1',
    totalCostUSD: total,
    totalAPIDuration: 1234,
    modelUsage: {
      'claude-haiku-5-5': {
        inputTokens: input,
        outputTokens: output,
        thinkingTokens: 7,
        cacheReadInputTokens: 2000,
        cacheCreationInputTokens: 300,
        webSearchRequests: 2,
        costUSD: haikuCost,
      },
      'claude-sonnet-5-5': {
        inputTokens: 10,
        outputTokens: 20,
        thinkingTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 40,
        webSearchRequests: 0,
        costUSD: 0.01,
      },
    },
    hasUnknownModelCost: false,
  })

  it('totalsFromEntries picks the latest totals entry', () => {
    const entries: SessionStoreEntry[] = [user('a', '1'), costState(0.5, 0.49, 1000, 100), user('b', '2'), costState(0.75, 0.74, 3000, 300), user('c', '3')]
    expect(totalsFromEntries(entries)).toEqual({
      models: {
        'claude-haiku-5-5': { input: 3000, output: 300, cache_read: 2000, cache_creation: 300, web_search_requests: 2, cost_usd: 0.74 },
        'claude-sonnet-5-5': { input: 10, output: 20, cache_read: 0, cache_creation: 40, web_search_requests: 0, cost_usd: 0.01 },
      },
      cost_usd: 0.75,
    })
  })

  it('totalsFromEntries is null without a cost-state entry', () => {
    expect(totalsFromEntries([])).toBeNull()
    expect(totalsFromEntries([user('a', '1'), { type: 'summary', summary: 'x' }])).toBeNull()
  })

  it('a field the CLI left out counts as zero', () => {
    // Drift shows in Spike S; a baseline of zero over-counts, never under.
    expect(totalsFromEntries([{ type: 'cost-state', totalCostUSD: 0.2, modelUsage: { m: { inputTokens: 5 } } }])).toEqual({
      models: { m: { input: 5, output: 0, cache_read: 0, cache_creation: 0, web_search_requests: 0, cost_usd: 0 } },
      cost_usd: 0.2,
    })
    expect(totalsFromEntries([{ type: 'cost-state' }])).toEqual({ models: {}, cost_usd: 0 })
  })
})
