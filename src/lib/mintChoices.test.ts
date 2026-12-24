import { describe, it, expect } from 'vitest'
import type { Borrowing, Category, Group, Master, Transaction } from '@/types'
import { categoryOptions, personOptions, looksLikeName, MAX_CATEGORY_OPTIONS } from './mintChoices'

const cat = (id: string, name: string, group_name: string, is_visible = true): Category => ({ id, name, group_name, is_visible })
const categories = [
  cat('food', 'Food', 'Daily'), cat('fuel', 'Fuel', 'Transport'), cat('groc', 'Groceries', 'Daily'),
  cat('fun', 'Entertainment', 'Lifestyle'), cat('rent', 'Rent', 'Home'), cat('sal', 'Salary', 'Income'),
  cat('lent', 'Lent Money', 'Borrowing'), cat('adj', 'Balance Adjustment', 'Adjustment'),
  cat('old', 'Old Hobby', 'Lifestyle', false), cat('sec', 'Secret', 'Hidden'),
]
const groups: Group[] = [{ id: 'h', name: 'Hidden', is_visible: false }]
const tx = (description: string, category_id: string, transaction_type: 'expense' | 'income' = 'expense') =>
  ({ id: description + category_id, description, category_id, transaction_type }) as Transaction

describe('categoryOptions', () => {
  it('puts the category used last time for this description first', () => {
    const history = [tx('chai stall', 'fun'), tx('lunch', 'food'), tx('lunch', 'food')]
    expect(categoryOptions('chai stall', 'expense', categories, groups, history)[0].id).toBe('fun')
  })

  it('then name matches, then most used, and caps the list', () => {
    const history = [tx('a', 'rent'), tx('b', 'rent'), tx('c', 'groc')]
    const opts = categoryOptions('fuel top up', 'expense', categories, groups, history).map(c => c.id)
    expect(opts[0]).toBe('fuel')
    expect(opts.slice(1, 3)).toEqual(['rent', 'groc'])
    expect(opts).toHaveLength(MAX_CATEGORY_OPTIONS)
  })

  it('never offers income, loan, adjustment or hidden categories for an expense', () => {
    const ids = categoryOptions('zzz', 'expense', categories, groups, []).map(c => c.id)
    for (const bad of ['sal', 'lent', 'adj', 'old', 'sec']) expect(ids).not.toContain(bad)
  })

  it('offers only income categories for income', () => {
    expect(categoryOptions('bonus', 'income', categories, groups, []).map(c => c.id)).toEqual(['sal'])
  })
})

describe('personOptions', () => {
  const person = (name: string, updated_at: string, type: Master['type'] = 'person') =>
    ({ id: name, name, display_name: name, type, updated_at }) as Master
  const loan = (person_name: string) => ({ id: person_name, person_name }) as Borrowing

  it('lists people in Lent & Borrow first (newest loan first), then other tagged people', () => {
    const masters = [person('Anu', '2026-12-01'), person('Ravi', '2026-12-20'), person('Lulu Mart', '2026-12-22', 'merchant')]
    expect(personOptions(masters, [loan('Hani'), loan('Appu')])).toEqual(['Appu', 'Hani', 'Ravi', 'Anu'])
  })

  it('drops duplicates regardless of case and caps the list', () => {
    const masters = ['A', 'B', 'C', 'D', 'E', 'F'].map((n, i) => person(n, `2026-12-0${i + 1}`))
    expect(personOptions(masters, [loan('f')])).toEqual(['f', 'E', 'D', 'C', 'B'])
  })
})

describe('looksLikeName', () => {
  it('accepts names and rejects new entries', () => {
    expect(looksLikeName('Hani')).toBe(true)
    expect(looksLikeName('Ravi Kumar')).toBe(true)
    expect(looksLikeName('lunch 200')).toBe(false)
    expect(looksLikeName('')).toBe(false)
    expect(looksLikeName('can you tell me what my balance is today please')).toBe(false)
  })
})
