import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hello, HostSpec, LinkFrame } from '@luma/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { CoreLink, type LinkPool } from '../src/link'
import { newLogger } from '../src/log'
import { CapacityError } from '../src/pool'
import { LogCapture, ManualClock, TestCore, waitFor } from './linkcore'

const FIXTURES = join(import.meta.dirname, '../../protocol/fixtures/link')
const HELLO: Omit<Hello, 'type'> = { conductor_version: '0.1.0', sdk_version: '0.3.303', cli_version: '2.1.303', max_hosts: 4 }

type Call = [string, ...unknown[]]

/** The pool and its one ready host, as spies. */
function spyPool(o: Partial<LinkPool> = {}): LinkPool & { calls: Call[] } {
  const calls: Call[] = []
  const host = {
    state: 'ready' as const,
    send: (t: unknown) => void calls.push(['send', t]),
    interrupt: async () => void calls.push(['interrupt']),
  }
  return {
    calls,
    ensure: async (spec: HostSpec) => void calls.push(['ensure', spec]),
    get: (id: string) => {
      calls.push(['get', id])
      return host
    },
    close: async (id, reason) => void calls.push(['close', id, reason]),
    purgeTree: async (root, ref) => void calls.push(['purgeTree', root, ref]),
    closeAll: async (reason) => void calls.push(['closeAll', reason]),
    ...o,
  } as LinkPool & { calls: Call[] }
}

interface Setup {
  core: TestCore
  link: CoreLink
  pool: ReturnType<typeof spyPool>
  logs: LogCapture
  clock: ManualClock
  tokenFile: string
}

let cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.reverse()) await c()
  cleanups = []
})

async function setup(o: { pool?: Partial<LinkPool>; hello?: Omit<Hello, 'type'>; refuse?: TestCore['refuse']; connect?: boolean } = {}): Promise<Setup> {
  const clock = new ManualClock()
  const core = await TestCore.start(clock)
  core.refuse = o.refuse ?? []
  const dir = mkdtempSync(join(tmpdir(), 'luma-link-'))
  const tokenFile = join(dir, 'token')
  writeFileSync(tokenFile, 'token-a-not-a-secret\n')
  const logs = new LogCapture()
  const pool = spyPool(o.pool)
  const link = new CoreLink(core.url, tokenFile, { pool, hello: o.hello ?? HELLO, log: newLogger(logs), clock })
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => core.stop(),
    () => link.stop(),
  )
  if (o.connect !== false) {
    link.connect()
    await waitFor(() => link.up && core.received.length > 0, 10_000, 'link up')
  }
  return { core, link, pool, logs, clock, tokenFile }
}

describe('CoreLink', () => {
  it('every link fixture is handled (S14)', async () => {
    const all = readdirSync(FIXTURES)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => ({ name: f, fx: JSON.parse(readFileSync(join(FIXTURES, f), 'utf8')) as LinkFrame }))
    const hello = all.find((x) => x.fx.type === 'hello')?.fx as Hello
    const { type: _t, ...helloFields } = hello
    const { core, link, pool } = await setup({ hello: helloFields })
    expect(core.received[0]).toEqual(hello)

    // The rpc fixture is rpc_1: the link's first rpc.
    const ordered = [...all.filter((x) => x.fx.type === 'rpc'), ...all.filter((x) => x.fx.type !== 'rpc')]
    const seen = new Set<string>()
    for (const { name, fx } of ordered) {
      seen.add(fx.type)
      const before = core.received.length
      pool.calls.length = 0
      const next = async () => {
        await waitFor(() => core.received.length > before, 5_000, `a frame for ${name}`)
        return core.received[before]
      }
      const dispatched = async (want: Call[]) => {
        await waitFor(() => pool.calls.length >= want.length, 5_000, `dispatch of ${name}`)
        expect(pool.calls, name).toEqual(want)
      }
      switch (fx.type) {
        case 'hello':
          break
        case 'host.state':
          link.hostDeps(fx.session_id).onState(fx)
          expect(await next(), name).toEqual(fx)
          break
        case 'event':
          link.hostDeps(fx.session_id).emit(fx.turn_id, fx.event)
          expect(await next(), name).toEqual(fx)
          break
        case 'rpc':
          void link.memory(fx.session_id, fx.turn_id, fx.method, fx.params).catch(() => undefined)
          expect(await next(), name).toEqual(fx)
          break
        case 'tree.purged':
          // Sent by the link as the ack of tree.purge: see tree-purge.json below.
          break
        case 'host.open':
          core.send(fx)
          await dispatched([['ensure', fx.spec]])
          break
        case 'turn.send':
          core.send(fx)
          await dispatched([
            ['get', fx.session_id],
            ['send', { turnId: fx.turn_id, content: fx.content, untrusted: fx.untrusted }],
          ])
          break
        case 'turn.interrupt':
          core.send(fx)
          await dispatched([['get', fx.session_id], ['interrupt']])
          break
        case 'host.close':
          core.send(fx)
          await dispatched([['close', fx.session_id, fx.reason]])
          break
        case 'tree.purge': {
          core.send(fx)
          await dispatched([['purgeTree', fx.root_id, fx.person_ref]])
          const purged = all.find((x) => x.name === 'tree-purged.json')?.fx
          expect(await next(), name).toEqual(purged)
          break
        }
        case 'shutdown':
          core.send(fx)
          await dispatched([['closeAll', 'shutdown']])
          break
        case 'rpc.result': {
          // Core answers the link's pending rpc with this fixture.
          const p = link.memory('ses_x', 'turn_x', 'memory.remember', { text: 'A synthetic fact.', untrusted: false })
          const rpc = (await next()) as Extract<LinkFrame, { type: 'rpc' }>
          core.send({ ...fx, rpc_id: rpc.rpc_id })
          if (fx.ok) expect(await p, name).toEqual(fx.result)
          else await expect(p, name).rejects.toThrow(fx.error?.code ?? 'no code')
          break
        }
        default:
          throw new Error(`no case for fixture ${name}`)
      }
    }
    // Every C2 frame type has a fixture, and so a case above.
    expect([...seen].sort()).toEqual(
      ['event', 'hello', 'host.close', 'host.open', 'host.state', 'rpc', 'rpc.result', 'shutdown', 'tree.purge', 'tree.purged', 'turn.interrupt', 'turn.send'].sort(),
    )
  })

  it('link re-reads the token file on reconnect', async () => {
    const { core, link, clock, tokenFile } = await setup()
    writeFileSync(tokenFile, 'token-b-not-a-secret\n')
    core.sock?.close(1000)
    await waitFor(() => !link.up && clock.dues().length === 1, 5_000, 'a retry')
    clock.runNext()
    await waitFor(() => link.up, 5_000, 'link up again')
    expect(core.attempts.map((a) => a.auth)).toEqual(['Bearer token-a-not-a-secret', 'Bearer token-b-not-a-secret'])
  })

  it('a 503 handshake is retried after Retry-After (S43)', async () => {
    const { core, link, clock, logs } = await setup({ refuse: [{ status: 503, retryAfter: 5 }, { status: 503, retryAfter: 5 }], connect: false })
    link.connect()
    for (let i = 1; i <= 2; i++) {
      await waitFor(() => core.attempts.length === i && clock.dues().length === 1, 5_000, `retry ${i}`)
      expect(link.up).toBe(false)
      clock.runNext()
    }
    await waitFor(() => link.up, 5_000, 'link up')
    const at = core.attempts.map((a) => a.at)
    expect(at).toHaveLength(3)
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(5_000)
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(5_000)
    const refused = logs.withMsg('core link refused')
    expect(refused).toHaveLength(2)
    for (const e of refused) {
      expect(Object.keys(e).sort()).toEqual(['level', 'msg', 'status', 'time'])
      expect(e.status).toBe(503)
    }
    expect(logs.withMsg('core link up')).toHaveLength(1)
  })

  it('a 401 is logged by status and stays on the normal backoff', async () => {
    const { core, link, clock, logs } = await setup({ refuse: [{ status: 401 }], connect: false })
    link.connect()
    await waitFor(() => core.attempts.length === 1 && clock.dues().length === 1, 5_000, 'a retry')
    expect(clock.dues()).toEqual([1_000])
    clock.runNext()
    await waitFor(() => link.up, 5_000, 'link up')
    expect(logs.withMsg('core link refused').map((e) => e.status)).toEqual([401])
    expect(logs.lines.join('\n')).not.toContain('token-a')
  })

  it('tree.purge is acked after purgeTree resolves, and after it rejects (S39)', async () => {
    let settle: { ok: () => void; fail: (e: Error) => void } | null = null
    const { core, logs } = await setup({
      pool: {
        purgeTree: () =>
          new Promise<void>((ok, fail) => {
            settle = { ok, fail }
          }),
      },
    })
    const acks = () => core.ofType('tree.purged').map((f) => f.root_id)

    core.send({ type: 'tree.purge', root_id: 'ses_root1', person_ref: 'u_a' })
    await waitFor(() => settle !== null, 5_000, 'purgeTree called')
    await new Promise((ok) => setTimeout(ok, 100))
    expect(acks()).toEqual([])
    ;(settle as unknown as { ok: () => void }).ok()
    await waitFor(() => acks().length === 1, 5_000, 'the ack')
    expect(acks()).toEqual(['ses_root1'])

    settle = null
    core.send({ type: 'tree.purge', root_id: 'ses_root2', person_ref: 'u_a' })
    await waitFor(() => settle !== null, 5_000, 'purgeTree called')
    await new Promise((ok) => setTimeout(ok, 100))
    expect(acks()).toEqual(['ses_root1'])
    ;(settle as unknown as { fail: (e: Error) => void }).fail(new Error('EBUSY: /var/lib/luma/conv/ses_root2'))
    await waitFor(() => acks().length === 2, 5_000, 'the ack')
    expect(acks()).toEqual(['ses_root1', 'ses_root2'])
    expect(logs.withMsg('tree purge failed')).toEqual([expect.objectContaining({ root_id: 'ses_root2' })])
    expect(logs.lines.join('\n')).not.toContain('EBUSY')
  })

  it('capacity is reported as host.state closed capacity', async () => {
    const { core } = await setup({ pool: { ensure: () => Promise.reject(new CapacityError(4)) } })
    const open = JSON.parse(readFileSync(join(FIXTURES, 'host-open.json'), 'utf8')) as Extract<LinkFrame, { type: 'host.open' }>
    core.send(open)
    await waitFor(() => core.ofType('host.state').length === 1, 5_000, 'host.state')
    expect(core.ofType('host.state')).toEqual([{ type: 'host.state', session_id: open.session_id, state: 'closed', reason: 'capacity' }])
  })

  it('link loss closes every host at once and fails pending rpcs (P2)', async () => {
    const { core, link, pool } = await setup()
    const rpc = link.memory('ses_x', 'turn_x', 'memory.forget', { text: 'kites', untrusted: false })
    await waitFor(() => core.ofType('rpc').length === 1, 5_000, 'the rpc')
    pool.calls.length = 0
    core.sock?.terminate()
    await expect(rpc).rejects.toThrow('core link lost')
    expect(pool.calls).toEqual([['closeAll', 'link_lost']])
    expect(link.up).toBe(false)
    await expect(link.memory('ses_x', 'turn_x', 'memory.forget', { text: 'kites', untrusted: false })).rejects.toThrow('core link is down')
  })

  it('superseded close (4000) is treated as lost', async () => {
    const { core, link, pool, clock, logs } = await setup()
    pool.calls.length = 0
    core.sock?.close(4000, 'superseded')
    await waitFor(() => !link.up && clock.dues().length === 1, 5_000, 'a retry')
    expect(pool.calls).toEqual([['closeAll', 'link_lost']])
    expect(logs.withMsg('core link lost').map((e) => e.code)).toEqual([4000])
    clock.runNext()
    await waitFor(() => link.up, 5_000, 'link up again')
    expect(core.attempts).toHaveLength(2)
  })

  it('30 s with no ping from Core loses the link; a ping restarts the wait', async () => {
    const { core, link, pool, clock } = await setup()
    expect(clock.dues()).toEqual([30_000])
    clock.now = 20_000
    core.sock?.ping()
    await waitFor(() => clock.dues()[0] === 50_000, 5_000, 'the wait restarted')
    pool.calls.length = 0
    clock.runNext()
    await waitFor(() => !link.up, 5_000, 'link lost')
    expect(pool.calls).toEqual([['closeAll', 'link_lost']])
  })

  it('a turn.send during its host open waits for the open (e2e: Core sends host.open, then turn.send at once)', async () => {
    let opened = (): void => undefined
    const host = { state: 'starting' as 'starting' | 'ready', send: (t: unknown) => void sent.push(t), interrupt: async () => void sent.push('interrupt') }
    const sent: unknown[] = []
    const { core } = await setup({
      pool: {
        ensure: () =>
          new Promise<void>((resolve) => {
            opened = () => {
              host.state = 'ready'
              resolve()
            }
          }),
        get: () => host,
      },
    })
    const open = JSON.parse(readFileSync(join(FIXTURES, 'host-open.json'), 'utf8')) as Extract<LinkFrame, { type: 'host.open' }>
    const id = open.session_id
    core.send(open)
    core.send({ type: 'turn.send', session_id: id, turn_id: 'turn_1', content: [{ type: 'text', text: 'hi' }], untrusted: false })
    core.send({ type: 'turn.interrupt', session_id: id })
    await new Promise((r) => setTimeout(r, 200))
    expect(sent).toEqual([])
    opened()
    await waitFor(() => sent.length === 2, 5_000, 'the turn and the interrupt')
    expect(sent).toEqual([{ turnId: 'turn_1', content: [{ type: 'text', text: 'hi' }], untrusted: false }, 'interrupt'])
  })

  it('a turn.send behind an open that fails is dropped', async () => {
    let failed = (): void => undefined
    const { core, logs, pool } = await setup({
      pool: {
        ensure: () =>
          new Promise<void>((_, reject) => {
            failed = () => reject(new Error('mcp never connected'))
          }),
        get: () => undefined,
      },
    })
    const open = JSON.parse(readFileSync(join(FIXTURES, 'host-open.json'), 'utf8')) as Extract<LinkFrame, { type: 'host.open' }>
    core.send(open)
    core.send({ type: 'turn.send', session_id: open.session_id, turn_id: 'turn_1', content: [{ type: 'text', text: 'hi' }], untrusted: false })
    await new Promise((r) => setTimeout(r, 100))
    expect(logs.withMsg('turn.send dropped: no ready host')).toEqual([])
    failed()
    await waitFor(() => logs.withMsg('turn.send dropped: no ready host').length === 1, 5_000, 'the drop')
    expect(logs.withMsg('host open failed')).toHaveLength(1)
    expect(pool.calls.filter((c) => c[0] === 'send')).toEqual([])
  })

  it('a dial that never completes its handshake is abandoned and retried (e2e: a restarted Core)', async () => {
    // A Core pod that went away mid-rollout: the TCP connect, or the
    // upgrade, never answers. Without a handshake timeout the link waited
    // out the kernel's SYN retries (138 s in the e2e cluster).
    const accepted: Socket[] = []
    const silent = createServer((s) => void accepted.push(s))
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    cleanups.push(
      () => new Promise<void>((r) => silent.close(() => r())),
      () => accepted.forEach((s) => s.destroy()),
    )
    const clock = new ManualClock()
    const dir = mkdtempSync(join(tmpdir(), 'luma-link-'))
    const tokenFile = join(dir, 'token')
    writeFileSync(tokenFile, 'token-a-not-a-secret\n')
    const logs = new LogCapture()
    const url = `ws://127.0.0.1:${(silent.address() as AddressInfo).port}/internal/v1/conductor`
    const link = new CoreLink(url, tokenFile, { pool: spyPool(), hello: HELLO, log: newLogger(logs), clock, handshakeTimeoutMs: 200 })
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => link.stop(),
    )
    link.connect()
    await waitFor(() => accepted.length === 1, 5_000, 'the first dial')
    await waitFor(() => clock.dues().length === 1, 5_000, 'a retry scheduled after the handshake timeout')
    expect(link.up).toBe(false)
    clock.runNext()
    await waitFor(() => accepted.length === 2, 5_000, 'the second dial')
    expect(logs.withMsg('core link handshake timed out')).toHaveLength(1)
  })

  it('a turn.send with no ready host is dropped, logged by ids only', async () => {
    const { core, logs } = await setup({ pool: { get: () => undefined } })
    core.send({ type: 'turn.send', session_id: 'ses_gone', turn_id: 'turn_1', content: [{ type: 'text', text: 'zq-secret-words' }], untrusted: false })
    await waitFor(() => logs.withMsg('turn.send dropped: no ready host').length === 1, 5_000, 'the drop')
    expect(logs.withMsg('turn.send dropped: no ready host')[0]).toMatchObject({ session_id: 'ses_gone', turn_id: 'turn_1' })
    expect(logs.lines.join('\n')).not.toContain('zq-secret-words')
    expect(core.received.map((f) => f.type)).toEqual(['hello'])
  })
})
