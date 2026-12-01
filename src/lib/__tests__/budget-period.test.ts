import { describe, it, expect } from 'vitest'
import { periodLength, weekShareOfBudget, budgetPace, periodStart } from '../../../supabase/functions/_shared/budget-spend.ts'

/** The weekly summary and the financial coach for non-weekly budgets
 *  (supabase/functions/_shared/budget-spend.ts). */

const monthly = (from = 1) => ({ budget_period: 'monthly', monthly_start_date: from })

describe('periodLength', () => {
  it('daily 1, weekly 7', () => {
    expect(periodLength('2026-12-01', { budget_period: 'daily' })).toBe(1)
    expect(periodLength('2026-12-01', { budget_period: 'weekly', weekly_start_day: 3 })).toBe(7)
  })
  it('calendar months', () => {
    expect(periodLength('2026-12-15', monthly())).toBe(31)
    expect(periodLength('2027-02-10', monthly())).toBe(28)
    expect(periodLength('2028-02-10', monthly())).toBe(29)
  })
  it('a month that starts on the 15th runs to the 14th', () => {
    expect(periodLength('2026-12-20', monthly(15))).toBe(31)   // 15 Dec → 14 Jan
    expect(periodLength('2027-01-10', monthly(15))).toBe(31)   // 15 Dec → 14 Jan
    expect(periodLength('2027-02-20', monthly(15))).toBe(28)   // 15 Feb → 14 Mar
  })
  it('always ends exactly where periodStart moves on', () => {
    for (const day of ['2026-12-01', '2027-01-31', '2027-02-28', '2027-03-30']) {
      for (const s of [monthly(1), monthly(28), monthly(31), { budget_period: 'weekly', weekly_start_day: 0 }]) {
        const start = periodStart(day, s)
        const len = periodLength(day, s)
        const d = new Date(start + 'T00:00:00Z')
        const last = new Date(d.getTime() + (len - 1) * 86_400_000).toISOString().slice(0, 10)
        const next = new Date(d.getTime() + len * 86_400_000).toISOString().slice(0, 10)
        expect(periodStart(last, s)).toBe(start)
        expect(periodStart(next, s)).not.toBe(start)
      }
    }
  })
})

describe('weekShareOfBudget', () => {
  it('weekly as is, daily × 7', () => {
    expect(weekShareOfBudget(5000, { budget_period: 'weekly' }, '2026-11-30')).toBe(5000)
    expect(weekShareOfBudget(5000, {}, '2026-11-30')).toBe(5000)
    expect(weekShareOfBudget(700, { budget_period: 'daily' }, '2026-11-30')).toBe(4900)
  })
  it('monthly × 7 / days in that month period', () => {
    expect(weekShareOfBudget(31000, monthly(), '2026-12-07')).toBe(7000)   // December: 31 days
    expect(weekShareOfBudget(28000, monthly(), '2027-02-07')).toBe(7000)   // February: 28 days
    expect(weekShareOfBudget(30000, monthly(), '2026-11-30')).toBe(7000)   // November: 30 days
  })
})

describe('budgetPace', () => {
  it('daily budget: no pace', () => {
    expect(budgetPace(500, 700, '2026-12-02', { budget_period: 'daily' })).toBeNull()
  })
  it('no budget: no pace', () => {
    expect(budgetPace(500, 0, '2026-12-02', monthly())).toBeNull()
  })
  it('monthly: day 10 of 31, ₹12,000 of ₹30,000', () => {
    const p = budgetPace(12000, 30000, '2026-12-10', monthly())!
    expect(p.elapsed).toBe(10)
    expect(p.length).toBe(31)
    expect(p.pct).toBeCloseTo(40, 5)
    expect(p.progress).toBeCloseTo(32.26, 2)
    expect(p.projected).toBeCloseTo(37200, 5)   // 1,200/day × 31
  })
  it('weekly (Monday start): Wednesday is day 3 of 7', () => {
    const p = budgetPace(3000, 5000, '2026-12-02', { budget_period: 'weekly', weekly_start_day: 1 })!
    expect(p.elapsed).toBe(3)
    expect(p.projected).toBeCloseTo(7000, 5)
  })
  it('monthly from the 15th: 2 Jan is day 19 of 31', () => {
    const p = budgetPace(19000, 31000, '2027-01-02', monthly(15))!
    expect(p.elapsed).toBe(19)
    expect(p.length).toBe(31)
    expect(p.projected).toBeCloseTo(31000, 5)
  })
})
