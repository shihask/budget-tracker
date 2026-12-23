import { describe, it, expect } from 'vitest'
import {
  DEFAULT_TXN_FILTERS, narrowsTransactions, escapeIlike, mergeLoadedWins, filterAndSortTransactions,
  mastersMatchingSearch, categoriesMatchingSearch, quotePostgrest,
} from '@/lib/transactionFilters'
import type { Master, Transaction } from '@/types'

const tx = (p: Partial<Transaction>): Transaction => ({
  id: 'x', user_id: 'u', transaction_date: '2026-09-01', description: '', amount: 100,
  transaction_type: 'expense', category_id: null, from_account_id: 'a1', to_account_id: null,
  notes: '', created_at: '2026-09-01T00:00:00Z', ...p,
} as Transaction)

describe('narrowsTransactions', () => {
  it('is false with no filters, or only system rows / sorting changed', () => {
    expect(narrowsTransactions(DEFAULT_TXN_FILTERS)).toBe(false)
    expect(narrowsTransactions({ ...DEFAULT_TXN_FILTERS, showSystemTxns: true })).toBe(false)
    expect(narrowsTransactions({ ...DEFAULT_TXN_FILTERS, search: '   ' })).toBe(false)
  })

  it('is true for every narrowing filter', () => {
    for (const patch of [
      { search: 'petrol' }, { account: 'a1' }, { category: 'c1' }, { group: 'Food' },
      { event: 'e1' }, { event: 'none' }, { dateFrom: '2026-01-01' }, { dateTo: '2026-01-31' },
      { amount: 450 },
    ]) expect(narrowsTransactions({ ...DEFAULT_TXN_FILTERS, ...patch })).toBe(true)
  })
})

describe('escapeIlike', () => {
  it('escapes wildcards and the escape char so they match literally', () => {
    expect(escapeIlike('50% off')).toBe('50\\% off')
    expect(escapeIlike('a_b')).toBe('a\\_b')
    expect(escapeIlike('c:\\x')).toBe('c:\\\\x')
    expect(escapeIlike('plain chai')).toBe('plain chai')
  })
})

describe('mergeLoadedWins', () => {
  it('finds a match older than the loaded window', () => {
    const loaded = [tx({ id: 'new', description: 'Petrol Axis', transaction_date: '2026-09-20' })]
    const fetched = [
      tx({ id: 'new', description: 'Petrol Axis', transaction_date: '2026-09-20' }),
      tx({ id: 'old', description: 'petrol HP', transaction_date: '2026-01-05', amount: 2000 }),
    ]
    const rows = filterAndSortTransactions(
      mergeLoadedWins(loaded, fetched), [], { ...DEFAULT_TXN_FILTERS, search: 'petrol' }, 'date_desc')
    expect(rows.map(t => t.id)).toEqual(['new', 'old'])
  })

  it('keeps the loaded copy, so an edit this session beats a stale fetch', () => {
    const loaded = [tx({ id: 'a', description: 'Dinner' })]
    const fetched = [tx({ id: 'a', description: 'Petrol' })]
    const rows = filterAndSortTransactions(
      mergeLoadedWins(loaded, fetched), [], { ...DEFAULT_TXN_FILTERS, search: 'petrol' }, 'date_desc')
    expect(rows).toHaveLength(0)
  })

  it('returns loaded itself when nothing is added', () => {
    const loaded = [tx({ id: 'a' })]
    expect(mergeLoadedWins(loaded, [])).toBe(loaded)
    expect(mergeLoadedWins(loaded, [tx({ id: 'a' })])).toBe(loaded)
  })
})

describe('search by person / merchant', () => {
  const m = (id: string, name: string): Master =>
    ({ id, name, display_name: name, type: 'person', category_id: null, phone: null, photo_url: null, notes: null } as Master)
  const masters = [m('rahul', 'Rahul'), m('zom', 'Zomato')]

  it('resolves masters by a case-insensitive name substring', () => {
    expect(mastersMatchingSearch(masters, ' rah ')).toEqual(['rahul'])
    expect(mastersMatchingSearch(masters, 'o')).toEqual(['zom'])
    expect(mastersMatchingSearch(masters, '  ')).toEqual([])
  })

  it('matches a row by its tagged master even when the description does not', () => {
    const rows = [
      tx({ id: 'dinner', description: 'Dinner', master_id: 'rahul' }),
      tx({ id: 'lunch', description: 'Lunch with Rahul' }),
      tx({ id: 'other', description: 'Petrol', master_id: 'zom' }),
    ]
    const ids = filterAndSortTransactions(rows, [], { ...DEFAULT_TXN_FILTERS, search: 'rahul' }, 'date_desc', masters).map(t => t.id)
    expect(ids.sort()).toEqual(['dinner', 'lunch'])
  })

  it('falls back to description only when no masters are given', () => {
    const rows = [tx({ id: 'dinner', description: 'Dinner', master_id: 'rahul' })]
    expect(filterAndSortTransactions(rows, [], { ...DEFAULT_TXN_FILTERS, search: 'rahul' }, 'date_desc')).toEqual([])
  })
})

describe('quotePostgrest', () => {
  it('quotes and escapes for an or=() list', () => {
    expect(quotePostgrest('%a,b.c(d)%')).toBe('"%a,b.c(d)%"')
    expect(quotePostgrest('say "hi" \\% x')).toBe('"say \\"hi\\" \\\\% x"')
  })
})

describe('search by category name', () => {
  const cats = [
    { id: 'tea', name: 'Tea & Snacks', group_name: 'Food' },
    { id: 'fuel', name: 'Fuel', group_name: 'Transport' },
  ]

  it('resolves categories by a case-insensitive name substring', () => {
    expect(categoriesMatchingSearch(cats, ' SNACK ')).toEqual(['tea'])
    expect(categoriesMatchingSearch(cats, '')).toEqual([])
  })

  it('matches a row by its category even when the description does not', () => {
    const rows = [
      tx({ id: 'canteen', description: 'UL Canteen', category_id: 'tea' }),
      tx({ id: 'petrol', description: 'Petrol', category_id: 'fuel' }),
      tx({ id: 'note', description: 'snacks for trip', category_id: 'fuel' }),
    ]
    const ids = filterAndSortTransactions(rows, cats, { ...DEFAULT_TXN_FILTERS, search: 'snacks' }, 'date_desc').map(t => t.id)
    expect(ids.sort()).toEqual(['canteen', 'note'])
  })
})

describe('search by group name', () => {
  const cats = [
    { id: 'tea', name: 'Tea & Snacks', group_name: 'Food' },
    { id: 'grocery', name: 'Groceries', group_name: 'Food' },
    { id: 'fuel', name: 'Fuel', group_name: 'Transport' },
  ]

  it('resolves every category in a matching group', () => {
    expect(categoriesMatchingSearch(cats, 'food')).toEqual(['tea', 'grocery'])
    expect(categoriesMatchingSearch(cats, 'TRANS')).toEqual(['fuel'])
  })

  it('matches a row whose category sits in the searched group', () => {
    const rows = [
      tx({ id: 'canteen', description: 'UL Canteen', category_id: 'tea' }),
      tx({ id: 'dmart', description: 'DMart', category_id: 'grocery' }),
      tx({ id: 'petrol', description: 'Petrol', category_id: 'fuel' }),
    ]
    const ids = filterAndSortTransactions(rows, cats, { ...DEFAULT_TXN_FILTERS, search: 'food' }, 'date_desc').map(t => t.id)
    expect(ids.sort()).toEqual(['canteen', 'dmart'])
  })
})
