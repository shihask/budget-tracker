import { describe, it, expect, vi } from 'vitest'
import {
  buildSuggestionIndex, contextualSuggestions, captionFor, matchDescriptions, planPrefill, typicalAmount,
  mergeHistory, reconcileHistory, createHistoryLoader, circularMinutes, weekdayOf, rowMinutes, scoreGroup, buildGroups,
  HISTORY_MAX_ATTEMPTS, type LocalNow, type SuggestionRow, type SuggestContext, type Suggestion,
} from '@/lib/quick-suggest'
import { findMasterMentioned } from '@/lib/masters'
import type { Master, Transaction } from '@/types'

// Thursday 2026-12-03.
const TODAY = '2026-12-03'
const at = (hhmm: string, todayIso = TODAY): LocalNow => {
  const [h, m] = hhmm.split(':').map(Number)
  return { minutes: h * 60 + m, weekday: weekdayOf(todayIso), todayIso }
}
const daysAgo = (n: number) => {
  const d = new Date(2026, 11, 3 - n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

let seq = 0
const row = (description: string, p: Partial<SuggestionRow> = {}): SuggestionRow => ({
  id: `t${++seq}`,
  transaction_date: TODAY,
  transaction_time: '12:00',
  created_at: '2026-12-03T06:30:00Z',
  description,
  amount: 100,
  transaction_type: 'expense',
  category_id: 'cat-food',
  from_account_id: 'acc-cash',
  ...p,
})
const times = (n: number, description: string, f: (i: number) => Partial<SuggestionRow>) =>
  Array.from({ length: n }, (_, i) => row(description, f(i)))

const CTX: SuggestContext = {
  validCategoryIds: new Set(['cat-food', 'cat-tea', 'cat-fuel', 'cat-salary']),
  validAccountIds: new Set(['acc-cash', 'acc-bank', 'cc-1']),
  liveMasterIds: new Set(['m-shop', 'm-pump']),
}
const index = (rows: SuggestionRow[], now = at('12:00'), kind: 'expense' | 'income' = 'expense', ctx = CTX) =>
  buildSuggestionIndex(rows, kind, now, ctx)
const labels = (s: Suggestion[]) => s.map(x => x.label)

describe('ranking', () => {
  it('1. frequent descriptions rank above rarer ones', () => {
    const rows = [
      ...times(8, 'Lunch', i => ({ transaction_date: daysAgo(i * 2) })),
      ...times(3, 'Snacks', i => ({ transaction_date: daysAgo(i * 2) })),
    ]
    expect(labels(contextualSuggestions(index(rows)))).toEqual(['Lunch', 'Snacks'])
  })

  it('2. recency breaks a frequency tie', () => {
    const rows = [
      ...times(3, 'Old habit', i => ({ transaction_date: daysAgo(60 + i) })),
      ...times(3, 'New habit', i => ({ transaction_date: daysAgo(i) })),
    ]
    expect(labels(contextualSuggestions(index(rows)))[0]).toBe('New habit')
  })

  it('3. Evening Tea wins around its habitual time and loses in the morning', () => {
    const rows = [
      ...times(8, 'Evening Tea', i => ({ transaction_date: daysAgo(i * 2), transaction_time: '16:30' })),
      ...times(8, 'Breakfast', i => ({ transaction_date: daysAgo(i * 2), transaction_time: '08:45' })),
    ]
    expect(labels(contextualSuggestions(index(rows, at('16:40'))))[0]).toBe('Evening Tea')
    expect(labels(contextualSuggestions(index(rows, at('09:00'))))[0]).toBe('Breakfast')
  })

  it('groups case- and whitespace-insensitively, labelled with the latest casing', () => {
    const rows = [
      row('evening  tea', { transaction_date: daysAgo(5) }),
      row('Evening Tea', { transaction_date: daysAgo(1) }),
    ]
    const chips = contextualSuggestions(index(rows))
    expect(chips).toHaveLength(1)
    expect(chips[0]).toMatchObject({ label: 'Evening Tea', n: 2 })
  })
})

describe('time-of-day evidence', () => {
  it('needs 3 observations; 3–4 is weak (half weight), 5+ is strong', () => {
    const g = (n: number) => buildGroups(times(n, 'Tea', () => ({ transaction_time: '16:30' })), 'expense')[0]
    expect(scoreGroup(g(2), 20, at('16:30')).timeConf).toBe(0)
    expect(scoreGroup(g(3), 20, at('16:30')).timeConf).toBe(0.5)
    expect(scoreGroup(g(4), 20, at('16:30')).timeConf).toBe(0.5)
    expect(scoreGroup(g(5), 20, at('16:30')).timeConf).toBe(1)
  })

  it('a 3-observation time match cannot outrank a strong daily habit', () => {
    const rows = [
      ...times(3, 'Juice', () => ({ transaction_date: daysAgo(10), transaction_time: '16:30' })),
      ...times(20, 'Lunch', i => ({ transaction_date: daysAgo(1 + i), transaction_time: '13:00' })),
    ]
    expect(labels(contextualSuggestions(index(rows, at('16:30'))))[0]).toBe('Lunch')
  })

  it('a real evening habit (8 observations) does overtake it', () => {
    const rows = [
      ...times(8, 'Evening Tea', i => ({ transaction_date: daysAgo(1 + i), transaction_time: '16:30' })),
      ...times(20, 'Lunch', i => ({ transaction_date: daysAgo(1 + i), transaction_time: '13:00' })),
    ]
    expect(labels(contextualSuggestions(index(rows, at('16:30'))))[0]).toBe('Evening Tea')
  })

  it('"usual around now" only with strong evidence', () => {
    const weak = times(4, 'Tea', i => ({ transaction_date: daysAgo(i), transaction_time: '16:30' }))
    expect(captionFor(contextualSuggestions(index(weak, at('16:30'))))).toBe('frequent')
    const strong = times(5, 'Tea', i => ({ transaction_date: daysAgo(i), transaction_time: '16:30' }))
    expect(captionFor(contextualSuggestions(index(strong, at('16:30'))))).toBe('usual-now')
    expect(captionFor(contextualSuggestions(index(strong, at('09:00'))))).toBe('frequent')
  })
})

describe('5. sparse history — nothing personal is suppressed', () => {
  it('no rows → no personal chips (the sheet shows its starter chips)', () => {
    expect(contextualSuggestions(index([]))).toEqual([])
    expect(captionFor([])).toBeNull()
  })
  it('one row → that row is still offered', () => {
    const chips = contextualSuggestions(index([row('Parking')]))
    expect(labels(chips)).toEqual(['Parking'])
    expect(captionFor(chips)).toBeNull()
  })
  it('two groups seen twice each → both, as habits', () => {
    const rows = [...times(2, 'Tea', () => ({})), ...times(2, 'Bus', () => ({}))]
    const chips = contextualSuggestions(index(rows))
    expect(chips.map(s => s.isHabit)).toEqual([true, true])
  })
  it('a habit comes first, then one-offs by recency, deduplicated', () => {
    const rows = [
      ...times(2, 'Tea', i => ({ transaction_date: daysAgo(30 + i) })),
      ...['A', 'B', 'C', 'D', 'E'].map((d, i) => row(d, { transaction_date: daysAgo(i) })),
    ]
    expect(labels(contextualSuggestions(index(rows)))).toEqual(['Tea', 'A', 'B', 'C', 'D', 'E'])
  })
})

describe('9. type compatibility', () => {
  const rows = [
    ...times(3, 'Salary', () => ({ transaction_type: 'income', category_id: 'cat-salary', from_account_id: 'acc-bank' })),
    ...times(3, 'Petrol', () => ({ category_id: 'cat-fuel' })),
    row('Refund', { transaction_type: 'income', reimbursement_for: 'tx-x' }),
    row('Processing fee', { fee_for: 'tx-y' }),
    row('Transfer', { transaction_type: 'transfer' }),
  ]
  it('Out sees expenses only, never fees or transfers', () => {
    expect(labels(contextualSuggestions(index(rows, at('12:00'), 'expense')))).toEqual(['Petrol'])
  })
  it('In sees income only, never reimbursements', () => {
    expect(labels(contextualSuggestions(index(rows, at('12:00'), 'income')))).toEqual(['Salary'])
  })
  it('a split payment counts once, and its legs never vote for an account', () => {
    const split = [
      row('Groceries', { split_group_id: 'g1', from_account_id: 'acc-cash', amount: 300 }),
      row('Groceries', { split_group_id: 'g1', from_account_id: 'acc-bank', amount: 200 }),
    ]
    const [s] = contextualSuggestions(index(split))
    expect(s.n).toBe(1)
    expect(s.accountId).toBeNull()
  })
})

describe('prefill inference', () => {
  it('4. infers the merchant from repeated tags', () => {
    const rows = times(4, 'Petrol', () => ({ master_id: 'm-pump' }))
    expect(contextualSuggestions(index(rows))[0].masterId).toBe('m-pump')
  })
  it('6. low-confidence merchants are not suggested', () => {
    const few = times(2, 'Petrol', () => ({ master_id: 'm-pump' }))
    expect(contextualSuggestions(index(few))[0].masterId).toBeNull()
    const split = [...times(2, 'Petrol', () => ({ master_id: 'm-pump' })), ...times(2, 'Petrol', () => ({ master_id: 'm-shop' }))]
    expect(contextualSuggestions(index(split))[0].masterId).toBeNull()
    const deleted = times(4, 'Petrol', () => ({ master_id: 'm-gone' }))
    expect(contextualSuggestions(index(deleted))[0].masterId).toBeNull()
  })
  it('account needs 2 observations and a 60% majority, and must still be selectable', () => {
    expect(contextualSuggestions(index([row('Tea')]))[0].accountId).toBeNull()
    expect(contextualSuggestions(index(times(3, 'Tea', () => ({ from_account_id: 'acc-bank' }))))[0].accountId).toBe('acc-bank')
    const mixed = [row('Tea', { from_account_id: 'acc-bank' }), row('Tea', { from_account_id: 'acc-cash' })]
    expect(contextualSuggestions(index(mixed))[0].accountId).toBeNull()
    const closed = times(3, 'Tea', () => ({ from_account_id: 'acc-closed' }))
    expect(contextualSuggestions(index(closed))[0].accountId).toBeNull()
  })
  it('a card is never suggested on In (the income select does not offer cards)', () => {
    const rows = times(3, 'Cashback', () => ({ transaction_type: 'income', from_account_id: null, credit_card_id: 'cc-1', category_id: 'cat-salary' }))
    const incomeCtx = { ...CTX, validAccountIds: new Set(['acc-cash', 'acc-bank']) }
    expect(contextualSuggestions(index(rows, at('12:00'), 'income', incomeCtx))[0].accountId).toBeNull()
  })
  it('a hidden category is never suggested', () => {
    const rows = times(3, 'Tea', () => ({ category_id: 'cat-hidden' }))
    expect(contextualSuggestions(index(rows))[0].categoryId).toBeNull()
  })
  it('typical amount only when one value clearly dominates', () => {
    expect(typicalAmount([20, 20, 20, 25])).toBe(20)
    expect(typicalAmount([20, 20])).toBeNull()
    expect(typicalAmount([20, 35, 50, 20, 70])).toBeNull()
  })
})

describe('planPrefill', () => {
  const s = contextualSuggestions(index(times(4, 'Petrol', () => ({ category_id: 'cat-fuel', from_account_id: 'acc-bank', master_id: 'm-pump', amount: 500 }))))[0]
  const fresh = { categoryTouched: false, accountTouched: false, masterId: '', splitMode: false }

  it('fills description, category, account and merchant — never the amount', () => {
    expect(s.typicalAmount).toBe(500)
    expect(planPrefill(s, fresh)).toEqual({ description: 'Petrol', category_id: 'cat-fuel', from_account_id: 'acc-bank', master_id: 'm-pump' })
  })
  it('7. never overwrites a field the user set', () => {
    expect(planPrefill(s, { ...fresh, categoryTouched: true, accountTouched: true, masterId: 'm-shop' }))
      .toEqual({ description: 'Petrol' })
  })
  it('leaves the account alone in split mode', () => {
    expect(planPrefill(s, { ...fresh, splitMode: true }).from_account_id).toBeUndefined()
  })
  it('8. is only a patch — no save, and no amount key at all', () => {
    expect(Object.keys(planPrefill(s, fresh))).not.toContain('amount')
  })
})

describe('autocomplete', () => {
  const rows = [
    ...times(5, 'Evening Tea', () => ({})),
    ...times(2, 'Tea powder', () => ({})),
    ...times(3, 'Green tea', () => ({})),
    row('Petrol'),
  ]
  it('label prefix first, then word prefix', () => {
    expect(labels(matchDescriptions(index(rows), 'tea'))).toEqual(['Tea powder', 'Evening Tea', 'Green tea'])
    expect(labels(matchDescriptions(index(rows), 'Even'))).toEqual(['Evening Tea'])
  })
  it('stays closed below 2 characters', () => {
    expect(matchDescriptions(index(rows), 't')).toEqual([])
  })
})

describe('findMasterMentioned', () => {
  const m = (id: string, name: string, type: 'merchant' | 'person' = 'merchant') =>
    ({ id, name, display_name: name, type, category_id: null, phone: null, photo_url: null, notes: null }) as Master
  const masters = [m('1', 'Lulu'), m('2', 'Lulu Mart'), m('3', 'Rahul', 'person'), m('4', 'BP')]
  it('names one master as whole words', () => {
    expect(findMasterMentioned(masters, 'Lulu Mart groceries')?.id).toBe('2')
    expect(findMasterMentioned(masters, 'lulu snacks')?.id).toBe('1')
  })
  it('ignores partial words and very short names', () => {
    expect(findMasterMentioned(masters, 'Rahulraj lunch')).toBeNull()
    expect(findMasterMentioned(masters, 'BP petrol')).toBeNull()
  })
  it('two unrelated names → ambiguous → nothing', () => {
    expect(findMasterMentioned(masters, 'Lulu with Rahul')).toBeNull()
  })
})

describe('13. local time and timezones', () => {
  it('measures time of day around midnight', () => {
    expect(circularMinutes(23 * 60 + 30, 15)).toBe(45)
  })
  it('weekday comes from the local calendar date, not UTC midnight', () => {
    expect(weekdayOf('2026-12-03')).toBe(4) // Thursday, whatever the runner's timezone
  })
  it('uses the chosen time, else the recorded time in the device timezone', () => {
    expect(rowMinutes({ transaction_time: '16:30:00', created_at: '2026-12-03T00:00:00Z' })).toBe(16 * 60 + 30)
    const created = '2026-12-03T11:00:00Z'
    const local = new Date(created)
    expect(rowMinutes({ transaction_time: null, created_at: created })).toBe(local.getHours() * 60 + local.getMinutes())
  })
})

describe('11. history stays in step with writes', () => {
  const tx = (id: string, date: string, p: Partial<Transaction> = {}) =>
    ({ ...row('Tea', { transaction_date: date }), id, to_account_id: null, notes: null, ...p }) as Transaction

  it('state is the only truth inside the window it covers', () => {
    const cache = new Map<string, SuggestionRow>([
      ['old', row('Old', { id: 'old', transaction_date: '2026-08-01' })],
      ['deleted', row('Gone', { id: 'deleted', transaction_date: '2026-11-20' })],
    ])
    const loaded = [tx('a', '2026-12-01'), tx('b', '2026-11-10')]
    expect(mergeHistory(loaded, cache).map(r => r.id)).toEqual(['a', 'b', 'old'])
  })

  it('reconcile: upserts edits, drops in-window deletions, keeps the boundary day and older', () => {
    const cache = new Map<string, SuggestionRow>([
      ['edited', row('Tea', { id: 'edited', transaction_date: '2026-11-25', amount: 10 })],
      ['deleted', row('Tea', { id: 'deleted', transaction_date: '2026-11-20' })],
      ['boundary', row('Tea', { id: 'boundary', transaction_date: '2026-11-10' })],
      ['old', row('Tea', { id: 'old', transaction_date: '2026-08-01' })],
      ['retyped', row('Tea', { id: 'retyped', transaction_date: '2026-11-30' })],
    ])
    reconcileHistory(cache, [
      tx('edited', '2026-11-25', { amount: 25 }),
      tx('retyped', '2026-11-30', { transaction_type: 'transfer' }),
      tx('b', '2026-11-10'),
    ])
    expect(cache.get('edited')?.amount).toBe(25)
    expect(cache.has('deleted')).toBe(false)
    expect(cache.has('retyped')).toBe(false)
    expect(cache.has('boundary')).toBe(true)
    expect(cache.has('old')).toBe(true)
  })

  it('an edit to a scrolled-in older row survives a reload back to the newest rows', () => {
    const cache = new Map<string, SuggestionRow>([['old', row('Tea', { id: 'old', transaction_date: '2026-08-01', amount: 10 })]])
    reconcileHistory(cache, [tx('new', '2026-12-01'), tx('old', '2026-08-01', { amount: 99 })])
    reconcileHistory(cache, [tx('new', '2026-12-01')])
    expect(cache.get('old')?.amount).toBe(99)
  })
})

describe('history loader — one fetch per session', () => {
  it('concurrent and later calls share one request', async () => {
    const fetch = vi.fn(async () => [row('Tea')])
    const loader = createHistoryLoader(fetch)
    const [a, b] = await Promise.all([loader.load(), loader.load()])
    await loader.load()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(a).toBe(b)
  })
  it('a failure resolves to null and retries at most HISTORY_MAX_ATTEMPTS times', async () => {
    const fetch = vi.fn(async (): Promise<SuggestionRow[]> => { throw new Error('offline') })
    const loader = createHistoryLoader(fetch)
    for (let i = 0; i < 5; i++) expect(await loader.load()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(HISTORY_MAX_ATTEMPTS)
  })
})

describe('14. performance', () => {
  it('builds and matches over 1,500 rows quickly', () => {
    const words = ['Tea', 'Lunch', 'Petrol', 'Groceries', 'Bus', 'Snacks', 'Milk', 'Parking']
    const rows = Array.from({ length: 1500 }, (_, i) =>
      row(`${words[i % words.length]} ${i % 40}`, { transaction_date: daysAgo(i % 120), transaction_time: `${String(i % 24).padStart(2, '0')}:15` }))
    const t0 = performance.now()
    const idx = index(rows)
    const t1 = performance.now()
    matchDescriptions(idx, 'pet')
    const t2 = performance.now()
    expect(t1 - t0).toBeLessThan(100)
    expect(t2 - t1).toBeLessThan(10)
  })
})
