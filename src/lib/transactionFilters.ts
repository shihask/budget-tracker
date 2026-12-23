import { catById } from '@/lib/data'
import { txTime } from '@/lib/utils'
import type { Category, Master, Transaction } from '@/types'

export type TxnSortKey = 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc'

export interface TransactionFilterState {
  search: string
  account: string   // 'all' | account id | credit card id
  category: string  // 'all' | category id
  group: string     // 'all' | group name
  event: string     // 'all' | event id | 'none' (untagged)
  dateFrom: string
  dateTo: string
  /** Exact money amount, or null for any. Compared through `amountBounds`. */
  amount: number | null
  showSystemTxns: boolean
}

export const DEFAULT_TXN_FILTERS: TransactionFilterState = {
  search: '', account: 'all', category: 'all', group: 'all', event: 'all', dateFrom: '', dateTo: '', amount: null, showSystemTxns: false,
}

/** Half-open [lo, hi) range of amounts equal to `x` in whole paise. The ONE
 *  definition of "same amount": the client check and the server query both use
 *  it, so 450, 450.00 and a float-stored 449.999999 match on either path. */
export function amountBounds(x: number): [number, number] {
  const paise = Math.round(x * 100)
  return [(paise - 0.5) / 100, (paise + 0.5) / 100]
}

// Oldest first: date, then the time the user chose (else when it was recorded),
// then insert order so same-minute entries stay stable.
const chronological = (a: Transaction, b: Transaction): number =>
  a.transaction_date.localeCompare(b.transaction_date)
  || txTime(a).localeCompare(txTime(b))
  || a.created_at.localeCompare(b.created_at)

const SORT_COMPARATORS: Record<TxnSortKey, (a: Transaction, b: Transaction) => number> = {
  date_desc: (a, b) => chronological(b, a),
  date_asc: chronological,
  amount_desc: (a, b) => b.amount - a.amount,
  amount_asc: (a, b) => a.amount - b.amount,
}

/** Ids of the people / merchants whose name contains `term` (case-insensitive).
 *  The search box matches a transaction's description OR its tagged master, so
 *  "rahul" finds every row tagged Rahul even when the description says "Dinner".
 *  Only live masters are held in state, so a row tagged with a deleted one is
 *  found by its description alone. */
export function mastersMatchingSearch(masters: Master[], term: string): string[] {
  const q = term.trim().toLowerCase()
  if (!q) return []
  return masters.filter(m => (m.display_name || m.name).toLowerCase().includes(q)).map(m => m.id)
}

/** Ids of the categories whose name OR group name contains `term`
 *  (case-insensitive), so "snacks" finds every row filed under Tea & Snacks and
 *  "food" every row in any Food-group category, whatever the description. */
export function categoriesMatchingSearch(categories: Category[], term: string): string[] {
  const q = term.trim().toLowerCase()
  if (!q) return []
  return categories
    .filter(c => c.name.toLowerCase().includes(q) || (c.group_name ?? '').toLowerCase().includes(q))
    .map(c => c.id)
}

export function filterAndSortTransactions(
  transactions: Transaction[],
  categories: Category[],
  filters: TransactionFilterState,
  sortKey: TxnSortKey,
  masters: Master[] = [],
): Transaction[] {
  const catMap = catById(categories)
  let txns = [...transactions]
  if (!filters.showSystemTxns) txns = txns.filter(t => t.transaction_type !== 'opening_balance' && t.transaction_type !== 'balance_adjustment' && t.transaction_type !== 'cc_opening_balance' && t.transaction_type !== 'cc_balance_adjustment')
  if (filters.search.trim()) {
    const q = filters.search.toLowerCase()
    const masterIds = new Set(mastersMatchingSearch(masters, filters.search))
    const categoryIds = new Set(categoriesMatchingSearch(categories, filters.search))
    txns = txns.filter(t => t.description.toLowerCase().includes(q)
      || (!!t.master_id && masterIds.has(t.master_id))
      || (!!t.category_id && categoryIds.has(t.category_id)))
  }
  if (filters.account !== 'all') txns = txns.filter(t => t.from_account_id === filters.account || t.credit_card_id === filters.account)
  if (filters.category !== 'all') txns = txns.filter(t => t.category_id === filters.category)
  if (filters.group !== 'all') txns = txns.filter(t => catMap[t.category_id!]?.group_name === filters.group)
  if (filters.event !== 'all') txns = filters.event === 'none'
    ? txns.filter(t => !t.event_id)
    : txns.filter(t => t.event_id === filters.event)
  if (filters.dateFrom) txns = txns.filter(t => t.transaction_date >= filters.dateFrom)
  if (filters.dateTo) txns = txns.filter(t => t.transaction_date <= filters.dateTo)
  if (filters.amount != null) {
    const [lo, hi] = amountBounds(filters.amount)
    txns = txns.filter(t => t.amount >= lo && t.amount < hi)
  }
  txns.sort(SORT_COMPARATORS[sortKey])
  return txns
}

// ── Searching past the loaded window ────────────────────────────────────────
// state.transactions is only the most recent pages. With a filter active, the
// Transactions page asks the database for every candidate row, then runs the
// SAME filterAndSortTransactions above over loaded ∪ fetched. The server query
// only has to be a superset — this file stays the one definition of a match.

/** Cap on one filtered search of the full history. Well past what anyone scans
 *  in one search; a broad date range that hits it is labelled "first N" rather
 *  than fetched without bound. */
export const SEARCH_MAX_ROWS = 5000

/** True when a filter narrows the list, so matches may sit outside the loaded
 *  window. `showSystemTxns` widens rather than narrows, and sorting reorders
 *  only, so neither needs the database. */
export const narrowsTransactions = (f: TransactionFilterState): boolean =>
  !!f.search.trim() || f.account !== 'all' || f.category !== 'all' || f.group !== 'all'
  || f.event !== 'all' || !!f.dateFrom || !!f.dateTo || f.amount != null

/** Escapes ILIKE's wildcards so "50%" or "a_b" match literally — the client
 *  check is a plain substring, and the server must never be narrower than it. */
export const escapeIlike = (s: string): string => s.replace(/[\\%_]/g, ch => `\\${ch}`)

/** A value for a PostgREST `or=(...)` list: double-quoted so commas, dots and
 *  parentheses stay literal, with `\` and `"` backslash-escaped. */
export const quotePostgrest = (s: string): string => `"${s.replace(/[\\"]/g, ch => `\\${ch}`)}"`

/** Loaded ∪ fetched, loaded row winning on an id clash — it carries edits made
 *  this session that a slower fetch may predate. Returns `loaded` itself when
 *  nothing is added, so memoised consumers don't recompute. */
export const mergeLoadedWins = (loaded: Transaction[], fetched: Transaction[]): Transaction[] => {
  if (fetched.length === 0) return loaded
  const seen = new Set(loaded.map(t => t.id))
  const extra = fetched.filter(t => !seen.has(t.id))
  return extra.length === 0 ? loaded : [...loaded, ...extra]
}
