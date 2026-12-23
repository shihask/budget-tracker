import { describe, it, expect } from 'vitest'
import { journeyData, derive } from '@/lib/data'
import { calcGoalStatus, calcGoalForecast, calcGoalMomentum, acceptsFreeformContribution } from '@/lib/goals'
import { generateGoalNotifications } from '@/lib/notification-engine'
import { iso, TODAY } from '@/lib/utils'
import type { AppState, Goal, GoalContribution, Transaction } from '@/types'
import { mergeContributionWindows, CONTRIBUTION_WINDOW } from '../lib/contributions'

const NOW_ISO = new Date().toISOString()
const goal = (over: Partial<Goal>): Goal => ({
  id: 'g1', name: 'Bike', goal_type: 'purchase', goal_amount: 60000, current_saved: 15000,
  monthly_target: 5000, target_date: '2027-12-01', created_at: '2026-06-01T00:00:00Z', is_active: true, ...over,
})
const contrib = (id: string, goal_id: string, amount: number, source: GoalContribution['source'] = 'manual', created_at = NOW_ISO): GoalContribution =>
  ({ id, goal_id, amount, source, created_at })
const txn = (id: string, type: Transaction['transaction_type'], description: string, amount: number): Transaction => ({
  id, transaction_date: iso(TODAY), description, amount, transaction_type: type, category_id: null,
  from_account_id: 'acc-1', to_account_id: null, notes: null, created_at: iso(TODAY),
})

function makeState(goals: Goal[], contributions: GoalContribution[], transactions: Transaction[] = []): AppState {
  return {
    accounts: [{ id: 'acc-1', name: 'Bank', type: 'bank', current_balance: 100000, is_active: true }],
    categories: [], groups: [], credit_cards: [],
    settings: {
      id: 's1', weekly_budget: 5000, emergency_fund: 0, salary_date: null,
      track_credit_cards: false, track_borrowings: true, autopilot_enabled: false,
      budget_period: 'monthly', monthly_start_date: 1, budget_mode: 'manual', income_pattern: 'monthly', monthly_salary: 50000,
    },
    forecast_settings: { id: 'f1', enabled: false, days: 30, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' },
    budget_strategy_settings: { id: 'b1', budget_strategy: 'none', custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' },
    commitments: [], borrowings: [], transactions, goals, goal_contributions: contributions,
    user_achievements: [], habits: [], savings: [], planned_expenses: [], events: [], masters: [],
  }
}

const challenge = goal({
  id: 'c1', name: '100-Cell', goal_type: 'savings_challenge', goal_amount: 101000, current_saved: 60,
  monthly_target: 8753.33, target_date: null, challenge_cell_count: 100, cells_per_week: 2,
  challenge_start_paise: 2000, challenge_increment_paise: 2000, challenge_start_date: '2026-12-01',
})

describe('monthly reporting keeps challenge activity, labelled as an earmark', () => {
  it('saved breakdown and replay include challenge cells; movement vs earmark is explicit', () => {
    const s = makeState([goal({}), challenge], [
      contrib('a', 'g1', 500),
      contrib('b', 'c1', 20, 'savings_challenge'),
      contrib('c', 'c1', 40, 'savings_challenge'),
    ], [txn('t1', 'savings_contribution', 'SIP', 2000)])
    const j = journeyData(s)
    expect(j.savedBreakdown).toEqual([
      { name: 'SIP', amount: 2000, kind: 'movement' },
      { name: 'Bike', amount: 500, kind: 'earmark' },
      { name: '100-Cell', amount: 60, kind: 'earmark' },
    ])
    expect(j.rootsTotal).toBe(2000 + 500 + 60)
    expect(j.replayEvents.filter(e => e.eventType === 'goal').map(e => e.amount).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([20, 40, 500])
    expect(j.replayEvents.filter(e => e.eventType === 'savings')).toHaveLength(1)
  })
  it('same amounts and order as before for a user without challenges', () => {
    const s = makeState([goal({})], [contrib('a', 'g1', 500), contrib('b', 'g1', 700)], [txn('t1', 'savings_contribution', 'SIP', 900)])
    const j = journeyData(s)
    expect(j.savedBreakdown.map(i => [i.name, i.amount])).toEqual([['Bike', 1200], ['SIP', 900]])
  })
  it('a transaction and a goal with the same name stay two rows', () => {
    const s = makeState([goal({ name: 'SIP' })], [contrib('a', 'g1', 500)], [txn('t1', 'savings_contribution', 'SIP', 900)])
    expect(journeyData(s).savedBreakdown).toHaveLength(2)
  })
  it('earmarks never change balances or spend', () => {
    const base = makeState([goal({})], [])
    const withChallenge = makeState([goal({}), challenge], [contrib('b', 'c1', 20, 'savings_challenge')])
    const a = derive(base), b = derive(withChallenge)
    expect(b.actualBalance).toBe(a.actualBalance)
    expect(b.weeklySpent).toBe(a.weeklySpent)
  })
})

describe('contribution windows', () => {
  it('250 old goal rows + 150 challenge rows → 200 + 150, the non-challenge window unchanged', () => {
    const t = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()
    const base = Array.from({ length: 250 }, (_, i) => contrib(`g${i}`, 'g1', 10, 'manual', t(i)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, CONTRIBUTION_WINDOW)   // what the .limit(200) query returns
    const ch = Array.from({ length: 150 }, (_, i) => contrib(`c${i}`, 'c1', 20, 'savings_challenge', t(1000 + i)))
    const merged = mergeContributionWindows(base, ch)
    expect(merged).toHaveLength(350)
    expect(merged.filter(c => c.source !== 'savings_challenge')).toEqual(base)
    expect(merged.every((c, i) => i === 0 || merged[i - 1].created_at >= c.created_at)).toBe(true)
  })
  it('dedupes by id (an RPC replay hands back rows already present)', () => {
    const a = contrib('x', 'c1', 20, 'savings_challenge')
    expect(mergeContributionWindows([a], [a])).toHaveLength(1)
  })
  it('momentum for an ordinary goal ignores challenge rows', () => {
    const rows = [contrib('a', 'g1', 500), contrib('b', 'c1', 20, 'savings_challenge')]
    const m = calcGoalMomentum('g1', rows)
    expect([m.totalContribs, m.manualTotal, m.thisMonthTotal]).toEqual([1, 500, 500])
  })
})

describe('existing goal types unchanged', () => {
  it('calcGoalStatus / calcGoalForecast still use the deadline for dated goals', () => {
    const g = goal({ created_at: new Date(Date.now() - 3 * 30.44 * 86_400_000).toISOString() })
    const st = calcGoalStatus(g)
    expect(st.isComplete).toBe(false)
    expect(st.monthsRemaining).toBeGreaterThan(0)
    expect(calcGoalForecast(g).requiredPace).not.toBeNull()
  })
  it('a goal without a deadline gets no required pace and no extra-needed figure', () => {
    const st = calcGoalStatus(challenge)
    expect(st.monthsRemaining).toBe(0)
    expect(st.extraNeeded).toBeUndefined()
    expect(calcGoalForecast(challenge).requiredPace).toBeNull()
  })
  it('free-form contributions: every old type yes, savings challenge no', () => {
    for (const t of ['purchase', 'savings', 'event'] as const) expect(acceptsFreeformContribution({ goal_type: t })).toBe(true)
    expect(acceptsFreeformContribution({ goal_type: 'savings_challenge' })).toBe(false)
  })
  it('goal notifications skip challenges but still fire for ordinary goals', () => {
    const done = goal({ id: 'g2', current_saved: 60000 })
    const ids = generateGoalNotifications(makeState([done, { ...challenge, current_saved: 101000 }], []), {} as never).map(n => n.id)
    expect(ids).toContain('goal_g2_reached')
    expect(ids.some(id => id.includes('c1'))).toBe(false)
  })
})
