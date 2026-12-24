import { describe, it, expect } from 'vitest'
import { buildStatements, currentStatementPeriod, getStatementTransactions, getStatementAdjustments, adjustmentDelta, buildUnbilledCycle, buildCardCycles, STATEMENT_ARCHIVE_CYCLES, clampedDay, localYmd } from './credit-card-cycles'
import type { CreditCard, Transaction, TransactionType } from '@/types'

function card(over: Partial<CreditCard> = {}): CreditCard {
  return {
    id: 'card1', name: 'Axis', last_four: '4571',
    credit_limit: 100000, cycle_start_day: 26, bill_day: 25, due_day: 5,
    current_balance: 0, is_active: true,
    ...over,
  } as CreditCard
}

let seq = 0
function tx(date: string, amount: number, type: TransactionType = 'expense', over: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${seq++}`, transaction_date: date, description: 'x', amount,
    transaction_type: type, category_id: null, from_account_id: null, to_account_id: null,
    notes: null, created_at: date, credit_card_id: 'card1',
    ...over,
  } as Transaction
}

describe('clampedDay', () => {
  it('clamps day 31 into a 30-day month instead of rolling over', () => {
    // new Date(2026, 3, 31) silently becomes 1 May — the bug this exists to avoid.
    expect(localYmd(clampedDay(2026, 3, 31))).toBe('2026-04-30')
  })

  it('clamps into February, leap and non-leap', () => {
    expect(localYmd(clampedDay(2026, 1, 31))).toBe('2026-02-28')
    expect(localYmd(clampedDay(2024, 1, 30))).toBe('2024-02-29')
  })

  it('leaves an in-range day alone', () => {
    expect(localYmd(clampedDay(2026, 8, 25))).toBe('2026-09-25')
  })
})

describe('localYmd', () => {
  it('formats the LOCAL date, not the UTC one', () => {
    // toISOString() on local midnight renders the previous day east of UTC.
    expect(localYmd(new Date(2026, 8, 25))).toBe('2026-09-25')
    expect(localYmd(new Date(2026, 0, 1))).toBe('2026-01-01')
  })
})

describe('buildStatements', () => {
  const today = new Date(2026, 8, 30) // 30 Sep 2026

  it('sums spend into the cycle that contains it', () => {
    const txns = [
      tx('2026-09-10', 500),   // in the 25 Sep statement
      tx('2026-09-26', 300),   // after it — belongs to the next, unbilled cycle
      tx('2026-08-30', 200),   // in the 25 Aug..25 Sep window? no: 26 Aug–25 Sep, so yes
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.statementDate).toBe('2026-09-25')
    expect(latest.periodStart).toBe('2026-08-26')
    expect(latest.amount).toBe(700) // 500 + 200; the 26 Sep charge is not billed yet
  })

  it('includes commitment rows, not just expenses', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-12', 250, 'commitment')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.amount).toBe(750)
  })

  it('gives contiguous, non-overlapping windows so no rupee is lost', () => {
    const txns = Array.from({ length: 6 }, (_, i) => tx(`2026-0${4 + Math.floor(i / 2)}-1${i % 2}`, 100))
    const stmts = buildStatements(card(), txns, 6, today)
    for (let i = 0; i < stmts.length - 1; i++) {
      const older = stmts[i + 1]
      const newer = stmts[i]
      const dayAfterOlder = new Date(older.statementDate + 'T00:00:00')
      dayAfterOlder.setDate(dayAfterOlder.getDate() + 1)
      expect(newer.periodStart).toBe(localYmd(dayAfterOlder))
    }
  })

  it('marks a fully settled statement paid', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-28', 500, 'credit_card_payment')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.paid).toBe(500)
    expect(latest.remaining).toBe(0)
    expect(latest.status).toBe('paid')
  })

  it('marks a part-settled statement partial with the right remainder', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-28', 200, 'credit_card_payment')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.paid).toBe(200)
    expect(latest.remaining).toBe(300)
    expect(latest.status).toBe('partial')
  })

  it('is due before the due date and overdue after it', () => {
    const txns = [tx('2026-09-10', 500)]
    // due_day 5 → the 25 Sep statement is due 5 Oct
    expect(buildStatements(card(), txns, 6, new Date(2026, 8, 30))[0].status).toBe('due')
    expect(buildStatements(card(), txns, 6, new Date(2026, 9, 10))[0].dueDate).toBe('2026-10-05')
    expect(buildStatements(card(), txns, 6, new Date(2026, 9, 10))[0].status).toBe('overdue')
  })

  it('allocates a payment to the OLDEST unsettled statement first', () => {
    const txns = [
      tx('2026-08-10', 400),                          // 25 Aug statement
      tx('2026-09-10', 500),                          // 25 Sep statement
      tx('2026-09-28', 400, 'credit_card_payment'),   // settles the older one
    ]
    const stmts = buildStatements(card(), txns, 6, today)
    const aug = stmts.find(s => s.statementDate === '2026-08-25')!
    const sep = stmts.find(s => s.statementDate === '2026-09-25')!
    expect(aug.status).toBe('paid')
    expect(sep.paid).toBe(0)
    expect(sep.status).toBe('due')
  })

  it('never applies a payment to a statement generated after it', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-20', 500, 'credit_card_payment')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.paid).toBe(0) // paid before the 25 Sep statement existed
  })

  it('does not skip a month when bill_day is 31', () => {
    const c31 = card({ bill_day: 31 })
    const txns = [tx('2026-02-10', 100), tx('2026-03-10', 100), tx('2026-04-10', 100)]
    const dates = buildStatements(c31, txns, 6, new Date(2026, 4, 15)).map(s => s.statementDate)
    expect(dates).toContain('2026-02-28')
    expect(dates).toContain('2026-03-31')
    expect(dates).toContain('2026-04-30')
  })

  it('drops empty statements so a dormant card shows no filler rows', () => {
    expect(buildStatements(card(), [tx('2026-09-10', 500)], 6, today)).toHaveLength(1)
  })

  it('returns nothing for a card with no transactions', () => {
    expect(buildStatements(card(), [], 6, today)).toEqual([])
  })

  it('ignores other cards rows', () => {
    const txns = [tx('2026-09-10', 500, 'expense', { credit_card_id: 'other' })]
    expect(buildStatements(card(), txns, 6, today)).toEqual([])
  })
})

describe('currentStatementPeriod', () => {
  it('describes the last generated statement, matching buildStatements', () => {
    const today = new Date(2026, 8, 30)
    const period = currentStatementPeriod(card(), today)
    const [latest] = buildStatements(card(), [tx('2026-09-10', 500)], 6, today)
    expect(period.statementDate).toBe(latest.statementDate)
    expect(period.periodStart).toBe(latest.periodStart)
    expect(period.dueDate).toBe(latest.dueDate)
  })

  it('steps back a month when the bill day has not arrived yet', () => {
    expect(currentStatementPeriod(card(), new Date(2026, 8, 10)).statementDate).toBe('2026-08-25')
  })
})

describe('statement breakdown (details page)', () => {
  const today = new Date(2026, 8, 30) // 30 Sep 2026

  it('reconciles: purchases + adjustments === amount', () => {
    const txns = [
      tx('2026-09-10', 500),
      tx('2026-09-12', 300, 'commitment'),
      tx('2026-09-14', 200, 'cc_balance_adjustment', { is_credit: false }), // reduces the bill
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.purchases).toBe(800)
    expect(latest.adjustments).toBe(-200)
    expect(latest.purchases + latest.adjustments).toBe(latest.amount)
  })

  it('counts a credit adjustment as increasing the bill', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-14', 150, 'cc_balance_adjustment', { is_credit: true })]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.adjustments).toBe(150)
    expect(latest.amount).toBe(650)
  })

  it('getStatementTransactions sums exactly to purchases', () => {
    const txns = [
      tx('2026-09-10', 500),
      tx('2026-09-12', 300, 'commitment'),
      tx('2026-09-14', 200, 'cc_balance_adjustment', { is_credit: false }),
      tx('2026-09-28', 900), // after the statement date — different cycle
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    const rows = getStatementTransactions(latest, txns)
    expect(rows.reduce((s, t) => s + t.amount, 0)).toBe(latest.purchases)
  })

  it('excludes adjustments and opening balance from the purchases list', () => {
    const txns = [
      tx('2026-09-10', 500),
      tx('2026-09-14', 200, 'cc_balance_adjustment', { is_credit: false }),
      tx('2026-09-15', 100, 'cc_opening_balance'),
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    const rows = getStatementTransactions(latest, txns)
    expect(rows).toHaveLength(1)
    expect(rows.every(t => t.transaction_type === 'expense' || t.transaction_type === 'commitment')).toBe(true)
  })

  it('returns purchases newest first', () => {
    const txns = [tx('2026-09-05', 100), tx('2026-09-20', 200), tx('2026-09-12', 300)]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(getStatementTransactions(latest, txns).map(t => t.transaction_date))
      .toEqual(['2026-09-20', '2026-09-12', '2026-09-05'])
  })

  it('getStatementAdjustments lists the reconciliation rows, signed sum = adjustments', () => {
    const txns = [
      tx('2026-09-10', 500),
      tx('2026-09-14', 200, 'cc_balance_adjustment', { is_credit: false }),
      tx('2026-09-20', 150, 'cc_balance_adjustment', { is_credit: true }),
      tx('2026-09-15', 100, 'cc_opening_balance'),
      tx('2026-09-28', 70, 'cc_balance_adjustment', { is_credit: true }), // next cycle
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    const rows = getStatementAdjustments(latest, txns)
    expect(rows.map(t => t.transaction_date)).toEqual(['2026-09-20', '2026-09-15', '2026-09-14'])
    expect(rows.reduce((s, t) => s + adjustmentDelta(t), 0)).toBe(latest.adjustments)
  })

  it('returns [] for a statement with adjustments but no purchases', () => {
    const txns = [tx('2026-09-14', 400, 'cc_balance_adjustment', { is_credit: true })]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(getStatementTransactions(latest, txns)).toEqual([])
  })

  it('records each statements payments, summing to paid', () => {
    const txns = [tx('2026-09-10', 500), tx('2026-09-28', 200, 'credit_card_payment')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.payments).toHaveLength(1)
    expect(latest.payments.reduce((s, p) => s + p.amount, 0)).toBe(latest.paid)
  })

  it('splits one payment across two statements as allocated portions', () => {
    const txns = [
      tx('2026-08-10', 400),                          // 25 Aug statement
      tx('2026-09-10', 500),                          // 25 Sep statement
      tx('2026-09-28', 700, 'credit_card_payment'),   // covers Aug fully, Sep partly
    ]
    const stmts = buildStatements(card(), txns, 6, today)
    const aug = stmts.find(s => s.statementDate === '2026-08-25')!
    const sep = stmts.find(s => s.statementDate === '2026-09-25')!
    expect(aug.payments).toEqual([expect.objectContaining({ amount: 400 })])
    expect(sep.payments).toEqual([expect.objectContaining({ amount: 300 })])
    // The allocated portions, not the ₹700 face value, in both places.
    expect(aug.payments[0].amount + sep.payments[0].amount).toBe(700)
    for (const s of [aug, sep]) {
      expect(s.payments.reduce((t, p) => t + p.amount, 0)).toBe(s.paid)
    }
  })

  it('sets paidOn to the closing payments date, only when paid', () => {
    const settled = buildStatements(card(), [
      tx('2026-09-10', 500),
      tx('2026-09-27', 300, 'credit_card_payment'),
      tx('2026-09-29', 200, 'credit_card_payment'), // this one closes it
    ], 6, today)[0]
    expect(settled.status).toBe('paid')
    expect(settled.paidOn).toBe('2026-09-29')

    const partial = buildStatements(card(), [
      tx('2026-09-10', 500),
      tx('2026-09-27', 300, 'credit_card_payment'),
    ], 6, today)[0]
    expect(partial.status).toBe('partial')
    expect(partial.paidOn).toBeUndefined()
  })

  it('leaves paidOn unset on an unpaid statement', () => {
    const [latest] = buildStatements(card(), [tx('2026-09-10', 500)], 6, today)
    expect(latest.status).toBe('due')
    expect(latest.paidOn).toBeUndefined()
    expect(latest.payments).toEqual([])
  })
})

describe('buildUnbilledCycle', () => {
  const today = new Date(2026, 8, 30) // 30 Sep 2026 — last statement 25 Sep

  it('opens the day after the last statement, so the two windows are contiguous', () => {
    const txns = [tx('2026-09-25', 500), tx('2026-09-26', 300), tx('2026-10-02', 200)]
    const unbilled = buildUnbilledCycle(card(), txns, today)
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(unbilled.periodStart).toBe('2026-09-26')
    expect(unbilled.statementDate).toBe('2026-10-25')
    expect(unbilled.dueDate).toBe('2026-11-05')
    expect(unbilled.amount).toBe(500)
    expect(latest.amount).toBe(500)
    expect(getStatementTransactions(unbilled, txns).map(t => t.amount)).toEqual([200, 300])
  })

  it('nets adjustments and ignores payments', () => {
    const txns = [
      tx('2026-09-27', 400),
      tx('2026-09-28', 50, 'cc_balance_adjustment', { is_credit: true }),
      tx('2026-09-29', 1000, 'credit_card_payment'),
    ]
    const u = buildUnbilledCycle(card(), txns, today)
    expect(u.purchases).toBe(400)
    expect(u.adjustments).toBe(50)
    expect(u.amount).toBe(450)
  })
})

describe('buildCardCycles', () => {
  const today = new Date(2026, 8, 30) // 30 Sep 2026 — last statement 25 Sep

  it('lists every cycle back to the earliest transaction, empty ones included', () => {
    const txns = [tx('2026-05-01', 100), tx('2026-09-10', 500)]
    const dates = buildCardCycles(card(), txns, today).map(s => s.statementDate)
    // 1 May sits in the 26 Apr – 25 May window; Jun/Jul/Aug are empty but still listed.
    expect(dates).toEqual(['2026-09-25', '2026-08-25', '2026-07-25', '2026-06-25', '2026-05-25'])
  })

  it('treats a row on a statement date as belonging to that statement, not an older one', () => {
    const dates = buildCardCycles(card(), [tx('2026-08-25', 100)], today).map(s => s.statementDate)
    expect(dates).toEqual(['2026-09-25', '2026-08-25'])
  })

  it('yields just the current cycle for a card with no history, or only unbilled spend', () => {
    expect(buildCardCycles(card(), [], today).map(s => s.statementDate)).toEqual(['2026-09-25'])
    expect(buildCardCycles(card(), [tx('2026-09-28', 100)], today)).toHaveLength(1)
  })

  it('caps the archive', () => {
    expect(buildCardCycles(card(), [tx('2001-01-01', 100)], today)).toHaveLength(STATEMENT_ARCHIVE_CYCLES)
  })

  it('agrees with buildStatements on every non-empty cycle', () => {
    const txns = [tx('2026-04-10', 300), tx('2026-06-10', 200), tx('2026-07-02', 500, 'credit_card_payment')]
    const all = buildCardCycles(card(), txns, today).filter(s => s.amount > 0 || s.paid > 0)
    expect(all).toEqual(buildStatements(card(), txns, 6, today))
  })
})

describe('refunds credited to the card', () => {
  const today = new Date(2026, 8, 30) // 30 Sep 2026 — last statement 25 Sep

  it('lower the cycle they post in, as a credit — not a purchase', () => {
    const txns = [tx('2026-09-27', 665), tx('2026-09-29', 655, 'income')]
    const u = buildUnbilledCycle(card(), txns, today)
    expect(u.purchases).toBe(665)
    expect(u.adjustments).toBe(-655)
    expect(u.amount).toBe(10)
    expect(getStatementTransactions(u, txns).map(t => t.amount)).toEqual([665])
  })

  it('settle the billed statement first, like a payment', () => {
    // Statement 25 Sep: 1000. Refund 655 on 29 Sep for a purchase made this cycle.
    const txns = [tx('2026-09-10', 1000), tx('2026-09-27', 665), tx('2026-09-29', 655, 'income')]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.amount).toBe(1000)
    expect(latest.paid).toBe(655)
    expect(latest.remaining).toBe(345)
    expect(latest.status).toBe('partial')
    expect(latest.payments).toEqual([expect.objectContaining({ amount: 655, kind: 'refund' })])
    // …so it does not also net off the open cycle
    const u = buildUnbilledCycle(card(), txns, today)
    expect(u.amount).toBe(665)
    expect(u.adjustments).toBe(0)
  })

  it('net only the leftover off the open cycle once the bill is covered', () => {
    const txns = [
      tx('2026-09-10', 1000),
      tx('2026-09-26', 900, 'credit_card_payment'),
      tx('2026-09-27', 665),
      tx('2026-09-29', 655, 'income'),
    ]
    const [latest] = buildStatements(card(), txns, 6, today)
    expect(latest.remaining).toBe(0)
    expect(latest.payments.map(p => [p.kind, p.amount])).toEqual([['payment', 900], ['refund', 100]])
    const u = buildUnbilledCycle(card(), txns, today)
    expect(u.adjustments).toBe(-555)
    expect(u.amount).toBe(110)
  })
})
