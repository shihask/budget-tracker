import { describe, it, expect } from 'vitest'
import type { Account, CreditCard } from '@/types'
import { parseTransferRequest, nextTransferStep, type TransferDraft } from './mintTransfer'

const acc = (id: string, name: string, is_active = true): Account =>
  ({ id, name, type: 'bank', current_balance: 0, is_active } as Account)
const card = (id: string, name: string): CreditCard =>
  ({ id, name, last_four: null, credit_limit: 0, current_balance: 0, is_active: true } as CreditCard)

const accounts = [acc('fed', 'Federal Bank'), acc('axis', 'Axis'), acc('cash', 'Cash'), acc('old', 'Canara', false)]
const cards = [card('icici', 'ICICI Amazon Pay')]
const parse = (t: string, a = accounts, c = cards) => parseTransferRequest(t, a, c)
const draftOf = (t: string, a = accounts) => {
  const r = parse(t, a)
  if (r?.kind !== 'draft') throw new Error(`expected a draft, got ${JSON.stringify(r)}`)
  return r.draft
}
const step = (t: string, a = accounts) => nextTransferStep(draftOf(t, a), a)
const ids = (s: ReturnType<typeof step>) => (s.kind === 'ask' ? s.options.map(o => o.id) : [])

describe('parseTransferRequest + nextTransferStep', () => {
  it('reads the reported message as Federal → Axis, ready to save', () => {
    expect(step('can you transfer 100 from federal account to axis')).toMatchObject({
      kind: 'save', amount: 100, from: { id: 'fed' }, to: { id: 'axis' },
    })
  })

  it('handles to-before-from order, ₹, commas and a typo', () => {
    expect(step('move ₹1,500 to axis from fedral')).toMatchObject({ kind: 'save', amount: 1500, from: { id: 'fed' }, to: { id: 'axis' } })
    expect(step('transfer 200 from cash into axis bank')).toMatchObject({ kind: 'save', from: { id: 'cash' }, to: { id: 'axis' } })
  })

  it('asks for the source when only the destination is named, offering every other active account', () => {
    const s = step('transfer 100 to axis')
    expect(s).toMatchObject({ kind: 'ask', side: 'from', reason: 'missing' })
    expect(ids(s)).toEqual(['fed', 'cash'])
  })

  it('a tapped account fills the side, then it saves', () => {
    const d: TransferDraft = { ...draftOf('transfer 100 to axis'), fromId: 'cash' }
    expect(nextTransferStep(d, accounts)).toMatchObject({ kind: 'save', from: { id: 'cash' }, to: { id: 'axis' } })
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
    expect(parse('transfer 5000 from icici amazon pay to federal')).toEqual({ kind: 'card', side: 'from', cardName: 'ICICI Amazon Pay' })
    expect(parse('transfer 5000 from federal to icici amazon pay')).toMatchObject({ kind: 'card', side: 'to' })
  })

  it('asks again for the source when both sides are the same account', () => {
    const s = step('transfer 100 from axis to axis')
    expect(s).toMatchObject({ kind: 'ask', side: 'from', reason: 'same' })
    expect(ids(s)).not.toContain('axis')
  })

  it('ignores inactive accounts', () => {
    expect(parse('transfer 100 from federal to canara')).toBeNull()
  })

  it('offers only the matching accounts when a name is ambiguous, unless one is named in full', () => {
    const two = [acc('h1', 'HDFC'), acc('h2', 'HDFC Salary'), acc('axis', 'Axis')]
    expect(step('transfer 100 from axis to hdfc salary', two)).toMatchObject({ kind: 'save', to: { id: 'h2' } })
    expect(step('transfer 100 from axis to hdfc', two)).toMatchObject({ kind: 'save', to: { id: 'h1' } })
    const twins = [acc('s1', 'SBI Joint'), acc('s2', 'SBI Personal'), acc('axis', 'Axis')]
    const s = step('transfer 100 from axis to sbi', twins)
    expect(s).toMatchObject({ kind: 'ask', side: 'to', reason: 'ambiguous' })
    expect(ids(s)).toEqual(['s1', 's2'])
    expect(step('transfer 100 from axis to sbi joint', twins)).toMatchObject({ kind: 'save', to: { id: 's1' } })
  })

  it('does not take digits in an account name as the amount', () => {
    const numbered = [acc('sbi', 'SBI 4521'), acc('axis', 'Axis')]
    expect(step('transfer from sbi 4521 to axis 300', numbered)).toMatchObject({ kind: 'save', amount: 300, from: { id: 'sbi' } })
  })
})
