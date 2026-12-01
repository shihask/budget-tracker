import { describe, it, expect } from 'vitest'
import { derive, budgetPeriodStart } from '@/lib/data'
import { iso, TODAY, addDays } from '@/lib/utils'
import type { AppState, Category, Group, LifeEvent, Settings, Transaction, WeeklyBudgetScope } from '@/types'
import { budgetSpent, periodStart } from '../../../supabase/functions/push-budget-alert/spend.ts'

/** push-budget-alert's server-side spend check must count exactly what the
 *  app's budget card counts (derive().weeklySpent): scope, ring-fenced life
 *  events, reimbursements (incl. split groups), emergency use and the period
 *  start. Every case runs the SAME rows through both and compares. */

const CATEGORIES: Category[] = [
  { id: 'c-food', name: 'Food', group_name: 'Lifestyle' },
  { id: 'c-fun', name: 'Fun', group_name: 'Lifestyle' },
  { id: 'c-rent', name: 'Rent', group_name: 'Housing' },
  { id: 'c-adj', name: 'Adjust', group_name: 'Adjustment' },
]
const GROUPS: Group[] = [
  { id: 'g1', name: 'Lifestyle', type: 'discretionary' },
  { id: 'g2', name: 'Housing', type: 'essential' },
]
const EVENTS: LifeEvent[] = [
  { id: 'ev-wed', name: 'Wedding', icon: 'ring', target_amount: 0, start_date: null, end_date: null, excluded_from_budget: true, default_category_id: null, default_account_id: null, status: 'active' },
  { id: 'ev-trip', name: 'Trip', icon: 'plane', target_amount: 0, start_date: null, end_date: null, excluded_from_budget: false, default_category_id: null, default_account_id: null, status: 'active' },
]

const d = (offset: number) => iso(addDays(TODAY, offset))
let n = 0
const tx = (amount: number, extra: Partial<Transaction> = {}): Transaction => ({
  id: `t${++n}`, transaction_date: d(0), description: 'x', amount, transaction_type: 'expense',
  category_id: 'c-food', from_account_id: 'a1', to_account_id: null, notes: null,
  created_at: `2026-01-01T00:00:${String(n).padStart(2, '0')}Z`, ...extra,
})

// A mix that exercises every rule, all within the last ~40 days.
function rows(): Transaction[] {
  n = 0
  const plain = tx(1200)                                        // t1 plain lifestyle
  const rent = tx(800, { category_id: 'c-rent' })               // t2 other group
  const wedding = tx(35000, { event_id: 'ev-wed' })             // t3 ring-fenced
  const trip = tx(500, { event_id: 'ev-trip' })                 // t4 event that counts
  const reimbursed = tx(1000)                                   // t5
  const splitA = tx(300, { split_group_id: 'sg1', category_id: 'c-fun' })                     // t6
  const splitB = tx(108, { split_group_id: 'sg1', category_id: 'c-fun', from_account_id: 'a2' }) // t7
  const funded = tx(3000, { emergency_use: 3000 })              // t8 fully funded
  const partly = tx(6000, { emergency_use: 4131 })              // t9 partly funded
  const both = tx(2000, { emergency_use: 500, category_id: 'c-fun' }) // t10 funded + reimbursed
  const r = (target: string, amount: number, date = d(0)): Transaction =>
    tx(amount, { transaction_type: 'income', category_id: null, reimbursement_for: target, transaction_date: date })
  return [
    plain, rent, wedding, trip, reimbursed, splitA, splitB, funded, partly, both,
    r(reimbursed.id, 400, d(3)),                                // refund dated later
    r(splitA.id, 200),                                          // refund on the split anchor
    r(both.id, 1700),                                           // 2000 - 1700 = 300 net, minus 500 funded → 0
    tx(250, { category_id: 'c-adj' }),                          // adjustment group
    tx(90, { transaction_type: 'commitment' }),                 // not an expense
    tx(700, { transaction_date: d(-1) }),
    tx(650, { transaction_date: d(-6) }),
    tx(610, { transaction_date: d(-9) }),
    tx(590, { transaction_date: d(-20) }),
    tx(570, { transaction_date: d(-35) }),
    tx(330, { transaction_date: d(2) }),                        // future-dated
    ...mixedSplit(r),
  ]
}

// A split whose legs sit in different groups: the refund's spread decides how
// much lands inside a Lifestyle-only scope (400 × 600/1000 = 240 on the food leg).
function mixedSplit(r: (target: string, amount: number) => Transaction): Transaction[] {
  const food = tx(600, { split_group_id: 'sg2', category_id: 'c-food' })
  const rent = tx(400, { split_group_id: 'sg2', category_id: 'c-rent', from_account_id: 'a2' })
  return [food, rent, r(food.id, 400)]
}

function state(txns: Transaction[], settings: Partial<Settings>): AppState {
  return {
    accounts: [{ id: 'a1', name: 'Bank', type: 'bank', current_balance: 100000, is_active: true }],
    categories: CATEGORIES, groups: GROUPS, credit_cards: [],
    settings: {
      id: 's1', weekly_budget: 5000, emergency_fund: 0, salary_date: null,
      track_credit_cards: false, track_borrowings: true, autopilot_enabled: false,
      budget_mode: 'manual', income_pattern: 'monthly', monthly_salary: 50000,
      weekly_budget_scope: null, ...settings,
    } as Settings,
    forecast_settings: { id: 'f1', enabled: false, days: 30, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' },
    budget_strategy_settings: { id: 'b1', budget_strategy: 'none', custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' },
    commitments: [], borrowings: [], transactions: txns,
    goals: [], goal_contributions: [], user_achievements: [], habits: [],
    savings: [], planned_expenses: [], events: EVENTS, masters: [],
  }
}

function server(txns: Transaction[], settings: Partial<Settings>): number {
  return budgetSpent({
    rows: txns.map(t => ({ ...t })),
    categoryGroups: new Map(CATEGORIES.map(c => [c.id, c.group_name ?? ''])),
    ringFencedEventIds: new Set(EVENTS.filter(e => e.excluded_from_budget).map(e => e.id)),
    settings: {
      budget_period: settings.budget_period, weekly_start_day: settings.weekly_start_day,
      monthly_start_date: settings.monthly_start_date, weekly_budget_scope: settings.weekly_budget_scope,
    },
    today: iso(TODAY),
  })
}

const SCOPES: [string, WeeklyBudgetScope | null][] = [
  ['default (Lifestyle)', null],
  ['empty scope', { groups: [], categoryIds: [], transactionIds: [] }],
  ['groups', { groups: ['Lifestyle', 'Housing'], categoryIds: [], transactionIds: [] }],
  ['categories', { groups: [], categoryIds: ['c-fun', 'c-adj'], transactionIds: [] }],
  ['transaction ids', { groups: [], categoryIds: [], transactionIds: ['t1', 't3', 't2'] }],
  ['mixed', { groups: ['Housing'], categoryIds: ['c-food'], transactionIds: ['t8', 't10'] }],
]
const PERIODS: Partial<Settings>[] = [
  { budget_period: 'daily' },
  { budget_period: 'weekly' },
  ...[0, 1, 3, 6].map(w => ({ budget_period: 'weekly' as const, weekly_start_day: w })),
  { budget_period: 'monthly' },
  ...[1, 5, 15, 28, 31].map(m => ({ budget_period: 'monthly' as const, monthly_start_date: m })),
]

describe('push-budget-alert spend = app budget card spend', () => {
  for (const [label, scope] of SCOPES) {
    for (const p of PERIODS) {
      it(`${label} · ${JSON.stringify(p)}`, () => {
        const settings = { ...p, weekly_budget_scope: scope }
        const txns = rows()
        const client = derive(state(txns, settings)).weeklySpent
        expect(server(txns, settings)).toBeCloseTo(client, 2)
      })
    }
  }

  it('the fixture really exercises the rules (daily, default scope)', () => {
    // Today, Lifestyle only: 1200 + 500 (trip) + 600 (1000 − 400) + 208 (408 − 200)
    // + 0 (funded) + 1869 (6000 − 4131) + 0 (2000 − 1700 − 500 → 0) + 330? no: future
    // rows are dated d(2), not today, but count (no upper bound) → + 330.
    // Plus the mixed split's food leg: 600 − 240 = 360.
    expect(server(rows(), { budget_period: 'daily' })).toBe(1200 + 500 + 600 + 208 + 0 + 1869 + 0 + 330 + 360)
  })
})

describe('periodStart = budgetPeriodStart', () => {
  for (const p of PERIODS) {
    it(JSON.stringify(p), () => {
      expect(periodStart(iso(TODAY), p)).toBe(iso(budgetPeriodStart(state([], p))))
    })
  }
  it('rolls back across month and year ends', () => {
    expect(periodStart('2027-01-03', { budget_period: 'monthly', monthly_start_date: 15 })).toBe('2026-12-15')
    expect(periodStart('2026-12-01', { budget_period: 'weekly', weekly_start_day: 1 })).toBe('2026-11-30')
    expect(periodStart('2027-01-01', { budget_period: 'weekly', weekly_start_day: 1 })).toBe('2026-12-28')
  })
})
