import type { Commitment, LifeEvent, Savings, Transaction } from '@/types'
import { forSpendAnalytics, spendAmount } from '@/lib/reimbursements'
import { ringFencedEventIds, countsTowardBudget } from '@/lib/events'
import { localIso } from '@/lib/utils'

/* ============================================================================
   Spend pace: "what's my average daily spend?" and "how much do I need a month?"

   Code owns these numbers. The model used to divide totals itself, picked the
   salary-cycle total while saying "this month", and divided by 30 on the 24th.

   Day-to-day spending = expense rows only, net of reimbursements (spendAmount),
     excluding life events kept outside the budget (shown separately). Bills paid
     through Recurring are 'commitment' rows and card bill payments are
     'credit_card_payment', so neither is in here. That's what lets the monthly
     need add fixed bills without counting anything twice.
   Monthly need = day-to-day per day × DAYS_PER_MONTH + fixed bills per month.
     Planned savings are shown beside it, never added in: they're a choice.
   ============================================================================ */

/** A month in the "monthly need": a round 30 days, shown in the arithmetic. */
export const DAYS_PER_MONTH = 30
/** Fewer days than this into the month and its average is too thin to plan on: use last month. */
export const MIN_DAYS_FOR_MONTH_BASIS = 7
const WEEKS_PER_MONTH = 52 / 12

export interface PacePeriod {
  from: string      // local ISO, inclusive
  to: string        // local ISO, inclusive
  days: number
  spent: number
  perDay: number
}

export interface SpendPace {
  month: PacePeriod
  lastMonth: PacePeriod | null
  /** The current financial cycle, when it starts on another day than the 1st. */
  cycle: PacePeriod | null
  /** This month's spend on life events kept outside the budget: real money, but not a monthly habit. */
  oneOffEventSpend: number
  /** Which period the monthly need is built on. */
  basis: 'month' | 'lastMonth'
  perDay: number
  dayToDayMonthly: number
  fixedMonthly: number
  fixedItems: { name: string; monthly: number }[]
  savingsMonthly: number
  monthlyNeed: number
}

const DAY_MS = 86_400_000
const daysBetween = (fromIso: string, toIso: string): number =>
  Math.round((Date.parse(toIso + 'T00:00:00') - Date.parse(fromIso + 'T00:00:00')) / DAY_MS) + 1

/** Monthly amount of a repeating item; one-off items (null) aren't monthly. */
function perMonth(amount: number, isRecurring: boolean, frequency: 'monthly' | 'weekly' | 'yearly' | null): number | null {
  if (!isRecurring || !(amount > 0)) return null
  if (frequency === 'weekly') return amount * WEEKS_PER_MONTH
  if (frequency === 'yearly') return amount / 12
  return amount  // monthly, or a recurring item with no frequency set (the app's monthly default)
}

export function computeSpendPace(args: {
  transactions: Transaction[]
  events?: LifeEvent[]
  commitments?: Commitment[]
  savings?: Savings[]
  cycleStart?: Date | null
  now?: Date
}): SpendPace {
  const now = args.now ?? new Date()
  const today = localIso(now)
  const ringFenced = ringFencedEventIds(args.events)
  const spend = forSpendAnalytics(args.transactions).filter(t => t.transaction_type === 'expense')

  const period = (from: string, to: string): PacePeriod => {
    let spent = 0
    for (const t of spend) {
      if (t.transaction_date < from || t.transaction_date > to || !countsTowardBudget(t, ringFenced)) continue
      spent += spendAmount(t)
    }
    const days = Math.max(1, daysBetween(from, to))
    return { from, to, days, spent: Math.round(spent), perDay: Math.round(spent / days) }
  }

  const monthStart = localIso(new Date(now.getFullYear(), now.getMonth(), 1))
  const month = period(monthStart, today)
  const lastStart = localIso(new Date(now.getFullYear(), now.getMonth() - 1, 1))
  const lastEnd = localIso(new Date(now.getFullYear(), now.getMonth(), 0))
  const last = period(lastStart, lastEnd)
  const lastMonth = last.spent > 0 ? last : null

  const cycleIso = args.cycleStart ? localIso(args.cycleStart) : null
  const cycle = cycleIso && cycleIso !== monthStart && cycleIso <= today ? period(cycleIso, today) : null

  const oneOffEventSpend = Math.round(spend
    .filter(t => t.transaction_date >= monthStart && t.transaction_date <= today && !countsTowardBudget(t, ringFenced))
    .reduce((s, t) => s + spendAmount(t), 0))

  const basis: SpendPace['basis'] = month.days < MIN_DAYS_FOR_MONTH_BASIS && lastMonth ? 'lastMonth' : 'month'
  const perDay = basis === 'lastMonth' ? lastMonth!.perDay : month.perDay

  const fixedItems = (args.commitments ?? [])
    .filter(c => c.is_active)
    .map(c => ({ name: c.name, monthly: perMonth(c.amount, c.is_recurring, c.frequency) }))
    .filter((c): c is { name: string; monthly: number } => c.monthly != null)
    .map(c => ({ name: c.name, monthly: Math.round(c.monthly) }))
    .sort((a, b) => b.monthly - a.monthly)
  const fixedMonthly = fixedItems.reduce((s, c) => s + c.monthly, 0)

  const savingsMonthly = Math.round((args.savings ?? [])
    .filter(s => s.is_active)
    .reduce((sum, s) => sum + (perMonth(s.amount, s.is_recurring, s.frequency) ?? 0), 0))

  const dayToDayMonthly = perDay * DAYS_PER_MONTH
  return {
    month, lastMonth, cycle, oneOffEventSpend, basis, perDay,
    dayToDayMonthly, fixedMonthly, fixedItems, savingsMonthly,
    monthlyNeed: dayToDayMonthly + fixedMonthly,
  }
}

const rs = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`

/** One context line for the chat model: every figure pre-computed and labelled, so it quotes instead of dividing. */
export function spendPaceFacts(p: SpendPace): string {
  const span = (x: PacePeriod) => `${x.from} to ${x.to}, ${x.days} days`
  return [
    `SpendPace (day-to-day spending: expenses only, net of reimbursements, life events kept outside the budget excluded; bills and card payments are NOT in it):`,
    `- this calendar month (${span(p.month)}): ${rs(p.month.spent)} = ${rs(p.month.perDay)}/day`,
    p.cycle ? `- this salary cycle (${span(p.cycle)}): ${rs(p.cycle.spent)} = ${rs(p.cycle.perDay)}/day` : '',
    p.lastMonth ? `- last month (${span(p.lastMonth)}): ${rs(p.lastMonth.spent)} = ${rs(p.lastMonth.perDay)}/day` : '',
    p.oneOffEventSpend > 0 ? `- plus ${rs(p.oneOffEventSpend)} life-event spend this month, one-off, not in the averages` : '',
    `- monthly need (based on ${p.basis === 'month' ? 'this month' : 'last month'}): day-to-day ${rs(p.perDay)} × ${DAYS_PER_MONTH} = ${rs(p.dayToDayMonthly)} + fixed bills ${rs(p.fixedMonthly)}/month = ${rs(p.monthlyNeed)}` +
      (p.savingsMonthly > 0 ? ` (planned savings ${rs(p.savingsMonthly)}/month not included)` : ''),
    `RULE: for average daily spend or monthly need, quote these figures exactly; never divide or total them yourself. MoneyMovement covers the salary cycle, not the calendar month.`,
  ].filter(Boolean).join('\n')
}
