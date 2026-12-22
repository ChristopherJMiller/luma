import { useAuiState } from '@assistant-ui/react'
import type { BudgetStatus } from '@luma/protocol'
import { errorCopy } from '@/runtime/convert'
import { isLumaExtras } from '@/runtime/useLumaThread'

/** C3 copy for the month's budget: budget_warning past the warning line, budget_exhausted once it is spent. */
export function budgetBanner(b: BudgetStatus | null, locale?: string): string | null {
  if (b === null) return null
  if (b.exhausted) return errorCopy('budget_exhausted', b, locale)
  return b.warn ? errorCopy('budget_warning', b, locale) : null
}

export function BudgetBannerView({ budget }: { budget: BudgetStatus | null }) {
  const copy = budgetBanner(budget)
  if (copy === null) return null
  return (
    <p role="status" className="border-b bg-amber-500/10 px-4 py-2 text-center text-sm text-amber-900 dark:text-amber-200">
      {copy}
    </p>
  )
}

/** The banner for the thread's budget (GET /v1/me, refreshed after each turn's usage). */
export function BudgetBanner() {
  const budget = useAuiState((s) => {
    const x = s.thread.extras
    return isLumaExtras(x) ? x.budget : null
  })
  return <BudgetBannerView budget={budget} />
}
