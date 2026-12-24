import {
  inr, shortDate, positionHeadline,
  type CfoSnapshot, type CfoDecision, type AffordVerdict,
} from '@/lib/cfo-snapshot'
import type { CfoDeltas } from '@/lib/cfo-history'
import type { ForecastOnDate } from '@/features/forecast/lib/forecastOnDate'
import { DAYS_PER_MONTH, type SpendPace } from '@/lib/spend-pace'

// Kept apart from CfoCard.tsx so that file exports only components (fast refresh).

export type CfoCardData =
  | { kind: 'status'; snap: CfoSnapshot; decision: CfoDecision; story: string[]; deltas: CfoDeltas | null }
  | { kind: 'gap'; snap: CfoSnapshot; decision: CfoDecision }
  | { kind: 'liquid'; snap: CfoSnapshot }
  | { kind: 'balances'; snap: CfoSnapshot }
  | { kind: 'upcoming'; snap: CfoSnapshot }
  | { kind: 'free'; snap: CfoSnapshot }
  | { kind: 'weekly'; snap: CfoSnapshot }
  | { kind: 'afford'; snap: CfoSnapshot; amount: number | null; verdict: AffordVerdict | null }
  | { kind: 'changed'; snap: CfoSnapshot; deltas: CfoDeltas | null }
  | { kind: 'balanceOn'; snap: CfoSnapshot; result: ForecastOnDate }
  | { kind: 'pace'; snap: CfoSnapshot; pace: SpendPace; focus: 'daily' | 'monthly' | 'both'; complete: boolean }

export function relativeCheckTime(iso: string, now: number = Date.now()): string {
  const h = Math.floor((now - Date.parse(iso)) / 3_600_000)
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`
  const d = Math.floor(h / 24)
  return d === 1 ? 'yesterday' : `${d} days ago`
}

// The one plain sentence at the top of every CFO answer. Also stands in for a
// local answer's text in the chat history sent to the model.
export function cfoHeadline(card: CfoCardData): string {
  const s = card.snap
  switch (card.kind) {
    case 'status':
    case 'gap':
    case 'free':
      return positionHeadline(s)
    case 'liquid':
      return `You have ${inr(s.liquidCash)} in cash across ${s.accounts.length} account${s.accounts.length === 1 ? '' : 's'}.`
    case 'balances':
      return `Your balances total ${inr(s.liquidCash)}.`
    case 'upcoming': {
      const total = s.mandatoryTotal + s.flexibleTotal
      const when = s.nextIncomeDate ? `before your ${s.incomeLabel} on ${shortDate(s.nextIncomeDate)}` : 'in the next 30 days'
      return s.obligations.length ? `${inr(total)} is due ${when}.` : `Nothing scheduled ${when}.`
    }
    case 'weekly': {
      const w = s.weekly
      if (w.budget <= 0) return `${inr(w.spent)} spent ${w.periodLabel}.`
      return w.over > 0
        ? `${inr(w.spent)} spent ${w.periodLabel} — ${inr(w.over)} over your ${inr(w.budget)} budget.`
        : `${inr(w.spent)} spent ${w.periodLabel} — ${inr(w.left)} left of your ${inr(w.budget)} budget.`
    }
    case 'afford':
      if (card.amount == null || !card.verdict) return 'Tell me the amount — for example, "Can I afford ₹8,000?"'
      return card.verdict.verdict === 'yes' ? `Yes — you can afford ${inr(card.amount)}.`
        : card.verdict.verdict === 'tight' ? `You can afford ${inr(card.amount)}, but it's tight.`
        : `Not right now — ${inr(card.amount)} would leave you short.`
    case 'changed':
      return card.deltas
        ? "Here's what moved since your last check."
        : "First check saved on this device — ask again later and I'll show what moved."
    case 'balanceOn':
      return balanceOnHeadline(card.result)
    case 'pace':
      return paceHeadline(card.pace, card.focus)
  }
}

/** Every figure is computed in spend-pace.ts; this only words it. */
export function paceHeadline(p: SpendPace, focus: 'daily' | 'monthly' | 'both'): string {
  const basis = p.basis === 'month' ? p.month : p.lastMonth!
  const when = p.basis === 'month' ? 'this month' : 'last month'
  const daily = `You spend about ${inr(p.perDay)} a day ${when} (${inr(basis.spent)} over ${basis.days} days).`
  const fixed = p.fixedMonthly > 0 ? ` with ${inr(p.fixedMonthly)} of fixed bills` : ''
  const monthly = `To live a month at this pace you need about ${inr(p.monthlyNeed)}${fixed}.`
  if (focus === 'daily') return daily
  if (focus === 'monthly') return `You need about ${inr(p.monthlyNeed)} a month: ${inr(p.dayToDayMonthly)} day-to-day (${inr(p.perDay)} × ${DAYS_PER_MONTH} days)${p.fixedMonthly > 0 ? ` + ${inr(p.fixedMonthly)} fixed bills` : ''}.`
  return `${daily} ${monthly}`
}

// Names the forecast's own terms ("available" = after the emergency fund) so the
// figure reads the same as the Cash Flow Forecast page.
function balanceOnHeadline(r: ForecastOnDate): string {
  if (r.status === 'past') return `${shortDate(r.date)} has already passed — I can only forecast from today.`
  const amount = r.balance < 0 ? `short by ${inr(-r.balance)}` : `${r.mode === 'lifestyle' ? 'about ' : ''}${inr(r.balance)} available`
  if (r.status === 'beyond') {
    return `${shortDate(r.date)} is past your ${r.horizonDays}-day forecast. By ${shortDate(r.asOf)}, the last day it covers, you'll be ${amount}.`
  }
  return r.balance < 0
    ? `On ${shortDate(r.date)} you'll be ${amount}.`
    : `On ${shortDate(r.date)} you'll have ${amount}.`
}
