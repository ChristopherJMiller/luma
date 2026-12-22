import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Totals } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { turnUsageDelta } from '../src/usage'

const H = 'claude-haiku-5-5'

/** A result whose running totals are input/output (Spike S6's shapes), plus cache and search fields. */
function result(usage: Record<string, { input: number; output: number; search?: number; cost: number }>, total: number): SDKResultMessage {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: total,
    modelUsage: Object.fromEntries(
      Object.entries(usage).map(([m, u]) => [
        m,
        {
          inputTokens: u.input,
          outputTokens: u.output,
          cacheReadInputTokens: 10 * u.input,
          cacheCreationInputTokens: u.output,
          webSearchRequests: u.search ?? 0,
          costUSD: u.cost,
          contextWindow: 200000,
          maxOutputTokens: 64000,
        },
      ]),
    ),
  } as unknown as SDKResultMessage
}

const totals = (input: number, output: number, cost: number, search = 0): Totals => ({
  models: { [H]: { input, output, cache_read: 10 * input, cache_creation: output, web_search_requests: search, cost_usd: cost } },
  cost_usd: cost,
})

describe('turnUsageDelta', () => {
  it('usage delta subtracts the restored baseline', () => {
    // Clean-close resume: cost-state 3000/300, first result 6000/600.
    const { delta, totals: t } = turnUsageDelta(totals(3000, 300, 0.3), result({ [H]: { input: 6000, output: 600, cost: 0.6 } }, 0.6))
    expect(delta).toEqual(totals(3000, 300, 0.3))
    expect(t).toEqual(totals(6000, 600, 0.6))
  })

  it('SIGKILL resume baseline never yields a negative delta', () => {
    // Killed after turn 4 (10000/1000); the newest cost-state is turn 2's
    // 3000/300, and the CLI restores it: turn 5's result is 8000/800.
    const { delta } = turnUsageDelta(totals(3000, 300, 0.3), result({ [H]: { input: 8000, output: 800, cost: 0.8 } }, 0.8))
    expect(delta).toEqual(totals(5000, 500, 0.5))
  })

  it('no cost-state means a zero baseline', () => {
    // Killed before its first clean close: turn 2's result is 2000/200.
    const { delta } = turnUsageDelta(null, result({ [H]: { input: 2000, output: 200, cost: 0.2 } }, 0.2))
    expect(delta).toEqual(totals(2000, 200, 0.2))
  })

  it('delta counts web_search_requests', () => {
    const { delta } = turnUsageDelta(totals(100, 10, 0.01, 3), result({ [H]: { input: 300, output: 30, search: 11, cost: 0.03 } }, 0.03))
    expect(delta.models[H]?.web_search_requests).toBe(8)
  })

  it('a model new since the baseline counts whole; one that did not change is left out', () => {
    const S = 'claude-sonnet-5-5'
    const { delta } = turnUsageDelta(
      totals(100, 10, 0.01),
      result({ [H]: { input: 100, output: 10, cost: 0.01 }, [S]: { input: 50, output: 5, cost: 0.02 } }, 0.03),
    )
    expect(delta).toEqual({
      models: { [S]: { input: 50, output: 5, cache_read: 500, cache_creation: 5, web_search_requests: 0, cost_usd: 0.02 } },
      cost_usd: 0.02,
    })
  })

  it('a total below its baseline is clamped at zero, never negative', () => {
    const { delta } = turnUsageDelta(totals(5000, 500, 0.5), result({ [H]: { input: 4000, output: 600, cost: 0.6 } }, 0.6))
    expect(delta).toEqual({
      models: { [H]: { input: 0, output: 100, cache_read: 0, cache_creation: 100, web_search_requests: 0, cost_usd: 0.1 } },
      cost_usd: 0.1,
    })
  })
})
