import type { Category, Commitment, EmergencyFundEntry, EmergencyFundEntryKind, Group, LifeEvent, Transaction } from '@/types'
import { forSpendAnalytics, spendAmount } from '@/lib/reimbursements'
import { ringFencedEventIds, countsTowardBudget } from '@/lib/events'
import { getCategoryBucket } from '@/lib/budget-strategy'

// Emergency Fund — the client half of the ledger in
// supabase/migrations/20261130000001_emergency_fund_ledger.sql.
//
// settings.emergency_fund stays the ONE reserve value every reader uses. It
// changes only through two RPCs (wrapped in useSupabaseData) and two triggers on
// transactions; each writes a ledger row in the same database transaction. This
// file holds what the UI needs to describe and pre-check those calls. The server
// re-checks everything.

const toPaise = (v: number) => Math.round(v * 100)
const fromPaise = (p: number) => p / 100

/** Why an expense can't be marked "paid from emergency fund", or null when it can.
 *  Mirrors mp_emergency_fund_set_use's checks, so the toggle can explain itself
 *  instead of failing on Save. */
export function emergencyUseBlock(
  t: Pick<Transaction, 'transaction_type' | 'fee_for' | 'credit_card_id' | 'from_account_id'> & { split_group_id?: string | null },
): string | null {
  if (t.transaction_type !== 'expense') return 'Only an expense can be paid from the emergency fund.'
  if (t.fee_for) return 'A card transfer fee can’t be paid from the emergency fund.'
  // The reserve is carved from account balances; a card purchase doesn't touch
  // them until the bill is paid, so taking reserve for it would RAISE free money.
  if (t.credit_card_id || !t.from_account_id) return 'Only an expense paid from a bank, cash or wallet account can use the emergency fund.'
  return null
}

/** How much a set_use call would actually take — the server's clamp:
 *  wanted = min(requested, reserve + what this expense already uses). */
export function clampedUse(requested: number, reserve: number, currentUse: number): number {
  return fromPaise(Math.max(0, Math.min(toPaise(requested), toPaise(reserve) + toPaise(currentUse))))
}

/** Net reserve one expense currently uses (I3's left-hand side), from loaded entries. */
export function emergencyUseOf(transactionId: string, entries: Pick<EmergencyFundEntry, 'transaction_id' | 'delta'>[]): number {
  let paise = 0
  for (const e of entries) if (e.transaction_id === transactionId) paise -= toPaise(e.delta)
  return fromPaise(Math.max(0, paise))
}

/** Set exact amount: the line the sheet shows before Save. */
export function adjustPreview(current: number, next: number): { current: number; next: number; difference: number } {
  return { current, next, difference: fromPaise(toPaise(next) - toPaise(current)) }
}

export const ENTRY_LABELS: Record<EmergencyFundEntryKind, string> = {
  opening: 'Starting amount',
  set_aside: 'Set aside',
  take_out: 'Taken out',
  use: 'Paid from fund',
  adjust: 'Set exact amount',
}

/** The history row's title. A positive 'use' is money coming back (untoggled,
 *  edited down, deleted). */
export function entryTitle(e: Pick<EmergencyFundEntry, 'kind' | 'delta'>): string {
  if (e.kind === 'use' && e.delta > 0) return 'Returned to fund'
  return ENTRY_LABELS[e.kind]
}

/** What the RPC wrappers resolve to. */
export interface EmergencyFundResult {
  reserve: number
  changed: boolean
  replayed: boolean
  entry: EmergencyFundEntry | null
  /** set_use only. */
  applied_use?: number
  requested_use?: number
}

/** A user-facing sentence for a failed emergency-fund call. The RPCs raise
 *  PT4xx with messages written for the user. */
export function emergencyFundErrorText(err: unknown): string {
  const e = err as { code?: string; message?: string } | null
  if (e?.code === 'PT409') return 'This change was already sent with different details. Close and try again.'
  if (e?.code?.startsWith('PT') && e.message) return e.message
  return 'Couldn’t reach the server. Check your connection and try again.'
}

// ── Target and coverage (Commit 2) ──────────────────────────────────────────
//
// target  = emergency_target_months × monthly essentials
// covers  = reserve / monthly essentials (months)
//
// Monthly essentials come from REAL spending when there is at least one
// complete month of it: the average Needs-bucket spend (getCategoryBucket) over
// the last EMERGENCY_LOOKBACK_MONTHS complete calendar months, read through
// forSpendAnalytics + spendAmount (reimbursements netted) and skipping
// ring-fenced life events (countsTowardBudget) — a wedding isn't a monthly need.
// That span is longer than state.transactions' 200-row window, so the rows come
// from fetchEssentialSpend. Without a complete month it falls back to active
// recurring commitments, and the UI must say "estimated".

export const EMERGENCY_TARGET_MONTH_OPTIONS = [3, 6, 12] as const
export type EmergencyTargetMonths = typeof EMERGENCY_TARGET_MONTH_OPTIONS[number]
/** Start achievable; 6 or 12 is the upgrade. Mirrors the column default. */
export const DEFAULT_EMERGENCY_TARGET_MONTHS: EmergencyTargetMonths = 3
export const EMERGENCY_LOOKBACK_MONTHS = 3

export function emergencyTargetMonths(v: number | null | undefined): EmergencyTargetMonths {
  return (EMERGENCY_TARGET_MONTH_OPTIONS as readonly number[]).includes(v ?? NaN)
    ? (v as EmergencyTargetMonths)
    : DEFAULT_EMERGENCY_TARGET_MONTHS
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** The complete calendar months the average may use: the last
 *  EMERGENCY_LOOKBACK_MONTHS before the current month, keeping only those that
 *  start on or after the user's first transaction (a half-tracked month would
 *  understate essentials). Oldest first. */
export function essentialsWindow(today: Date, firstTxnDate: string | null): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = []
  for (let i = EMERGENCY_LOOKBACK_MONTHS; i >= 1; i--) {
    const s = new Date(today.getFullYear(), today.getMonth() - i, 1)
    const e = new Date(today.getFullYear(), today.getMonth() - i + 1, 0)
    if (!firstTxnDate || firstTxnDate > ymd(s)) continue
    out.push({ start: ymd(s), end: ymd(e) })
  }
  return out
}

/** Recurring commitments as a monthly amount — the estimate when there's no
 *  complete month of spending yet. */
export function monthlyCommitments(commitments: Pick<Commitment, 'amount' | 'is_active' | 'is_recurring' | 'frequency'>[]): number {
  let paise = 0
  for (const c of commitments) {
    if (c.is_active === false || !c.is_recurring || !(c.amount > 0)) continue
    const monthly = c.frequency === 'weekly' ? c.amount * 52 / 12
      : c.frequency === 'yearly' ? c.amount / 12
      : c.amount
    paise += toPaise(monthly)
  }
  return fromPaise(paise)
}

export type EssentialsSource = 'spending' | 'commitments' | 'none'

export interface MonthlyEssentials {
  source: EssentialsSource
  /** ₹ per month; 0 when source is 'none'. */
  monthly: number
  /** Complete months averaged (spending only). */
  months: number
}

export function computeMonthlyEssentials(input: {
  rows: Transaction[]
  categories: Category[]
  groups: Group[]
  events: LifeEvent[]
  commitments: Commitment[]
  firstTxnDate: string | null
  today: Date
}): MonthlyEssentials {
  const window = essentialsWindow(input.today, input.firstTxnDate)
  if (window.length > 0) {
    const from = window[0].start
    const to = window[window.length - 1].end
    const catMap = new Map(input.categories.map(c => [c.id, c]))
    const ringFenced = ringFencedEventIds(input.events)
    let paise = 0
    for (const t of forSpendAnalytics(input.rows)) {
      if (t.transaction_type !== 'expense' && t.transaction_type !== 'commitment') continue
      if (t.transaction_date < from || t.transaction_date > to) continue
      if (!countsTowardBudget(t, ringFenced)) continue
      const cat = catMap.get(t.category_id ?? '')
      if (!cat || getCategoryBucket(cat, input.groups) !== 'needs') continue
      paise += toPaise(spendAmount(t))
    }
    const monthly = Math.round(paise / window.length) / 100
    if (monthly > 0) return { source: 'spending', monthly, months: window.length }
  }
  const est = monthlyCommitments(input.commitments)
  return est > 0 ? { source: 'commitments', monthly: est, months: 0 } : { source: 'none', monthly: 0, months: 0 }
}

export interface EmergencyTarget {
  essentials: MonthlyEssentials
  targetMonths: EmergencyTargetMonths
  /** null when there's nothing to base a target on. */
  target: number | null
  /** Months the reserve covers, one decimal; null without a target. */
  coverageMonths: number | null
  /** 0–1 toward the target; null without a target. */
  progress: number | null
}

export function emergencyTarget(reserve: number, essentials: MonthlyEssentials, targetMonthsSetting: number | null | undefined): EmergencyTarget {
  const targetMonths = emergencyTargetMonths(targetMonthsSetting)
  if (essentials.source === 'none' || !(essentials.monthly > 0)) {
    return { essentials, targetMonths, target: null, coverageMonths: null, progress: null }
  }
  const target = Math.round(essentials.monthly * targetMonths)
  return {
    essentials, targetMonths, target,
    coverageMonths: Math.floor((Math.max(0, reserve) / essentials.monthly) * 10) / 10,
    progress: Math.min(1, Math.max(0, reserve) / target),
  }
}

/** "Covers 0.2 of 3 months" — the tile hint and the page line. */
export function coverageLabel(t: EmergencyTarget): string | null {
  if (t.coverageMonths === null) return null
  return `Covers ${t.coverageMonths} of ${t.targetMonths} months`
}

// ── Backing check + rebuild nudge ─────────────────────────────────────────

export interface EmergencyBacking {
  reserve: number
  /** How much of the reserve the actual balance covers (0 … reserve). */
  backed: number
  /** reserve − backed; > 0 by construction. */
  shortfall: number
}

/** The reserve is an earmark carved out of the actual balance. When the balance
 *  falls below it, part of the reserve exists only on paper. Null when it's fully
 *  backed (or there's no reserve). */
export function emergencyBacking(actualBalance: number, reserve: number): EmergencyBacking | null {
  if (!(reserve > 0)) return null
  const backed = fromPaise(Math.min(toPaise(reserve), Math.max(0, toPaise(actualBalance))))
  const shortfall = fromPaise(toPaise(reserve) - toPaise(backed))
  return shortfall > 0 ? { reserve, backed, shortfall } : null
}

export interface EmergencyRebuild {
  /** target − reserve. */
  gap: number
  /** Whole rupees a month, rounded up, to close the gap in `months`. */
  monthly: number
  /** = the target's months setting: a 3-month fund rebuilds over 3 months, a 12-month one over 12. */
  months: number
}

/** Suggested monthly set-aside to reach the target. Null without a target or once reached. */
export function emergencyRebuild(t: EmergencyTarget | null, reserve: number): EmergencyRebuild | null {
  if (!t || t.target === null) return null
  const gap = fromPaise(toPaise(t.target) - toPaise(Math.max(0, reserve)))
  if (!(gap > 0)) return null
  const months = t.targetMonths
  return { gap, monthly: Math.ceil(gap / months), months }
}

/** How far back a use of the fund makes the rebuild a Savings Suggestion. */
export const REBUILD_NUDGE_DAYS = 60

export interface RecentEmergencyUse {
  /** Net amount the fund still covers for expenses used in the window. */
  total: number
  /** Latest such use. */
  lastDate: string
}

/** Uses in the last REBUILD_NUDGE_DAYS whose expense still holds a net use —
 *  an untoggled, cut-to-zero or deleted expense (its transaction_id is nulled)
 *  doesn't count. `rows` are 'use' entries with a transaction_id, dated on or
 *  after the window start (see fetchRecentEmergencyUse). */
export function recentEmergencyUse(
  rows: Pick<EmergencyFundEntry, 'transaction_id' | 'delta' | 'entry_date'>[],
  today: Date,
): RecentEmergencyUse | null {
  const since = recentUseSince(today)
  const net = new Map<string, { paise: number; last: string }>()
  for (const r of rows) {
    if (!r.transaction_id || r.entry_date < since) continue
    const cur = net.get(r.transaction_id) ?? { paise: 0, last: '' }
    cur.paise -= toPaise(r.delta)
    if (r.delta < 0 && r.entry_date > cur.last) cur.last = r.entry_date
    net.set(r.transaction_id, cur)
  }
  let paise = 0
  let lastDate = ''
  for (const v of net.values()) {
    if (v.paise <= 0 || !v.last) continue
    paise += v.paise
    if (v.last > lastDate) lastDate = v.last
  }
  return paise > 0 ? { total: fromPaise(paise), lastDate } : null
}

/** First day of the REBUILD_NUDGE_DAYS window, as YYYY-MM-DD. */
export function recentUseSince(today: Date): string {
  return ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - REBUILD_NUDGE_DAYS))
}

/** The dashboard tile's hint: a backing shortfall outranks coverage (a covered
 *  month that isn't in your accounts covers nothing). Null → the tile's default. */
export function emergencyTileHint(t: EmergencyTarget | null, backing: EmergencyBacking | null, fmtMoney: (n: number) => string): string | null {
  if (backing) return `Only ${fmtMoney(backing.backed)} backed`
  return t ? coverageLabel(t) : null
}
