// @vitest-environment happy-dom
import type { BudgetStatus } from '@luma/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { BudgetBannerView, budgetBanner } from '@/components/BudgetBanner'
import { render, textOf } from './dom'

afterEach(() => {
  document.body.innerHTML = ''
})

const budget = (o: Partial<BudgetStatus>): BudgetStatus => ({ spent_usd: 24, cap_usd: 30, ratio: 0.8, warn: true, exhausted: false, resets_at: '2027-01-01T12:00:00Z', ...o })

describe('budget banner', () => {
  it('warns with C3 budget_warning, and says when an exhausted budget comes back', async () => {
    expect(budgetBanner(null)).toBeNull()
    expect(budgetBanner(budget({ ratio: 0.5, warn: false }))).toBeNull()
    expect(budgetBanner(budget({ ratio: 0.834 }))).toBe("Luma has used 83% of this month's budget.")
    expect(budgetBanner(budget({ ratio: 1, exhausted: true }), 'en-US')).toBe("Luma has used this month's budget. It will be back on January 1, 2027.")
    const { el } = await render(<BudgetBannerView budget={budget({})} />)
    expect([textOf(el), el.querySelector('[role=status]') !== null]).toEqual(["Luma has used 80% of this month's budget.", true])
    const none = await render(<BudgetBannerView budget={budget({ warn: false })} />)
    expect(none.el.innerHTML).toBe('')
  })
})
