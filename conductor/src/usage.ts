import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ModelUsage, Totals, TurnUsage } from '@luma/protocol'

/**
 * The SDK's per-model usage (a result's `modelUsage`, or a cost-state
 * entry's) as C2's ModelUsage. A field the SDK left out, or that is not a
 * finite number, counts as zero.
 */
export function modelUsageFrom(usage: unknown): Record<string, ModelUsage> {
  const models: Record<string, ModelUsage> = {}
  if (usage === null || typeof usage !== 'object') return models
  for (const [model, raw] of Object.entries(usage as Record<string, unknown>)) {
    const u = (raw ?? {}) as Record<string, unknown>
    models[model] = {
      input: num(u.inputTokens),
      output: num(u.outputTokens),
      cache_read: num(u.cacheReadInputTokens),
      cache_creation: num(u.cacheCreationInputTokens),
      web_search_requests: num(u.webSearchRequests),
      cost_usd: num(u.costUSD),
    }
  }
  return models
}

export function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * P11. A result's usage is the session's running totals in that CLI process;
 * the turn's usage is those totals less the baseline: the previous result's
 * totals, or for a host's first turn the newest cost-state of the transcript
 * the CLI loaded (null = zero, S31). HostSpec.resume.baseline_totals is never
 * the baseline: after a SIGKILL the CLI restores an older cost-state.
 *
 * Each field is clamped at zero, so the delta is never negative, and costs
 * are rounded to 1e-9 USD, so float noise from the subtraction (0.6 - 0.5)
 * does not reach the ledger. A model with nothing new is left out.
 */
export function turnUsageDelta(baseline: Totals | null, r: SDKResultMessage): { delta: TurnUsage; totals: Totals } {
  const totals: Totals = { models: modelUsageFrom(r.modelUsage), cost_usd: num(r.total_cost_usd) }
  const models: Record<string, ModelUsage> = {}
  for (const [model, t] of Object.entries(totals.models)) {
    const b = baseline?.models[model]
    const d: ModelUsage = {
      input: tokens(t.input, b?.input),
      output: tokens(t.output, b?.output),
      cache_read: tokens(t.cache_read, b?.cache_read),
      cache_creation: tokens(t.cache_creation, b?.cache_creation),
      web_search_requests: tokens(t.web_search_requests, b?.web_search_requests),
      cost_usd: usd(t.cost_usd, b?.cost_usd),
    }
    if (Object.values(d).some((v) => v > 0)) models[model] = d
  }
  return { delta: { models, cost_usd: usd(totals.cost_usd, baseline?.cost_usd) }, totals }
}

const tokens = (total: number, base = 0): number => Math.max(0, total - base)
const usd = (total: number, base = 0): number => Math.max(0, Math.round((total - base) * 1e9) / 1e9)
