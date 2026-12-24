import { describe, it, expect } from 'vitest'
import type { Commitment, LifeEvent, Savings, Transaction } from '@/types'
import { computeSpendPace, spendPaceFacts, DAYS_PER_MONTH } from './spend-pace'

let n = 0
const tx = (date: string, amount: number, extra: Partial<Transaction> = {}): Transaction =>
  ({ id: `t${++n}`, transaction_date: date, amount, transaction_type: 'expense', description: 'x', category_id: null, ...extra }) as Transaction
const commitment = (name: string, amount: number, frequency: Commitment['frequency'], is_recurring = true, is_active = true) =>
  ({ id: name, name, amount, frequency, is_recurring, is_active }) as Commitment
const saving = (amount: number, frequency: Savings['frequency']) =>
  ({ id: `s${amount}`, amount, frequency, is_recurring: true, is_active: true }) as Savings

const NOW = new Date(2026, 11, 24, 15, 0)  // 24 Dec 2026, the screenshot's day

describe('computeSpendPace', () => {
  it('averages this month over the days so far, not 30', () => {
    const p = computeSpendPace({ transactions: [tx('2026-12-02', 12_000), tx('2026-12-20', 14_504)], now: NOW })
    expect(p.month).toMatchObject({ from: '2026-12-01', to: '2026-12-24', days: 24, spent: 26_504, perDay: 1_104 })
    expect(p.basis).toBe('month')
    expect(p.dayToDayMonthly).toBe(1_104 * DAYS_PER_MONTH)
  })

  it('reports the salary cycle separately from the calendar month', () => {
    const p = computeSpendPace({
      transactions: [tx('2026-11-26', 7_675), tx('2026-12-10', 26_504)],
      cycleStart: new Date(2026, 10, 25), now: NOW,
    })
    expect(p.cycle).toMatchObject({ from: '2026-11-25', days: 30, spent: 34_179, perDay: 1_139 })
    expect(p.month.spent).toBe(26_504)
  })

  it('counts only expenses, net of reimbursements, and keeps ring-fenced life events out', () => {
    const events = [{ id: 'trip', excluded_from_budget: true } as LifeEvent]
    const dinner = tx('2026-12-05', 3_000)
    const p = computeSpendPace({
      transactions: [
        dinner,
        tx('2026-12-06', 2_000, { transaction_type: 'income', reimbursement_for: dinner.id }),  // paid back
        tx('2026-12-07', 9_000, { transaction_type: 'commitment' }),                            // a bill
        tx('2026-12-08', 20_000, { transaction_type: 'credit_card_payment' }),                  // card bill
        tx('2026-12-09', 5_000, { event_id: 'trip' }),                                          // ring-fenced
      ],
      events, now: NOW,
    })
    expect(p.month.spent).toBe(1_000)
    expect(p.oneOffEventSpend).toBe(5_000)
  })

  it('early in the month, plans on last month instead', () => {
    const early = new Date(2026, 11, 3)
    const p = computeSpendPace({ transactions: [tx('2026-11-10', 30_000), tx('2026-12-02', 500)], now: early })
    expect(p.basis).toBe('lastMonth')
    expect(p.lastMonth).toMatchObject({ days: 30, spent: 30_000, perDay: 1_000 })
    expect(p.perDay).toBe(1_000)
  })

  it('adds recurring bills per month, leaves one-offs and inactive ones out, and never adds savings', () => {
    const p = computeSpendPace({
      transactions: [tx('2026-12-10', 24_000)],
      commitments: [
        commitment('Rent', 12_000, 'monthly'), commitment('Insurance', 24_000, 'yearly'),
        commitment('Maid', 1_000, 'weekly'), commitment('Old loan', 5_000, 'monthly', true, false),
        commitment('Fee once', 8_000, null, false),
      ],
      savings: [saving(2_000, 'monthly')],
      now: NOW,
    })
    expect(p.fixedItems.map(f => f.name)).toEqual(['Rent', 'Maid', 'Insurance'])
    expect(p.fixedMonthly).toBe(12_000 + 4_333 + 2_000)
    expect(p.savingsMonthly).toBe(2_000)
    expect(p.monthlyNeed).toBe(1_000 * DAYS_PER_MONTH + p.fixedMonthly)
  })

  it('spendPaceFacts names each period with its days and tells the model not to divide', () => {
    const facts = spendPaceFacts(computeSpendPace({ transactions: [tx('2026-12-10', 26_504)], cycleStart: new Date(2026, 10, 25), now: NOW }))
    expect(facts).toContain('this calendar month (2026-12-01 to 2026-12-24, 24 days): ₹26,504 = ₹1,104/day')
    expect(facts).toContain('this salary cycle (2026-11-25 to 2026-12-24, 30 days)')
    expect(facts).toContain('never divide')
  })
})
