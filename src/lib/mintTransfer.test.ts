import { describe, it, expect } from 'vitest'
import type { Account, CreditCard } from '@/types'
import { parseTransferRequest } from './mintTransfer'

const acc = (id: string, name: string, is_active = true): Account =>
  ({ id, name, type: 'bank', current_balance: 0, is_active } as Account)
const card = (id: string, name: string): CreditCard =>
  ({ id, name, last_four: null, credit_limit: 0, current_balance: 0, is_active: true } as CreditCard)

const accounts = [acc('fed', 'Federal Bank'), acc('axis', 'Axis'), acc('cash', 'Cash'), acc('old', 'Canara', false)]
const cards = [card('icici', 'ICICI Amazon Pay')]
const parse = (t: string, a = accounts, c = cards) => parseTransferRequest(t, a, c)

describe('parseTransferRequest', () => {
  it('reads the reported message as Federal → Axis', () => {
    expect(parse('can you transfer 100 from federal account to axis')).toMatchObject({
      kind: 'ok', amount: 100, from: { id: 'fed' }, to: { id: 'axis' },
    })
  })

  it('handles to-before-from order, ₹, commas and a typo', () => {
    expect(parse('move ₹1,500 to axis from fedral')).toMatchObject({ kind: 'ok', amount: 1500, from: { id: 'fed' }, to: { id: 'axis' } })
    expect(parse('transfer 200 from cash into axis bank')).toMatchObject({ kind: 'ok', from: { id: 'cash' }, to: { id: 'axis' } })
  })

  it('asks for the source when only the destination is named', () => {
    expect(parse('transfer 100 to axis')).toMatchObject({ kind: 'needFrom', amount: 100, to: { id: 'axis' } })
  })

  it('leaves payments to people on the old expense path', () => {
    expect(parse('sent 2000 from federal to amma')).toBeNull()
    expect(parse('send 500 to mom')).toBeNull()
  })

  it('needs a transfer verb and an amount', () => {
    expect(parse('100 from federal to axis')).toBeNull()
    expect(parse('transfer money from federal to axis')).toBeNull()
  })

  it('refers card moves to their own flows', () => {
    expect(parse('transfer 5000 from icici amazon pay to federal')).toMatchObject({ kind: 'card', side: 'from', card: { id: 'icici' } })
    expect(parse('transfer 5000 from federal to icici amazon pay')).toMatchObject({ kind: 'card', side: 'to' })
  })

  it('rejects the same account on both sides', () => {
    expect(parse('transfer 100 from axis to axis')).toMatchObject({ kind: 'same', account: { id: 'axis' } })
  })

  it('ignores inactive accounts', () => {
    expect(parse('transfer 100 from federal to canara')).toBeNull()
  })

  it('asks which one when two accounts match, unless one is named in full', () => {
    const two = [acc('h1', 'HDFC'), acc('h2', 'HDFC Salary'), acc('axis', 'Axis')]
    expect(parse('transfer 100 from axis to hdfc salary', two)).toMatchObject({ kind: 'ok', to: { id: 'h2' } })
    const twins = [acc('s1', 'SBI Joint'), acc('s2', 'SBI Personal'), acc('axis', 'Axis')]
    expect(parse('transfer 100 from axis to hdfc', two)).toMatchObject({ kind: 'ok', to: { id: 'h1' } })
    expect(parse('transfer 100 from axis to sbi', twins)).toMatchObject({ kind: 'ambiguous', side: 'to', options: ['SBI Joint', 'SBI Personal'] })
    expect(parse('transfer 100 from axis to sbi joint', twins)).toMatchObject({ kind: 'ok', to: { id: 's1' } })
  })

  it('does not take digits in an account name as the amount', () => {
    const numbered = [acc('sbi', 'SBI 4521'), acc('axis', 'Axis')]
    expect(parse('transfer from sbi 4521 to axis 300', numbered)).toMatchObject({ kind: 'ok', amount: 300, from: { id: 'sbi' } })
  })
})
