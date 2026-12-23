// The whole conductor (main.ts start()) against a test Core, the real CLI,
// fakeanthropic and pgtest: the link, the probes and metrics, the TMPDIR
// sweep, metadata-only logs, and P2's kill on link loss.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { LinkEvent } from '@luma/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { newLogger } from '../../src/log'
import { type Conductor, cliRssBytes, start } from '../../src/main'
import { LogCapture, TestCore, waitFor } from '../linkcore'
import { cliPath, cliPids, intSuite, newId, specFor, type Step } from './support'

const suite = intSuite()

interface Running {
  c: Conductor
  core: TestCore
  logs: LogCapture
  tmp: string
  port: number
}

let stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const s of stops.reverse()) await s()
  stops = []
})

async function startConductor(scripts: Record<string, Step[]>, o: { before?: (tmp: string) => void; atAttempt?: (tmp: string) => void } = {}): Promise<Running> {
  const { fake, dataDir } = await suite.setup(scripts)
  const tmp = join(dataDir, 'tmp')
  o.before?.(tmp)
  const core = await TestCore.start()
  core.answerRpcs = true
  core.onAttempt = () => o.atAttempt?.(tmp)
  const tokenFile = join(dataDir, 'core-token')
  writeFileSync(tokenFile, 'int-core-token-not-a-secret\n')
  const logs = new LogCapture()
  const c = await start(
    {
      ...suite.db().env,
      LUMA_GATEWAY_URL: fake.baseUrl,
      LUMA_GATEWAY_TOKEN: 'int-gateway-token-not-a-secret',
      LUMA_EGRESS_PROXY: 'http://127.0.0.1:9',
      LUMA_CLI_PATH: cliPath(),
      LUMA_DATA_DIR: dataDir,
      TMPDIR: tmp,
      LUMA_CORE_URL: core.url,
      LUMA_CORE_TOKEN_FILE: tokenFile,
      LUMA_MAX_HOSTS: '4',
      LUMA_IDLE_MINUTES: '10',
    },
    { log: newLogger(logs), metricsPort: 0 },
  )
  stops.push(
    () => core.stop(),
    () => c.stop(),
  )
  await waitFor(() => c.link.up && core.ofType('hello').length === 1, 20_000, 'link up')
  return { c, core, logs, tmp, port: (c.http.address() as AddressInfo).port }
}

const get = async (port: number, path: string) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`)
  return { status: r.status, body: await r.text() }
}

/** Opens a host through the link and waits for its ready. */
async function openHost(core: TestCore, root = newId(), session = newId()): Promise<{ root: string; session: string }> {
  core.send({ type: 'host.open', session_id: session, spec: specFor({ root, session }) })
  await waitFor(() => core.ofType('host.state').some((s) => s.session_id === session && s.state === 'ready'), 60_000, 'host ready')
  return { root, session }
}

function sendTurn(core: TestCore, session: string, text: string): string {
  const turnId = newId('turn')
  core.send({ type: 'turn.send', session_id: session, turn_id: turnId, content: [{ type: 'text', text }], untrusted: false })
  return turnId
}

const eventsOf = (core: TestCore, turnId: string): LinkEvent[] =>
  core
    .ofType('event')
    .filter((f) => f.turn_id === turnId)
    .map((f) => f.event)

describe('conductor main', { timeout: 120_000 }, () => {
  it('start creates TMPDIR and sweeps stale claude-resume dirs before the link connects (S34)', async () => {
    // At the link's first attempt, as the conductor left the dir.
    const seen: { stale: boolean; kept: boolean; mode: number }[] = []
    const r = await startConductor(
      {},
      {
        before: (tmp) => {
          // A container restart keeps the emptyDir: a killed process's copy, a sibling file, a wider mode.
          rmSync(tmp, { recursive: true, force: true })
          mkdirSync(join(tmp, 'claude-resume-0d9c8b7a', 'projects', 'ses_old'), { recursive: true })
          chmodSync(tmp, 0o755)
          writeFileSync(join(tmp, 'claude-resume-0d9c8b7a', 'projects', 'ses_old', 'x.jsonl'), '{}\n')
          writeFileSync(join(tmp, 'keep.txt'), 'a sibling file\n')
        },
        atAttempt: (tmp) =>
          void seen.push({ stale: existsSync(join(tmp, 'claude-resume-0d9c8b7a')), kept: existsSync(join(tmp, 'keep.txt')), mode: statSync(tmp).mode & 0o777 }),
      },
    )
    expect(r.core.attempts).toHaveLength(1)
    expect(seen).toEqual([{ stale: false, kept: true, mode: 0o700 }])
  })

  it('hello, /healthz, /readyz and /metrics', async () => {
    const { c, core, port } = await startConductor({})
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string; dependencies: Record<string, string> }
    expect(core.ofType('hello')).toEqual([
      {
        type: 'hello',
        conductor_version: pkg.version,
        sdk_version: pkg.dependencies['@anthropic-ai/claude-agent-sdk'],
        cli_version: pkg.dependencies['@anthropic-ai/claude-code'],
        max_hosts: 4,
      },
    ])
    expect(await get(port, '/healthz')).toEqual({ status: 200, body: 'ok' })
    expect(await get(port, '/readyz')).toEqual({ status: 200, body: 'ok' })
    const metrics = await get(port, '/metrics')
    expect(metrics.status).toBe(200)
    expect(metrics.body).toContain('luma_conductor_hosts{state="ready"} 0')
    expect(metrics.body).not.toMatch(/[{,]session(_id)?=/)

    // Core goes away: not ready, still healthy.
    c.link.stop()
    await waitFor(() => !c.link.up, 10_000, 'link down')
    expect((await get(port, '/readyz')).status).toBe(503)
    expect((await get(port, '/healthz')).status).toBe(200)
    expect(await get(port, '/nope')).toEqual({ status: 404, body: '' })
  })

  it('no message text or tool input is logged', async () => {
    const marker = `zqmarker${process.pid}x${Date.now().toString(36)}`
    const written: string[] = []
    const out = process.stdout.write.bind(process.stdout)
    const err = process.stderr.write.bind(process.stderr)
    const capture = (chunk: unknown) => {
      written.push(String(chunk))
      return true
    }
    process.stdout.write = capture as typeof process.stdout.write
    process.stderr.write = capture as typeof process.stderr.write
    let r: Running | undefined
    let turnId = ''
    try {
      r = await startConductor({
        m: [{ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: `${marker} likes kites.` } }] }, { text: `Noted, ${marker}.` }],
      })
      const { session } = await openHost(r.core)
      turnId = sendTurn(r.core, session, `Remember ${marker} likes kites [[fake:m]]`)
      await waitFor(() => eventsOf(r!.core, turnId).some((e) => e.type === 'turn_result'), 60_000, 'turn_result')
      await r.c.stop()
    } finally {
      process.stdout.write = out
      process.stderr.write = err
    }
    // The marker went through the link both ways...
    const rpc = r.core.ofType('rpc')
    expect(rpc.map((f) => f.params.text)).toEqual([`${marker} likes kites.`])
    expect(eventsOf(r.core, turnId).at(-1)).toMatchObject({ type: 'turn_result', content: expect.arrayContaining([{ type: 'text', text: `Noted, ${marker}.` }]) })
    // ...and is in no log line, and nothing went to stdout or stderr.
    expect(r.logs.withMsg('core link up')).toHaveLength(1)
    expect(r.logs.lines.join('\n')).not.toContain(marker)
    expect(written).toEqual([])
  })

  it('a turn.send right behind its host.open runs, as Core sends a first turn (found by e2e, Task 28a)', async () => {
    const r = await startConductor({ first: [{ text: 'First turn answered.' }] })
    const session = newId()
    r.core.send({ type: 'host.open', session_id: session, spec: specFor({ root: newId(), session }) })
    const turnId = sendTurn(r.core, session, 'Hello [[fake:first]]')
    await waitFor(() => eventsOf(r.core, turnId).some((e) => e.type === 'turn_result'), 60_000, 'turn_result')
    expect(eventsOf(r.core, turnId).at(-1)).toMatchObject({ type: 'turn_result', content: expect.arrayContaining([{ type: 'text', text: 'First turn answered.' }]) })
    expect(r.logs.withMsg('turn.send dropped: no ready host')).toEqual([])
  })

  it('link loss kills every CLI within 5 s (P2)', async () => {
    const r = await startConductor({ idle: [{ text: 'Ready.' }], busy: [{ tool_uses: [{ name: 'mcp__luma__remember', input: { fact: 'A synthetic fact.' } }] }, { text: 'Done.' }] })
    const a = await openHost(r.core)
    const b = await openHost(r.core)
    const first = sendTurn(r.core, a.session, 'Hello [[fake:idle]]')
    await waitFor(() => eventsOf(r.core, first).some((e) => e.type === 'turn_result'), 60_000, 'turn_result')
    // b runs a turn held on Core's rpc answer.
    r.core.answerRpcs = false
    sendTurn(r.core, b.session, 'Remember this [[fake:busy]]')
    await waitFor(() => r.core.ofType('rpc').length === 1, 60_000, 'the held rpc')
    expect(cliPids(a.root)).toHaveLength(1)
    expect(cliPids(b.root)).toHaveLength(1)
    expect(cliRssBytes(cliPath())).toBeGreaterThan(10 * 1024 * 1024)

    const lostAt = Date.now()
    r.core.sock?.terminate()
    await waitFor(() => cliPids(a.root).length === 0 && cliPids(b.root).length === 0, 5_000, 'every CLI gone')
    expect(Date.now() - lostAt).toBeLessThan(5_000)
    expect(r.c.pool.list()).toEqual([])
    expect(r.logs.withMsg('core link lost')).toHaveLength(1)
    // The conductor dials again; the hosts closed for link loss report nothing on the new link.
    await waitFor(() => r.c.link.up && r.core.ofType('hello').length === 2, 10_000, 'link up again')
    expect(r.core.ofType('host.state').filter((s) => s.state === 'closed')).toEqual([])
  })
})
