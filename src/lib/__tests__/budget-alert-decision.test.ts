import { describe, it, expect } from 'vitest'
import { budgetAlertDecision, BUDGET_ALERT_PCT, type SpendRow } from '../../../supabase/functions/_shared/budget-spend.ts'

/** push-budget-alert decides the 90% crossing itself, over every row of the
 *  period — the app's 200-row window can miss older rows of a long period. */

const today = '2026-12-20'
const monthly = { budget_period: 'monthly', monthly_start_date: 1 }
let n = 0
const exp = (amount: number, extra: Partial<SpendRow> = {}): SpendRow => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  amount, transaction_type: 'expense', transaction_date: '2026-12-05', category_id: 'c-food', ...extra,
})
const base = {
  categoryGroups: new Map([['c-food', 'Lifestyle'], ['c-rent', 'Housing']]),
  ringFencedEventIds: new Set<string>(),
  settings: monthly,
  today,
  budget: 30000,
}

describe('budgetAlertDecision', () => {
  it('the line is 90%', () => {
    expect(BUDGET_ALERT_PCT).toBe(90)
  })

  it('crossing: under 90% without the save, at or over with it → send', () => {
    const older = exp(25000)
    const saved = exp(2500, { transaction_date: today })
    const d = budgetAlertDecision({ ...base, rows: [older, saved], savedIds: new Set([saved.id]) })
    expect(d).toEqual({ send: true, spent: 27500, pct: (27500 / 30000) * 100, beforePct: (25000 / 30000) * 100 })
  })

  it('the 200-row case: 250 small December rows the app could not see still count', () => {
    // 250 × ₹100 = ₹25,000 spread across the month — more rows than the app loads.
    const many = Array.from({ length: 250 }, (_, i) => exp(100, { transaction_date: `2026-12-${String(1 + (i % 19)).padStart(2, '0')}` }))
    const saved = exp(2200, { transaction_date: today })
    const d = budgetAlertDecision({ ...base, rows: [...many, saved], savedIds: new Set([saved.id]) })
    expect(d.send).toBe(true)
    expect(d.spent).toBe(27200)
  })

  it('already over before the save → silent', () => {
    const older = exp(28000)
    const saved = exp(500, { transaction_date: today })
    const d = budgetAlertDecision({ ...base, rows: [older, saved], savedIds: new Set([saved.id]) })
    expect(d.send).toBe(false)
    expect(d.beforePct).toBeGreaterThanOrEqual(90)
  })

  it('still under 90% after the save → silent', () => {
    const saved = exp(1000, { transaction_date: today })
    const d = budgetAlertDecision({ ...base, rows: [exp(20000), saved], savedIds: new Set([saved.id]) })
    expect(d).toMatchObject({ send: false, beforePct: null })
  })

  it('a save outside the scope (rent, default Lifestyle-only) can\'t cross the line', () => {
    const rows = [exp(26000), exp(5000, { category_id: 'c-rent', transaction_date: today })]
    const d = budgetAlertDecision({ ...base, rows, savedIds: new Set([rows[1].id]) })
    expect(d.send).toBe(false)                             // 26,000 / 30,000 = 86.7%, rent doesn't count
    expect(d.spent).toBe(26000)
  })

  it('a split save: every leg is excluded for "before"', () => {
    const legA = exp(1500, { transaction_date: today, split_group_id: 'sg' })
    const legB = exp(1500, { transaction_date: today, split_group_id: 'sg' })
    const d = budgetAlertDecision({ ...base, rows: [exp(25000), legA, legB], savedIds: new Set([legA.id, legB.id]) })
    expect(d.send).toBe(true)
    expect(d.beforePct).toBeCloseTo((25000 / 30000) * 100, 5)
  })

  it('an emergency-funded save doesn\'t count toward the crossing', () => {
    const saved = exp(5000, { transaction_date: today, emergency_use: 5000 })
    const d = budgetAlertDecision({ ...base, rows: [exp(25000), saved], savedIds: new Set([saved.id]) })
    expect(d.send).toBe(false)
  })

  it('no saved ids (older app versions): at or over the line → send', () => {
    expect(budgetAlertDecision({ ...base, rows: [exp(28000)], savedIds: new Set() })).toMatchObject({ send: true, beforePct: null })
    expect(budgetAlertDecision({ ...base, rows: [exp(20000)], savedIds: new Set() })).toMatchObject({ send: false })
  })

  it('no budget → never', () => {
    expect(budgetAlertDecision({ ...base, budget: 0, rows: [exp(100)], savedIds: new Set() }).send).toBe(false)
  })
})
