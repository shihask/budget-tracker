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
