import { describe, it, expect } from 'vitest'
import { essentialsWindow, monthlyCommitments, computeMonthlyEssentials, emergencyTarget, emergencyTargetMonths, coverageLabel } from '@/lib/emergency-fund'
import type { Category, Commitment, Group, LifeEvent, Transaction } from '@/types'

// Emergency Fund target and coverage (docs/claude/emergency-fund.md).

const TODAY = new Date(2026, 10, 30)        // 30 Nov 2026 → Aug, Sep, Oct are complete
const GROUPS = [
  { id: 'g-util', name: 'Utilities', type: 'essential' },
  { id: 'g-obl', name: 'Obligations', type: 'commitment' },
  { id: 'g-life', name: 'Lifestyle', type: 'discretionary' },
] as Group[]
const CATS = [
  { id: 'c-rent', name: 'Rent', group_name: 'Obligations' },
  { id: 'c-elec', name: 'Electricity', group_name: 'Utilities' },
  { id: 'c-food', name: 'Dining out', group_name: 'Lifestyle' },
] as Category[]
let n = 0
const tx = (date: string, amount: number, category_id: string | null, extra: Partial<Transaction> = {}): Transaction => ({
  id: `t${++n}`, transaction_date: date, description: 'x', amount, transaction_type: 'expense', category_id,
  from_account_id: 'acc', to_account_id: null, notes: null, created_at: date, ...extra,
}) as Transaction
const base = { categories: CATS, groups: GROUPS, events: [] as LifeEvent[], commitments: [] as Commitment[], today: TODAY }
const monthly9000 = [{ amount: 9000, is_active: true, is_recurring: true, frequency: 'monthly' }] as Commitment[]

describe('essentialsWindow', () => {
  it('the last three complete calendar months, oldest first', () => {
    expect(essentialsWindow(TODAY, '2025-01-01')).toEqual([
      { start: '2026-08-01', end: '2026-08-31' },
      { start: '2026-09-01', end: '2026-09-30' },
      { start: '2026-10-01', end: '2026-10-31' },
    ])
  })
  it('drops months before the first transaction, including a half-tracked one', () => {
    expect(essentialsWindow(TODAY, '2026-09-14').map(w => w.start)).toEqual(['2026-10-01'])
    expect(essentialsWindow(TODAY, '2026-09-01').map(w => w.start)).toEqual(['2026-09-01', '2026-10-01'])
  })
  it('no complete month yet, or no transactions at all → empty', () => {
    expect(essentialsWindow(TODAY, '2026-11-02')).toEqual([])
    expect(essentialsWindow(TODAY, null)).toEqual([])
  })
  it('crosses a year boundary', () => {
    expect(essentialsWindow(new Date(2027, 0, 10), '2020-01-01').map(w => w.start)).toEqual(['2026-10-01', '2026-11-01', '2026-12-01'])
  })
})

describe('monthlyCommitments', () => {
  it('normalises weekly and yearly, skips inactive and one-off', () => {
    const cs = [
      { amount: 12000, is_active: true, is_recurring: true, frequency: 'monthly' as const },
      { amount: 1200, is_active: true, is_recurring: true, frequency: 'yearly' as const },     // 100/mo
      { amount: 300, is_active: true, is_recurring: true, frequency: 'weekly' as const },      // 1,300/mo
      { amount: 9999, is_active: false, is_recurring: true, frequency: 'monthly' as const },
      { amount: 5000, is_active: true, is_recurring: false, frequency: null },
    ]
    expect(monthlyCommitments(cs)).toBe(13400)
  })
})

describe('computeMonthlyEssentials', () => {
  it('averages Needs spend over complete months only (current month and Wants excluded)', () => {
    const rows = [
      tx('2026-08-05', 12000, 'c-rent'), tx('2026-08-20', 1500, 'c-elec'),
      tx('2026-09-05', 12000, 'c-rent'), tx('2026-09-20', 1800, 'c-elec'),
      tx('2026-10-05', 12000, 'c-rent'), tx('2026-10-20', 1700, 'c-elec'),
      tx('2026-10-21', 4000, 'c-food'),                     // Wants
      tx('2026-11-05', 99999, 'c-rent'),                    // current month
      tx('2026-07-05', 99999, 'c-rent'),                    // before the window
    ]
    expect(computeMonthlyEssentials({ ...base, rows, firstTxnDate: '2025-01-01' }))
      .toEqual({ source: 'spending', monthly: 13666.67, months: 3 })
  })
  it('divides by the months actually tracked', () => {
    expect(computeMonthlyEssentials({ ...base, rows: [tx('2026-10-05', 12000, 'c-rent')], firstTxnDate: '2026-09-14' }))
      .toEqual({ source: 'spending', monthly: 12000, months: 1 })
  })
  it('nets reimbursements and skips ring-fenced life events', () => {
    const elec = tx('2026-10-20', 2000, 'c-elec')
    const rows = [
      tx('2026-10-05', 12000, 'c-rent'), elec,
      tx('2026-10-25', 500, null, { transaction_type: 'income', reimbursement_for: elec.id }),
      tx('2026-10-10', 50000, 'c-rent', { event_id: 'ev-wedding' }),
    ]
    const events = [{ id: 'ev-wedding', name: 'Wedding', excluded_from_budget: true }] as unknown as LifeEvent[]
    const r = computeMonthlyEssentials({ ...base, events, rows, firstTxnDate: '2026-10-01' })
    expect(r).toEqual({ source: 'spending', monthly: 13500, months: 1 })
  })
  it('no complete month → commitments estimate; nothing at all → none', () => {
    expect(computeMonthlyEssentials({ ...base, commitments: monthly9000, rows: [], firstTxnDate: '2026-11-02' }))
      .toEqual({ source: 'commitments', monthly: 9000, months: 0 })
    expect(computeMonthlyEssentials({ ...base, rows: [], firstTxnDate: null }))
      .toEqual({ source: 'none', monthly: 0, months: 0 })
  })
  it('complete months with no Needs spend fall back to the estimate rather than a ₹0 target', () => {
    expect(computeMonthlyEssentials({ ...base, commitments: monthly9000, rows: [tx('2026-10-21', 4000, 'c-food')], firstTxnDate: '2025-01-01' }).source)
      .toBe('commitments')
  })
})

describe('emergencyTarget', () => {
  const spending = { source: 'spending' as const, monthly: 18000, months: 3 }
  it('target = months × essentials; coverage rounds down to one decimal', () => {
    const t = emergencyTarget(4131, spending, 3)
    expect(t).toMatchObject({ targetMonths: 3, target: 54000, coverageMonths: 0.2 })
    expect(t.progress).toBeCloseTo(4131 / 54000)
    expect(coverageLabel(t)).toBe('Covers 0.2 of 3 months')
  })
  it('progress caps at 1 once the target is met', () => {
    expect(emergencyTarget(120000, spending, 6)).toMatchObject({ target: 108000, coverageMonths: 6.6, progress: 1 })
  })
  it('defaults to 3 months for a missing or unsupported setting', () => {
    expect(emergencyTargetMonths(null)).toBe(3)
    expect(emergencyTargetMonths(5)).toBe(3)
    expect(emergencyTargetMonths(12)).toBe(12)
  })
  it('no basis → no target, no coverage', () => {
    const t = emergencyTarget(4131, { source: 'none', monthly: 0, months: 0 }, 6)
    expect(t).toMatchObject({ target: null, coverageMonths: null, progress: null })
    expect(coverageLabel(t)).toBeNull()
  })
})
