// Loads what budgetSpent (./budget-spend.ts) needs, for many users at once — the
// batch push functions (evening-recap, morning-alerts, weekly-summary,
// financial-coach). Paged: PostgREST caps a response at 1,000 rows, and a
// silently truncated list would undercount spend.
import type { SpendRow } from './budget-spend.ts'

export interface UserBudgetInputs {
  /** Expenses since `since`, every reimbursement row, and every leg of any
   *  reimbursed split group. */
  rows: SpendRow[]
  categoryGroups: Map<string, string>
  ringFencedEventIds: Set<string>
}

const PAGE = 1000
const ROW_COLS = 'id, user_id, amount, transaction_type, transaction_date, category_id, event_id, split_group_id, reimbursement_for, emergency_use, created_at'

/** The slice of the PostgREST builder this file uses — keeps it typed without
 *  tying it to one supabase-js version. */
interface Query {
  in(col: string, values: string[]): Query
  eq(col: string, value: string | boolean): Query
  gte(col: string, value: string): Query
  lte(col: string, value: string): Query
  not(col: string, op: string, value: null): Query
  order(col: string): Query
  range(from: number, to: number): PromiseLike<{ data: unknown[] | null; error: unknown }>
}
interface Db { from(table: string): { select(cols: string): Query } }

async function paged<T>(build: () => Query): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().order('id').range(from, from + PAGE - 1)
    if (error) throw error
    out.push(...((data ?? []) as T[]))
    if (!data || data.length < PAGE) return out
  }
}

/** `client` is a supabase-js client (service role); typed loosely at the boundary
 *  because comparing its deep generics against Db overflows the type checker. */
export async function loadBudgetInputs(client: { from(table: string): unknown }, userIds: string[], since: string): Promise<Map<string, UserBudgetInputs>> {
  const supabase = client as Db
  const out = new Map<string, UserBudgetInputs>()
  if (userIds.length === 0) return out

  type Row = SpendRow & { user_id: string }
  const [expenses, recoveries, categories, events] = await Promise.all([
    paged<Row>(() => supabase.from('transactions').select(ROW_COLS)
      .in('user_id', userIds).eq('transaction_type', 'expense').gte('transaction_date', since)),
    // Every reimbursement: one can arrive months after the expense it nets.
    paged<Row>(() => supabase.from('transactions').select(ROW_COLS)
      .in('user_id', userIds).not('reimbursement_for', 'is', null)),
    paged<{ id: string; user_id: string; group_name: string | null }>(() =>
      supabase.from('categories').select('id, user_id, group_name').in('user_id', userIds)),
    paged<{ id: string; user_id: string }>(() =>
      supabase.from('events').select('id, user_id').in('user_id', userIds).eq('excluded_from_budget', true)),
  ])

  const rows: Row[] = [...expenses, ...recoveries]
  // A reimbursed split group is netted across all its legs; fetch any leg outside
  // the window (normally none — legs share a date).
  const have = new Set(rows.map(r => r.id))
  const byId = new Map(rows.map(r => [r.id, r]))
  const groups = [...new Set(recoveries
    .map(r => byId.get(r.reimbursement_for ?? '')?.split_group_id)
    .filter((g): g is string => !!g))]
  if (groups.length > 0) {
    const legs = await paged<Row>(() => supabase.from('transactions').select(ROW_COLS)
      .in('user_id', userIds).in('split_group_id', groups))
    for (const l of legs) if (!have.has(l.id)) { rows.push(l); have.add(l.id) }
  }

  const get = (uid: string): UserBudgetInputs => {
    let v = out.get(uid)
    if (!v) { v = { rows: [], categoryGroups: new Map(), ringFencedEventIds: new Set() }; out.set(uid, v) }
    return v
  }
  for (const uid of userIds) get(uid)
  for (const r of rows) get(r.user_id).rows.push(r)
  for (const c of categories) get(c.user_id).categoryGroups.set(c.id, c.group_name ?? '')
  for (const e of events) get(e.user_id).ringFencedEventIds.add(e.id)
  return out
}

/** Dates with at least one expense or commitment, per user, in [from, to] —
 *  the weekly summary's "days tracked". Paged like the rest of this file. */
export async function loadTrackedDays(client: { from(table: string): unknown }, userIds: string[], from: string, to: string): Promise<Map<string, Set<string>>> {
  const supabase = client as Db
  const out = new Map<string, Set<string>>()
  if (userIds.length === 0) return out
  const rows = await paged<{ id: string; user_id: string; transaction_date: string }>(() =>
    supabase.from('transactions').select('id, user_id, transaction_date')
      .in('user_id', userIds).in('transaction_type', ['expense', 'commitment'])
      .gte('transaction_date', from).lte('transaction_date', to))
  for (const r of rows) {
    if (!out.has(r.user_id)) out.set(r.user_id, new Set())
    out.get(r.user_id)!.add(r.transaction_date)
  }
  return out
}
