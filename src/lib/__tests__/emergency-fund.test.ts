import { describe, it, expect } from 'vitest'
import { emergencyUseBlock, clampedUse, emergencyUseOf, adjustPreview, entryTitle, emergencyFundErrorText } from '@/lib/emergency-fund'

const bankExpense = { transaction_type: 'expense' as const, fee_for: null, credit_card_id: null, from_account_id: 'acc-1' }

describe('emergencyUseBlock — mirrors mp_emergency_fund_set_use', () => {
  it('a bank / cash / wallet expense can use the fund', () => {
    expect(emergencyUseBlock(bankExpense)).toBeNull()
  })
  it('income, a card purchase, a card-transfer fee and an account-less row cannot', () => {
    expect(emergencyUseBlock({ ...bankExpense, transaction_type: 'income' })).toMatch(/Only an expense/)
    expect(emergencyUseBlock({ ...bankExpense, credit_card_id: 'cc-1', from_account_id: null })).toMatch(/bank, cash or wallet/)
    expect(emergencyUseBlock({ ...bankExpense, fee_for: 'tx-9' })).toMatch(/fee/)
    expect(emergencyUseBlock({ ...bankExpense, from_account_id: null })).toMatch(/bank, cash or wallet/)
  })
})

describe('clampedUse — the server clamp', () => {
  it('takes the whole expense when the reserve covers it (₹3,000 of ₹4,131)', () => {
    expect(clampedUse(3000, 4131, 0)).toBe(3000)
  })
  it('stops at the reserve (₹6,000 against ₹4,131)', () => {
    expect(clampedUse(6000, 4131, 0)).toBe(4131)
  })
  it('counts what this expense already uses: editing 3,000 → 3,500 with 1,131 left', () => {
    expect(clampedUse(3500, 1131, 3000)).toBe(3500)
    expect(clampedUse(5000, 1131, 3000)).toBe(4131)
  })
  it('zero means give it all back', () => {
    expect(clampedUse(0, 1131, 3000)).toBe(0)
  })
  it('is exact in paise', () => {
    expect(clampedUse(0.3, 0.1, 0.2)).toBe(0.3)
  })
})

describe('emergencyUseOf', () => {
  it('nets takes and give-backs for one expense only', () => {
    const entries = [
      { transaction_id: 'e1', delta: -3000 },
      { transaction_id: 'e1', delta: 1000 },
      { transaction_id: 'e2', delta: -500 },
      { transaction_id: null, delta: 200 },
    ]
    expect(emergencyUseOf('e1', entries)).toBe(2000)
    expect(emergencyUseOf('e2', entries)).toBe(500)
    expect(emergencyUseOf('e3', entries)).toBe(0)
  })
})

describe('adjustPreview — Set exact amount', () => {
  it('shows current, new and the difference', () => {
    expect(adjustPreview(4131, 10000)).toEqual({ current: 4131, next: 10000, difference: 5869 })
    expect(adjustPreview(4131, 4000)).toEqual({ current: 4131, next: 4000, difference: -131 })
  })
})

describe('entryTitle', () => {
  it('a positive use reads as money coming back', () => {
    expect(entryTitle({ kind: 'use', delta: -3000 })).toBe('Paid from fund')
    expect(entryTitle({ kind: 'use', delta: 1000 })).toBe('Returned to fund')
    expect(entryTitle({ kind: 'opening', delta: 4131 })).toBe('Starting amount')
  })
})

describe('emergencyFundErrorText', () => {
  it('passes the server’s own PT4xx message through, explains PT409 and network failures', () => {
    expect(emergencyFundErrorText({ code: 'PT400', message: 'You can take out at most ₹4,131.00' })).toBe('You can take out at most ₹4,131.00')
    expect(emergencyFundErrorText({ code: 'PT409', message: 'x' })).toMatch(/already sent/)
    expect(emergencyFundErrorText(new TypeError('Failed to fetch'))).toMatch(/connection/)
  })
})
