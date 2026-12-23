// Savings Challenge — the pure maths shared by the client (src/features/savings-challenge)
// and the push-savings-challenge Edge Function. No Deno or browser APIs: both sides
// import this one file, so the push and the screen can never disagree about pace,
// "saved today" or what a reminder says. See docs/claude/savings-challenge.md.
//
// All money is integer paise. Formatting is injected (formatMoney) — nothing here
// hard-codes a currency symbol.

export const PRESET = { startPaise: 2000, incrementPaise: 2000, cellCount: 100, cellsPerWeek: 2 } as const
export const MAX_CELLS = 200
export const MAX_CELLS_PER_WEEK = 14
export const DEFAULT_REMINDER_TIME = '20:00'
export const DEFAULT_TZ = 'Asia/Kolkata'
/** A reminder goes out in the first cron run at/after the trigger slot, but never later than this. */
export const REMINDER_GRACE_MINUTES = 120
/** The cron cadence; reminder times are offered in these steps. */
export const REMINDER_STEP_MINUTES = 30

// ── Target and cells ────────────────────────────────────────────────────────

/** n/2 × (2·start + (n−1)·inc). Always an integer: 2·start·n and n(n−1)·inc are both even. */
export function challengeTargetPaise(startPaise: number, incrementPaise: number, cellCount: number): number {
  if (cellCount <= 0) return 0
  return (cellCount * (2 * startPaise + (cellCount - 1) * incrementPaise)) / 2
}

export function cellAmountPaise(startPaise: number, incrementPaise: number, cellIndex: number): number {
  return startPaise + incrementPaise * cellIndex
}

export function cellAmounts(startPaise: number, incrementPaise: number, cellCount: number): number[] {
  return Array.from({ length: Math.max(0, cellCount) }, (_, i) => cellAmountPaise(startPaise, incrementPaise, i))
}

/** Which inputs a create form may submit. Mirrors the checks in mp_challenge_create. */
export function challengeConfigError(cfg: { startPaise: number; incrementPaise: number; cellCount: number; cellsPerWeek: number }): string | null {
  const { startPaise, incrementPaise, cellCount, cellsPerWeek } = cfg
  if (!Number.isInteger(startPaise) || startPaise <= 0) return 'Enter a starting amount more than zero.'
  if (!Number.isInteger(incrementPaise) || incrementPaise < 0) return 'The increase can’t be negative.'
  if (!Number.isInteger(cellCount) || cellCount < 1 || cellCount > MAX_CELLS) return `Choose between 1 and ${MAX_CELLS} cells.`
  if (!Number.isInteger(cellsPerWeek) || cellsPerWeek < 1 || cellsPerWeek > MAX_CELLS_PER_WEEK) return `Choose between 1 and ${MAX_CELLS_PER_WEEK} cells a week.`
  if (challengeTargetPaise(startPaise, incrementPaise, cellCount) > 99_999_999_999_99) return 'That challenge is too large.'
  return null
}

// ── Progress ────────────────────────────────────────────────────────────────

export interface CellLike {
  cell_index: number
  amount_paise: number
  completed_at: string | null
}

export interface ChallengeStats {
  savedPaise: number
  remainingPaise: number
  targetPaise: number
  completedCells: number
  totalCells: number
  /** Share of cells done — NOT the share of money (cells grow, so the two differ). */
  cellPct: number
  /** Share of the target saved. */
  moneyPct: number
  isComplete: boolean
}

/** Percentages are floored separately, so 100 only shows when truly done. */
export function challengeStats(cells: CellLike[]): ChallengeStats {
  let saved = 0, target = 0, done = 0
  for (const c of cells) {
    target += c.amount_paise
    if (c.completed_at) { saved += c.amount_paise; done++ }
  }
  const total = cells.length
  const isComplete = total > 0 && done === total
  const cellPct = total > 0 ? (isComplete ? 100 : Math.floor((done / total) * 100)) : 0
  const moneyPct = target > 0 ? (isComplete ? 100 : Math.floor((saved / target) * 100)) : 0
  return { savedPaise: saved, remainingPaise: target - saved, targetPaise: target, completedCells: done, totalCells: total, cellPct, moneyPct, isComplete }
}

// ── Dates (ISO YYYY-MM-DD, calendar days, no time zone) ─────────────────────

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

/** b − a in whole calendar days. */
export function daysBetween(a: string, b: string): number {
  return Math.round((isoToUtcMs(b) - isoToUtcMs(a)) / 86_400_000)
}

export function addDays(iso: string, days: number): string {
  return new Date(isoToUtcMs(iso) + days * 86_400_000).toISOString().slice(0, 10)
}

// ── Pace and projection ─────────────────────────────────────────────────────

export type PaceStatus = 'ahead' | 'on_track' | 'behind'

/** Cells done minus cells expected at the planned pace. Ahead ≥ +1 cell, behind ≤ −2 cells. */
export function challengePace(input: { startDate: string; today: string; cellsPerWeek: number; completed: number; totalCells: number }) {
  const days = Math.max(0, daysBetween(input.startDate, input.today))
  const expected = Math.min(input.totalCells, (days / 7) * input.cellsPerWeek)
  const diff = input.completed - expected
  const status: PaceStatus = diff >= 1 ? 'ahead' : diff <= -2 ? 'behind' : 'on_track'
  return { status, expected, diff }
}

export interface Projection {
  date: string
  /** 'actual' = from the user's own completion rate; 'planned' = no completions yet, so the planned pace. */
  basis: 'actual' | 'planned'
  cellsPerWeek: number
}

/** When the last cell is likely done. Null once complete. Never stored as a deadline. */
export function projectedCompletion(input: { startDate: string; today: string; cellsPerWeek: number; completed: number; totalCells: number }): Projection | null {
  const remaining = input.totalCells - input.completed
  if (remaining <= 0) return null
  const days = daysBetween(input.startDate, input.today)
  const base = days > 0 ? input.today : input.startDate
  const weeksElapsed = Math.max(1, days / 7)
  const actual = input.completed > 0 ? input.completed / weeksElapsed : 0
  const rate = actual > 0 ? actual : input.cellsPerWeek
  return {
    date: addDays(base, Math.ceil((remaining / rate) * 7)),
    basis: actual > 0 ? 'actual' : 'planned',
    cellsPerWeek: Math.round(rate * 10) / 10,
  }
}

/** The create-sheet preview. */
export function planPreview(input: { startPaise: number; incrementPaise: number; cellCount: number; cellsPerWeek: number; startDate: string; targetDate?: string | null }) {
  const targetPaise = challengeTargetPaise(input.startPaise, input.incrementPaise, input.cellCount)
  const weeks = Math.ceil(input.cellCount / input.cellsPerWeek)
  return {
    targetPaise,
    weeks,
    projectedDate: addDays(input.startDate, weeks * 7),
    avgWeeklyPaise: Math.round((targetPaise * input.cellsPerWeek) / input.cellCount),
    requiredCellsPerWeek: input.targetDate ? requiredCellsPerWeek(input.cellCount, input.startDate, input.targetDate) : null,
  }
}

/** Cells a week needed to finish `remaining` cells by the deadline. Null if the deadline isn't ahead. */
export function requiredCellsPerWeek(remaining: number, today: string, targetDate: string): number | null {
  const days = daysBetween(today, targetDate)
  if (days <= 0) return null
  return Math.ceil((remaining / (days / 7)) * 10) / 10
}

// ── Milestones and insight ──────────────────────────────────────────────────

/** Quarter marks of n (25/50/75/100 for the preset). */
export function milestones(totalCells: number): number[] {
  return [...new Set([0.25, 0.5, 0.75, 1].map(f => Math.max(1, Math.ceil(totalCells * f))))]
}

/** The highest milestone crossed by going from `before` to `after` completed cells, or null. */
export function milestoneCrossed(before: number, after: number, totalCells: number): number | null {
  const hit = milestones(totalCells).filter(m => before < m && m <= after)
  return hit.length ? hit[hit.length - 1] : null
}

/**
 * True when mostly the smaller cells are done, leaving the big ones. Fires only when a
 * quarter of the cells are done and the money share is at most 60% of the cell share
 * (i.e. the average completed cell is at most 60% of the average cell). Stays quiet
 * for the last few cells — no point nudging then.
 */
export function imbalanceInsight(cells: CellLike[]): boolean {
  const s = challengeStats(cells)
  if (s.isComplete || s.totalCells - s.completedCells < 5) return false
  const cellShare = s.completedCells / s.totalCells
  const moneyShare = s.targetPaise > 0 ? s.savedPaise / s.targetPaise : 0
  return cellShare >= 0.25 && moneyShare <= 0.6 * cellShare
}

// ── Smart Save: "I have X to save" ──────────────────────────────────────────

export interface PickCell { cell_index: number; amount_paise: number }
export interface SmartPick {
  cells: PickCell[]
  totalPaise: number
  /** False only when a heuristic answered: the UI must say "approximate". */
  exact: boolean
}

const EMPTY_PICK: SmartPick = { cells: [], totalPaise: 0, exact: true }
/** Generic subset-sum budget: items × units. ~5e7 bit-steps is well under a second. */
const GENERIC_DP_LIMIT = 5e7

/**
 * The combination of pending cells with the largest total that doesn't exceed the budget
 * (ties → fewer cells). Every challenge's cells are an arithmetic sequence, which makes
 * an exact answer cheap at any valid size; the generic paths exist only for rows that
 * somehow don't follow the sequence.
 */
export function smartPick(pending: PickCell[], budgetPaise: number, startPaise: number, incrementPaise: number): SmartPick {
  const items = dedupe(pending).filter(c => c.amount_paise > 0)
  const budget = Math.floor(budgetPaise)
  if (items.length === 0 || !(budget > 0)) return EMPTY_PICK
  const isSequence = items.every(c => c.amount_paise === cellAmountPaise(startPaise, incrementPaise, c.cell_index))
  if (isSequence && incrementPaise === 0) {
    const k = Math.min(items.length, Math.floor(budget / startPaise))
    const cells = [...items].sort((a, b) => a.cell_index - b.cell_index).slice(0, k)
    return { cells, totalPaise: k * startPaise, exact: true }
  }
  if (isSequence && items.every(c => Number.isInteger(c.cell_index) && c.cell_index >= 0 && c.cell_index < 4096)) {
    return sequencePick(items, budget, startPaise, incrementPaise)
  }
  return genericPick(items, budget)
}

function dedupe(cells: PickCell[]): PickCell[] {
  const seen = new Set<number>()
  return cells.filter(c => (seen.has(c.cell_index) ? false : (seen.add(c.cell_index), true)))
}

/** OR `src << shift` into `dst`, calling onNew(bit) for every bit that wasn't set. */
function shiftOrInto(src: Uint32Array, dst: Uint32Array, shift: number, maxBit: number, onNew: (bit: number) => void) {
  const q = shift >>> 5, r = shift & 31
  for (let w = dst.length - 1; w >= q; w--) {
    const s = w - q
    let val = (src[s] << r) >>> 0
    if (r > 0 && s > 0) val = (val | (src[s - 1] >>> (32 - r))) >>> 0
    if (val === 0) continue
    let fresh = (val & ~dst[w]) >>> 0
    if (fresh !== 0) {
      dst[w] = (dst[w] | val) >>> 0
      while (fresh !== 0) {
        const low = fresh & -fresh
        const bit = w * 32 + (31 - Math.clz32(low))
        if (bit <= maxBit) onNew(bit)
        fresh = (fresh ^ low) >>> 0
      }
    }
  }
}

function hasBit(bits: Uint32Array, b: number): boolean {
  return ((bits[b >>> 5] >>> (b & 31)) & 1) === 1
}

/**
 * Exact: choosing k cells with index-sum S costs k·start + inc·S, so a DP over (k, S)
 * — S ≤ n²/2 — decides every reachable total. parent[k][S] stores the item that first
 * reached the state; that item's predecessor state was reachable strictly earlier, so
 * walking back rebuilds a valid distinct-cell set.
 */
function sequencePick(items: PickCell[], budget: number, start: number, inc: number): SmartPick {
  const m = items.length
  const maxS = items.reduce((s, c) => s + c.cell_index, 0)
  const words = (maxS >>> 5) + 1
  const reach: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(words))
  const stride = maxS + 1
  const parent = new Uint16Array((m + 1) * stride)
  reach[0][0] = 1
  for (let j = 0; j < m; j++) {
    const idx = items[j].cell_index
    for (let k = j; k >= 0; k--) {
      const base = (k + 1) * stride
      shiftOrInto(reach[k], reach[k + 1], idx, maxS, bit => { parent[base + bit] = j + 1 })
    }
  }
  let bestK = 0, bestS = 0, bestTotal = 0
  for (let k = 1; k <= m; k++) {
    const room = budget - k * start
    if (room < 0) break
    let s = Math.min(maxS, Math.floor(room / inc))
    while (s >= 0 && !hasBit(reach[k], s)) s--
    if (s < 0) continue
    const total = k * start + inc * s
    if (total > bestTotal) { bestTotal = total; bestK = k; bestS = s }
  }
  const cells: PickCell[] = []
  for (let k = bestK, s = bestS; k > 0; k--) {
    const j = parent[k * stride + s] - 1
    cells.push(items[j])
    s -= items[j].cell_index
  }
  return { cells: cells.sort((a, b) => a.cell_index - b.cell_index), totalPaise: bestTotal, exact: true }
}

function gcd(a: number, b: number): number { while (b) { [a, b] = [b, a % b] } return a }

function genericPick(items: PickCell[], budget: number): SmartPick {
  const g = items.reduce((acc, c) => gcd(acc, c.amount_paise), 0)
  const sumUnits = items.reduce((s, c) => s + c.amount_paise / g, 0)
  const B = Math.min(Math.floor(budget / g), sumUnits)
  if (items.length * B <= GENERIC_DP_LIMIT) {
    const reach = new Uint32Array((B >>> 5) + 1)
    const parent = new Uint16Array(B + 1)
    reach[0] = 1
    items.forEach((c, j) => shiftOrInto(reach, reach, c.amount_paise / g, B, bit => { parent[bit] = j + 1 }))
    let s = B
    while (s > 0 && !hasBit(reach, s)) s--
    const cells: PickCell[] = []
    for (let cur = s; cur > 0;) {
      const j = parent[cur] - 1
      cells.push(items[j])
      cur -= items[j].amount_paise / g
    }
    return { cells: cells.sort((a, b) => a.cell_index - b.cell_index), totalPaise: s * g, exact: true }
  }
  return { ...heuristicPick(items, budget), exact: false }
}

/** Greedy largest-first, then best single swaps / additions until nothing improves. */
function heuristicPick(items: PickCell[], budget: number): { cells: PickCell[]; totalPaise: number } {
  const sorted = [...items].sort((a, b) => b.amount_paise - a.amount_paise)
  const chosen = new Set<number>()
  let total = 0
  for (let i = 0; i < sorted.length; i++) {
    if (total + sorted[i].amount_paise <= budget) { chosen.add(i); total += sorted[i].amount_paise }
  }
  for (let guard = 0; guard < 1000; guard++) {
    let bestGain = 0, out = -1, inn = -1
    for (let i = 0; i < sorted.length; i++) {
      if (chosen.has(i)) continue
      const add = sorted[i].amount_paise
      if (total + add <= budget && add > bestGain) { bestGain = add; out = -1; inn = i }
      for (const o of chosen) {
        const gain = add - sorted[o].amount_paise
        if (gain > bestGain && total + gain <= budget) { bestGain = gain; out = o; inn = i }
      }
    }
    if (inn < 0) break
    if (out >= 0) chosen.delete(out)
    chosen.add(inn)
    total += bestGain
  }
  const cells = [...chosen].map(i => sorted[i]).sort((a, b) => a.cell_index - b.cell_index)
  return { cells, totalPaise: total }
}

// ── Reminders ───────────────────────────────────────────────────────────────

export interface LocalParts { date: string; minutes: number; weekday: number }

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/** Local calendar date, minute of day and weekday (0 = Sunday) of an instant in a zone. */
export function localParts(at: Date, timeZone: string): LocalParts {
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: DEFAULT_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
  }
  const p: Record<string, string> = {}
  for (const part of fmt.formatToParts(at)) p[part.type] = part.value
  const hour = Number(p.hour) % 24
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: hour * 60 + Number(p.minute), weekday: WEEKDAYS[p.weekday] ?? 0 }
}

/** 'HH:MM' or 'HH:MM:SS' → minute of day. */
export function timeToMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

export interface ReminderChallenge {
  id: string
  name: string
  created_at: string
  is_active: boolean
  archived_at: string | null
  start_date: string
  cell_count: number
  completed_cells: number
  cells_per_week: number
  target_paise: number
  smallest_pending_paise: number | null
  reminder_enabled: boolean
  reminder_time: string
  reminder_days: number[]
  reminder_tz: string | null
  weekly_summary_enabled: boolean
  /** completed_at of this challenge's cells completed in (at least) the last 8 days. */
  recent_completions: string[]
}

export type ReminderSkip = 'nothing_scheduled' | 'before_slot' | 'after_window' | 'already_sent' | 'saved_today'

export type ReminderDecision =
  | { send: false; reason: ReminderSkip; localDate: string | null }
  | { send: true; localDate: string; kinds: ('daily' | 'weekly')[]; daily: string[]; weekly: string[]; title: string; body: string }

export function isRemindable(c: Pick<ReminderChallenge, 'is_active' | 'archived_at' | 'completed_cells' | 'cell_count'>): boolean {
  return c.is_active && !c.archived_at && c.completed_cells < c.cell_count
}

/** The zone a user's reminders run in: their oldest remindable challenge's. */
export function userZone(challenges: ReminderChallenge[]): string {
  const oldest = challenges.filter(isRemindable).sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  return oldest?.reminder_tz || DEFAULT_TZ
}

const defaultMoney = (paise: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 === 0 ? 0 : 2 }).format(paise / 100)

/**
 * One user, one cron run. At most one push per user per local day: the trigger is the
 * earliest reminder time among the challenges scheduled today, and that push names every
 * challenge scheduled today (whatever its own time) plus Monday's weekly summaries.
 * A cell completed today in ANY challenge silences the daily part for all of them; the
 * weekly part still goes. Never reads balances, never writes anything.
 */
export function reminderDecision(input: {
  now: Date
  challenges: ReminderChallenge[]
  sentToday: boolean
  /** completed_at of the user's cells in challenges NOT in `challenges` (archived, no reminders…), last 8 days. */
  otherRecentCompletions?: string[]
  formatMoney?: (paise: number) => string
}): ReminderDecision {
  const money = input.formatMoney ?? defaultMoney
  const live = input.challenges.filter(isRemindable)
  if (live.length === 0) return { send: false, reason: 'nothing_scheduled', localDate: null }
  const tz = userZone(live)
  const now = localParts(input.now, tz)

  const dailyToday = live.filter(c => c.reminder_enabled && c.reminder_days.includes(now.weekday))
  const weeklyToday = now.weekday === 1 ? live.filter(c => c.weekly_summary_enabled) : []
  const scheduled = [...new Map([...dailyToday, ...weeklyToday].map(c => [c.id, c])).values()]
  if (scheduled.length === 0) return { send: false, reason: 'nothing_scheduled', localDate: now.date }

  const trigger = Math.min(...scheduled.map(c => timeToMinutes(c.reminder_time)))
  if (now.minutes < trigger) return { send: false, reason: 'before_slot', localDate: now.date }
  if (now.minutes >= trigger + REMINDER_GRACE_MINUTES) return { send: false, reason: 'after_window', localDate: now.date }
  if (input.sentToday) return { send: false, reason: 'already_sent', localDate: now.date }

  const localDateOf = (ts: string) => localParts(new Date(ts), tz).date
  // All of the user's challenges count, archived or finished included: any cell today means "saved today".
  const savedToday = [...input.challenges.flatMap(c => c.recent_completions), ...(input.otherRecentCompletions ?? [])]
    .some(ts => localDateOf(ts) === now.date)
  const daily = savedToday ? [] : dailyToday
  if (daily.length === 0 && weeklyToday.length === 0) return { send: false, reason: 'saved_today', localDate: now.date }

  const weekStart = addDays(now.date, -6)
  const weeklyLines = weeklyToday.map(c => {
    const count = c.recent_completions.map(localDateOf).filter(d => d >= weekStart && d <= now.date).length
    return { c, count }
  })

  let weeklyText = ''
  if (weeklyLines.length === 1) {
    const { c, count } = weeklyLines[0]
    const plural = (n: number) => `${n} cell${n === 1 ? '' : 's'}`
    const cheer = count >= c.cells_per_week ? ' Great work!' : count > 0 ? ' Nice progress.' : ' A new week is a fresh start.'
    weeklyText = `Your weekly savings target was ${plural(c.cells_per_week)}. You've completed ${count}.${cheer}`
  } else if (weeklyLines.length > 1) {
    weeklyText = `This week: ${weeklyLines.map(({ c, count }) => `${c.name} ${count}/${c.cells_per_week} cells`).join(', ')}.`
  }

  let dailyTitle = '', dailyBody = ''
  if (daily.length === 1) {
    const c = daily[0]
    const pace = challengePace({ startDate: c.start_date, today: now.date, cellsPerWeek: c.cells_per_week, completed: c.completed_cells, totalCells: c.cell_count })
    if (pace.status === 'behind') {
      dailyTitle = 'Your savings goal needs a little attention'
      dailyBody = `You're slightly behind your planned pace on ${c.name}. Complete a cell whenever you're comfortably able to save.`
    } else if (c.completed_cells > 0) {
      dailyTitle = 'Keep your momentum'
      dailyBody = `You've completed ${c.completed_cells} of ${c.cell_count} cells in ${c.name}. Just ${c.cell_count - c.completed_cells} more to go!`
    } else if (daysBetween('2000-01-01', now.date) % 2 === 0 || c.smallest_pending_paise === null) {
      dailyTitle = 'Your savings challenge is waiting'
      dailyBody = "You haven't saved anything today. Pick a cell and keep growing your savings habit."
    } else {
      dailyTitle = 'A small step counts'
      dailyBody = `Even a ${money(c.smallest_pending_paise)} saving brings you one step closer to your ${money(c.target_paise)} goal.`
    }
  } else if (daily.length > 1) {
    dailyTitle = 'Your savings challenges are waiting'
    dailyBody = `${daily.length} savings challenges are waiting: ${daily.map(c => c.name).join(', ')}. Pick a cell whenever you're comfortably able to.`
  }

  const kinds: ('daily' | 'weekly')[] = []
  if (weeklyText) kinds.push('weekly')
  if (dailyBody) kinds.push('daily')
  const title = weeklyText ? 'Your weekly savings check-in' : dailyTitle
  const body = [weeklyText, dailyBody].filter(Boolean).join('\n')
  return { send: true, localDate: now.date, kinds, daily: daily.map(c => c.id), weekly: weeklyToday.map(c => c.id), title, body }
}

// ── Rows → reminder inputs (used by push-savings-challenge) ─────────────────

export interface ChallengeGoalRow {
  id: string
  user_id: string
  name: string
  created_at: string
  is_active: boolean
  archived_at: string | null
  challenge_start_date: string
  challenge_cell_count: number
  cells_per_week: number
  challenge_start_paise: number
  challenge_increment_paise: number
  reminder_enabled: boolean
  reminder_time: string
  reminder_days: number[]
  reminder_tz: string | null
  weekly_summary_enabled: boolean
}

export interface ChallengeCellRow {
  goal_id: string
  user_id: string
  amount_paise: number
  completed_at: string | null
}

export const RECENT_LOOKBACK_DAYS = 8

/**
 * Groups by user. `goalCells` = every cell of the goals in `goals`; `recentCells` =
 * the same users' cells completed since now − RECENT_LOOKBACK_DAYS in ANY challenge
 * (so a save in an archived or reminder-less challenge still counts as "saved today").
 */
export function buildReminderInputs(goals: ChallengeGoalRow[], goalCells: ChallengeCellRow[], recentCells: ChallengeCellRow[], now: Date) {
  const since = now.getTime() - RECENT_LOOKBACK_DAYS * 86_400_000
  const isRecent = (c: ChallengeCellRow) => !!c.completed_at && new Date(c.completed_at).getTime() >= since
  const cellsByGoal = new Map<string, ChallengeCellRow[]>()
  for (const c of goalCells) {
    const list = cellsByGoal.get(c.goal_id) ?? []
    list.push(c)
    cellsByGoal.set(c.goal_id, list)
  }
  const goalIds = new Set(goals.map(g => g.id))
  const byUser = new Map<string, { challenges: ReminderChallenge[]; otherRecentCompletions: string[] }>()
  for (const g of goals) {
    const cells = cellsByGoal.get(g.id) ?? []
    const pending = cells.filter(c => !c.completed_at).map(c => Number(c.amount_paise))
    const entry = byUser.get(g.user_id) ?? { challenges: [], otherRecentCompletions: [] }
    entry.challenges.push({
      id: g.id,
      name: g.name,
      created_at: g.created_at,
      is_active: g.is_active,
      archived_at: g.archived_at,
      start_date: g.challenge_start_date,
      cell_count: g.challenge_cell_count,
      completed_cells: cells.filter(c => !!c.completed_at).length,
      cells_per_week: g.cells_per_week,
      target_paise: challengeTargetPaise(Number(g.challenge_start_paise), Number(g.challenge_increment_paise), g.challenge_cell_count),
      smallest_pending_paise: pending.length ? Math.min(...pending) : null,
      reminder_enabled: g.reminder_enabled,
      reminder_time: g.reminder_time,
      reminder_days: g.reminder_days ?? [],
      reminder_tz: g.reminder_tz,
      weekly_summary_enabled: g.weekly_summary_enabled,
      recent_completions: cells.filter(isRecent).map(c => c.completed_at!),
    })
    byUser.set(g.user_id, entry)
  }
  for (const c of recentCells) {
    if (goalIds.has(c.goal_id) || !isRecent(c)) continue
    const entry = byUser.get(c.user_id)
    if (entry) entry.otherRecentCompletions.push(c.completed_at!)
  }
  return byUser
}
