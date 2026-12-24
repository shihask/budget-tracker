import type { Borrowing, Category, Group, Master, Transaction } from '@/types'
import { MASTER_TYPES } from '@/types'
import { ADJUSTMENT_GROUP, BORROWING_GROUP, INCOME_GROUP } from '@/lib/constants'
import { findCategoryMatches, findHistoricalCategory, guessCategory } from '@/lib/categorize'
import { normalizeMasterName } from '@/lib/masters'

/**
 * The options Mint shows when an entry is ambiguous. It asks with buttons and
 * never guesses (docs/claude/mint.md, "Ask, don't guess"). Pure, so the lists can be tested.
 */

export const MAX_CATEGORY_OPTIONS = 4
export const MAX_PERSON_OPTIONS = 5

/** Categories Mint can file this entry type under: visible ones in visible groups,
 *  excluding system groups and loans (Lent & Borrow asks about those itself). */
function pickable(txType: 'income' | 'expense', categories: Category[], groups: Group[]): Category[] {
  const hiddenGroups = new Set(groups.filter(g => g.is_visible === false).map(g => g.name))
  return categories.filter(c =>
    c.is_visible !== false && !hiddenGroups.has(c.group_name) &&
    c.group_name !== ADJUSTMENT_GROUP && c.group_name !== BORROWING_GROUP &&
    (txType === 'income' ? c.group_name === INCOME_GROUP : c.group_name !== INCOME_GROUP))
}

/** Up to MAX_CATEGORY_OPTIONS likely categories, best first. The order is Quick Add's:
 *  the one used last time for this description, then name matches, then the keyword
 *  table, then the categories used most often recently. */
export function categoryOptions(
  description: string,
  txType: 'income' | 'expense',
  categories: Category[],
  groups: Group[],
  transactions: Transaction[],
): Category[] {
  const allowed = pickable(txType, categories, groups)
  const allowedIds = new Set(allowed.map(c => c.id))
  const out: Category[] = []
  const add = (id: string | null | undefined) => {
    if (!id || !allowedIds.has(id) || out.some(c => c.id === id) || out.length >= MAX_CATEGORY_OPTIONS) return
    out.push(allowed.find(c => c.id === id)!)
  }

  add(findHistoricalCategory(description, txType, transactions))
  for (const c of findCategoryMatches(description, allowed)) add(c.id)
  add(guessCategory(description, allowed))

  const uses = new Map<string, number>()
  for (const t of transactions) {
    if (t.transaction_type !== txType || !t.category_id) continue
    uses.set(t.category_id, (uses.get(t.category_id) ?? 0) + 1)
  }
  for (const [id] of [...uses].sort((a, b) => b[1] - a[1])) add(id)
  for (const c of allowed) add(c.id)  // a new user with no history still gets choices
  return out
}

/** Up to MAX_PERSON_OPTIONS people to lend to or borrow from. People already in
 *  Lent & Borrow come first (most recent loan first), then other tagged people. */
export function personOptions(masters: Master[], borrowings: Borrowing[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const name = normalizeMasterName(raw)
    const key = name.toLowerCase()
    if (!name || seen.has(key) || out.length >= MAX_PERSON_OPTIONS) return
    seen.add(key); out.push(name)
  }
  for (const b of [...borrowings].reverse()) add(b.person_name)  // state appends, so newest is last
  const people = masters
    .filter(m => m.type === MASTER_TYPES.PERSON)
    .sort((a, b) => (b.updated_at ?? b.created_at ?? '').localeCompare(a.updated_at ?? a.created_at ?? ''))
  for (const m of people) add(m.name)
  return out
}

/** A typed reply to "who was it?". It must look like a name, not a new entry ("lunch 200"). */
export function looksLikeName(text: string): boolean {
  const t = text.trim()
  return t.length > 0 && t.length <= 40 && !/\d/.test(t) && t.split(/\s+/).length <= 4
}
