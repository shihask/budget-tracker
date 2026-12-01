import { describe, it, expect } from 'vitest'
import { derive, weeklyTrend } from '@/lib/data'
import { computeChallenge } from '@/lib/challenge'
import { budgetSpend, spendAmount } from '@/lib/reimbursements'
import { iso, TODAY } from '@/lib/utils'
import type { AppState, Category, Group, Transaction } from '@/types'

/** Emergency-funded spend (transactions.emergency_use, maintained by the
 *  database) stays out of the Spending Budget and the Daily Challenge, and
 *  nowhere else (docs/claude/emergency-fund.md). Running example: weekly budget
 *  ₹5,000, ₹1,200 ordinary spend this week, a ₹3,000 hospital bill. */

const CATEGORIES: Category[] = [{ id: 'cat-food', name: 'Food', group_name: 'Lifestyle' }]
const GROUPS: Group[] = [{ id: 'g-lifestyle', name: 'Lifestyle', type: 'discretionary' }]

const expense = (id: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({
  id, transaction_date: iso(TODAY), description: id, amount, transaction_type: 'expense',
  category_id: 'cat-food', from_account_id: 'acc-1', to_account_id: null, notes: null,
  created_at: iso(TODAY), ...extra,
})

function makeState(transactions: Transaction[]): AppState {
  return {
    accounts: [{ id: 'acc-1', name: 'Bank', type: 'bank', current_balance: 100000, is_active: true }],
    categories: CATEGORIES, groups: GROUPS, credit_cards: [],
    settings: {
      id: 's1', weekly_budget: 5000, emergency_fund: 0, salary_date: null,
      track_credit_cards: false, track_borrowings: true, autopilot_enabled: false,
      budget_period: 'monthly', monthly_start_date: 1, budget_mode: 'manual',
      income_pattern: 'monthly', monthly_salary: 50000, weekly_budget_scope: null,
    },
    forecast_settings: { id: 'f1', enabled: false, days: 30, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' },
    budget_strategy_settings: { id: 'b1', budget_strategy: 'none', custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' },
    commitments: [], borrowings: [], transactions,
    goals: [], goal_contributions: [], user_achievements: [], habits: [],
    savings: [], planned_expenses: [], events: [], masters: [],
  }
}

describe('budgetSpend', () => {
  it('no use → the net spend', () => {
    expect(budgetSpend(expense('a', 1200))).toBe(1200)
  })
  it('fully covered → 0; partly covered → the rest', () => {
    expect(budgetSpend(expense('a', 3000, { emergency_use: 3000 }))).toBe(0)
    expect(budgetSpend(expense('a', 6000, { emergency_use: 4131 }))).toBe(1869)
  })
  it('stacks with a reimbursement, never below 0', () => {
    expect(budgetSpend({ ...expense('a', 10000, { emergency_use: 6000 }), net_amount: 6000 })).toBe(0)
    expect(budgetSpend({ ...expense('a', 10000, { emergency_use: 10000 }), net_amount: 6000 })).toBe(0)
    expect(budgetSpend({ ...expense('a', 10000, { emergency_use: 2000 }), net_amount: 6000 })).toBe(4000)
  })
  it('paise-exact, and a numeric string from the API still subtracts', () => {
    expect(budgetSpend(expense('a', 100.3, { emergency_use: 100.1 }))).toBe(0.2)
    expect(budgetSpend(expense('a', 500, { emergency_use: '200' as unknown as number }))).toBe(300)
  })
  it('spendAmount is untouched (analytics keep the full amount)', () => {
    expect(spendAmount(expense('a', 3000, { emergency_use: 3000 }))).toBe(3000)
  })
})

describe('weekly budget', () => {
  const ordinary = expense('groceries', 1200)
  it('a fully funded bill leaves weekly spent at 1,200', () => {
    const d = derive(makeState([ordinary, expense('hospital', 3000, { emergency_use: 3000 })]))
    expect(d.weeklySpent).toBe(1200)
    expect(d.weeklyRemaining).toBe(3800)
  })
  it('without the fund it counts in full', () => {
    expect(derive(makeState([ordinary, expense('hospital', 3000)])).weeklySpent).toBe(4200)
  })
  it('clamped use: only the uncovered 1,869 counts', () => {
    expect(derive(makeState([ordinary, expense('hospital', 6000, { emergency_use: 4131 })])).weeklySpent).toBe(3069)
  })
  it('the trend chart agrees with the budget card', () => {
    const points = weeklyTrend(makeState([ordinary, expense("hospital", 3000, { emergency_use: 3000 })]))
    const today = points[points.length - 1]
    expect(today.value).toBe(1200)
  })
  it('balances are untouched: actual balance reads accounts, not budget spend', () => {
    const d = derive(makeState([ordinary, expense('hospital', 3000, { emergency_use: 3000 })]))
    expect(d.actualBalance).toBe(100000)
  })
})

describe('Daily Challenge', () => {
  it("today's spend leaves the funded part out", () => {
    const funded = makeState([expense('groceries', 400), expense('hospital', 3000, { emergency_use: 3000 })])
    const plain = makeState([expense('groceries', 400), expense('hospital', 3000)])
    expect(computeChallenge(funded, 'easy', derive(funded).realFreeMoney).spentToday).toBe(400)
    expect(computeChallenge(plain, 'easy', derive(plain).realFreeMoney).spentToday).toBe(3400)
  })
})
