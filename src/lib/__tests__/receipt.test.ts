import { describe, expect, it } from 'vitest'
import { receiptDescription, receiptDescriptionKeepingShop, tidyReceiptItem, RECEIPT_DESCRIPTION_MAX_CHARS } from '../receipt'

describe('receiptDescription', () => {
  it('names the items bought', () => {
    expect(receiptDescription(['Tea', 'Idly', 'Egg puffs'], 'UL Cyber Park Food Court')).toBe('Tea, Idly, Egg puffs')
  })

  it('falls back to the merchant with no readable items', () => {
    expect(receiptDescription([], 'DMart')).toBe('DMart')
    expect(receiptDescription(null, 'DMart')).toBe('DMart')
    expect(receiptDescription(['  ', '123', '₹40.00'], 'DMart')).toBe('DMart')
    expect(receiptDescription([], null)).toBeNull()
  })

  it('collapses a long list into "+N more"', () => {
    expect(receiptDescription(['Rice', 'Milk', 'Sugar', 'Tea powder', 'Soap'], 'DMart')).toBe('Rice, Milk, Sugar +2 more')
  })

  it('drops repeats, ignoring case', () => {
    expect(receiptDescription(['Tea', 'TEA', 'tea', 'Vada'], null)).toBe('Tea, Vada')
  })

  it('names fewer items rather than exceed the length cap', () => {
    const long = ['Chicken biryani family pack', 'Paneer butter masala', 'Garlic naan basket']
    const d = receiptDescription(long, null)!
    expect(d.length).toBeLessThanOrEqual(RECEIPT_DESCRIPTION_MAX_CHARS)
    expect(d).toBe('Chicken biryani family pack, Paneer butter masala +1 more')
  })

  it('keeps one item even when it alone is long', () => {
    const one = 'A'.repeat(80) + 'b'
    expect(receiptDescription([one, 'Tea'], null)).toBe(`${one} +1 more`)
  })
})

describe('receiptDescriptionKeepingShop', () => {
  const items = ['Tea', 'Idly', 'Egg puffs']
  it('names only the items when the shop is a saved merchant (it gets tagged)', () => {
    expect(receiptDescriptionKeepingShop(items, 'UL Cyber Park Food Court', true)).toBe('Tea, Idly, Egg puffs')
  })
  it('keeps an unsaved shop in the text', () => {
    expect(receiptDescriptionKeepingShop(items, 'UL Cyber Park Food Court', false)).toBe('Tea, Idly, Egg puffs at UL Cyber Park Food Court')
  })
  it('falls back to the shop with no items, and to the items with no shop', () => {
    expect(receiptDescriptionKeepingShop([], 'DMart', false)).toBe('DMart')
    expect(receiptDescriptionKeepingShop(items, null, false)).toBe('Tea, Idly, Egg puffs')
    expect(receiptDescriptionKeepingShop([], '  ', false)).toBeNull()
  })
})

describe('tidyReceiptItem', () => {
  it('sentence-cases an all-caps item and keeps mixed case', () => {
    expect(tidyReceiptItem('PARLE G  BISCUIT')).toBe('Parle g biscuit')
    expect(tidyReceiptItem('Egg puffs')).toBe('Egg puffs')
    expect(tidyReceiptItem('iPhone case')).toBe('iPhone case')
  })
})
