import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  buildCardCycles, buildUnbilledCycle, currentStatementPeriod, cutoffFor, cycleStartDayFor, openCycleStart,
  getStatementTransactions, localYmd, type Statement,
} from '@/lib/credit-card-cycles'
import { getCreditCardBilling } from '@/lib/credit-card'
import { unbilledAdvancePrincipal } from '@/lib/card-transfer'
import { buildCashFlowForecast } from '@/lib/cashflow'
import { round2 } from '@/lib/utils'
import type { AppState, CreditCard, DerivedMetrics, Transaction, TransactionType } from '@/types'

// The Axis case (docs/claude/credit-card-statements.md): the statement is dated the 15th, bills
// purchases up to the 14th, falls due on the 4th. `statement_includes_bill_day: false`.

const CARD = 'axis'
function card(over: Partial<CreditCard> = {}): CreditCard {
  return {
    id: CARD, name: 'Axis Visa CC', last_four: null, credit_limit: 250000, cycle_start_day: 15,
    bill_day: 15, due_day: 4, statement_includes_bill_day: false, current_balance: 0, is_active: true,
    ...over,
  }
}
const include = (over: Partial<CreditCard> = {}) => card({ statement_includes_bill_day: true, cycle_start_day: 16, ...over })

let seq = 0
function tx(date: string, amount: number, type: TransactionType = 'expense', over: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${seq++}`, transaction_date: date, description: 'x', amount, transaction_type: type,
    category_id: null, from_account_id: null, to_account_id: null, notes: null, created_at: date,
    credit_card_id: CARD, ...over,
  } as Transaction
}
const pay = (date: string, amount: number) => tx(date, amount, 'credit_card_payment', { from_account_id: 'bank' })
const refund = (date: string, amount: number) => tx(date, amount, 'income')

/** Outstanding implied by a card's rows — what the RPC would have left in current_balance. */
function balanceOf(txns: Transaction[]): number {
  let b = 0
  for (const t of txns) {
    if (t.transaction_type === 'expense' || t.transaction_type === 'commitment' || t.transaction_type === 'transfer') b += t.amount
    else if (t.transaction_type === 'credit_card_payment' || t.transaction_type === 'income') b -= t.amount
    else if (t.transaction_type === 'cc_balance_adjustment') b += t.is_credit ? t.amount : -t.amount
    else if (t.transaction_type === 'cc_opening_balance') b += t.amount
  }
  return round2(b)
}
const withBalance = (c: CreditCard, txns: Transaction[]) => ({ ...c, current_balance: balanceOf(txns) })

const TODAY = new Date(2026, 11, 16, 12) // 16 Dec 2026
const cycles = (c: CreditCard, txns: Transaction[], today = TODAY) => buildCardCycles(c, txns, today)
const stmt = (c: CreditCard, txns: Transaction[], statementDate: string, today = TODAY): Statement => {
  const s = cycles(c, txns, today).find(x => x.statementDate === statementDate)
  if (!s) throw new Error(`no statement ${statementDate}`)
  return s
}
const totalRemaining = (c: CreditCard, txns: Transaction[], today = TODAY) =>
  round2(cycles(c, txns, today).reduce((s, x) => s + x.remaining, 0))
const nextDay = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return localYmd(new Date(y, m - 1, d + 1)) }

describe('cutoff rule', () => {
  it('cuts off the day before the statement date when the bill date is excluded', () => {
    expect(localYmd(cutoffFor(card(), new Date(2026, 11, 15)))).toBe('2026-12-14')
    expect(localYmd(cutoffFor(include(), new Date(2026, 11, 15)))).toBe('2026-12-15')
  })
  it('a row cached before the column existed behaves as before (include)', () => {
    const stale = { ...card() } as Partial<CreditCard>
    delete stale.statement_includes_bill_day
    expect(localYmd(cutoffFor(stale as CreditCard, new Date(2026, 11, 15)))).toBe('2026-12-15')
  })
  it('derives the cycle start day the card form saves', () => {
    expect(cycleStartDayFor({ bill_day: 15, statement_includes_bill_day: false })).toBe(15)
    expect(cycleStartDayFor({ bill_day: 15, statement_includes_bill_day: true })).toBe(16)
    expect(cycleStartDayFor({ bill_day: 31, statement_includes_bill_day: true })).toBe(1)
  })
  it('the open cycle starts the day after the cutoff', () => {
    expect(openCycleStart(card(), TODAY)).toBe('2026-12-15')
    expect(openCycleStart(include(), TODAY)).toBe('2026-12-16')
  })
})

describe('Axis trace — 16 Dec 2026, bill 15, due 4, bill date excluded', () => {
  it('keeps the bank statement date and due date; the period ends on the 14th', () => {
    expect(currentStatementPeriod(card(), TODAY)).toEqual({
      periodStart: '2026-11-15', periodEnd: '2026-12-14', statementDate: '2026-12-15', dueDate: '2027-01-04',
    })
  })
  it('the unbilled cycle runs 15 Dec – 14 Jan, bills on 15 Jan, due 4 Feb', () => {
    const u = buildUnbilledCycle(card(), [], TODAY)
    expect([u.periodStart, u.periodEnd, u.statementDate, u.dueDate]).toEqual(['2026-12-15', '2027-01-14', '2027-01-15', '2027-02-04'])
  })
  it('a 14 Dec purchase is billed on the Dec statement; a 15 Dec one is unbilled', () => {
    const p14 = tx('2026-12-14', 500)
    const p15 = tx('2026-12-15', 300)
    const txns = [p14, p15]
    const c = withBalance(card(), txns)
    const dec = stmt(c, txns, '2026-12-15')
    expect(dec.amount).toBe(500)
    expect(getStatementTransactions(dec, txns).map(t => t.id)).toEqual([p14.id])
    const u = buildUnbilledCycle(c, txns, TODAY)
    expect(u.amount).toBe(300)
    expect(getStatementTransactions(u, txns).map(t => t.id)).toEqual([p15.id])
    const b = getCreditCardBilling(c, txns, TODAY)
    expect([b.billedAmount, b.unbilledAmount]).toEqual([500, 300])
    expect([b.lastBillDate, b.lastCutoffDate]).toEqual(['2026-12-15', '2026-12-14'])
    expect([b.statementDueDate, b.nextBillDate]).toEqual(['2027-01-04', '2027-01-15'])
  })
  it('on the statement date itself, today\'s purchases are already unbilled', () => {
    const today = new Date(2026, 11, 15, 12)
    const txns = [tx('2026-12-14', 500), tx('2026-12-15', 300)]
    const b = getCreditCardBilling(withBalance(card(), txns), txns, today)
    expect([b.billedAmount, b.unbilledAmount]).toEqual([500, 300])
    expect(currentStatementPeriod(card(), today).statementDate).toBe('2026-12-15')
  })
})

describe('edge bill days, bill date excluded', () => {
  it('bill_day 1: statement 1 Dec covers 1 Nov – 30 Nov', () => {
    expect(currentStatementPeriod(card({ bill_day: 1 }), TODAY)).toMatchObject({
      periodStart: '2026-11-01', periodEnd: '2026-11-30', statementDate: '2026-12-01',
    })
  })
  it('bill_day 31: the clamped Feb statement and the Mar one stay contiguous', () => {
    const today = new Date(2027, 2, 15, 12)
    const c = card({ bill_day: 31 })
    expect(currentStatementPeriod(c, today)).toMatchObject({
      periodStart: '2027-01-31', periodEnd: '2027-02-27', statementDate: '2027-02-28',
    })
    const u = buildUnbilledCycle(c, [], today)
    expect([u.periodStart, u.periodEnd, u.statementDate]).toEqual(['2027-02-28', '2027-03-30', '2027-03-31'])
  })
})

describe('contiguity — every row lands in exactly one window, 36 cycles, both modes', () => {
  // One ₹1 purchase every day from well before the archive to today.
  const days: Transaction[] = []
  for (let d = new Date(2023, 0, 1); d <= TODAY; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    days.push(tx(localYmd(d), 1))
  }
  for (const bill_day of [1, 15, 28, 31]) {
    for (const included of [true, false]) {
      it(`bill_day ${bill_day}, bill date ${included ? 'included' : 'excluded'}`, () => {
        const c = card({ bill_day, statement_includes_bill_day: included })
        const all = cycles(c, days).slice().reverse() // oldest first
        const u = buildUnbilledCycle(c, days, TODAY)
        expect(all.length).toBe(36)
        const windows = [...all, u]
        for (let i = 1; i < windows.length; i++) {
          expect(windows[i].periodStart).toBe(nextDay(windows[i - 1].periodEnd))
        }
        for (const s of all) {
          // The cutoff is the statement date or the day before — never anything else.
          expect(s.periodEnd).toBe(included ? s.statementDate : localYmd(new Date(+new Date(s.statementDate + 'T00:00') - 86400000)))
          expect(s.purchases).toBe(getStatementTransactions(s, days).length)
        }
        const covered = days.filter(t => t.transaction_date >= all[0].periodStart && t.transaction_date <= u.periodEnd).length
        expect(windows.reduce((n, w) => n + w.purchases, 0)).toBe(covered)
      })
    }
  }
})

describe('payment allocation, bill date excluded', () => {
  const p1 = () => tx('2026-11-01', 1000) // 15 Nov statement (15 Oct – 14 Nov)
  const p2 = () => tx('2026-12-01', 2000) // 15 Dec statement (15 Nov – 14 Dec)

  it('a 14 Dec payment pays only older statements; a 15 Dec payment reaches the Dec statement', () => {
    const pay14 = pay('2026-12-14', 500)
    const pay15 = pay('2026-12-15', 1500)
    const txns = [p1(), p2(), pay14, pay15]
    const c = withBalance(card(), txns)
    const nov = stmt(c, txns, '2026-11-15')
    const dec = stmt(c, txns, '2026-12-15')
    expect(nov.payments.map(p => [p.id, p.amount])).toEqual([[pay14.id, 500], [pay15.id, 500]])
    expect(nov.status).toBe('paid')
    expect(dec.payments.map(p => [p.id, p.amount])).toEqual([[pay15.id, 1000]])
    expect([dec.paid, dec.remaining, dec.status]).toEqual([1000, 1000, 'partial'])
    // Each statement's allocations sum to its paid; no credit lands on a window that closed on/after it.
    for (const s of cycles(c, txns)) {
      expect(round2(s.payments.reduce((n, p) => n + p.amount, 0))).toBe(s.paid)
      for (const p of s.payments) expect(p.date > s.periodEnd).toBe(true)
    }
    expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(totalRemaining(c, txns))
  })

  it('a 15 Dec payment settles the Dec statement in full', () => {
    const settle = pay('2026-12-15', 2000)
    const txns = [p1(), p2(), pay('2026-11-20', 1000), settle]
    const c = withBalance(card(), txns)
    const dec = stmt(c, txns, '2026-12-15')
    expect([dec.status, dec.paidOn]).toEqual(['paid', '2026-12-15'])
    expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(0)
  })

  it('with the bill date included, a payment dated on the statement date still pays only older statements (unchanged)', () => {
    const p = pay('2026-12-15', 500)
    const txns = [p1(), p2(), p]
    const c = withBalance(include(), txns)
    expect(stmt(c, txns, '2026-12-15').paid).toBe(0)
    expect(stmt(c, txns, '2026-11-15').payments.map(x => x.id)).toEqual([p.id])
  })
})

describe('refunds, bill date excluded', () => {
  const base = () => [tx('2026-11-01', 1000), pay('2026-11-20', 1000), tx('2026-12-01', 2000)]

  it('a 15 Dec refund is applied to the Dec statement like a payment', () => {
    const r = refund('2026-12-15', 300)
    const txns = [...base(), r]
    const c = withBalance(card(), txns)
    const dec = stmt(c, txns, '2026-12-15')
    expect(dec.payments).toEqual([{ id: r.id, date: '2026-12-15', amount: 300, kind: 'refund' }])
    expect([dec.amount, dec.remaining]).toEqual([2000, 1700])
    const b = getCreditCardBilling(c, txns, TODAY)
    expect([b.billedAmount, b.refundedSinceBill]).toEqual([1700, 300])
  })

  it('a 14 Dec refund nobody older needs nets off its own (Dec) window', () => {
    const txns = [...base(), refund('2026-12-14', 300)]
    const c = withBalance(card(), txns)
    const dec = stmt(c, txns, '2026-12-15')
    expect([dec.amount, dec.adjustments, dec.paid]).toEqual([1700, -300, 0])
    expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(1700)
  })

  it('a 14 Dec refund is absorbed by an older statement still owing first', () => {
    const txns = [tx('2026-11-01', 1000), tx('2026-12-01', 2000), refund('2026-12-14', 300)]
    const c = withBalance(card(), txns)
    expect(stmt(c, txns, '2026-11-15').paid).toBe(300)
    expect(stmt(c, txns, '2026-12-15').amount).toBe(2000)
    expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(totalRemaining(c, txns))
  })
})

/** Exactly what adjustCreditCardBalance writes for a new billed figure (useSupabaseData.ts). */
function adjustBilled(c: CreditCard, txns: Transaction[], newBilled: number, dateField: 'lastCutoffDate' | 'lastBillDate' = 'lastCutoffDate') {
  const b = getCreditCardBilling(c, txns, TODAY)
  const diff = round2(newBilled - b.billedAmount)
  const adj = tx(b[dateField], Math.abs(diff), 'cc_balance_adjustment', { is_credit: diff > 0 })
  const next = [...txns, adj]
  return { card: { ...c, current_balance: round2(c.current_balance + diff) }, txns: next }
}

describe('billed adjustments stay billed, bill date excluded', () => {
  const rows = () => [tx('2026-11-01', 1000), pay('2026-11-20', 1000), tx('2026-12-01', 2000), tx('2026-12-15', 300)]

  for (const target of [3500, 1500]) {
    it(`billed 2000 → ${target}`, () => {
      const txns = rows()
      const c = withBalance(card(), txns)
      expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(2000)
      const after = adjustBilled(c, txns, target)
      const b = getCreditCardBilling(after.card, after.txns, TODAY)
      expect([b.billedAmount, b.unbilledAmount]).toEqual([target, 300])
      expect(stmt(after.card, after.txns, '2026-12-15').remaining).toBe(target)
    })
  }

  it('after a partial payment', () => {
    const txns = [...rows(), pay('2026-12-15', 500)]
    const c = withBalance(card(), txns)
    expect(getCreditCardBilling(c, txns, TODAY).billedAmount).toBe(1500)
    const after = adjustBilled(c, txns, 1200)
    expect(getCreditCardBilling(after.card, after.txns, TODAY).billedAmount).toBe(1200)
    expect(stmt(after.card, after.txns, '2026-12-15').remaining).toBe(1200)
  })

  it('regression: dating it on the bank statement date would have landed it in unbilled', () => {
    const txns = rows()
    const after = adjustBilled(withBalance(card(), txns), txns, 3500, 'lastBillDate')
    expect(getCreditCardBilling(after.card, after.txns, TODAY).billedAmount).toBe(2000)
  })
})

describe('changing the setting on an existing card', () => {
  // Same rows; only the flag differs.
  const rows = [
    tx('2026-11-01', 1000), tx('2026-11-15', 400), pay('2026-11-20', 1000),
    tx('2026-12-01', 2000), tx('2026-12-14', 500), tx('2026-12-15', 300),
  ]
  const charges = 1000 + 400 + 2000 + 500 + 300

  it('ON: the 15 Dec purchase is billed', () => {
    const c = withBalance(include(), rows)
    const b = getCreditCardBilling(c, rows, TODAY)
    expect([b.billedAmount, b.unbilledAmount]).toEqual([3200, 0])
    expect(stmt(c, rows, '2026-11-15').amount).toBe(1400) // the 15 Nov purchase is on the Nov statement
  })

  it('OFF: the 15 Dec purchase is unbilled; the 15 Nov one moves to the Dec statement', () => {
    const c = withBalance(card(), rows)
    const b = getCreditCardBilling(c, rows, TODAY)
    expect([b.billedAmount, b.unbilledAmount]).toEqual([2900, 300])
    const nov = stmt(c, rows, '2026-11-15')
    expect([nov.amount, nov.status]).toEqual([1000, 'paid'])
    expect(stmt(c, rows, '2026-12-15').amount).toBe(2900)
  })

  for (const c of [include(), card()]) {
    it(`${c.statement_includes_bill_day ? 'ON' : 'OFF'}: no rupee lost, engines agree, credits only on closed windows`, () => {
      const full = withBalance(c, rows)
      const u = buildUnbilledCycle(full, rows, TODAY)
      const all = cycles(full, rows)
      expect(round2(all.reduce((n, s) => n + s.purchases, 0) + u.purchases)).toBe(charges)
      const b = getCreditCardBilling(full, rows, TODAY)
      expect(b.billedAmount).toBe(totalRemaining(full, rows))
      expect(b.unbilledAmount).toBe(u.amount)
      for (const s of all) for (const p of s.payments) expect(p.date > s.periodEnd).toBe(true)
    })
  }
})

describe('card-to-bank principal, bill date excluded', () => {
  it('a transfer dated on the statement date is unbilled principal', () => {
    const txns = [tx('2026-12-14', 1000, 'transfer', { to_account_id: 'bank' }), tx('2026-12-15', 2000, 'transfer', { to_account_id: 'bank' })]
    const off = withBalance(card(), txns)
    expect(unbilledAdvancePrincipal(off, txns, getCreditCardBilling(off, txns, TODAY))).toBe(2000)
    const on = withBalance(include(), txns)
    expect(unbilledAdvancePrincipal(on, txns, getCreditCardBilling(on, txns, TODAY))).toBe(0)
  })
})

describe('cash-flow forecast, bill date excluded', () => {
  afterEach(() => { vi.useRealTimers() })

  it('reserves the billed amount on 4 Jan and the next bill on 4 Feb', () => {
    vi.useFakeTimers()
    vi.setSystemTime(TODAY)
    const rows = [tx('2026-11-01', 1000), tx('2026-11-15', 400), pay('2026-11-20', 1000), tx('2026-12-01', 2000), tx('2026-12-14', 500), tx('2026-12-15', 300)]
    const c = withBalance(card(), rows)
    const state = {
      accounts: [{ id: 'bank', name: 'HDFC', type: 'bank', current_balance: 50000, is_active: true }],
      categories: [], groups: [], credit_cards: [c],
      settings: {
        id: 's1', weekly_budget: 5000, emergency_fund: 0, salary_date: null, track_credit_cards: true,
        track_borrowings: true, autopilot_enabled: false, income_pattern: 'monthly',
        primary_income_category_id: null, cycle_start_free_money: null, cycle_snapshot_key: null,
      },
      forecast_settings: { id: 'fs1', enabled: true, days: 60, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' },
      budget_strategy_settings: { id: 'bs1', budget_strategy: 'balanced', custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' },
      commitments: [], borrowings: [], transactions: rows, goals: [], goal_contributions: [],
      user_achievements: [], habits: [], savings: [], planned_expenses: [], events: [], masters: [],
    } as unknown as AppState
    const events = buildCashFlowForecast(state, { availableBalance: 50000 } as DerivedMetrics, { includeUnbilledCards: true })
      .projections.map(p => p.event).filter(e => e.source === 'card')
    expect(events.map(e => [e.title, e.amount, e.date])).toEqual([
      ['Axis Visa CC bill', 2900, '2027-01-04'],
      ['Axis Visa CC next bill', 300, '2027-02-04'],
    ])
  })
})
