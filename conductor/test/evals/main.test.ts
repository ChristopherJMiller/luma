import { describe, expect, it } from 'vitest'
import type { GoldenTask } from '../../src/evals/golden'
import { type Case, DEFAULT_EVALS_DIR, goldenTier, parseArgs, plan, run, runCases, UsageError } from '../../src/evals/main'
import type { SuiteContext } from '../../src/evals/replay'
import { newLogger } from '../../src/log'
import { LogCapture } from '../linkcore'

const task = (id: string, tier: GoldenTask['tier']): GoldenTask => ({ id, agent: 'luma', tier, stub_web_search: [], turns: [] })
const NIGHTLY = ['cache.identical', 'cache.cross_conversation', 'ttl.one_hour', 'replay.fresh', 'replay.resumed', 'replay.forked']

describe('evals arguments', () => {
  it('evals-dir defaults to /etc/luma/evals', () => {
    expect(DEFAULT_EVALS_DIR).toBe('/etc/luma/evals')
    expect(parseArgs(['run', '--suite', 'gate'])).toEqual({ suite: 'gate', evalsDirs: ['/etc/luma/evals'] })
    expect(parseArgs(['run', '--evals-dir', '/a', '--suite', 'weekly', '--evals-dir', '/b'])).toEqual({ suite: 'weekly', evalsDirs: ['/a', '/b'] })
  })

  it('takes the gateway and the redirect probe as http(s) URLs', () => {
    expect(parseArgs(['run', '--suite', 'gate', '--gateway', 'http://127.0.0.1:8080/ci', '--redirect-probe', 'https://public.e2e.test/r?to=x'])).toEqual({
      suite: 'gate',
      evalsDirs: ['/etc/luma/evals'],
      gateway: 'http://127.0.0.1:8080/ci',
      redirectProbe: 'https://public.e2e.test/r?to=x',
    })
  })

  it('refuses anything else', () => {
    for (const argv of [
      [],
      ['--suite', 'gate'],
      ['run'],
      ['run', '--suite', 'hourly'],
      ['run', '--suite'],
      ['run', '--suite', '--evals-dir'],
      ['run', '--suite', 'gate', '--verbose'],
      ['run', '--suite', 'gate', '--gateway', 'luma-gateway:8080'],
      ['run', '--suite', 'gate', '--redirect-probe', 'file:///etc/passwd'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError)
    }
  })

  it('--help prints the usage and exits 0 without any configuration', async () => {
    const logs = new LogCapture()
    for (const flag of ['--help', '-h']) {
      const printed: string[] = []
      expect(await run([flag], { env: {}, log: newLogger(logs), out: (t) => printed.push(t) })).toBe(0)
      expect(printed).toEqual(['usage: main.js run --suite nightly|gate|weekly|guard [--evals-dir <dir>]... [--gateway <url>] [--redirect-probe <url>]\n'])
    }
    expect(logs.lines).toEqual([])
    // Anything else still needs a suite and the environment.
    expect(await run(['--help', 'run'], { env: {}, log: newLogger(logs), out: () => {} })).toBe(2)
  })
})

describe('suites', () => {
  const tasks = [task('a-fast', 'fast'), task('b-smart', 'smart'), task('c-fast', 'fast'), task('d-deep', 'deep')]

  it('each suite runs its cases in the spec’s order', () => {
    const ids = (s: Parameters<typeof plan>[0]) => plan(s, tasks).map((c) => c.id)
    expect(ids('nightly')).toEqual(NIGHTLY)
    expect(ids('gate')).toEqual([...NIGHTLY, 'a-fast', 'c-fast', 'guard'])
    expect(ids('weekly')).toEqual(['b-smart', 'compaction.forced'])
    expect(ids('guard')).toEqual(['guard'])
  })

  it('gate needs fast golden tasks and weekly smart ones', () => {
    expect([goldenTier('gate'), goldenTier('weekly'), goldenTier('nightly'), goldenTier('guard')]).toEqual(['fast', 'smart', null, null])
  })

  it('suites are sequential', async () => {
    const events: string[] = []
    let running = 0
    const slow = (id: string, ms: number, fail = false): Case => ({
      id,
      run: async () => {
        running++
        events.push(`start ${id} (${running} running)`)
        await new Promise((ok) => setTimeout(ok, ms))
        running--
        events.push(`end ${id}`)
        if (fail) throw new TypeError('boom')
        return [{ id, passed: true, failures: [], cost_usd: 0.5 }]
      },
    })
    const logs = new LogCapture()
    const results = await runCases([slow('one', 40), slow('two', 5, true), slow('three', 1)], {} as SuiteContext, newLogger(logs))
    expect(events).toEqual(['start one (1 running)', 'end one', 'start two (1 running)', 'end two', 'start three (1 running)', 'end three'])
    // A case that throws is a failed result, and the next case still runs.
    expect(results.map((r) => [r.id, r.passed, r.failures])).toEqual([
      ['one', true, []],
      ['two', false, ['could not run: TypeError']],
      ['three', true, []],
    ])
    // Ids and numbers only.
    for (const e of logs.withMsg('eval case done')) expect(Object.keys(e).sort()).toEqual(['case', 'cost_usd', 'level', 'ms', 'msg', 'passed', 'time'])
    expect(logs.lines.join('\n')).not.toContain('boom')
  })
})
