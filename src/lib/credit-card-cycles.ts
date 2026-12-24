import type { CreditCard, Transaction, TransactionType } from '@/types'
import { round2 } from '@/lib/utils'

/** Same charge set as credit-card.ts — `commitment` counts, or a recurring bill charged to the
 *  card silently vanishes from its statement; `transfer` is a card-to-bank cash advance (every
 *  reader here filters on the card first, so a bank-to-bank transfer can't reach it). */
const CC_CHARGE_TYPES = new Set<TransactionType>(['expense', 'commitment', 'transfer'])

export type StatementStatus = 'paid' | 'partial' | 'due' | 'overdue'

/** One credit's contribution to one statement. `amount` is the portion allocated HERE, not the
 *  credit's face value — a single ₹1000 payment spanning two statements appears in both, as ₹600
 *  and ₹400, so each statement's payments always sum to its `paid`.
 *
 *  `kind: 'refund'` is a merchant refund credited to the card (an income row, recorded as a
 *  reimbursement). Banks apply it to the billed amount the same way as a payment. */
export interface StatementPayment {
  id: string
  date: string
  amount: number
  kind: 'payment' | 'refund'
}

export interface Statement {
  cardId: string
  cardName: string
  /** Inclusive first day of the billing window. */
  periodStart: string
  /** The window's last day, inclusive — the purchase cutoff (`cutoffFor`). Equals `statementDate`
   *  unless the card bills only through the day before its statement date. */
  periodEnd: string
  /** The day the bank generates the statement — the date it prints. Due dates count from here. */
  statementDate: string
  dueDate: string
  /** Gross spend in the window. */
  amount: number
  /** Spend only — expense + commitment. What the purchases list shows. */
  purchases: number
  /** Signed reconciliation entries: cc_balance_adjustment, cc_opening_balance, and the part of a
   *  refund posted in this window that no earlier statement absorbed (negative). Split out of the
   *  same loop as `purchases` so the details footer reconciles by construction:
   *  purchases + adjustments === amount (before the clamp below). */
  adjustments: number
  /** Payments and refunds allocated to this statement, oldest-first. */
  paid: number
  remaining: number
  /** The allocations that make up `paid`, in the order they were applied. */
  payments: StatementPayment[]
  /** Date of the payment that took this statement to zero. Only set when status === 'paid'. */
  paidOn?: string
  status: StatementStatus
}

/** 'YYYY-MM-DD' from a LOCAL date.
 *
 *  credit-card.ts:33 uses `.toISOString().slice(0,10)`, which converts local midnight to UTC and so
 *  renders a day early for every timezone east of UTC (IST included). Statements are dated things a
 *  user reconciles against a bank statement, so this one formats locally. */
export function localYmd(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** A day-of-month clamped into its month, so bill_day 31 lands on 30 Apr / 28 Feb instead of rolling
 *  into the next month the way `new Date(y, m, 31)` silently does. The form allows 1–31 for both
 *  bill_day and due_day, so this is reachable. Same technique as financial-cycle.ts:263. */
export function clampedDay(year: number, monthIndex: number, day: number): Date {
  const lastOfMonth = new Date(year, monthIndex + 1, 0).getDate()
  return new Date(year, monthIndex, Math.min(Math.max(1, day), lastOfMonth))
}

function addDaysLocal(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}

/** The due date for a statement generated on `stmt`: the next due_day strictly after it. */
function dueDateFor(stmt: Date, dueDay: number): Date {
  const same = clampedDay(stmt.getFullYear(), stmt.getMonth(), dueDay)
  if (same > stmt) return same
  return clampedDay(stmt.getFullYear(), stmt.getMonth() + 1, dueDay)
}

/** Whether a row dated on the statement date belongs to that statement. Absent (a row cached
 *  before the column existed) means yes — the original behaviour. */
function includesBillDay(card: Pick<CreditCard, 'statement_includes_bill_day'>): boolean {
  return card.statement_includes_bill_day !== false
}

/**
 * The last day a statement generated on `stmtDate` bills — THE cutoff rule, used by every window
 * here and by getCreditCardBilling. Rows carry a date, not a time, so the whole calendar day goes
 * one way: with `statement_includes_bill_day` off, everything dated on the statement date —
 * purchases, refunds, adjustments, payments — belongs to the next statement.
 * See docs/claude/credit-card-statements.md.
 */
export function cutoffFor(card: Pick<CreditCard, 'statement_includes_bill_day'>, stmtDate: Date): Date {
  return includesBillDay(card) ? stmtDate : addDaysLocal(stmtDate, -1)
}

/** The day-of-month a cycle opens on, for the card form to keep `cycle_start_day` in step. Display
 *  only: a clamped month (bill_day 31 in April) opens on a different day, so screens read the
 *  computed `periodStart` instead. */
export function cycleStartDayFor(card: Pick<CreditCard, 'bill_day' | 'statement_includes_bill_day'>): number {
  return includesBillDay(card) ? (card.bill_day % 31) + 1 : card.bill_day
}

/** Spend and reconciliation totals for one card's rows in an inclusive date window. Split rather than
 *  one running total, so the details footer can show Purchases + Adjustments = Total without
 *  recomputing anything. Shared by past statements and the open unbilled cycle. */
function sumWindow(mine: Transaction[], start: string, end: string): { purchases: number; adjustments: number } {
  let purchases = 0
  let adjustments = 0
  for (const t of mine) {
    if (t.transaction_date < start || t.transaction_date > end) continue
    if (CC_CHARGE_TYPES.has(t.transaction_type)) {
      purchases += t.amount
    } else {
      adjustments += adjustmentDelta(t)
    }
  }
  return { purchases, adjustments }
}

/**
 * Past statements for one card, newest first.
 *
 * This is a FORWARD sum over each billing window. It deliberately does not call
 * `getCreditCardBilling`, which reconstructs backwards from today's `current_balance` and therefore
 * cannot be replayed for a past date.
 *
 * Windows are contiguous and half-open — `(previous cutoff, this cutoff]`, the cutoff being the
 * statement date or the day before it (`cutoffFor`) — so every transaction lands in exactly one
 * statement. `card.cycle_start_day` is intentionally not used to
 * define the window: a stored start day could disagree with the cutoff and open gaps or overlaps.
 * It is a derived mirror (`cycleStartDayFor`), written by the card form and read by nothing here.
 */
export function buildStatements(
  card: CreditCard,
  txns: Transaction[],
  months = 6,
  today: Date = new Date(),
): Statement[] {
  // A dormant card should show no filler rows.
  return buildStatementWindows(card, txns, months, today).filter(s => s.amount > 0 || s.paid > 0)
}

/** How many cycles the per-card archive keeps. Bounds the fetch and the chip row, so one mistyped
 *  decades-old transaction date can't produce hundreds of empty months. */
export const STATEMENT_ARCHIVE_CYCLES = 36

/**
 * Every statement for one card, newest first, from the cycle holding its earliest transaction up to
 * the last generated one — empty cycles INCLUDED, the way a bank app lists every month since the card
 * was opened. Capped at `STATEMENT_ARCHIVE_CYCLES`.
 *
 * Pass the card's full history (at least `STATEMENT_ARCHIVE_CYCLES + 1` months) so the oldest window
 * is whole and payment allocation sees every earlier statement. A card with no transactions yields
 * just the current cycle, so there is always something to select.
 */
export function buildCardCycles(card: CreditCard, txns: Transaction[], today: Date = new Date()): Statement[] {
  const mine = txns.filter(t => t.credit_card_id === card.id)
  return buildStatementWindows(card, mine, cyclesSpanning(card, mine, today), today)
}

/** How many statement windows reach back to the card's earliest row, capped at the archive size. */
function cyclesSpanning(card: CreditCard, mine: Transaction[], today: Date): number {
  const lastBill = currentStatementPeriod(card, today).statementDate
  const earliest = mine.reduce<string | null>(
    (min, t) => (min === null || t.transaction_date < min ? t.transaction_date : min), null,
  )

  // Walk back from the last statement while the earliest row still sits in an older window. A window
  // is (previous cutoff, this cutoff], so the row is older exactly when it is <= the previous cutoff.
  let months = 1
  if (earliest !== null) {
    const [y, m, d] = lastBill.split('-').map(Number)
    let cursor = new Date(y, m - 1, d)
    while (months < STATEMENT_ARCHIVE_CYCLES) {
      const prev = clampedDay(cursor.getFullYear(), cursor.getMonth() - 1, card.bill_day)
      if (earliest > localYmd(cutoffFor(card, prev))) break
      months++
      cursor = prev
    }
  }
  return months
}

/** `months` statement windows ending at the last generated statement, newest first, unfiltered. */
function buildStatementWindows(
  card: CreditCard,
  txns: Transaction[],
  months: number,
  today: Date,
): Statement[] {
  return statementWindowsWithCredits(card, txns, months, today).statements
}

/** The windows plus, per refund, the part no closed statement could absorb — what the open
 *  cycle has to net off (see `buildUnbilledCycle`). */
function statementWindowsWithCredits(
  card: CreditCard,
  txns: Transaction[],
  months: number,
  today: Date,
): { statements: Statement[]; unabsorbedRefunds: Map<string, number> } {
  const mine = txns.filter(t => t.credit_card_id === card.id)

  // Statement dates: the most recent bill_day on or before today, then back `months` cycles.
  const dates: Date[] = []
  let cursor = clampedDay(today.getFullYear(), today.getMonth(), card.bill_day)
  if (cursor > today) cursor = clampedDay(today.getFullYear(), today.getMonth() - 1, card.bill_day)
  for (let i = 0; i < months; i++) {
    dates.push(cursor)
    cursor = clampedDay(cursor.getFullYear(), cursor.getMonth() - 1, card.bill_day)
  }
  dates.reverse() // oldest first — allocation depends on it

  const todayStr = localYmd(today)

  const statements: Statement[] = dates.map((stmtDate, i) => {
    // The window opens the day after the previous statement. For the oldest one there is no previous
    // statement in range, so it opens one cycle back — anything older is outside the fetch window.
    const prev = i > 0 ? dates[i - 1] : clampedDay(stmtDate.getFullYear(), stmtDate.getMonth() - 1, card.bill_day)
    const periodStart = localYmd(addDaysLocal(cutoffFor(card, prev), 1))
    const periodEnd = localYmd(cutoffFor(card, stmtDate))
    const statementDate = localYmd(stmtDate)

    const { purchases, adjustments } = sumWindow(mine, periodStart, periodEnd)

    return {
      cardId: card.id,
      cardName: card.name,
      periodStart,
      periodEnd,
      statementDate,
      dueDate: localYmd(dueDateFor(stmtDate, card.due_day)),
      amount: Math.max(0, round2(purchases + adjustments)),
      purchases: round2(purchases),
      adjustments: round2(adjustments),
      paid: 0,
      remaining: 0,
      payments: [],
      status: 'due' as StatementStatus,
    }
  })

  // ── Credit allocation, oldest-first ────────────────────────────────────────
  // A credit_card_payment row carries no link to the statement it settles (useSupabaseData.ts:2069
  // writes only transaction_date), so attribution is inferred: a payment settles the oldest statement
  // still owing that was generated before the payment was made. This is the same assumption
  // getCreditCardBilling already makes, so the two agree on the current cycle.
  //
  // A refund credited to the card is settled the same way — banks apply it to the billed amount
  // first. Whatever no earlier statement needed lowers the window it posted in instead, so a refund
  // of something bought this cycle simply nets off this cycle. Credits are walked in date order:
  // a refund's leftover must reduce its window before any later payment is allocated to it.
  const unabsorbedRefunds = allocateCredits(statements, mine)

  for (const s of statements) {
    if (s.remaining <= 0.01) s.status = 'paid'
    else if (s.paid > 0) s.status = 'partial'
    else if (todayStr > s.dueDate) s.status = 'overdue'
    else s.status = 'due'
    // A zero-amount statement is 'paid' without any payment having closed it.
    if (s.status !== 'paid') s.paidOn = undefined
  }

  return { statements: statements.reverse(), unabsorbedRefunds }
}

/** Applies payments and refunds to `statements` (oldest first) in date order, mutating them.
 *  Returns each refund's remainder that fell outside every window — one posted in the open cycle. */
function allocateCredits(statements: Statement[], mine: Transaction[]): Map<string, number> {
  const credits = mine
    .filter(t => t.transaction_type === 'credit_card_payment' || t.transaction_type === 'income')
    .map(t => ({
      id: t.id, date: t.transaction_date, left: t.amount,
      kind: (t.transaction_type === 'income' ? 'refund' : 'payment') as StatementPayment['kind'],
    }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const unabsorbed = new Map<string, number>()
  for (const cr of credits) {
    for (const st of statements) {
      // A credit settles only statements whose window closed before it. Oldest first, so once one
      // closed on/after the credit's date, every later one did too.
      if (cr.left <= 0 || cr.date <= st.periodEnd) break
      const owing = round2(st.amount - st.paid)
      if (owing <= 0) continue
      const take = Math.min(cr.left, owing)
      cr.left = round2(cr.left - take)
      st.paid = round2(st.paid + take)
      // The allocated portion, not the credit's face value — one credit can span several statements.
      st.payments.push({ id: cr.id, date: cr.date, amount: take, kind: cr.kind })
      if (st.amount - st.paid <= 0.01) st.paidOn = cr.date
    }
    if (cr.kind !== 'refund' || cr.left <= 0) continue
    const home = statements.find(st => cr.date >= st.periodStart && cr.date <= st.periodEnd)
    if (home) {
      home.adjustments = round2(home.adjustments - cr.left)
      home.amount = Math.max(0, round2(home.purchases + home.adjustments))
    } else {
      unabsorbed.set(cr.id, cr.left)
    }
  }
  for (const st of statements) st.remaining = Math.max(0, round2(st.amount - st.paid))
  return unabsorbed
}

/**
 * The charges that made up a statement — expense, commitment and card-to-bank transfers, newest first.
 *
 * Reconciliation rows (cc_balance_adjustment, cc_opening_balance) are deliberately excluded: they are
 * summed into `statement.adjustments` and listed in their own Adjustments section
 * (`getStatementAdjustments`), so a manual balance correction never appears in the user's purchase history. These rows therefore sum exactly to
 * `statement.purchases`, which is what lets the details footer reconcile.
 *
 * Bounds match buildStatements exactly — inclusive at both ends.
 */
export function getStatementTransactions(
  statement: Pick<Statement, 'cardId' | 'periodStart' | 'periodEnd'>,
  txns: Transaction[],
): Transaction[] {
  return txns
    .filter(t =>
      t.credit_card_id === statement.cardId &&
      CC_CHARGE_TYPES.has(t.transaction_type) &&
      t.transaction_date >= statement.periodStart &&
      t.transaction_date <= statement.periodEnd,
    )
    .sort((a, b) =>
      b.transaction_date.localeCompare(a.transaction_date) ||
      (b.created_at ?? '').localeCompare(a.created_at ?? ''),
    )
}

/** A reconciliation row's signed effect on what the card owes: + raises the bill, − lowers it.
 *  The same sign rule as `sumWindow`. */
export function adjustmentDelta(t: Pick<Transaction, 'transaction_type' | 'amount' | 'is_credit'>): number {
  if (t.transaction_type === 'cc_opening_balance') return t.amount
  if (t.transaction_type === 'cc_balance_adjustment') return t.is_credit ? t.amount : -t.amount
  return 0
}

/**
 * The reconciliation rows (cc_balance_adjustment, cc_opening_balance) in a statement's window,
 * newest first — listed under their own heading on the details page, apart from purchases.
 *
 * Their signed sum (`adjustmentDelta`) is the reconciled part of `statement.adjustments`; the rest of
 * that figure is refund credit that no billed statement absorbed, which has no row of its own here.
 * Bounds match buildStatements exactly — inclusive at both ends.
 */
export function getStatementAdjustments(
  statement: Pick<Statement, 'cardId' | 'periodStart' | 'periodEnd'>,
  txns: Transaction[],
): Transaction[] {
  return txns
    .filter(t =>
      t.credit_card_id === statement.cardId &&
      (t.transaction_type === 'cc_balance_adjustment' || t.transaction_type === 'cc_opening_balance') &&
      t.transaction_date >= statement.periodStart &&
      t.transaction_date <= statement.periodEnd,
    )
    .sort((a, b) =>
      b.transaction_date.localeCompare(a.transaction_date) ||
      (b.created_at ?? '').localeCompare(a.created_at ?? ''),
    )
}

/** Every card's statements, merged newest-first — what the Statements tab renders. */
export function buildAllStatements(
  cards: CreditCard[],
  txns: Transaction[],
  months = 6,
  today: Date = new Date(),
): Statement[] {
  return cards
    .flatMap(card => buildStatements(card, txns, months, today))
    .sort((a, b) => b.statementDate.localeCompare(a.statementDate) || a.cardName.localeCompare(b.cardName))
}

/** The window of the most recently generated statement — the one `getCreditCardBilling.billedAmount`
 *  refers to. The Cards tab's Current Statement preview reads its dates from here rather than
 *  recomputing them, so the preview and the Statements tab can't disagree about where a cycle begins.
 *
 *  Note this is the LAST BILLED cycle, not the open unbilled one; unbilled spend is shown separately
 *  by the tile and is what `billing.unbilledAmount` covers. */
export function currentStatementPeriod(
  card: CreditCard,
  today: Date = new Date(),
): { periodStart: string; periodEnd: string; statementDate: string; dueDate: string } {
  let lastBill = clampedDay(today.getFullYear(), today.getMonth(), card.bill_day)
  if (lastBill > today) lastBill = clampedDay(today.getFullYear(), today.getMonth() - 1, card.bill_day)
  const prev = clampedDay(lastBill.getFullYear(), lastBill.getMonth() - 1, card.bill_day)
  return {
    periodStart: localYmd(addDaysLocal(cutoffFor(card, prev), 1)),
    periodEnd: localYmd(cutoffFor(card, lastBill)),
    statementDate: localYmd(lastBill),
    dueDate: localYmd(dueDateFor(lastBill, card.due_day)),
  }
}

/** First day of the open (unbilled) cycle — the day after the last statement's cutoff. What the
 *  tile shows as the cycle start and "unbilled since", so neither can drift from the windows. */
export function openCycleStart(card: CreditCard, today: Date = new Date()): string {
  const [y, m, d] = currentStatementPeriod(card, today).periodEnd.split('-').map(Number)
  return localYmd(new Date(y, m - 1, d + 1))
}

/** The open cycle — spend since the last statement that the next one will bill. Deliberately not a
 *  `Statement`: it has no payments, status or remaining, because nothing is owed on it yet, and
 *  typing it as one would let a Pay button read a meaningless `remaining`. */
export interface UnbilledCycle {
  cardId: string
  /** Day after the last statement's cutoff. */
  periodStart: string
  /** The upcoming statement's cutoff — the window's inclusive end, same convention as `Statement`. */
  periodEnd: string
  /** The upcoming statement date (the bank's). */
  statementDate: string
  dueDate: string
  amount: number
  purchases: number
  adjustments: number
}

/** The window directly after `currentStatementPeriod`, so the unbilled cycle and the last statement
 *  are contiguous and no row lands in both or neither. Summed with the same `sumWindow` as
 *  `buildStatements`, so `getStatementTransactions` over it reconciles to `purchases`. */
export function buildUnbilledCycle(
  card: CreditCard,
  txns: Transaction[],
  today: Date = new Date(),
): UnbilledCycle {
  const last = currentStatementPeriod(card, today)
  const [y, m, d] = last.statementDate.split('-').map(Number)
  const lastBill = new Date(y, m - 1, d)
  const nextBill = clampedDay(lastBill.getFullYear(), lastBill.getMonth() + 1, card.bill_day)
  const periodStart = localYmd(addDaysLocal(cutoffFor(card, lastBill), 1))
  const periodEnd = localYmd(cutoffFor(card, nextBill))
  const statementDate = localYmd(nextBill)
  const mine = txns.filter(t => t.credit_card_id === card.id)
  const { purchases, adjustments: reconciled } = sumWindow(mine, periodStart, periodEnd)
  // A refund posted this cycle goes to the billed statements first; only the rest nets off here.
  const { unabsorbedRefunds } = statementWindowsWithCredits(card, mine, cyclesSpanning(card, mine, today), today)
  let adjustments = reconciled
  for (const t of mine) {
    if (t.transaction_date >= periodStart && t.transaction_date <= periodEnd) {
      adjustments -= unabsorbedRefunds.get(t.id) ?? 0
    }
  }
  return {
    cardId: card.id,
    periodStart,
    periodEnd,
    statementDate,
    dueDate: localYmd(dueDateFor(nextBill, card.due_day)),
    amount: Math.max(0, round2(purchases + adjustments)),
    purchases: round2(purchases),
    adjustments: round2(adjustments),
  }
}
