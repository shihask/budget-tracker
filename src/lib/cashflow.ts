import type { AppState, DerivedMetrics } from '@/types'
import { getCreditCardBilling } from '@/lib/credit-card'
import { unbilledCardAdvance } from '@/lib/card-transfer'
import { getIncomePattern } from '@/lib/income-pattern'
import { estimateHistoricalDailyIncome } from '@/lib/variable-income'
import { getExpectedNextPrimaryIncome } from '@/lib/financial-cycle'
import { isDueCovered, itemDuesAround } from '@/lib/recurring'
import { isReimbursement } from '@/lib/reimbursements'

/* ============================================================================
   Cash Flow Forecast — projects future balance using KNOWN future events only.
   No predicted spending, no AI, no trends. Deterministic.
   Events: upcoming commitments, upcoming savings contributions, next income.
   ============================================================================ */

export interface CashFlowEvent {
  date: string
  title: string
  amount: number
  type: 'income' | 'expense'
  // 'card-advance' = borrowed cash from a credit-card-to-bank transfer, held back
  // on the due date of the bill it will land on — not a bill yet (see the card loop below).
  source: 'salary' | 'commitment' | 'saving' | 'card' | 'card-advance' | 'borrowing' | 'planned' | 'lifestyle'
  category_id?: string | null
  card_id?: string
  is_prized?: boolean
}

export interface CashFlowProjection {
  event: CashFlowEvent
  balanceAfter: number
}

export interface CashFlowForecast {
  currentBalance: number
  lowestBalance: number
  lowestBalanceDate?: string
  nextSalaryDate?: string
  recoveryDate?: string
  recoveryBalance?: number
  projections: CashFlowProjection[]
}

// Opt-in knobs for the forecast engine. Everything here is OFF by default, so
// the shared readers (Real Free Money, Hero pacing, Daily Challenge,
// Affordability, notifications, AI context) keep the exact behaviour they had.
export interface ForecastOptions {
  // Also project each card's UNBILLED balance as a second, later bill.
  //
  // Real debt, but deliberately not part of the default forecast: it is a
  // moving figure that grows with every swipe until the statement generates,
  // and letting it set the forecast low point would swing Real Free Money — and
  // everything derived from it — by a whole statement overnight. The Cash Flow
  // Forecast page opts in because there the user is reading a dated list of
  // what is coming, not a number telling them what is safe to spend today.
  includeUnbilledCards?: boolean
}

// What the Cash Flow Forecast page shows. Mint's date answers read the same
// options, so "how much on 5 Dec" matches the page to the rupee.
export const FORECAST_PAGE_OPTIONS: ForecastOptions = { includeUnbilledCards: true }

const HORIZON_DAYS = 30

export function forecastHorizonDays(state: AppState): number {
  return state.forecast_settings.days ?? HORIZON_DAYS
}

function midnight(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function isoOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Next date on/after `from` whose day-of-month is `dueDay`, clamped to month length.
function nextDueDate(dueDay: number, from: Date): Date {
  const mk = (y: number, m: number) => {
    const last = new Date(y, m + 1, 0).getDate()
    return new Date(y, m, Math.min(dueDay, last))
  }
  const today0 = midnight(from)
  const thisMonth = mk(from.getFullYear(), from.getMonth())
  if (thisMonth >= today0) return thisMonth
  return mk(from.getFullYear(), from.getMonth() + 1)
}

export type SalarySource = 'override' | 'avg' | 'recent' | 'settings' | null

export const SALARY_SOURCE_LABEL: Record<NonNullable<SalarySource>, string> = {
  override: 'Custom Estimate',
  avg: 'Salary History',
  recent: 'Recent Salary',
  settings: 'Your Monthly Salary',
}

// Estimate the next salary amount. Priority:
//   1. forecast_settings.salary_override  (user explicitly set a custom estimate)
//   2. average of recent salary transactions (last ~190 days, up to 3)
//   3. most recent salary transaction
//   4. settings.monthly_salary  (what the user entered in Settings / onboarding)
//   5. null  → salary event is hidden
// A salary transaction is one in primary_income_category_id when set — the same
// category the financial cycle anchors on — else one in a category named "Salary".
export function estimateForecastSalary(state: AppState): { amount: number | null; source: SalarySource } {
  const override = state.forecast_settings.salary_override
  if (override != null && override > 0) {
    return { amount: Math.round(override), source: 'override' }
  }

  const catName = new Map(state.categories.map(c => [c.id, c.name.toLowerCase()]))
  const primaryId = state.settings.primary_income_category_id
  const isSalaryCategory = (id: string) => primaryId ? id === primaryId : catName.get(id) === 'salary'
  const today = midnight(new Date())
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 190)

  const salaryTxns = state.transactions
    .filter(t => {
      if (t.transaction_type !== 'income') return false
      // A reimbursement is never a salary payment, whatever it is categorised as.
      if (isReimbursement(t)) return false
      if (t.category_id == null || !isSalaryCategory(t.category_id)) return false
      if (!(t.amount > 0)) return false
      const [y, m, dd] = t.transaction_date.split('-').map(Number)
      return new Date(y, m - 1, dd) >= cutoff
    })
    .sort((a, b) => (a.transaction_date < b.transaction_date ? 1 : -1))

  if (salaryTxns.length >= 2) {
    const recent = salaryTxns.slice(0, 3)
    const avg = recent.reduce((s, t) => s + t.amount, 0) / recent.length
    return { amount: Math.round(avg), source: 'avg' }
  }
  if (salaryTxns.length === 1) {
    return { amount: Math.round(salaryTxns[0].amount), source: 'recent' }
  }
  const configured = state.settings.monthly_salary
  if (configured != null && configured > 0) {
    return { amount: Math.round(configured), source: 'settings' }
  }
  return { amount: null, source: null }
}

export interface ForecastDriver {
  title: string
  amount: number
  source: CashFlowEvent['source']
}

export function getForecastDrivers(projections: CashFlowProjection[], limit = 5): ForecastDriver[] {
  return projections
    .filter(p => p.event.type === 'expense')
    .sort((a, b) => b.event.amount - a.event.amount)
    .slice(0, limit)
    .map(p => ({ title: p.event.title, amount: p.event.amount, source: p.event.source }))
}

// Semantic view of a forecast for consumers that just need "how much is safe to
// spend and why" — keeps the internal lowestBalance field from leaking into the
// domain layer, so future changes to how the engine computes it don't ripple out.
export interface CashFlowSummary {
  realFreeMoney: number
  lowestBalanceDate?: string
  timelineEvents: CashFlowProjection[]   // chronological slice: today's events through the lowest-balance point
}

export function summarizeCashFlow(forecast: CashFlowForecast): CashFlowSummary {
  const cutoff = forecast.lowestBalanceDate
  return {
    realFreeMoney: forecast.lowestBalance,
    lowestBalanceDate: forecast.lowestBalanceDate,
    timelineEvents: cutoff ? forecast.projections.filter(p => p.event.date <= cutoff) : [],
  }
}

export function forecastReady(state: AppState): boolean {
  const pattern = getIncomePattern(state.settings)
  const hasItems =
    state.commitments.some(c => c.is_active !== false && c.remaining > 0) ||
    state.savings.some(s => s.is_active !== false && s.is_recurring)

  switch (pattern) {
    case 'monthly':
      if (state.settings.salary_date == null) return false
      return hasItems || estimateForecastSalary(state).amount != null
    case 'weekly':
      return (state.settings.weekly_income ?? 0) > 0 && state.settings.income_day != null
    case 'variable': {
      const hasIncome = (state.settings.average_daily_income ?? 0) > 0 || estimateHistoricalDailyIncome(state) != null
      return hasItems || hasIncome
    }
    case 'business':
      return hasItems || (state.settings.business_monthly_drawings ?? 0) > 0
  }
}

function nextWeekday(dayOfWeek: number, from: Date): Date {
  const d = midnight(from)
  const diff = (dayOfWeek - d.getDay() + 7) % 7
  return diff === 0 ? d : new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff)
}

function allWeekdays(dayOfWeek: number, from: Date, until: Date): Date[] {
  const dates: Date[] = []
  const tomorrow = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1)
  let d = nextWeekday(dayOfWeek, tomorrow)
  while (d <= until) {
    dates.push(d)
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7)
  }
  return dates
}

function generateIncomeEvents(state: AppState, today: Date, horizon: Date): CashFlowEvent[] {
  const pattern = getIncomePattern(state.settings)
  const events: CashFlowEvent[] = []

  // Determine income amount for this pattern
  let incomeTitle: string
  let incomeAmount: number | null
  switch (pattern) {
    case 'monthly': {
      incomeTitle = 'Salary'
      incomeAmount = state.settings.salary_date != null ? (estimateForecastSalary(state).amount ?? null) : null
      break
    }
    case 'weekly': {
      incomeTitle = 'Weekly Income'
      const wi = state.settings.weekly_income
      incomeAmount = wi != null && wi > 0 ? Math.round(wi) : null
      break
    }
    case 'variable': {
      incomeTitle = 'Projected Income'
      const adi = state.settings.average_daily_income ?? estimateHistoricalDailyIncome(state)?.avgDailyIncome ?? 0
      const wpw = state.settings.working_days_per_week ?? 6
      const lump = Math.round(adi * wpw)
      incomeAmount = lump > 0 ? lump : null
      break
    }
    case 'business': {
      incomeTitle = 'Business Drawings'
      const d = state.settings.business_monthly_drawings
      incomeAmount = d != null && d > 0 ? Math.round(d) : null
      break
    }
    default:
      return events
  }

  if (incomeAmount == null) return events

  // Use getExpectedNextPrimaryIncome (shared with Financial Planning) for the first date,
  // then iterate forward so Forecast and Financial Planning always agree on income timing.
  let refDate = today
  while (true) {
    const next = getExpectedNextPrimaryIncome(state, refDate)
    if (next.expectedDate == null || next.expectedDate > horizon) break
    events.push({ date: isoOf(next.expectedDate), title: incomeTitle, amount: incomeAmount, type: 'income', source: 'salary' })
    refDate = new Date(next.expectedDate.getFullYear(), next.expectedDate.getMonth(), next.expectedDate.getDate())
  }

  return events
}

function allDueDates(dueDay: number, from: Date, until: Date): Date[] {
  const dates: Date[] = []
  let due = nextDueDate(dueDay, from)
  while (due <= until) {
    dates.push(due)
    due = nextDueDate(dueDay, new Date(due.getFullYear(), due.getMonth(), due.getDate() + 1))
  }
  return dates
}

export function buildCashFlowForecast(state: AppState, derived: DerivedMetrics, opts?: ForecastOptions): CashFlowForecast {
  const today = midnight(new Date())
  const days = forecastHorizonDays(state)
  const horizon = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days)

  // Optional include-lists (null = include all active). Set during forecast setup.
  const incCommit = state.forecast_settings.commitment_ids
  const incSavings = state.forecast_settings.savings_ids

  // Spendable cash now. availableBalance = actual balance − emergency fund.
  // We deliberately do NOT use realFreeMoney here: that already subtracts
  // committed amounts, which we re-introduce below as explicit events.
  const currentBalance = Math.round(derived.availableBalance)

  const events: CashFlowEvent[] = []

  // ── Upcoming commitments (EMI / rent / insurance / recurring) ──
  for (const c of state.commitments) {
    if (c.is_active === false) continue
    if (incCommit != null && !incCommit.includes(c.id)) continue
    if (!(c.remaining > 0)) continue
    const amount = Math.round(Math.min(c.amount, c.remaining))
    if (!(amount > 0)) continue

    if (c.is_recurring && c.frequency === 'yearly') {
      // On each renewal date in the horizon, unless already paid. No due date → not placed.
      for (const due of itemDuesAround(c, today, 0, Math.ceil(days / 365) + 1)) {
        if (due < today || due > horizon || isDueCovered(c, c.last_paid_date, due)) continue
        events.push({ date: isoOf(due), title: c.name, amount: Math.round(c.amount), type: 'expense', source: 'commitment', category_id: c.category_id })
      }
    } else if (c.is_recurring && c.due_day != null) {
      let remainingAmt = c.remaining
      const installmentsDone = c.current_installment ?? 0
      const totalInstallments = c.total_installments
      let count = 0
      for (const due of allDueDates(c.due_day, today, horizon)) {
        if (totalInstallments != null && installmentsDone + count >= totalInstallments) break
        // Same as the savings loop below: skip a due date already paid.
        if (isDueCovered(c, c.last_paid_date, due)) continue
        const payAmt = Math.round(Math.min(c.amount, remainingAmt))
        if (!(payAmt > 0)) break
        events.push({ date: isoOf(due), title: c.name, amount: payAmt, type: 'expense', source: 'commitment', category_id: c.category_id })
        remainingAmt -= payAmt
        count++
      }
    } else {
      let due: Date | null = null
      if (c.due_day != null) {
        due = nextDueDate(c.due_day, today)
      } else if (c.due_date) {
        const parsed = new Date(c.due_date + 'T00:00:00')
        due = parsed < today ? today : parsed
      }
      if (!due || due > horizon) continue
      events.push({ date: isoOf(due), title: c.name, amount, type: 'expense', source: 'commitment', category_id: c.category_id })
    }
  }

  // ── Upcoming savings contributions (SIP / gold / RD / chit …) ──
  for (const s of state.savings) {
    if (s.is_active === false) continue
    if (incSavings != null && !incSavings.includes(s.id)) continue
    if (!s.is_recurring) continue
    if (s.total_installments != null && s.current_installment >= s.total_installments) continue
    const lastDay = s.last_contribution_date ? new Date(s.last_contribution_date).getDate() : null
    const dueDay = s.due_day ?? lastDay ?? state.settings.salary_date ?? 1
    const amount = Math.round(s.amount)
    if (!(amount > 0)) continue

    let installmentsDone = s.current_installment
    let count = 0
    for (const due of allDueDates(dueDay, today, horizon)) {
      if (s.total_installments != null && installmentsDone + count >= s.total_installments) break
      // Skip a due date already paid — otherwise a contribution just recorded is
      // reserved again on its own due date (paid 1 Jul, due 27 Jul), or one paid
      // ahead on payday (paid 29 Sep for 10 Oct) is reserved a second time.
      if (isDueCovered(s, s.last_contribution_date, due)) continue
      events.push({ date: isoOf(due), title: s.name, amount, type: 'expense', source: 'saving', category_id: s.category_id, is_prized: s.is_prized || undefined })
      count++
    }
  }

  // ── Upcoming credit-card bills ──
  // The BILLED amount is always projected, on the card's next due date.
  // The UNBILLED amount — money already spent that gets statemented at the next
  // bill date and falls due one due-day later — is projected ONLY when the
  // caller opts in via `includeUnbilledCards`. See ForecastOptions for why it is
  // off by default.
  if (state.settings.track_credit_cards) {
    for (const cc of state.credit_cards) {
      if (cc.is_active === false) continue
      if (!(cc.current_balance > 0)) continue
      const billing = getCreditCardBilling(cc, state.transactions, today)

      const pushBill = (dateStr: string, title: string, amount: number) => {
        if (!(amount > 0)) return
        const due = new Date(dateStr + 'T00:00:00')
        if (due < today || due > horizon) return
        const rounded = Math.round(amount)
        // Both halves land on the same due day when the statement generates
        // before that day (bill 15th, due 25th). Merge rather than show the
        // same card twice on one date.
        const same = events.find(e => e.source === 'card' && e.card_id === cc.id && e.date === dateStr)
        if (same) { same.amount += rounded; return }
        events.push({ date: dateStr, title, amount: rounded, type: 'expense', source: 'card', card_id: cc.id })
      }

      // The billed amount is due on its STATEMENT's due date, not the next due day after today —
      // on the due day itself that is already next month, which dropped an unpaid bill out of the
      // forecast exactly when it mattered. Unpaid past the due date → still owed, so it carries
      // forward to today, every day, until it is paid.
      const todayIso = isoOf(today)
      pushBill(billing.statementDueDate < todayIso ? todayIso : billing.statementDueDate, `${cc.name} bill`, billing.billedAmount)

      // Unbilled debt is statemented at the next bill date and falls due one due-day later.
      const nextBill = new Date(billing.nextBillDate + 'T00:00:00')
      const afterBill = new Date(nextBill.getFullYear(), nextBill.getMonth(), nextBill.getDate() + 1)
      const nextBillDue = nextDueDate(cc.due_day, afterBill)
      if (opts?.includeUnbilledCards) {
        pushBill(isoOf(nextBillDue), `${cc.name} next bill`, billing.unbilledAmount)
      } else {
        // Credit-card-to-bank principal not billed yet. The transfer raised a bank
        // balance with borrowed money; it is reserved on the due date of the bill it
        // will land on — the same date and horizon rule as every other card bill, so
        // it reads the same before and after the statement generates (income due
        // before that date covers it). Skipped above, where the unbilled "next bill"
        // already carries it. One definition: unbilledCardAdvance (src/lib/card-transfer.ts).
        const held = Math.round(unbilledCardAdvance(cc, state.transactions, billing))
        if (held > 0 && nextBillDue >= today && nextBillDue <= horizon) {
          events.push({ date: isoOf(nextBillDue), title: `${cc.name} cash advance`, amount: held, type: 'expense', source: 'card-advance', card_id: cc.id })
        }
      }
    }
  }

  // ── Pending borrowed money you still owe — assume repayment at next income event ──
  // If income was just received (cycle active, early in cycle), schedule repayments
  // within a few days rather than waiting for next month's salary.
  {
    const owed = state.borrowings.filter(b => b.direction === 'borrowed' && b.remaining_amount > 0)
    if (owed.length > 0) {
      const pattern = getIncomePattern(state.settings)
      const cycle = derived.financialCycle
      const cycleJustStarted = cycle && cycle.status === 'active' && cycle.currentDay <= 3
      let heuristicDue: Date
      if (cycleJustStarted) {
        heuristicDue = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1)
      } else if (pattern === 'monthly' && state.settings.salary_date != null) {
        heuristicDue = nextDueDate(state.settings.salary_date, today)
      } else if (pattern === 'weekly' && state.settings.income_day != null) {
        heuristicDue = nextWeekday(state.settings.income_day, today)
      } else {
        heuristicDue = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 14)
      }
      for (const b of owed) {
        // horizon (today + forecast_settings.days) gates this — NOT the financial
        // cycle. A repayment belonging to a future cycle still shows here as long
        // as it's inside the selected 30/60/90-day window.
        let bDue = heuristicDue
        if (b.repayment_date) {
          const [y, m, dd] = b.repayment_date.split('-').map(Number)
          bDue = new Date(y, m - 1, dd)
        }
        if (bDue >= today && bDue <= horizon) {
          events.push({ date: isoOf(bDue), title: `Repay ${b.person_name}`, amount: Math.round(b.remaining_amount), type: 'expense', source: 'borrowing' })
        }
      }
    }
  }

  // ── Planned expenses (one-time user-defined future spending) ──
  for (const pe of state.planned_expenses) {
    if (pe.is_completed) continue
    const [y, m, dd] = pe.planned_date.split('-').map(Number)
    const due = new Date(y, m - 1, dd)
    if (due < today || due > horizon) continue
    const amount = Math.round(pe.amount)
    if (!(amount > 0)) continue
    events.push({ date: pe.planned_date, title: pe.title, amount, type: 'expense', source: 'planned', category_id: pe.category_id })
  }

  // ── Income events (pattern-aware) ──
  let nextSalaryDate: string | undefined
  const incomeEvents = generateIncomeEvents(state, today, horizon)
  for (const ev of incomeEvents) {
    if (!nextSalaryDate) nextSalaryDate = ev.date
    events.push(ev)
  }

  // ── Sort chronologically (income settles before expenses on the same day) ──
  events.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    if (a.type !== b.type) return a.type === 'income' ? -1 : 1
    return 0
  })

  // ── Run the balance forward ──
  let running = currentBalance
  let lowestBalance = currentBalance
  let lowestBalanceDate: string | undefined

  const projections: CashFlowProjection[] = events.map(event => {
    running += event.type === 'income' ? event.amount : -event.amount
    if (running < lowestBalance) {
      lowestBalance = running
      lowestBalanceDate = event.date
    }
    return { event, balanceAfter: Math.round(running) }
  })

  // ── Recovery point: if the balance dips below zero, the first event after that
  //    where it climbs back to >= 0 (so the user knows how long the squeeze lasts).
  let recoveryDate: string | undefined
  let recoveryBalance: number | undefined
  if (lowestBalance < 0) {
    let wentNegative = false
    for (const p of projections) {
      if (p.balanceAfter < 0) wentNegative = true
      else if (wentNegative && p.balanceAfter >= 0) {
        recoveryDate = p.event.date
        recoveryBalance = p.balanceAfter
        break
      }
    }
  }

  return {
    currentBalance,
    lowestBalance: Math.round(lowestBalance),
    lowestBalanceDate,
    nextSalaryDate,
    recoveryDate,
    recoveryBalance,
    projections,
  }
}

export function simulatePurchase(state: AppState, derived: DerivedMetrics, amount: number, opts?: ForecastOptions): CashFlowForecast {
  return buildCashFlowForecast(state, {
    ...derived,
    availableBalance: derived.availableBalance - amount,
  }, opts)
}

// Whole days from today until an ISO date (>= 0).
export function daysUntil(isoDate: string): number {
  const today = midnight(new Date())
  const [y, m, dd] = isoDate.split('-').map(Number)
  const target = new Date(y, m - 1, dd)
  return Math.max(0, Math.round((target.getTime() - today.getTime()) / 86400000))
}
