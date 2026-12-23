// All seed data removed — everything loads from Supabase.
// This file only contains pure calculation functions (no data).

import type { AppState, DerivedMetrics, TrendPoint, BarPoint, CatPoint, TimelineDayPoint, TimelineLane, MonthTimelineData, JourneyData, JourneyMilestone, JourneyReplayEvent, JourneyHealthItem, JourneyFlowItem } from '@/types'
import { TODAY, iso, localIso, addDays, getWeekStart, getMonthStart } from '@/lib/utils'
import { ADJUSTMENT_GROUP } from '@/lib/constants'
import { getIncomePattern } from '@/lib/income-pattern'
import { getCurrentFinancialCycle } from '@/lib/financial-cycle'
import { getCurrentBalance, getOpeningBalanceForMonth, getClosingBalanceForMonth } from '@/lib/account-balance'
import { getRemainingObligations } from '@/lib/obligations'
import { buildCashFlowForecast, summarizeCashFlow } from '@/lib/cashflow'
import { estimateHistoricalDailyIncome, calculateAvgDailySpending, calculateSafeUntilDays, calculateTodaySummary, calculateWeekSummary } from '@/lib/variable-income'
import { ringFencedEventIds, countsTowardBudget } from '@/lib/events'
import { forSpendAnalytics, spendAmount, budgetSpend, isReimbursement } from '@/lib/reimbursements'

// System transactions (opening_balance, balance_adjustment) must never count as real income/expense.
// Also covers legacy transactions created before the dedicated types existed (category-group fallback).
export const isSystemTx = (t: AppState['transactions'][0], catMap: ReturnType<typeof catById>) =>
  t.transaction_type === 'opening_balance' ||
  t.transaction_type === 'balance_adjustment' ||
  t.transaction_type === 'credit_card_payment' ||
  t.transaction_type === 'cc_opening_balance' ||
  t.transaction_type === 'cc_balance_adjustment' ||
  catMap[t.category_id ?? '']?.group_name === ADJUSTMENT_GROUP

/** @deprecated Use isSystemTx */
export const isAdjustmentTx = isSystemTx

export const catById = (categories: AppState['categories']) =>
  Object.fromEntries(categories.map(c => [c.id, c]))

export const WEEK_START = getWeekStart(TODAY)
export const MONTH_START = getMonthStart(TODAY)

const isLifestyle = (t: AppState['transactions'][0], catMap: ReturnType<typeof catById>) =>
  t.transaction_type === 'expense' && catMap[t.category_id!]?.group_name === 'Lifestyle'

// Exported for Mint's weekly breakdown, which must count exactly what the
// Spending Budget counts.
export function makeScopeFilter(state: AppState) {
  const scope = state.settings.weekly_budget_scope
  const hasGroupOrCat = scope && (scope.groups.length > 0 || scope.categoryIds.length > 0)
  const hasTxn = scope && scope.transactionIds && scope.transactionIds.length > 0
  // Ring-fenced life-event spend never counts toward pacing, whichever branch
  // below applies — including the default one, which is the easy miss.
  const ringFenced = ringFencedEventIds(state.events)

  if (!hasGroupOrCat && !hasTxn) {
    return (t: AppState['transactions'][0], catMap: ReturnType<typeof catById>) =>
      countsTowardBudget(t, ringFenced) && isLifestyle(t, catMap)
  }

  return (t: AppState['transactions'][0], catMap: ReturnType<typeof catById>) => {
    if (t.transaction_type !== 'expense') return false
    if (isSystemTx(t, catMap)) return false   // never count system transactions as spending
    if (!countsTowardBudget(t, ringFenced)) return false
    if (hasTxn && scope!.transactionIds.includes(t.id)) return true
    if (!hasGroupOrCat) return false
    const cat = catMap[t.category_id ?? '']
    return (scope!.groups.length > 0 && scope!.groups.includes(cat?.group_name ?? '')) ||
           (scope!.categoryIds.length > 0 && scope!.categoryIds.includes(t.category_id ?? ''))
  }
}

// Start of the current Spending Budget period (daily / weekly / monthly) — the
// window weeklySpent is measured over. Shared so Mint measures the same window.
export function budgetPeriodStart(state: AppState): Date {
  const period = state.settings.budget_period ?? 'weekly'
  return period === 'daily'
    ? new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate())
    : period === 'monthly'
    ? getMonthStart(TODAY, state.settings.monthly_start_date ?? 1)
    : getWeekStart(TODAY, state.settings.weekly_start_day ?? 1)
}

export function derive(state: AppState): DerivedMetrics {
  const catMap = catById(state.categories)
  const actualBalance = getCurrentBalance(state)
  const emergencyFund = state.settings.emergency_fund
  const availableBalance = actualBalance - emergencyFund
  const now = new Date()
  const cycle = getCurrentFinancialCycle(state)
  const obligations = getRemainingObligations(state, cycle)
  const remainingCommitments = obligations.total

  // Real Free Money comes from the day-by-day cash flow forecast (the same engine
  // Affordability/Forecast/Notifications/AI already use) instead of a cycle-bucket
  // sum, so an obligation only reduces it if it's actually due before the next
  // income arrives, not just because it's active this cycle.
  const forecast = buildCashFlowForecast(state, { availableBalance, financialCycle: cycle } as DerivedMetrics)
  const cashFlowSummary = summarizeCashFlow(forecast)
  const realFreeMoney = cashFlowSummary.realFreeMoney

  const weeklyBudget = state.settings.weekly_budget
  const matchesScope = makeScopeFilter(state)
  const periodStart = budgetPeriodStart(state)
  // Reimbursed spend is netted off here and at every other sum below. Note the
  // discipline line: getCurrentBalance() and buildCashFlowForecast() above keep
  // receiving the RAW state, because the money really did leave the account and
  // really did come back. Only the spend sums read the normalized list.
  const spendTxns = forSpendAnalytics(state.transactions)
  const weeklySpent = spendTxns
    .filter(t => matchesScope(t, catMap) && new Date(t.transaction_date) >= periodStart)
    .reduce((s, t) => s + budgetSpend(t), 0)
  const weeklyRemaining = weeklyBudget - weeklySpent
  const weeklyPct = weeklyBudget ? (weeklySpent / weeklyBudget) * 100 : 0

  // Financial Cycle — income-driven (auto budget mode)
  const pattern = getIncomePattern(state.settings)
  let cycleSpent = 0, cycleRemaining = realFreeMoney, cycleStartFreeMoney = realFreeMoney
  let cycleTrackingReady = false
  let cashHealth: import('@/types').CashHealthStatus | undefined
  let safeDailySpend = 0, safeWeeklySpend = 0
  let cycleDaysLeft = 0, cycleWeeksLeft = 0

  if (pattern === 'monthly' || pattern === 'weekly') {
    cycleDaysLeft = cycle.daysRemaining
    cycleWeeksLeft = cycle.weeksRemaining

    // Independent of Budget Progress (the frozen cycle % below): whether the user
    // can safely spend right now, based purely on live realFreeMoney. A user can be
    // on-track with their cycle budget but still have a cash shortfall if
    // commitments (savings, repayments) currently exceed their spendable balance.
    // Single source of truth for cash-health copy/tone — consumed by HeroWeekly's
    // banner and by generateCashHealthNotifications(), so both stay in sync.
    cashHealth = realFreeMoney > 0
      ? { status: 'healthy', tone: 'positive', message: 'Cash Available', description: 'You have spendable Free Money available for this cycle.' }
      : { status: 'shortfall', tone: 'critical', message: 'Cash Shortfall', description: 'You currently have no spendable Free Money. Delay non-essential purchases until your next income or reduce commitments.' }

    cycleSpent = spendTxns
      .filter(tx => matchesScope(tx, catMap) && new Date(tx.transaction_date) >= cycle.cycleStart)
      .reduce((s, tx) => s + budgetSpend(tx), 0)

    // Freeze the opening "envelope" once per cycle so % used / remaining don't
    // move every time realFreeMoney shrinks from the same spending they measure.
    // If settings already hold a snapshot for THIS cycle, use it — frozen for
    // the rest of the cycle. Otherwise (new cycle just detected, or no snapshot
    // exists yet — e.g. an existing user mid-cycle when this feature shipped —
    // cycleTrackingReady stays false and the UI shows an "initializing" state
    // instead of a misleading ring, until App.tsx captures a real snapshot at
    // the next genuine cycle rollover).
    const currentCycleKey = localIso(cycle.cycleStart)
    cycleTrackingReady =
      state.settings.cycle_snapshot_key === currentCycleKey &&
      state.settings.cycle_start_free_money != null
    cycleStartFreeMoney = cycleTrackingReady
      ? state.settings.cycle_start_free_money!
      : realFreeMoney

    cycleRemaining = cycleStartFreeMoney - cycleSpent

    if (cycle.status === 'waiting') {
      safeDailySpend = 0
      safeWeeklySpend = 0
    } else {
      safeDailySpend = realFreeMoney / cycleDaysLeft
      safeWeeklySpend = pattern === 'weekly' ? realFreeMoney : realFreeMoney / Math.max(1, cycleWeeksLeft)
    }
  }

  // Variable/business income metrics
  let safeUntilDays: number | undefined
  let avgDailyIncome: number | undefined
  let avgDailySpendingVal: number | undefined
  let incomeConfidence: import('@/types').EstimateConfidence | undefined
  let todayIncome: number | undefined, todaySpending: number | undefined, todaySaving: number | undefined
  let weekEarned: number | undefined, weekSpentVar: number | undefined, weekSaved: number | undefined

  if (pattern === 'variable' || pattern === 'business') {
    avgDailySpendingVal = calculateAvgDailySpending(state)
    safeUntilDays = calculateSafeUntilDays(realFreeMoney, avgDailySpendingVal)
    const hist = estimateHistoricalDailyIncome(state)
    avgDailyIncome = state.settings.average_daily_income ?? hist?.avgDailyIncome ?? 0
    incomeConfidence = state.settings.average_daily_income ? 'high' : hist?.confidence ?? 'none'
    const today = calculateTodaySummary(state)
    todayIncome = today.todayIncome
    todaySpending = today.todaySpending
    todaySaving = today.todaySaving
    const week = calculateWeekSummary(state, state.settings)
    weekEarned = week.weekEarned
    weekSpentVar = week.weekSpent
    weekSaved = week.weekSaved
  }

  return {
    actualBalance, emergencyFund, availableBalance, remainingCommitments,
    realFreeMoney, weeklyBudget, weeklySpent, weeklyRemaining, weeklyPct,
    cycleStartFreeMoney, cycleTrackingReady, cashHealth, cycleSpent, cycleRemaining, safeDailySpend, safeWeeklySpend, cycleDaysLeft, cycleWeeksLeft,
    financialCycle: cycle,
    isWaitingForIncome: cycle.isWaitingForIncome,
    expectedIncomeDate: cycle.expectedIncomeDate,
    cycleSource: cycle.source,
    safeUntilDays, avgDailyIncome, avgDailySpending: avgDailySpendingVal, incomeConfidence,
    todayIncome, todaySpending, todaySaving,
    weekEarned, weekSpent: weekSpentVar, weekSaved,
    obligationBreakdown: obligations,
    cashFlowSummary,
  }
}

export function weeklyTrend(state: AppState, days: number = 7): TrendPoint[] {
  const catMap = catById(state.categories)
  // forSpendAnalytics nets off reimbursements; countsTowardBudget excludes
  // ring-fenced life-event spend. This chart previously did neither, so a wedding
  // showed up here while the pacing card excluded it.
  const ringFenced = ringFencedEventIds(state.events)
  const txns = forSpendAnalytics(state.transactions).filter(t => countsTowardBudget(t, ringFenced))
  return Array.from({ length: days }, (_, i) => {
    const d = addDays(TODAY, -(days - 1 - i))
    const dayTxns = txns.filter(t => isLifestyle(t, catMap) && t.transaction_date === iso(d))
    const total = dayTxns.reduce((s, t) => s + budgetSpend(t), 0)
    const label = days <= 7
      ? ['Su','Mo','Tu','We','Th','Fr','Sa'][d.getDay()]
      : `${d.getDate()}/${d.getMonth() + 1}`
    return { label, date: iso(d), value: total, transactions: dayTxns }
  })
}

export function weeklyBars(state: AppState, weeks: number = 12): BarPoint[] {
  const catMap = catById(state.categories)
  const ringFenced = ringFencedEventIds(state.events)
  const txns = forSpendAnalytics(state.transactions).filter(t => countsTowardBudget(t, ringFenced))
  return Array.from({ length: weeks }, (_, w) => {
    const wOff = weeks - 1 - w
    const ws = addDays(WEEK_START, -7 * wOff)
    const we = addDays(ws, 7)
    const weekTxns = txns.filter(t => isLifestyle(t, catMap) && new Date(t.transaction_date) >= ws && new Date(t.transaction_date) < we)
    const total = weekTxns.reduce((s, t) => s + budgetSpend(t), 0)
    return { label: wOff === 0 ? 'This wk' : wOff + 'w ago', value: Math.round(total * 100) / 100, transactions: weekTxns }
  })
}

/** Calendar month label for a given offset from the current month (0 = this month, 1 = last month, ...). */
export function monthLabelForOffset(monthOffset: number = 0): string {
  const target = new Date(TODAY.getFullYear(), TODAY.getMonth() - monthOffset, 1)
  return target.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
}

export function categorySplit(state: AppState, monthOffset: number = 0): CatPoint[] {
  const catMap = catById(state.categories)
  const start = new Date(TODAY.getFullYear(), TODAY.getMonth() - monthOffset, 1)
  const end = new Date(TODAY.getFullYear(), TODAY.getMonth() - monthOffset + 1, 1)
  const map: Record<string, number> = {}
  const ringFenced = ringFencedEventIds(state.events)
  forSpendAnalytics(state.transactions)
    .filter(t => countsTowardBudget(t, ringFenced))
    .filter(t => isLifestyle(t, catMap) && new Date(t.transaction_date) >= start && new Date(t.transaction_date) < end)
    .forEach(t => {
      const name = catMap[t.category_id!]?.name
      // Net, so a 408 gift with 400 recovered reads as 8 here.
      if (name) map[name] = (map[name] || 0) + spendAmount(t)
    })
  return Object.entries(map).map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
}

export function monthTimeline(state: AppState, monthOffset: number = 0): MonthTimelineData {
  const target = new Date(TODAY.getFullYear(), TODAY.getMonth() - monthOffset, 1)
  const y = target.getFullYear()
  const m = target.getMonth()
  const daysInMonth = new Date(y, m + 1, 0).getDate()
  const isCurrentMonth = monthOffset === 0
  const todayDay = isCurrentMonth ? TODAY.getDate() : daysInMonth
  const monthLabel = target.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  const pad = (n: number) => String(n).padStart(2, '0')
  const prefix = `${y}-${pad(m + 1)}`

  const catMap = catById(state.categories)
  const ringFenced = ringFencedEventIds(state.events)
  const monthTxns = forSpendAnalytics(state.transactions).filter(
    t => t.transaction_type === 'expense' && t.transaction_date.startsWith(prefix)
      && countsTowardBudget(t, ringFenced)
  )

  const byDay: TimelineDayPoint[] = Array.from({ length: daysInMonth }, (_, i) => {
    const day = i + 1
    const isoDate = `${prefix}-${pad(day)}`
    const dayTxns = monthTxns.filter(t => t.transaction_date === isoDate)
    return {
      day,
      isoDate,
      total: dayTxns.reduce((s, t) => s + spendAmount(t), 0),
      isFuture: isCurrentMonth && day > todayDay,
      transactions: dayTxns,
    }
  })

  const catAcc: Record<string, { name: string; group: string; total: number; count: number; days: Record<string, number> }> = {}
  monthTxns.forEach(t => {
    const cat = catMap[t.category_id ?? '']
    if (!cat) return
    if (!catAcc[cat.name]) catAcc[cat.name] = { name: cat.name, group: cat.group_name, total: 0, count: 0, days: {} }
    catAcc[cat.name].total += spendAmount(t)
    catAcc[cat.name].count += 1
    catAcc[cat.name].days[t.transaction_date] = (catAcc[cat.name].days[t.transaction_date] || 0) + spendAmount(t)
  })
  const byCategory: TimelineLane[] = Object.values(catAcc)
    .sort((a, b) => b.total - a.total)
    .map(c => ({
      name: c.name, group: c.group, total: c.total, count: c.count,
      days: Object.entries(c.days).map(([isoDate, amount]) => ({
        day: parseInt(isoDate.split('-')[2]), isoDate, amount,
      })).sort((a, b) => a.day - b.day),
    }))

  const grpAcc: Record<string, { name: string; total: number; count: number; days: Record<string, number> }> = {}
  monthTxns.forEach(t => {
    const cat = catMap[t.category_id ?? '']
    const group = cat?.group_name || 'Uncategorized'
    if (!grpAcc[group]) grpAcc[group] = { name: group, total: 0, count: 0, days: {} }
    grpAcc[group].total += spendAmount(t)
    grpAcc[group].count += 1
    grpAcc[group].days[t.transaction_date] = (grpAcc[group].days[t.transaction_date] || 0) + spendAmount(t)
  })
  const byGroup: TimelineLane[] = Object.values(grpAcc)
    .sort((a, b) => b.total - a.total)
    .map(g => ({
      name: g.name, total: g.total, count: g.count,
      days: Object.entries(g.days).map(([isoDate, amount]) => ({
        day: parseInt(isoDate.split('-')[2]), isoDate, amount,
      })).sort((a, b) => a.day - b.day),
    }))

  return {
    byDay, byCategory, byGroup,
    daysInMonth, todayDay, monthLabel, isCurrentMonth,
    totalSpent: monthTxns.reduce((s, t) => s + spendAmount(t), 0),
    grossSpent: monthTxns.reduce((s, t) => s + t.amount, 0),
    recovered: monthTxns.reduce((s, t) => s + (t.reimbursed_amount ?? 0), 0),
    txnCount: monthTxns.length,
  }
}

const SAVINGS_TYPE_LABEL: Record<string, string> = {
  sip: 'Mutual Funds', gold: 'Gold', rd: 'Recurring Deposit',
  fd: 'Fixed Deposit', ppf_nps: 'PPF / NPS', chit: 'Chit Fund', custom: 'Investment',
}

export function journeyData(state: AppState, monthOffset: number = 0): JourneyData {
  const target = new Date(TODAY.getFullYear(), TODAY.getMonth() - monthOffset, 1)
  const y = target.getFullYear()
  const m = target.getMonth()
  const prefix = `${y}-${String(m + 1).padStart(2, '0')}`
  const monthLabel = monthLabelForOffset(monthOffset)
  const isCurrentMonth = monthOffset === 0
  const monthStart = target
  const monthEndExclusive = new Date(y, m + 1, 1)
  const inMonth = (dateStr: string) => dateStr.startsWith(prefix)
  const inMonthTs = (d: Date) => d >= monthStart && d < monthEndExclusive
  const catMap = catById(state.categories)

  // Seed — income this month. A reimbursement is money back, not money earned:
  // it never counts here, in any month.
  const incomeTxns = state.transactions.filter(
    t => t.transaction_type === 'income' && !isReimbursement(t) && inMonth(t.transaction_date)
  )
  const incomeByCat: Record<string, number> = {}
  incomeTxns.forEach(t => {
    const name = catMap[t.category_id ?? '']?.name || 'Income'
    incomeByCat[name] = (incomeByCat[name] || 0) + t.amount
  })
  const incomeItems = Object.entries(incomeByCat)
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount)
  const totalIncome = incomeTxns.reduce((s, t) => s + t.amount, 0)

  // Roots — commitments paid + savings contributed + goal contributions.
  // Commitments are reimbursable too (a shared bill someone pays their half of),
  // so this reads net for the same reason lifestyle spending does.
  const commitmentsPaid = forSpendAnalytics(state.transactions)
    .filter(t => t.transaction_type === 'commitment' && inMonth(t.transaction_date))
    .reduce((s, t) => s + spendAmount(t), 0)
  const savingsContributed = state.transactions
    .filter(t => t.transaction_type === 'savings_contribution' && inMonth(t.transaction_date))
    .reduce((s, t) => s + t.amount, 0)
  const goalsContributed = state.goal_contributions
    .filter(gc => inMonthTs(new Date(gc.created_at)))
    .reduce((s, gc) => s + gc.amount, 0)
  const rootsTotal = commitmentsPaid + savingsContributed + goalsContributed
  const rootsPct = totalIncome > 0 ? Math.round((rootsTotal / totalIncome) * 100) : 0

  // Stem — challenge habit metrics
  const st = state.settings
  const challengeEnabled = st.challenge_enabled ?? false
  const successDays = st.challenge_success_days ?? 0
  const totalDays = st.challenge_total_days ?? 0
  const leavesEarned = st.challenge_month_leaves ?? st.challenge_leaves ?? 0
  const streak = st.challenge_streak ?? 0
  const successRate = totalDays > 0 ? Math.round((successDays / totalDays) * 100) : 0

  // Branches — active savings/investment current values
  const wealthItems = state.savings
    .filter(sv => sv.is_active && sv.current_value > 0)
    .sort((a, b) => b.current_value - a.current_value)
    .map(sv => ({ name: sv.name, type: SAVINGS_TYPE_LABEL[sv.type] || sv.type, value: sv.current_value }))
  const totalWealth = wealthItems.reduce((s, w) => s + w.value, 0)

  // Flowers — active goals and their progress
  const goalItems = state.goals
    .filter(g => g.is_active)
    .map(g => {
      const pct = g.goal_amount > 0 ? Math.min(100, Math.round((g.current_saved / g.goal_amount) * 100)) : 0
      return { name: g.name, target: g.goal_amount, current: g.current_saved, pct, completed: pct >= 100 }
    })
    .sort((a, b) => b.pct - a.pct)
  const completedGoals = goalItems.filter(g => g.completed).length
  const activeGoals = goalItems.length

  // Hero — single most impressive number
  let heroValue: number, heroLabel: string
  if (totalWealth > 0 && totalWealth >= rootsTotal) {
    heroValue = totalWealth; heroLabel = 'Future Wealth Built'
  } else if (rootsTotal > 0) {
    heroValue = rootsTotal; heroLabel = 'Growth This Month'
  } else {
    heroValue = totalIncome; heroLabel = 'Seed Received'
  }

  // Milestones — inline achievements per section
  const milestones: JourneyMilestone[] = []
  if (totalIncome > 0 && rootsPct >= 30)
    milestones.push({ emoji: 'sprout', text: `${rootsPct}% of income invested — strong roots!`, section: 'roots' })
  else if (rootsTotal > 0 && rootsPct > 0)
    milestones.push({ emoji: 'sprout', text: `${rootsPct}% of income directed to the future`, section: 'roots' })
  if (challengeEnabled) {
    if (streak >= 14) milestones.push({ emoji: 'flame', text: `${streak}-day streak — unstoppable!`, section: 'stem' })
    else if (streak >= 7) milestones.push({ emoji: 'leaf', text: `${streak}-day streak — keep going!`, section: 'stem' })
    else if (successDays === 1) milestones.push({ emoji: 'leaf', text: 'First challenge win this month!', section: 'stem' })
  }
  if (totalWealth >= 100000)
    milestones.push({ emoji: 'tree', text: 'Wealth crossed ₹1 lakh!', section: 'branch' })
  else if (totalWealth >= 50000)
    milestones.push({ emoji: 'tree', text: 'Wealth crossed ₹50,000!', section: 'branch' })
  if (completedGoals >= 1)
    milestones.push({ emoji: 'flower', text: `${completedGoals} goal${completedGoals > 1 ? 's' : ''} achieved this month!`, section: 'flower' })

  // Story line — one human sentence
  const brief = (n: number) => '₹' + (n >= 100000 ? +(n / 100000).toFixed(1) + 'L' : n >= 1000 ? Math.round(n / 1000) + 'k' : n)
  const storyOutcomes: string[] = []
  if (totalWealth > 0) storyOutcomes.push(`${brief(totalWealth)} of wealth`)
  if (challengeEnabled && successDays > 0) storyOutcomes.push(`${successDays} challenge win${successDays !== 1 ? 's' : ''}`)
  if (activeGoals > 0) storyOutcomes.push(`${activeGoals} active goal${activeGoals !== 1 ? 's' : ''}`)
  let storyLine: string
  if (totalIncome === 0) {
    storyLine = 'Your journey is just beginning. Log income to see your story grow.'
  } else if (storyOutcomes.length === 0) {
    storyLine = rootsTotal > 0
      ? `Your seed of ${brief(totalIncome)} is building roots — ${brief(rootsTotal)} directed to your future.`
      : `Your seed of ${brief(totalIncome)} is planted. Start building roots to grow.`
  } else {
    const joined = storyOutcomes.length === 1 ? storyOutcomes[0]
      : storyOutcomes.slice(0, -1).join(', ') + ' and ' + storyOutcomes[storyOutcomes.length - 1]
    storyLine = `Your seed of ${brief(totalIncome)} grew into ${joined}.`
  }

  // Health score (0–100)
  const healthBreakdown: JourneyHealthItem[] = []
  const savingsScore = rootsPct >= 30 ? 35 : rootsPct >= 20 ? 25 : rootsPct >= 10 ? 15 : rootsPct > 0 ? 8 : 0
  healthBreakdown.push({ label: 'Savings Rate', score: savingsScore, max: 35 })
  const challengeScore = challengeEnabled && totalDays > 0
    ? successRate >= 80 ? 30 : successRate >= 60 ? 22 : successRate >= 40 ? 14 : successRate >= 20 ? 7 : 0 : 0
  healthBreakdown.push({ label: 'Challenge', score: challengeScore, max: 30 })
  const avgGoalPct = goalItems.length > 0 ? goalItems.reduce((s, g) => s + g.pct, 0) / goalItems.length : 0
  const goalScore = avgGoalPct >= 75 ? 20 : avgGoalPct >= 50 ? 15 : avgGoalPct >= 25 ? 10 : avgGoalPct > 0 ? 5 : 0
  healthBreakdown.push({ label: 'Goal Momentum', score: goalScore, max: 20 })
  const wealthScore = totalWealth >= 100000 ? 15 : totalWealth >= 50000 ? 12 : totalWealth >= 10000 ? 8 : totalWealth > 0 ? 5 : 0
  healthBreakdown.push({ label: 'Wealth Growth', score: wealthScore, max: 15 })
  const healthScore = savingsScore + challengeScore + goalScore + wealthScore
  const healthLabel = healthScore >= 85 ? 'Thriving' : healthScore >= 70 ? 'Growing Strong' : healthScore >= 55 ? 'Building' : healthScore >= 40 ? 'Sprouting' : 'Just Planted'

  // Lifestyle spending — regular expenses this month, net of anything recovered
  // against them and excluding ring-fenced life-event spend.
  const ringFencedJourney = ringFencedEventIds(state.events)
  const lifestyleTxns = forSpendAnalytics(state.transactions).filter(
    t => t.transaction_type === 'expense' && inMonth(t.transaction_date)
      && countsTowardBudget(t, ringFencedJourney)
  )
  const lifestyleSpending = lifestyleTxns.reduce((s, t) => s + spendAmount(t), 0)
  const lifeCatAcc: Record<string, number> = {}
  lifestyleTxns.forEach(t => {
    const name = catMap[t.category_id ?? '']?.name || 'Other'
    lifeCatAcc[name] = (lifeCatAcc[name] || 0) + spendAmount(t)
  })
  const lifestyleCategories: JourneyFlowItem[] = Object.entries(lifeCatAcc)
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 4)
  const spendingPct = totalIncome > 0 ? Math.round((lifestyleSpending / totalIncome) * 100) : 0

  // Saved breakdown — individual contributions this month grouped by name. Each row
  // says whether money actually moved (a savings_contribution / commitment
  // transaction) or was earmarked inside the balance (a goal contribution, savings
  // challenge cells included) — the two never merge into one row.
  const savedAcc: Record<string, JourneyFlowItem> = {}
  const addSaved = (kind: 'movement' | 'earmark', name: string, amount: number) => {
    const key = `${kind}:${name}`
    savedAcc[key] = { name, kind, amount: (savedAcc[key]?.amount ?? 0) + amount }
  }
  state.transactions
    .filter(t => t.transaction_type === 'savings_contribution' && inMonth(t.transaction_date))
    .forEach(t => addSaved('movement', t.description || 'Savings', t.amount))
  state.transactions
    .filter(t => t.transaction_type === 'commitment' && inMonth(t.transaction_date))
    .forEach(t => addSaved('movement', t.description || 'Commitment', t.amount))
  state.goal_contributions
    .filter(gc => inMonthTs(new Date(gc.created_at)))
    .forEach(gc => addSaved('earmark', state.goals.find(g => g.id === gc.goal_id)?.name || 'Goal', gc.amount))
  const savedBreakdown: JourneyFlowItem[] = Object.values(savedAcc)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 4)

  // Replay events — full chronological log with eventType for rendering
  const expenseCatEmoji = (catName?: string) => {
    const n = (catName || '').toLowerCase()
    if (n.includes('food') || n.includes('dining')) return 'utensils'
    if (n.includes('medical') || n.includes('health')) return 'hospital'
    if (n.includes('fuel') || n.includes('transport')) return 'fuel'
    if (n.includes('shopping')) return 'shopping-bag'
    if (n.includes('utility') || n.includes('electric') || n.includes('bill')) return 'lightbulb'
    return 'shopping-cart'
  }
  const replayEvents: JourneyReplayEvent[] = []
  incomeTxns
    .forEach(t => replayEvents.push({ date: t.transaction_date, emoji: 'coins', title: t.description, subtitle: catMap[t.category_id ?? '']?.name, amount: t.amount, eventType: 'income' }))
  // Reimbursements get their own row rather than being dropped. Netting is
  // expense-dated, so an August expense refunded in September would otherwise
  // leave September's story silent about money that genuinely arrived.
  state.transactions
    .filter(t => isReimbursement(t) && inMonth(t.transaction_date))
    .forEach(t => replayEvents.push({ date: t.transaction_date, emoji: 'undo-2', title: t.description, subtitle: 'Reimbursement', amount: t.amount, eventType: 'recovered' }))
  state.transactions
    .filter(t => t.transaction_type === 'savings_contribution' && inMonth(t.transaction_date))
    .forEach(t => replayEvents.push({ date: t.transaction_date, emoji: 'trending-up', title: t.description, amount: t.amount, eventType: 'savings' }))
  state.transactions
    .filter(t => t.transaction_type === 'commitment' && inMonth(t.transaction_date))
    .forEach(t => replayEvents.push({ date: t.transaction_date, emoji: 'sprout', title: t.description, amount: t.amount, eventType: 'commitment' }))
  state.goal_contributions
    .filter(gc => inMonthTs(new Date(gc.created_at)))
    .forEach(gc => replayEvents.push({ date: gc.created_at.slice(0, 10), emoji: 'target', title: state.goals.find(g => g.id === gc.goal_id)?.name ?? 'Goal funded', amount: gc.amount, eventType: 'goal' }))
  lifestyleTxns.forEach(t => {
    const catName = catMap[t.category_id ?? '']?.name
    replayEvents.push({ date: t.transaction_date, emoji: expenseCatEmoji(catName), title: t.description, subtitle: catName, amount: spendAmount(t), eventType: 'expense' })
  })

  // Borrowing activity — borrowed/lent + their repayments, joined to state.borrowings
  // for the counterparty's name (natural-language titles, e.g. "Borrowed from Arun").
  const borrowingById = Object.fromEntries(state.borrowings.map(b => [b.id, b] as const))
  const titleByEvent: Record<'borrowed' | 'lent' | 'repayment_out' | 'repayment_in', (name: string) => string> = {
    borrowed: name => `Borrowed from ${name}`,
    lent: name => `Lent to ${name}`,
    repayment_out: name => `Repaid ${name}`,
    repayment_in: name => `Received from ${name}`,
  }
  let borrowedTotal = 0, lentTotal = 0, repaidToOthersTotal = 0, repaymentsReceivedTotal = 0
  state.transactions
    .filter(t => (t.transaction_type === 'borrowing' || t.transaction_type === 'borrowing_repayment') && inMonth(t.transaction_date))
    .forEach(t => {
      const isRepayment = t.transaction_type === 'borrowing_repayment'
      const b = t.borrowing_id ? borrowingById[t.borrowing_id] : undefined
      const credit = t.is_credit ?? (b ? b.direction === (isRepayment ? 'lent' : 'borrowed') : true)
      const eventType = isRepayment
        ? (credit ? 'repayment_in' : 'repayment_out')
        : (credit ? 'borrowed' : 'lent')
      if (eventType === 'borrowed') borrowedTotal += t.amount
      else if (eventType === 'lent') lentTotal += t.amount
      else if (eventType === 'repayment_out') repaidToOthersTotal += t.amount
      else repaymentsReceivedTotal += t.amount
      const title = b ? titleByEvent[eventType](b.person_name) : t.description
      replayEvents.push({ date: t.transaction_date, emoji: 'landmark', title, amount: t.amount, eventType })
    })
  const hasBorrowingActivity = borrowedTotal > 0 || lentTotal > 0 || repaidToOthersTotal > 0 || repaymentsReceivedTotal > 0

  replayEvents.sort((a, b) => a.date.localeCompare(b.date))

  // Growth efficiency = rootsTotal as % of totalIncome
  const efficiencyPct = totalIncome > 0 ? Math.round((rootsTotal / totalIncome) * 100) : 0

  // Balance bookends — reconstructed via the general-purpose Account Balance Engine.
  // Pass TODAY explicitly so "is this the current month" agrees with isCurrentMonth above
  // (both derived from the same frozen "now", not a fresh Date() read mid-render).
  const openingBalance = getOpeningBalanceForMonth(state, y, m)
  const closingBalance = getClosingBalanceForMonth(state, y, m, TODAY)

  return {
    totalIncome, incomeItems,
    commitmentsPaid, savingsContributed, goalsContributed, rootsTotal, rootsPct,
    challengeEnabled, successDays, totalDays, leavesEarned, streak, successRate,
    wealthItems, totalWealth,
    goalItems, activeGoals, completedGoals,
    heroValue, heroLabel,
    milestones,
    storyLine,
    healthScore, healthLabel, healthBreakdown,
    replayEvents,
    lifestyleSpending, lifestyleCategories, savedBreakdown, spendingPct,
    efficiencyPct,
    borrowedTotal, lentTotal, repaidToOthersTotal, repaymentsReceivedTotal, hasBorrowingActivity,
    openingBalance, closingBalance,
    monthLabel, isCurrentMonth,
  }
}
