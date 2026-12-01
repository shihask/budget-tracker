// Server-side copy of the Spending Budget's "spent this period" — what the app's
// derive().weeklySpent counts. Shared by every push function that compares spend
// with weekly_budget (budget-alert, evening-recap, morning-alerts, weekly-summary,
// financial-coach). Pure (no Deno / Supabase), so vitest imports it and checks it
// against the client on the same rows (src/lib/__tests__/budget-alert-parity.test.ts).
// Rows come from ./budget-inputs.ts.
//
// Mirrors, and must change with:
//   * makeScopeFilter / isSystemTx / budgetPeriodStart   src/lib/data.ts
//   * countsTowardBudget / ringFencedEventIds            src/lib/events.ts
//   * reimbursedTotals / forSpendAnalytics / budgetSpend  src/lib/reimbursements.ts
//   * getWeekStart / getMonthStart                       src/lib/utils.ts

export interface SpendRow {
  id: string
  amount: number
  transaction_type: string
  transaction_date: string
  category_id: string | null
  event_id?: string | null
  split_group_id?: string | null
  reimbursement_for?: string | null
  emergency_use?: number | null
  created_at?: string | null
}

export interface BudgetSettings {
  budget_period?: string | null
  weekly_start_day?: number | null
  monthly_start_date?: number | null
  weekly_budget_scope?: { groups?: string[]; categoryIds?: string[]; transactionIds?: string[] } | null
}

/** Mirrors src/lib/constants.ts ADJUSTMENT_GROUP. */
const ADJUSTMENT_GROUP = 'Adjustment'
const SYSTEM_TYPES = new Set(['opening_balance', 'balance_adjustment', 'credit_card_payment', 'cc_opening_balance', 'cc_balance_adjustment'])

const round2 = (v: number) => Math.round(v * 100) / 100
const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`

/** First day of the current budget period, as YYYY-MM-DD, for the user's local
 *  `today` (also YYYY-MM-DD). Date maths in UTC on a date-only value, so the
 *  server's own timezone can't shift it. */
export function periodStart(today: string, s: BudgetSettings): string {
  const [y, m, d] = today.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  const period = s.budget_period ?? 'weekly'
  if (period === 'daily') return today
  if (period === 'monthly') {
    const start = s.monthly_start_date ?? 1
    return d >= start ? ymd(new Date(Date.UTC(y, m - 1, start))) : ymd(new Date(Date.UTC(y, m - 2, start)))
  }
  const startDay = s.weekly_start_day ?? 1
  const back = (t.getUTCDay() - startDay + 7) % 7
  return ymd(new Date(Date.UTC(y, m - 1, d - back)))
}

/** Recovered-per-leg (reimbursedTotals): a split group's recovery is spread over
 *  its legs by amount, the remainder on the last leg. `rows` must hold every leg
 *  of every reimbursed group and the reimbursement rows themselves. */
function reimbursedTotals(rows: SpendRow[]): Map<string, number> {
  const byTarget = new Map<string, number>()
  for (const t of rows) {
    if (!t.reimbursement_for) continue
    byTarget.set(t.reimbursement_for, (byTarget.get(t.reimbursement_for) ?? 0) + Number(t.amount))
  }
  const out = new Map<string, number>()
  if (byTarget.size === 0) return out
  const byId = new Map(rows.map(t => [t.id, t]))
  for (const [targetId, recovered] of byTarget) {
    const target = byId.get(targetId)
    if (!target) continue
    const legs = target.split_group_id ? rows.filter(x => x.split_group_id === target.split_group_id) : [target]
    if (legs.length <= 1) {
      out.set(target.id, (out.get(target.id) ?? 0) + recovered)
      continue
    }
    const total = legs.reduce((s, l) => s + Number(l.amount), 0)
    if (total <= 0) continue
    let assigned = 0
    legs.forEach((leg, i) => {
      const share = i === legs.length - 1 ? round2(recovered - assigned) : round2((Number(leg.amount) / total) * recovered)
      assigned = round2(assigned + share)
      out.set(leg.id, (out.get(leg.id) ?? 0) + share)
    })
  }
  return out
}

/** Spent this budget period, exactly as the app's budget card counts it. */
export function budgetSpent(input: {
  rows: SpendRow[]
  /** category id → group name */
  categoryGroups: Map<string, string>
  /** ids of life events with excluded_from_budget = true */
  ringFencedEventIds: Set<string>
  settings: BudgetSettings
  today: string
  /** Override the window (e.g. last week for the weekly summary). Default: the
   *  current budget period, from periodStart(today), with no upper bound. */
  from?: string
  /** Inclusive upper bound; only with an explicit window. */
  to?: string
}): number {
  const { rows, categoryGroups, ringFencedEventIds, settings } = input
  const start = input.from ?? periodStart(input.today, settings)
  const scope = settings.weekly_budget_scope
  const groups = scope?.groups ?? []
  const categoryIds = scope?.categoryIds ?? []
  const transactionIds = scope?.transactionIds ?? []
  const hasGroupOrCat = groups.length > 0 || categoryIds.length > 0
  const hasTxn = transactionIds.length > 0

  const counts = (t: SpendRow) => !(t.event_id && ringFencedEventIds.has(t.event_id))
  const groupOf = (t: SpendRow) => categoryGroups.get(t.category_id ?? '') ?? ''
  const inScope = (t: SpendRow): boolean => {
    if (!hasGroupOrCat && !hasTxn) return counts(t) && t.transaction_type === 'expense' && groupOf(t) === 'Lifestyle'
    if (t.transaction_type !== 'expense') return false
    if (SYSTEM_TYPES.has(t.transaction_type) || groupOf(t) === ADJUSTMENT_GROUP) return false
    if (!counts(t)) return false
    if (hasTxn && transactionIds.includes(t.id)) return true
    if (!hasGroupOrCat) return false
    return (groups.length > 0 && groups.includes(groupOf(t))) ||
           (categoryIds.length > 0 && categoryIds.includes(t.category_id ?? ''))
  }

  const recovered = reimbursedTotals(rows)
  let spent = 0
  for (const t of rows) {
    if (t.reimbursement_for) continue
    // No upper bound by default, like the app: a future-dated expense already counts.
    if (t.transaction_date < start) continue
    if (input.to && t.transaction_date > input.to) continue
    if (!inScope(t)) continue
    const r = recovered.get(t.id)
    const net = r ? Math.max(0, round2(Number(t.amount) - r)) : Number(t.amount)
    const covered = Number(t.emergency_use ?? 0)
    spent += covered > 0 ? Math.max(0, round2(net - covered)) : net
  }
  return round2(spent)
}

// ── Period length, week share, pace (weekly summary + financial coach) ──────

const addDaysIso = (iso: string, n: number) => {
  const [y, m, d] = iso.split('-').map(Number)
  return ymd(new Date(Date.UTC(y, m - 1, d + n)))
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000)

/** Days in the budget period that contains `day` (1 / 7 / 28–31). Walks forward
 *  until periodStart changes, so it follows periodStart exactly, including a
 *  month start date past the month's end. */
export function periodLength(day: string, s: BudgetSettings): number {
  const start = periodStart(day, s)
  for (let n = 1; n <= 32; n++) {
    if (periodStart(addDaysIso(start, n), s) !== start) return n
  }
  return 31
}

/** weekly_budget holds the amount for budget_period. Its share for one 7-day
 *  week: weekly as is, daily × 7, monthly × 7 / days in the month period that
 *  contains `day`. */
export function weekShareOfBudget(budget: number, s: BudgetSettings, day: string): number {
  const period = s.budget_period ?? 'weekly'
  if (period === 'daily') return budget * 7
  if (period === 'monthly') return round2(budget * 7 / periodLength(day, s))
  return budget
}

export interface BudgetPace {
  /** Day of the period, 1-based (today included). */
  elapsed: number
  length: number
  /** spent / budget, as %. */
  pct: number
  /** elapsed / length, as %. */
  progress: number
  /** Spend at the end of the period if today's daily rate holds. */
  projected: number
}

/** Pace through the current budget period. Null for a daily budget: one day has
 *  no pace to measure. */
export function budgetPace(spent: number, budget: number, today: string, s: BudgetSettings): BudgetPace | null {
  if ((s.budget_period ?? 'weekly') === 'daily' || !(budget > 0)) return null
  const start = periodStart(today, s)
  const length = periodLength(today, s)
  const elapsed = Math.min(length, daysBetween(start, today) + 1)
  return {
    elapsed, length,
    pct: (spent / budget) * 100,
    progress: (elapsed / length) * 100,
    projected: (spent / elapsed) * length,
  }
}

// ── push-budget-alert's decision ────────────────────────────────────────────

/** % of the budget at which the alert fires. Mirrors the app's 90% line. */
export const BUDGET_ALERT_PCT = 90

export interface BudgetAlertDecision {
  send: boolean
  /** Budget spend this period, with the saved rows. */
  spent: number
  pct: number
  /** Spend % without the just-saved rows; null when none were named. */
  beforePct: number | null
}

/** Send only when this save crossed the line: with the saved rows the period is
 *  at BUDGET_ALERT_PCT or more, and without them it was under. With no saved ids
 *  (older app versions, which decided the crossing themselves) it's "at or over". */
export function budgetAlertDecision(input: Omit<Parameters<typeof budgetSpent>[0], 'from' | 'to'> & {
  budget: number
  savedIds: Set<string>
}): BudgetAlertDecision {
  const { budget, savedIds, ...rest } = input
  const pctOf = (spent: number) => (budget > 0 ? (spent / budget) * 100 : 0)
  const spent = budgetSpent(rest)
  const pct = pctOf(spent)
  if (pct < BUDGET_ALERT_PCT) return { send: false, spent, pct, beforePct: null }
  if (savedIds.size === 0) return { send: true, spent, pct, beforePct: null }
  const beforePct = pctOf(budgetSpent({ ...rest, rows: rest.rows.filter(r => !savedIds.has(r.id)) }))
  return { send: beforePct < BUDGET_ALERT_PCT, spent, pct, beforePct }
}
