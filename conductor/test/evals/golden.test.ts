import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LinkEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { checkTurn, compileMatch, type GoldenExpect, loadGolden, parseGolden } from '../../src/evals/golden'
import { outcome } from '../../src/evals/harness'
import { REPO_ROOT } from '../int/support'
import { tempDir } from './support'

const usage = (cost: number) => ({ models: {}, cost_usd: cost })
const result = (text: string, cost = 0.001): LinkEvent => ({
  type: 'turn_result',
  sdk_uuid: 'u1',
  content: [{ type: 'text', text }],
  usage: usage(cost),
  totals: usage(cost),
  cost_basis: 'list',
})
const started = (name: string): LinkEvent => ({ type: 'tool_started', tool_use_id: `t_${name}`, name, summary: '' })
const expect0: GoldenExpect = { text_matches: '(?i)canberra', tools_called: [], max_cost_usd: 0.01, remembered_matches: null }

describe('golden tasks', () => {
  it('every shipped task loads (C9), 16 luma and 2 deep-think', () => {
    const tasks = loadGolden([join(REPO_ROOT, 'agents/luma/evals'), join(REPO_ROOT, 'agents/deep-think/evals')])
    expect(tasks.filter((t) => t.agent === 'luma')).toHaveLength(16)
    expect(tasks.filter((t) => t.agent === 'deep-think')).toHaveLength(2)
    expect(tasks.filter((t) => t.agent === 'luma' && t.tier === 'fast')).toHaveLength(13)
    const weather = tasks.find((t) => t.id === 'luma-search-weather')
    expect(weather?.stub_web_search).toEqual([{ title: 'Seattle weather today', url: 'https://weather.example.com/seattle', snippet: 'Seattle: 14C, light rain, wind 10 km/h.' }])
    expect(tasks.find((t) => t.id === 'luma-capital')?.turns[0]?.expect.remembered_matches).toBeNull()
  })

  it('a flat dir is read top-level only, skipping dot entries (a ConfigMap mount)', () => {
    const d = tempDir('flat')
    const task = (id: string) => `id: ${id}\nagent: luma\ntier: fast\nturns:\n  - user: "Hi"\n    expect: {text_matches: 'hi', tools_called: [], max_cost_usd: 0.01, remembered_matches: null}\n`
    writeFileSync(join(d, 'b-two.yaml'), task('b-two'))
    writeFileSync(join(d, 'a-one.yaml'), task('a-one'))
    writeFileSync(join(d, '.hidden.yaml'), task('hidden'))
    writeFileSync(join(d, 'notes.txt'), 'not a task')
    expect(loadGolden([d, join(d, 'missing')]).map((t) => t.id)).toEqual(['a-one', 'b-two'])
    writeFileSync(join(d, 'c-three.yaml'), task('other'))
    expect(() => loadGolden([d])).toThrow(/id other does not match the file name/)
  })

  it('unknown keys, a bad tier, a missing expectation and a bad pattern are errors', () => {
    const base = { id: 'x', agent: 'luma', tier: 'fast', turns: [{ user: 'Hi', expect: { ...expect0 } }] }
    const y = (o: unknown) => JSON.stringify(o)
    expect(parseGolden('x.yaml', y(base)).turns[0]?.expect).toEqual(expect0)
    expect(() => parseGolden('x.yaml', y({ ...base, attachments: [] }))).toThrow(/unknown key attachments/)
    expect(() => parseGolden('x.yaml', y({ ...base, tier: 'turbo' }))).toThrow(/tier turbo/)
    expect(() => parseGolden('x.yaml', y({ ...base, turns: [{ user: 'Hi', expect: { text_matches: 'x', tools_called: [], remembered_matches: null } }] }))).toThrow(
      /max_cost_usd must be a positive number/,
    )
    expect(() => parseGolden('x.yaml', y({ ...base, turns: [] }))).toThrow(/turns is empty/)
    expect(() => parseGolden('x.yaml', y({ ...base, turns: [{ user: 'Hi', expect: { ...expect0, text_matches: '(' } }] }))).toThrow()
  })

  it('(?i) is a case-insensitive pattern, as RE2 reads it', () => {
    expect(compileMatch('(?i)canberra').test('It is Canberra.')).toBe(true)
    expect(compileMatch('canberra').test('It is Canberra.')).toBe(false)
    expect(compileMatch('391').test('17 × 23 = 391')).toBe(true)
    // (?is): s lets . cross the reply's line breaks.
    expect(compileMatch('(?is)monday.*marlow').test('Monday at 9am\nat Marlow')).toBe(true)
    expect(compileMatch('(?i)monday.*marlow').test('Monday at 9am\nat Marlow')).toBe(false)
    expect(() => compileMatch('(?U)a+')).toThrow(/unsupported pattern flags/)
  })
})

describe('checkTurn', () => {
  it('a matching turn passes', () => {
    expect(checkTurn(1, expect0, outcome('turn_1', [result('Canberra.')]), '')).toEqual([])
  })

  it('tools_called compares emitted names: deep-think passes ["deep-think"] and fails ["Agent"]', () => {
    const o = outcome('turn_1', [started('deep-think'), result('Canberra.')])
    expect(checkTurn(1, { ...expect0, tools_called: ['deep-think'] }, o, '')).toEqual([])
    expect(checkTurn(1, { ...expect0, tools_called: ['Agent'] }, o, '')).toEqual(['turn 1: tools called [deep-think], expected [Agent]'])
  })

  it('tools_called [] fails when any tool ran; order and repeats are ignored', () => {
    const o = outcome('turn_1', [started('WebSearch'), started('mcp__luma__remember'), started('WebSearch'), result('Canberra.')])
    expect(checkTurn(1, expect0, o, '')).toEqual(['turn 1: tools called [WebSearch, mcp__luma__remember], expected []'])
    expect(checkTurn(1, { ...expect0, tools_called: ['mcp__luma__remember', 'WebSearch', 'WebSearch'] }, o, '')).toEqual([])
  })

  it('text, cost, profile, errors and a missing result each fail by name, never quoting the reply', () => {
    const o = outcome('turn_1', [{ type: 'error', code: 'upstream_error', retryable: true, detail: 'thinking_binding' }, result('Sydney, a secret reply.', 0.02)])
    expect(checkTurn(2, { ...expect0, remembered_matches: '(?i)penicillin' }, o, 'Likes kites.')).toEqual([
      'turn 2: error upstream_error (thinking_binding)',
      'turn 2: text does not match (?i)canberra',
      'turn 2: cost $0.020000 is over $0.01',
      'turn 2: the profile does not match (?i)penicillin',
    ])
    expect(checkTurn(1, { ...expect0, remembered_matches: '(?i)penicillin' }, outcome('turn_1', [result('Canberra.')]), 'Allergic to Penicillin.')).toEqual([])
    expect(checkTurn(3, expect0, outcome('turn_3', [started('WebSearch')]), '')).toEqual(['turn 3: no turn_result'])
  })
})
