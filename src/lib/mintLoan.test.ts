import { describe, it, expect } from 'vitest'
import type { Account, Category } from '@/types'
import { detectLoan } from './mintLoan'

const acc = (id: string, name: string): Account => ({ id, name, type: 'bank', current_balance: 0, is_active: true } as Account)
const cat = (name: string, group_name: string): Category => ({ id: name, name, group_name } as Category)

const accounts = [acc('axis', 'Axis Bank'), acc('fed', 'Federal Bank')]
const categories = [cat('Lent Money', 'Borrowing'), cat('Borrowed Money', 'Borrowing'), cat('Food', 'Daily')]
const detect = (t: string, category: string | null = null, merchant: string | null = null) =>
  detectLoan(t, category, categories, accounts, merchant)

describe('detectLoan', () => {
  it('reads the reported message as lent to Hani', () => {
    expect(detect('i lent 1000 to Hani from axis', 'Lent Money')).toEqual({ direction: 'lent', person: 'Hani' })
  })

  it('finds the person after "from" for borrowed money, skipping the account', () => {
    expect(detect('borrowed 500 from ravi kumar to axis')).toEqual({ direction: 'borrowed', person: 'Ravi Kumar' })
    expect(detect('borrowed 500 from axis bank from ravi')).toEqual({ direction: 'borrowed', person: 'Ravi' })
  })

  it('handles other phrasings', () => {
    expect(detect('lend 2000 to my brother')).toEqual({ direction: 'lent', person: 'Brother' })
    expect(detect('gave 300 as loan to anu')).toEqual({ direction: 'lent', person: 'Anu' })
    expect(detect('took a loan of 5000 from appu')).toEqual({ direction: 'borrowed', person: 'Appu' })
  })

  it('uses the category the AI picked when no loan word is present', () => {
    expect(detect('1000 hani', 'Lent Money', 'Hani')).toEqual({ direction: 'lent', person: 'Hani' })
  })

  it('leaves the person empty when none is named', () => {
    expect(detect('lent 1000 from axis')).toEqual({ direction: 'lent', person: null })
  })

  it('is not a loan otherwise', () => {
    expect(detect('lunch 200 from axis', 'Food')).toBeNull()
    expect(detect('paid 1000 to hani for tuition', 'Food')).toBeNull()
  })
})
