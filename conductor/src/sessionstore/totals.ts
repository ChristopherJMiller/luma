import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type { Totals } from '@luma/protocol'
import { TOTALS_ENTRY_TYPE } from '../spike-results'
import { modelUsageFrom, num } from '../usage'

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
    return { models: modelUsageFrom(e.modelUsage), cost_usd: num(e.totalCostUSD) }
  }
  return null
}
