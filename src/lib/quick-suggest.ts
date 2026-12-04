/**
 * Smart Quick Add — deterministic, on-device suggestion engine.
 *
 * Ranks the user's own past descriptions by frequency, recency and how well they
 * fit the current time of day and weekday, and infers the category / account /
 * merchant that usually goes with each. No network, no LLM. Rules and the "why"
 * behind every threshold: docs/claude/quick-add-suggestions.md.
 *
 * Everything here is pure (the history loader takes its fetcher as an argument),
 * so the whole engine is unit-tested in src/lib/__tests__/quick-suggest.test.ts.
 */
import type { Transaction } from '@/types'
import { txTime } from '@/lib/utils'

/** The columns the history fetch selects — only what the engine reads. */
export const SUGGESTION_COLUMNS =
  'id, transaction_date, transaction_time, created_at, description, amount, transaction_type, category_id, from_account_id, credit_card_id, master_id, split_group_id, fee_for, reimbursement_for'

export type SuggestionRow = Pick<Transaction,
  'id' | 'transaction_date' | 'description' | 'amount' | 'transaction_type' | 'category_id' | 'from_account_id' | 'created_at'
> & Partial<Pick<Transaction,
  'transaction_time' | 'credit_card_id' | 'master_id' | 'split_group_id' | 'fee_for' | 'reimbursement_for'
>>

/** Out ranks expense history, In ranks income history; Move has no suggestions. */
export type SuggestKind = 'expense' | 'income'

/** How far back the history fetch reaches, and its row cap. 120 days gives ~17
 *  occurrences of each weekday — enough for weekday/time signals — while the cap
 *  keeps one fetch cheap even for very heavy users. */
export const HISTORY_DAYS = 120
export const HISTORY_MAX_ROWS = 1500

/** Score weights. Each signal is normalised to [0,1]; the weights sum to 1. */
export const WEIGHTS = { freq: 0.35, recency: 0.25, time: 0.30, day: 0.10 } as const

export const THRESHOLDS = {
  /** Minimum occurrences for a description to count as a personal habit. Below
   *  this it is still shown — after the habits — as a recently used entry. */
  habitMin: 2,
  /** Recency half-life-ish: exp(-days / recencyDays). */
  recencyDays: 14,
  /** ±minutes around "now" that count as the same time of day. */
  timeWindowMin: 60,
  /** Time-of-day evidence: none below weak, half weight weak..strong-1, full from strong. */
  timeWeakMin: 3,
  timeStrongMin: 5,
  /** Weekday evidence, same shape. Weekday needs more data than time of day:
   *  one stray week moves a 1-in-7 share a lot. */
  dayWeakMin: 4,
  dayStrongMin: 7,
  /** "Usual around now" caption: strong time evidence AND most occurrences in the window. */
  timeCaptionFit: 0.5,
  /** Share the most common value needs before it is offered as a prefill. */
  modalShare: 0.6,
  /** Account prefill needs at least this many single-account (non-split) observations. */
  accountMin: 2,
  /** Merchant prediction from tags needs at least this many tagged rows. */
  masterTaggedMin: 3,
  /** Typical amount (display only): last N non-split amounts, at least M, one exact value ≥ modalShare. */
  amountLookback: 10,
  amountMin: 3,
  /** How many chips / dropdown rows. */
  chips: 6,
  matches: 4,
  /** Characters typed before the description dropdown opens. */
  matchMinChars: 2,
} as const

export interface LocalNow {
  /** Minutes since local midnight. */
  minutes: number
  /** 0 = Sunday, local. */
  weekday: number
  /** Local calendar date 'YYYY-MM-DD'. */
  todayIso: string
}

/** The device's local clock — the user's timezone. Captured once per sheet open. */
export function localNow(d: Date = new Date()): LocalNow {
  const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate()
  return {
    minutes: d.getHours() * 60 + d.getMinutes(),
    weekday: d.getDay(),
    todayIso: `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  }
}

/** Weekday of a local calendar date string. Parsed as y/m/d parts, never through
 *  `new Date('YYYY-MM-DD')`, which is UTC midnight and shifts the day west of GMT. */
export function weekdayOf(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(y, m - 1, d).getDay()
}

/** Whole days between two calendar dates (b − a), timezone-free. */
export function daysBetween(aIso: string, bIso: string): number {
  const [ay, am, ad] = aIso.split('-').map(Number)
  const [by, bm, bd] = bIso.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000)
}

/** Local minutes-of-day a row happened at: the time the user chose, else when it
 *  was recorded (txTime — the app's single reader for this). */
export function rowMinutes(r: Pick<SuggestionRow, 'transaction_time' | 'created_at'>): number {
  const [h, m] = txTime(r).split(':').map(Number)
  return h * 60 + m
}

/** Distance in minutes between two times of day, around the clock (23:30 ↔ 00:15 = 45). */
export function circularMinutes(a: number, b: number): number {
  const d = Math.abs(a - b) % 1440
  return Math.min(d, 1440 - d)
}

export const normalizeDescription = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase()

/** Which rows are history for a kind. Card-to-bank fees are bookkeeping, not a
 *  habit; a reimbursement is money back, not income the user "adds". */
export function isEligible(r: SuggestionRow, kind: SuggestKind): boolean {
  if (!r.description?.trim()) return false
  if (kind === 'expense') return r.transaction_type === 'expense' && !r.fee_for
  return r.transaction_type === 'income' && !r.reimbursement_for
}

export interface SuggestionGroup {
  key: string
  /** Most recent original casing. */
  label: string
  /** Occurrences — a split payment counts once, not once per leg. */
  n: number
  lastDate: string
  minutes: number[]
  weekdays: number[]
  categories: Map<string, number>
  /** Single-account occurrences only (split legs name several accounts). */
  accounts: Map<string, number>
  accountObs: number
  masters: Map<string, number>
  taggedObs: number
  /** Newest first, single-account occurrences only. */
  amounts: number[]
}

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1)

const newestFirst = (a: SuggestionRow, b: SuggestionRow): number =>
  b.transaction_date.localeCompare(a.transaction_date)
  || rowMinutes(b) - rowMinutes(a)
  || (b.created_at ?? '').localeCompare(a.created_at ?? '')

export function buildGroups(rows: SuggestionRow[], kind: SuggestKind): SuggestionGroup[] {
  const groups = new Map<string, SuggestionGroup>()
  const seenSplits = new Set<string>()
  const sorted = rows.filter(r => isEligible(r, kind)).sort(newestFirst)
  for (const r of sorted) {
    if (r.split_group_id) {
      if (seenSplits.has(r.split_group_id)) continue
      seenSplits.add(r.split_group_id)
    }
    const key = normalizeDescription(r.description)
    let g = groups.get(key)
    if (!g) {
      g = {
        key, label: r.description.trim().replace(/\s+/g, ' '), n: 0, lastDate: r.transaction_date,
        minutes: [], weekdays: [], categories: new Map(), accounts: new Map(), accountObs: 0,
        masters: new Map(), taggedObs: 0, amounts: [],
      }
      groups.set(key, g)
    }
    g.n++
    g.minutes.push(rowMinutes(r))
    g.weekdays.push(weekdayOf(r.transaction_date))
    if (r.category_id) bump(g.categories, r.category_id)
    if (r.master_id) { bump(g.masters, r.master_id); g.taggedObs++ }
    if (!r.split_group_id) {
      const acc = r.from_account_id ?? r.credit_card_id ?? null
      if (acc) { bump(g.accounts, acc); g.accountObs++ }
      g.amounts.push(Number(r.amount))
    }
  }
  return [...groups.values()]
}

const evidence = (n: number, weak: number, strong: number): number =>
  n < weak ? 0 : n < strong ? 0.5 : 1

export interface ScoreParts {
  score: number
  freq: number
  recency: number
  timeFit: number
  timeConf: number
  dayFit: number
  dayConf: number
}

export function scoreGroup(g: SuggestionGroup, nMax: number, now: LocalNow): ScoreParts {
  const freq = nMax > 0 ? Math.log(1 + g.n) / Math.log(1 + nMax) : 0
  const recency = Math.exp(-Math.max(0, daysBetween(g.lastDate, now.todayIso)) / THRESHOLDS.recencyDays)
  const timeFit = g.minutes.filter(m => circularMinutes(m, now.minutes) <= THRESHOLDS.timeWindowMin).length / g.n
  const timeConf = evidence(g.n, THRESHOLDS.timeWeakMin, THRESHOLDS.timeStrongMin)
  const dayShare = g.weekdays.filter(d => d === now.weekday).length / g.n
  const dayFit = Math.max(0, (dayShare - 1 / 7) / (6 / 7))
  const dayConf = evidence(g.n, THRESHOLDS.dayWeakMin, THRESHOLDS.dayStrongMin)
  const score = WEIGHTS.freq * freq + WEIGHTS.recency * recency
    + WEIGHTS.time * timeFit * timeConf + WEIGHTS.day * dayFit * dayConf
  return { score, freq, recency, timeFit, timeConf, dayFit, dayConf }
}

/** The most common value, if it holds at least modalShare of `total`. */
function modal(m: Map<string, number>, total: number): string | null {
  let best: string | null = null, bestN = 0
  for (const [k, n] of m) if (n > bestN) { best = k; bestN = n }
  return best && total > 0 && bestN / total >= THRESHOLDS.modalShare ? best : null
}

/** Display only — never written into the amount field. */
export function typicalAmount(amounts: number[]): number | null {
  const recent = amounts.slice(0, THRESHOLDS.amountLookback)
  if (recent.length < THRESHOLDS.amountMin) return null
  const counts = new Map<string, number>()
  for (const a of recent) bump(counts, String(a))
  const top = modal(counts, recent.length)
  return top === null ? null : Number(top)
}

/** What is still selectable right now, for this kind. A suggestion never points
 *  at a hidden category, an inactive account, or a deleted master. */
export interface SuggestContext {
  validCategoryIds: Set<string>
  validAccountIds: Set<string>
  liveMasterIds: Set<string>
}

export interface Suggestion {
  key: string
  label: string
  n: number
  score: number
  /** n ≥ habitMin — shown as a personal habit rather than a one-off. */
  isHabit: boolean
  /** Strong evidence the user records this around now (drives the caption). */
  usualNow: boolean
  categoryId: string | null
  accountId: string | null
  /** Predicted from the user's own Who / where tags. */
  masterId: string | null
  typicalAmount: number | null
  lastDate: string
}

export function toSuggestion(g: SuggestionGroup, parts: ScoreParts, ctx: SuggestContext): Suggestion {
  const cat = modal(g.categories, g.n)
  const acc = g.accountObs >= THRESHOLDS.accountMin ? modal(g.accounts, g.accountObs) : null
  const master = g.taggedObs >= THRESHOLDS.masterTaggedMin ? modal(g.masters, g.taggedObs) : null
  return {
    key: g.key,
    label: g.label,
    n: g.n,
    score: parts.score,
    isHabit: g.n >= THRESHOLDS.habitMin,
    usualNow: g.n >= THRESHOLDS.timeStrongMin && parts.timeFit >= THRESHOLDS.timeCaptionFit,
    categoryId: cat && ctx.validCategoryIds.has(cat) ? cat : null,
    accountId: acc && ctx.validAccountIds.has(acc) ? acc : null,
    masterId: master && ctx.liveMasterIds.has(master) ? master : null,
    typicalAmount: typicalAmount(g.amounts),
    lastDate: g.lastDate,
  }
}

export interface SuggestionIndex {
  /** Habits by score, then one-offs by recency. The score only orders — nothing
   *  personal is ever dropped for scoring low. */
  ranked: Suggestion[]
}

export function buildSuggestionIndex(rows: SuggestionRow[], kind: SuggestKind, now: LocalNow, ctx: SuggestContext): SuggestionIndex {
  const groups = buildGroups(rows, kind)
  const nMax = groups.reduce((m, g) => Math.max(m, g.n), 0)
  const all = groups.map(g => toSuggestion(g, scoreGroup(g, nMax, now), ctx))
  const habits = all.filter(s => s.isHabit).sort((a, b) => b.score - a.score || b.lastDate.localeCompare(a.lastDate))
  const oneOffs = all.filter(s => !s.isHabit).sort((a, b) => b.lastDate.localeCompare(a.lastDate))
  return { ranked: [...habits, ...oneOffs] }
}

export function contextualSuggestions(index: SuggestionIndex, limit: number = THRESHOLDS.chips): Suggestion[] {
  return index.ranked.slice(0, limit)
}

export type SuggestionCaption = 'usual-now' | 'frequent' | null

export function captionFor(chips: Suggestion[]): SuggestionCaption {
  if (chips.length === 0) return null
  if (chips[0].usualNow) return 'usual-now'
  return chips.some(s => s.isHabit) ? 'frequent' : null
}

/** Description autocomplete. Label prefix beats word prefix; ties keep the
 *  index order (habit score, then recency). */
export function matchDescriptions(index: SuggestionIndex, query: string, limit: number = THRESHOLDS.matches): Suggestion[] {
  const q = normalizeDescription(query)
  if (q.length < THRESHOLDS.matchMinChars) return []
  const prefix: Suggestion[] = [], word: Suggestion[] = []
  for (const s of index.ranked) {
    if (s.key.startsWith(q)) prefix.push(s)
    else if (s.key.split(' ').some(w => w.startsWith(q))) word.push(s)
    if (prefix.length >= limit) break
  }
  return [...prefix, ...word].slice(0, limit)
}

/** What tapping a suggestion writes. Absent key = leave that field alone. There
 *  is deliberately no amount: typical amounts are shown, never filled (v1). */
export interface PrefillPatch {
  description: string
  category_id?: string
  from_account_id?: string
  master_id?: string
}

export interface PrefillFormState {
  categoryTouched: boolean
  accountTouched: boolean
  /** Who / where already set (by hand or by an earlier fill). */
  masterId: string
  splitMode: boolean
}

export function planPrefill(s: Suggestion, form: PrefillFormState): PrefillPatch {
  const patch: PrefillPatch = { description: s.label }
  if (s.categoryId && !form.categoryTouched) patch.category_id = s.categoryId
  if (s.accountId && !form.accountTouched && !form.splitMode) patch.from_account_id = s.accountId
  if (s.masterId && !form.masterId) patch.master_id = s.masterId
  return patch
}

// ── History cache ────────────────────────────────────────────────────────────

/** The engine's history: the loaded window, plus older fetched rows. Within the
 *  window state covers (newer than its oldest date) state is the only truth, so
 *  a row deleted or edited there is reflected immediately — no matter whether
 *  reconcileHistory has run yet. */
export function mergeHistory(loaded: SuggestionRow[], cache: Map<string, SuggestionRow> | null): SuggestionRow[] {
  if (!cache || cache.size === 0) return loaded
  const ids = new Set(loaded.map(t => t.id))
  const oldest = oldestDate(loaded)
  const extra: SuggestionRow[] = []
  for (const r of cache.values()) {
    if (ids.has(r.id)) continue
    if (oldest !== null && r.transaction_date > oldest) continue
    extra.push(r)
  }
  return extra.length === 0 ? loaded : [...loaded, ...extra]
}

function oldestDate(rows: SuggestionRow[]): string | null {
  let oldest: string | null = null
  for (const r of rows) if (oldest === null || r.transaction_date < oldest) oldest = r.transaction_date
  return oldest
}

const isHistoryType = (r: Pick<SuggestionRow, 'transaction_type'>) =>
  r.transaction_type === 'expense' || r.transaction_type === 'income'

/** Keeps the fetched history in step with every write the app makes, without
 *  touching any of the ~40 mutation paths: each one already updates
 *  state.transactions for the rows it changes.
 *  - Upsert every expense/income row state holds (covers edits, including to
 *    older rows loaded by scrolling, so they survive a reload back to 200).
 *  - Remove a row state now holds as another type.
 *  - Remove a cached row dated after state's oldest date that state no longer
 *    holds — inside the window state covers, absent means deleted. The boundary
 *    day itself is only partly covered, so it is left alone. */
export function reconcileHistory(cache: Map<string, SuggestionRow>, loaded: Transaction[]): void {
  if (loaded.length === 0) return
  const ids = new Set<string>()
  for (const t of loaded) {
    ids.add(t.id)
    if (isHistoryType(t)) cache.set(t.id, t)
    else cache.delete(t.id)
  }
  const oldest = oldestDate(loaded)
  for (const [id, r] of cache) {
    if (!ids.has(id) && oldest !== null && r.transaction_date > oldest) cache.delete(id)
  }
}

export const HISTORY_MAX_ATTEMPTS = 2

/** One fetch per user per session. Concurrent callers share the in-flight
 *  promise; once loaded every call resolves from memory. A failure resolves to
 *  null (Quick Add carries on with the loaded window) and may be retried by a
 *  later call, up to HISTORY_MAX_ATTEMPTS per session. */
export function createHistoryLoader(fetchRows: () => Promise<SuggestionRow[]>) {
  let rows: Map<string, SuggestionRow> | null = null
  let inflight: Promise<Map<string, SuggestionRow> | null> | null = null
  let attempts = 0
  return {
    get rows() { return rows },
    load(): Promise<Map<string, SuggestionRow> | null> {
      if (rows) return Promise.resolve(rows)
      if (inflight) return inflight
      if (attempts >= HISTORY_MAX_ATTEMPTS) return Promise.resolve(null)
      attempts++
      inflight = fetchRows()
        .then(list => { rows = new Map(list.map(r => [r.id, r])); return rows })
        .catch(() => null)
        .finally(() => { inflight = null })
      return inflight
    },
  }
}
export type HistoryLoader = ReturnType<typeof createHistoryLoader>
