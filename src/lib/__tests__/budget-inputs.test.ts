import { describe, it, expect } from 'vitest'
import { loadBudgetInputs, loadTrackedDays } from '../../../supabase/functions/_shared/budget-inputs.ts'

/** The batch push functions' loader: pages past PostgREST's 1,000-row cap,
 *  groups by user, pulls every reimbursement and any out-of-window split leg. */

type Row = Record<string, unknown>

// An in-memory stand-in for the slice of the PostgREST builder the loader uses.
function fakeDb(tables: Record<string, Row[]>, calls: string[] = []) {
  return {
    from(table: string) {
      return {
        select() {
          let rows = [...(tables[table] ?? [])]
          const q = {
            in(col: string, values: string[]) { rows = rows.filter(r => values.includes(r[col] as string)); return q },
            eq(col: string, value: unknown) { rows = rows.filter(r => r[col] === value); return q },
            gte(col: string, value: string) { rows = rows.filter(r => (r[col] as string) >= value); return q },
            lte(col: string, value: string) { rows = rows.filter(r => (r[col] as string) <= value); return q },
            // Only ever called as .not(col, 'is', null).
            not(col: string) { rows = rows.filter(r => r[col] != null); return q },
            order(col: string) { rows.sort((a, b) => String(a[col]).localeCompare(String(b[col]))); return q },
            range(from: number, to: number) {
              calls.push(`${table}:${from}`)
              return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
            },
          }
          return q
        },
      }
    },
  }
}

const exp = (id: string, user_id: string, date: string, extra: Row = {}): Row => ({
  id, user_id, amount: 10, transaction_type: 'expense', transaction_date: date, category_id: 'c1', ...extra,
})

describe('loadBudgetInputs', () => {
  it('pages past 1,000 rows (none dropped)', async () => {
    const many = Array.from({ length: 2345 }, (_, i) => exp(`t${String(i).padStart(5, '0')}`, 'u1', '2026-12-01'))
    const calls: string[] = []
    const out = await loadBudgetInputs(fakeDb({ transactions: many }, calls), ['u1'], '2026-11-01')
    expect(out.get('u1')!.rows).toHaveLength(2345)
    expect(calls.filter(c => c.startsWith('transactions:'))).toEqual(expect.arrayContaining(['transactions:0', 'transactions:1000', 'transactions:2000']))
  })

  it('groups by user; every requested user gets an entry', async () => {
    const out = await loadBudgetInputs(fakeDb({
      transactions: [exp('a', 'u1', '2026-12-01'), exp('b', 'u2', '2026-12-01')],
      categories: [{ id: 'c1', user_id: 'u1', group_name: 'Lifestyle' }, { id: 'c2', user_id: 'u2', group_name: null }],
      events: [{ id: 'e1', user_id: 'u2', excluded_from_budget: true }, { id: 'e2', user_id: 'u2', excluded_from_budget: false }],
    }), ['u1', 'u2', 'u3'], '2026-11-01')
    expect(out.get('u1')!.rows.map(r => r.id)).toEqual(['a'])
    expect(out.get('u1')!.categoryGroups.get('c1')).toBe('Lifestyle')
    expect(out.get('u2')!.categoryGroups.get('c2')).toBe('')
    expect([...out.get('u2')!.ringFencedEventIds]).toEqual(['e1'])
    expect(out.get('u3')).toEqual({ rows: [], categoryGroups: new Map(), ringFencedEventIds: new Set() })
  })

  it('takes every reimbursement (any date) and an out-of-window split leg', async () => {
    const out = await loadBudgetInputs(fakeDb({
      transactions: [
        exp('old', 'u1', '2026-10-01'),                                   // outside the window
        exp('legA', 'u1', '2026-12-01', { split_group_id: 'g1' }),
        exp('legB', 'u1', '2026-10-30', { split_group_id: 'g1' }),        // leg outside the window
        { id: 'r1', user_id: 'u1', amount: 5, transaction_type: 'income', transaction_date: '2026-09-01', reimbursement_for: 'legA' },
      ],
    }), ['u1'], '2026-11-01')
    expect(out.get('u1')!.rows.map(r => r.id).sort()).toEqual(['legA', 'legB', 'r1'])
  })
})

describe("loadTrackedDays", () => {
  it("distinct dates per user, expenses and commitments, inside the range, paged", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => exp(`e${String(i).padStart(5, "0")}`, "u1", i % 2 ? "2026-11-24" : "2026-11-25"))
    const calls: string[] = []
    const out = await loadTrackedDays(fakeDb({ transactions: [
      ...many,
      exp("c1", "u1", "2026-11-26", { transaction_type: "commitment" }),
      exp("i1", "u1", "2026-11-27", { transaction_type: "income" }),     // not tracked spend
      exp("x1", "u1", "2026-11-22"),                                       // before the range
      exp("x2", "u1", "2026-11-30"),                                       // after the range
      exp("b1", "u2", "2026-11-28"),
    ] }, calls), ["u1", "u2"], "2026-11-23", "2026-11-29")
    expect([...out.get("u1")!].sort()).toEqual(["2026-11-24", "2026-11-25", "2026-11-26"])
    expect([...out.get("u2")!]).toEqual(["2026-11-28"])
    expect(calls).toEqual(["transactions:0", "transactions:1000"])
  })
})
