import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LinkEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { CapacityError } from '../../src/pool'
import type { PgSessionStore } from '../../src/sessionstore/pg'
import { blocks, cliPids, intSuite, mainRequests, newId, removeDir, sessionIdOf, specFor, type Step, until, withoutMetadata } from './support'

const REMEMBER = { name: 'mcp__luma__remember', input: { fact: 'Likes kites.' } }

const suite = intSuite()
const setup = suite.setup
const rowsOf = suite.rowsOf
const types = (evs: LinkEvent[]) => evs.map((e) => e.type)
const resumeDirs = (tmp: string) => (existsSync(tmp) ? readdirSync(tmp).filter((d) => d.startsWith('claude-resume-')) : [])

describe('ConversationHost', { timeout: 120_000 }, () => {
  it('turn streams and completes', async () => {
    const { fake, rig } = await setup({ t: [{ text: 'Hello there.' }] })
    const spec = specFor({ root: newId(), session: newId() })
    const h = rig.host(spec)
    await h.open()
    const { events, result } = await rig.turn(h, 'Hi [[fake:t]]')
    expect(types(events)[0]).toBe('message_started')
    expect(types(events)).toContain('text_delta')
    expect(events.filter((e) => e.type === 'main_request_usage')).toMatchObject([{ slo_exclusion: 'first' }])
    expect(result.content).toEqual([{ type: 'text', text: 'Hello there.' }])
    expect(result.sdk_uuid).not.toBe('')
    expect(h.state).toBe('ready')
    // The context fallback (S13): the fresh session's first user message opens with the fenced profile.
    const first = mainRequests(fake.requests())[0]!
    expect(first.json.messages[0].content[0]).toMatchObject({ type: 'text', text: spec.profile_context })
    expect(fake.requests().every((r) => r.bindingOk)).toBe(true)
  })

  it('interrupt ends the turn', async () => {
    const { rig } = await setup({ i: [{ tool_uses: [REMEMBER] }, { text: 'Never sent.' }], j: [{ text: 'Next.' }] })
    const h = rig.host(specFor({ root: newId(), session: newId() }))
    await h.open()
    rig.rpc.hold()
    const turnId = rig.send(h, 'Remember kites [[fake:i]]')
    await until(() => rig.rpc.calls.length === 1, 60_000, 'the remember call')
    await h.interrupt()
    const result = await rig.resultOf(turnId)
    rig.rpc.release()
    expect(types(rig.eventsOf(turnId))).not.toContain('error')
    expect(result.type).toBe('turn_result')
    await until(() => h.state === 'ready', 10_000, 'ready')
    const next = await rig.turn(h, 'And now [[fake:j]]')
    expect(next.result.content).toEqual([{ type: 'text', text: 'Next.' }])
  })

  // Found by e2e (Task 28b): a close under a running turn interrupts it, and
  // an interrupted turn's result carries no error, so Core stored the cut
  // turn as complete. The close names why, before the result.
  for (const [reason, code] of [
    ['shutdown', 'conductor_restarted'],
    ['maintenance', 'maintenance'],
  ] as const) {
    it(`a ${reason} close under a running turn sends error ${code}, then its turn_result`, async () => {
      const { rig } = await setup({ c: [{ tool_uses: [REMEMBER] }, { text: 'Never sent.' }] })
      const h = rig.host(specFor({ root: newId(), session: newId() }))
      await h.open()
      rig.rpc.hold()
      const turnId = rig.send(h, 'Remember kites [[fake:c]]')
      await until(() => rig.rpc.calls.length === 1, 60_000, 'the remember call')
      const closed = h.close(reason)
      const result = await rig.resultOf(turnId)
      rig.rpc.release()
      await closed
      const evs = rig.eventsOf(turnId)
      expect(evs.filter((e) => e.type === 'error')).toEqual([{ type: 'error', code, retryable: true }])
      expect(types(evs).indexOf('error')).toBeLessThan(types(evs).indexOf('turn_result'))
      expect(result.type).toBe('turn_result')
      expect(h.state).toBe('closed')
    })
  }

  it('fresh host reports ready, then ready with sdk_session_id', async () => {
    const { fake, rig } = await setup({ s: [{ text: 'One.' }] })
    const spec = specFor({ root: newId(), session: newId() })
    const h = rig.host(spec)
    await h.open()
    expect(rig.statesOf(spec.session_id)).toEqual([{ state: 'ready' }])
    await rig.turn(h, 'One [[fake:s]]')
    const sid = sessionIdOf(mainRequests(fake.requests())[0]!)
    expect(rig.statesOf(spec.session_id)).toEqual([{ state: 'ready' }, { state: 'ready', sdk_session_id: sid }])
    expect(h.sdkSessionId).toBe(sid)
    await h.close('idle')
    expect(rig.statesOf(spec.session_id).at(-1)).toEqual({ state: 'closed', reason: 'idle' })
  })

  it('no MCP server late connection', async () => {
    const { fake, rig } = await setup({ m: [{ text: 'Hi.' }] })
    const h = rig.host(specFor({ root: newId(), session: newId() }))
    await h.open()
    await rig.turn(h, 'Hi [[fake:m]]')
    const tools = mainRequests(fake.requests())[0]!.json.tools.map((t: { name: string }) => t.name)
    expect(tools).toEqual(expect.arrayContaining(['mcp__luma__remember', 'mcp__luma__forget']))
  })

  it('a remember through the real CLI reaches Core and ends on the exact tool-result text', async () => {
    const { fake, rig } = await setup({ r: [{ tool_uses: [REMEMBER] }, { text: 'Saved it.' }] })
    const spec = specFor({ root: newId(), session: newId() })
    const h = rig.host(spec)
    await h.open()
    const { turnId, events, result } = await rig.turn(h, 'Remember kites [[fake:r]]')
    expect(rig.rpc.calls).toEqual([[spec.session_id, turnId, 'memory.remember', { text: 'Likes kites.', untrusted: false }]])
    const finished = events.find((e) => e.type === 'tool_finished')
    expect(finished).toEqual({ type: 'tool_finished', tool_use_id: expect.stringMatching(/^toolu_fake_/), is_error: false, summary: 'Saved.' })
    expect(result.content).toEqual([
      { type: 'tool', tool_use_id: (finished as { tool_use_id: string }).tool_use_id, name: 'mcp__luma__remember', summary: 'Likes kites.', result: 'Saved.', is_error: false },
      { type: 'text', text: 'Saved it.' },
    ])
    // The model saw the same text as its tool result.
    const second = mainRequests(fake.requests())[1]!
    expect(JSON.stringify(blocks(second).find((b) => b.type === 'tool_result'))).toContain('Saved.')
  })

  it('idle eviction then resume from the store sends an identical prefix with thinking accepted', async () => {
    // One script for both runs: the fake signs thinking over the conversation, marker included.
    const { fake, rig } = await setup({ a: [{ text: 'One.' }, { text: 'Two.' }, { text: 'One.' }, { text: 'Two.' }] })
    const root = newId()
    // A: one host, two turns.
    const a = rig.host(specFor({ root, session: newId() }))
    await a.open()
    await rig.turn(a, 'First [[fake:a]]')
    await rig.turn(a, 'Second [[fake:a]]')
    await a.close('idle')
    // B: the same two turns, with an idle eviction between them (S4: the pool's idleMs).
    const p = rig.pool({ idleMs: 200 })
    const session = newId()
    const b1 = await p.ensure(specFor({ root, session }))
    await rig.turn(b1, 'First [[fake:a]]')
    await until(() => b1.state === 'closed', 5_000, 'the idle close')
    expect(rig.statesOf(session).at(-1)).toEqual({ state: 'closed', reason: 'idle' })
    const sid = b1.sdkSessionId!
    const b2 = await p.ensure(specFor({ root, session, resume: { sdk_session_id: sid } }))
    expect(b2).not.toBe(b1)
    const t = await rig.turn(b2, 'Second [[fake:a]]')
    const [a1, a2, bb1, bb2] = mainRequests(fake.requests())
    expect(fake.requests().map((r) => r.bindingOk).every(Boolean)).toBe(true)
    // The resumed request is the unbroken run's, byte for byte, outside metadata (the session and device ids).
    expect(withoutMetadata(bb2!)).toBe(withoutMetadata(a2!))
    expect(withoutMetadata(bb1!)).toBe(withoutMetadata(a1!))
    expect(blocks(bb2!).some((x) => x.type === 'thinking')).toBe(true)
    // Not the first request of the session, and not cold: the cache TTL is an hour.
    expect(t.events.find((e) => e.type === 'main_request_usage')).toMatchObject({ slo_exclusion: 'none' })
    expect(sessionIdOf(bb2!)).toBe(sid)
  })

  it("fork after a tool-using turn resumes at the turn's sdk_uuid from a fresh host", async () => {
    const { fake, rig, dataDir } = await setup({ f: [{ tool_uses: [REMEMBER] }, { text: 'Saved it.' }, { text: 'Two.' }, { text: 'Forked.' }] })
    const root = newId()
    const h1 = rig.host(specFor({ root, session: newId() }))
    await h1.open()
    const t1 = await rig.turn(h1, 'Remember kites [[fake:f]]')
    await rig.turn(h1, 'Something else [[fake:f]]')
    const sid = h1.sdkSessionId!
    await h1.close('idle')
    removeDir(join(dataDir, 'config'))
    const forkSession = newId()
    const h2 = rig.host(specFor({ root, session: forkSession, resume: { sdk_session_id: sid, fork: { at_sdk_uuid: t1.result.sdk_uuid } } }))
    await h2.open()
    const t3 = await rig.turn(h2, 'Instead [[fake:f]]')
    expect(t3.result.content).toEqual([{ type: 'text', text: 'Forked.' }])
    const fork = mainRequests(fake.requests()).at(-1)!
    const text = JSON.stringify(fork.json.messages)
    expect(text).toContain('Remember kites')
    expect(text).toContain('Saved it.')
    expect(text).not.toContain('Something else')
    expect(text).not.toContain('Two.')
    expect(fork.json.messages.filter((m: { role: string }) => m.role === 'assistant').flatMap((m: { content: { type: string }[] }) => m.content.map((x) => x.type))).toEqual([
      'thinking',
      'tool_use',
      'thinking',
      'text',
    ])
    expect(fake.requests().every((r) => r.bindingOk)).toBe(true)
    // The fork is a session of its own, reported as soon as the SDK names it (S2).
    const states = rig.statesOf(forkSession)
    expect(states[0]).toEqual({ state: 'ready' })
    expect(states[1]?.sdk_session_id).toBe(sessionIdOf(fork))
    expect(sessionIdOf(fork)).not.toBe(sid)
    expect(await rig.metrics.registry.getSingleMetricAsString('luma_conductor_cli_spawns_total')).toContain('reason="fork"} 1')
  })

  it('fifth host evicts the LRU idle host', async () => {
    const { rig } = await setup({ l: [{ text: 'Touched.' }] })
    const p = rig.pool()
    const root = newId()
    const sessions = [newId(), newId(), newId(), newId()]
    const hosts = []
    for (const session of sessions) hosts.push(await p.ensure(specFor({ root, session })))
    // The first host is the newest active now, so the second is the least recently used.
    await rig.turn(hosts[0]!, 'Touch [[fake:l]]')
    await p.ensure(specFor({ root, session: newId() }))
    expect(rig.statesOf(sessions[1]!).at(-1)).toEqual({ state: 'closed', reason: 'evicted' })
    expect([hosts[0]!.state, hosts[1]!.state, hosts[2]!.state, hosts[3]!.state]).toEqual(['ready', 'closed', 'ready', 'ready'])
    expect(p.list()).toHaveLength(4)
  })

  it('five running hosts reject with capacity', async () => {
    const scripts: Record<string, Step[]> = {}
    for (let i = 0; i < 4; i++) scripts[`c${i}`] = [{ tool_uses: [REMEMBER] }, { text: 'Done.' }]
    const { rig } = await setup(scripts)
    const p = rig.pool()
    const root = newId()
    const hosts = []
    for (let i = 0; i < 4; i++) hosts.push(await p.ensure(specFor({ root, session: newId() })))
    rig.rpc.hold()
    const turns = hosts.map((h, i) => rig.send(h, `Remember [[fake:c${i}]]`))
    await until(() => rig.rpc.calls.length === 4, 60_000, 'four held remember calls')
    await expect(p.ensure(specFor({ root, session: newId() }))).rejects.toBeInstanceOf(CapacityError)
    rig.rpc.release()
    for (const t of turns) await rig.resultOf(t)
    expect(hosts.map((h) => h.state)).toEqual(['ready', 'ready', 'ready', 'ready'])
  })

  it('close removes only its own jsonl', async () => {
    const { rig, dataDir } = await setup({ x: [{ text: 'A.' }], y: [{ text: 'B.' }, { text: 'B again.' }] })
    const root = newId()
    const spec = specFor({ root, session: newId() })
    const a = rig.host(spec)
    const b = rig.host(specFor({ root, session: newId() }))
    await a.open()
    await b.open()
    await rig.turn(a, 'A [[fake:x]]')
    await rig.turn(b, 'B [[fake:y]]')
    const project = join(dataDir, 'config', spec.person.ref, 'projects', root)
    expect(readdirSync(project).filter((f) => f.endsWith('.jsonl')).sort()).toEqual([`${a.sdkSessionId}.jsonl`, `${b.sdkSessionId}.jsonl`].sort())
    await a.close('idle')
    expect(readdirSync(project).filter((f) => f.endsWith('.jsonl'))).toEqual([`${b.sdkSessionId}.jsonl`])
    expect(existsSync(join(project, a.sdkSessionId!))).toBe(false)
    expect((await rig.turn(b, 'B again [[fake:y]]')).result.content).toEqual([{ type: 'text', text: 'B again.' }])
  })

  it('purgeTree removes the project dir and rows', async () => {
    const { rig, dataDir } = await setup({ p: [{ text: 'Open.' }], q: [{ text: 'Closed.' }] })
    const p = rig.pool({ store: suite.store() })
    const ref = specFor({ root: 'x', session: 'x' }).person.ref
    // A tree with its host open.
    const open = newId()
    const h = await p.ensure(specFor({ root: open, session: newId() }))
    await rig.turn(h, 'Open [[fake:p]]')
    // A tree whose host closed earlier: its dirs and rows are still there.
    const closed = newId()
    const g = await p.ensure(specFor({ root: closed, session: newId() }))
    await rig.turn(g, 'Closed [[fake:q]]')
    await g.close('idle')
    for (const root of [open, closed]) {
      await until(() => existsSync(join(dataDir, 'conv', root)), 1_000, 'the conv dir')
      expect(await rowsOf(root)).toBeGreaterThan(0)
      expect(existsSync(join(dataDir, 'config', ref, 'projects', root))).toBe(true)
    }
    for (const root of [open, closed]) {
      await p.purgeTree(root, ref)
      expect(existsSync(join(dataDir, 'conv', root))).toBe(false)
      expect(existsSync(join(dataDir, 'config', ref, 'projects', root))).toBe(false)
      expect(await rowsOf(root)).toBe(0)
    }
    expect(rig.statesOf(h.spec.session_id).at(-1)).toEqual({ state: 'closed', reason: 'deleted' })
  })

  it('purgeTree resolves after the last mirror append', async () => {
    const { rig } = await setup({ d: [{ tool_uses: [REMEMBER] }, { text: 'Done.' }] })
    // S39: a store whose appends take 200 ms.
    const done: number[] = []
    const slow = {
      append: async (...args: Parameters<PgSessionStore['append']>) => {
        await new Promise((ok) => setTimeout(ok, 200))
        await suite.store().append(...args)
        done.push(Date.now())
      },
      load: (k: Parameters<PgSessionStore['load']>[0]) => suite.store().load(k),
    }
    const p = rig.pool({ store: suite.store(), factory: (s) => rig.host(s, slow) })
    const root = newId()
    const h = await p.ensure(specFor({ root, session: newId() }))
    rig.rpc.hold()
    rig.send(h, 'Remember [[fake:d]]')
    await until(() => rig.rpc.calls.length === 1, 60_000, 'the held remember call')
    const purging = p.purgeTree(root, h.spec.person.ref)
    rig.rpc.release()
    await purging
    const resolvedAt = Date.now()
    expect(done.length).toBeGreaterThan(0)
    expect(done.every((t) => t <= resolvedAt)).toBe(true)
    await new Promise((ok) => setTimeout(ok, 1_000))
    expect(done.every((t) => t <= resolvedAt)).toBe(true)
    expect(await rowsOf(root)).toBe(0)
  })

  it('a resumed host runs under TMPDIR and leaves no claude-resume dir', async () => {
    const { rig } = await setup({ u: [{ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' }] })
    const p = rig.pool({ store: suite.store() })
    const root = newId()
    const session = newId()
    const h1 = await p.ensure(specFor({ root, session }))
    await rig.turn(h1, 'One [[fake:u]]')
    const sid = h1.sdkSessionId!
    await h1.close('idle')
    expect(resumeDirs(rig.site.tmpDir)).toEqual([])
    // While a store-resumed host is open, its transcript copy is under TMPDIR (S34).
    const h2 = await p.ensure(specFor({ root, session, resume: { sdk_session_id: sid } }))
    await rig.turn(h2, 'Two [[fake:u]]')
    expect(resumeDirs(rig.site.tmpDir)).toHaveLength(1)
    await h2.close('idle')
    await until(() => resumeDirs(rig.site.tmpDir).length === 0, 5_000, 'the SDK to remove its resume dir')
    // And a purge leaves none either.
    const h3 = await p.ensure(specFor({ root, session, resume: { sdk_session_id: sid } }))
    await rig.turn(h3, 'Three [[fake:u]]')
    expect(resumeDirs(rig.site.tmpDir)).toHaveLength(1)
    await p.purgeTree(root, h3.spec.person.ref)
    expect(resumeDirs(rig.site.tmpDir)).toEqual([])
  })

  it('a resume after SIGKILL takes the pre-kill cost-state as baseline', async () => {
    // Turn k reports input 1000·k and output 100·k (Spike S6's shapes).
    const steps: Step[] = [1, 2, 3, 4, 5].map((k) => ({ text: `T${k}.`, usage: { input: 1000 * k, output: 100 * k } }))
    const { rig } = await setup({ k: steps })
    const root = newId()
    const session = newId()
    const model = specFor({ root, session }).model
    const usage = (r: Extract<LinkEvent, { type: 'turn_result' }>) => [r.usage.models[model]?.input, r.usage.models[model]?.output]
    const h1 = rig.host(specFor({ root, session }))
    await h1.open()
    expect(usage((await rig.turn(h1, 'One [[fake:k]]')).result)).toEqual([1000, 100])
    expect(usage((await rig.turn(h1, 'Two [[fake:k]]')).result)).toEqual([2000, 200])
    const sid = h1.sdkSessionId!
    await h1.close('idle') // writes cost-state: 3000/300
    const h2 = rig.host(specFor({ root, session, resume: { sdk_session_id: sid } }))
    await h2.open()
    expect(usage((await rig.turn(h2, 'Three [[fake:k]]')).result)).toEqual([3000, 300])
    expect(usage((await rig.turn(h2, 'Four [[fake:k]]')).result)).toEqual([4000, 400])
    const pids = cliPids(root)
    expect(pids).toHaveLength(1)
    process.kill(pids[0]!, 'SIGKILL')
    await until(() => h2.state === 'closed', 30_000, 'the killed host to close')
    expect(rig.statesOf(session).at(-1)).toEqual({ state: 'closed', reason: 'error' })
    // The CLI restores the pre-kill cost-state (3000/300), so turn 5's delta is its own usage.
    const h3 = rig.host(specFor({ root, session, resume: { sdk_session_id: sid } }))
    await h3.open()
    const r5 = (await rig.turn(h3, 'Five [[fake:k]]')).result
    expect(usage(r5)).toEqual([5000, 500])
    expect([r5.totals.models[model]?.input, r5.totals.models[model]?.output]).toEqual([8000, 800])
  })

  it('a resume with no cost-state uses zero', async () => {
    const steps: Step[] = [1, 2].map((k) => ({ text: `T${k}.`, usage: { input: 1000 * k, output: 100 * k } }))
    const { rig } = await setup({ z: steps })
    const root = newId()
    const session = newId()
    const model = specFor({ root, session }).model
    const h1 = rig.host(specFor({ root, session }))
    await h1.open()
    await rig.turn(h1, 'One [[fake:z]]')
    const sid = h1.sdkSessionId!
    process.kill(cliPids(root)[0]!, 'SIGKILL')
    await until(() => h1.state === 'closed', 30_000, 'the killed host to close')
    const h2 = rig.host(specFor({ root, session, resume: { sdk_session_id: sid } }))
    await h2.open()
    const r2 = (await rig.turn(h2, 'Two [[fake:z]]')).result
    expect([r2.usage.models[model]?.input, r2.usage.models[model]?.output]).toEqual([2000, 200])
  })

  it('stderr is not in the logs', async () => {
    const { rig } = await setup({ e: [{ text: 'Quiet.' }] })
    const written: string[] = []
    const out = process.stdout.write.bind(process.stdout)
    const err = process.stderr.write.bind(process.stderr)
    const capture = (chunk: unknown) => {
      written.push(String(chunk))
      return true
    }
    process.stdout.write = capture as typeof process.stdout.write
    process.stderr.write = capture as typeof process.stderr.write
    try {
      const h = rig.host(specFor({ root: newId(), session: newId() }))
      await h.open()
      await rig.turn(h, 'Hush [[fake:e]]')
      await h.close('idle')
    } finally {
      process.stdout.write = out
      process.stderr.write = err
    }
    // The host writes nothing at all; the CLI's stderr is only counted.
    expect(written).toEqual([])
    expect((await rig.metrics.registry.getSingleMetricAsString('luma_conductor_cli_stderr_bytes_total')).length).toBeGreaterThan(0)
  })
})
