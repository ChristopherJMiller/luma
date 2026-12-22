import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type { ModelUsage, Totals } from '@luma/protocol'
import { TOTALS_ENTRY_TYPE } from '../spike-results'

/**
 * The totals the CLI restores when it loads this transcript: the newest
 * TOTALS_ENTRY_TYPE ('cost-state') entry's, or null (zero) when there is
 * none. The host's only baseline source (S31, Spike S6). Core's last totals
 * are never used: after a SIGKILL the CLI restores the pre-kill cost-state.
 *
 * A field the CLI left out counts as zero. Spike S catches that drift; until
 * then a zero baseline over-counts the next delta, never under-counts it.
 */
export function totalsFromEntries(entries: SessionStoreEntry[]): Totals | null {
  if (TOTALS_ENTRY_TYPE === null) return null
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as Record<string, unknown>
    if (e.type !== TOTALS_ENTRY_TYPE) continue
    const models: Record<string, ModelUsage> = {}
    const usage = e.modelUsage
    if (usage !== null && typeof usage === 'object') {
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
    }
    return { models, cost_usd: num(e.totalCostUSD) }
  }
  return null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}
