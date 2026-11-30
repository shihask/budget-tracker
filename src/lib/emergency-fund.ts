import type { EmergencyFundEntry, EmergencyFundEntryKind, Transaction } from '@/types'

// Emergency Fund — the client half of the ledger in
// supabase/migrations/20261130000001_emergency_fund_ledger.sql.
//
// settings.emergency_fund stays the ONE reserve value every reader uses. It
// changes only through two RPCs (wrapped in useSupabaseData) and two triggers on
// transactions; each writes a ledger row in the same database transaction. This
// file holds what the UI needs to describe and pre-check those calls. The server
// re-checks everything.

const toPaise = (v: number) => Math.round(v * 100)
const fromPaise = (p: number) => p / 100

/** Why an expense can't be marked "paid from emergency fund", or null when it can.
 *  Mirrors mp_emergency_fund_set_use's checks, so the toggle can explain itself
 *  instead of failing on Save. */
export function emergencyUseBlock(
  t: Pick<Transaction, 'transaction_type' | 'fee_for' | 'credit_card_id' | 'from_account_id'> & { split_group_id?: string | null },
): string | null {
  if (t.transaction_type !== 'expense') return 'Only an expense can be paid from the emergency fund.'
  if (t.fee_for) return 'A card transfer fee can’t be paid from the emergency fund.'
  // The reserve is carved from account balances; a card purchase doesn't touch
  // them until the bill is paid, so taking reserve for it would RAISE free money.
  if (t.credit_card_id || !t.from_account_id) return 'Only an expense paid from a bank, cash or wallet account can use the emergency fund.'
  return null
}

/** How much a set_use call would actually take — the server's clamp:
 *  wanted = min(requested, reserve + what this expense already uses). */
export function clampedUse(requested: number, reserve: number, currentUse: number): number {
  return fromPaise(Math.max(0, Math.min(toPaise(requested), toPaise(reserve) + toPaise(currentUse))))
}

/** Net reserve one expense currently uses (I3's left-hand side), from loaded entries. */
export function emergencyUseOf(transactionId: string, entries: Pick<EmergencyFundEntry, 'transaction_id' | 'delta'>[]): number {
  let paise = 0
  for (const e of entries) if (e.transaction_id === transactionId) paise -= toPaise(e.delta)
  return fromPaise(Math.max(0, paise))
}

/** Set exact amount: the line the sheet shows before Save. */
export function adjustPreview(current: number, next: number): { current: number; next: number; difference: number } {
  return { current, next, difference: fromPaise(toPaise(next) - toPaise(current)) }
}

export const ENTRY_LABELS: Record<EmergencyFundEntryKind, string> = {
  opening: 'Starting amount',
  set_aside: 'Set aside',
  take_out: 'Taken out',
  use: 'Paid from fund',
  adjust: 'Set exact amount',
}

/** The history row's title. A positive 'use' is money coming back (untoggled,
 *  edited down, deleted). */
export function entryTitle(e: Pick<EmergencyFundEntry, 'kind' | 'delta'>): string {
  if (e.kind === 'use' && e.delta > 0) return 'Returned to fund'
  return ENTRY_LABELS[e.kind]
}

/** What the RPC wrappers resolve to. */
export interface EmergencyFundResult {
  reserve: number
  changed: boolean
  replayed: boolean
  entry: EmergencyFundEntry | null
  /** set_use only. */
  applied_use?: number
  requested_use?: number
}

/** A user-facing sentence for a failed emergency-fund call. The RPCs raise
 *  PT4xx with messages written for the user. */
export function emergencyFundErrorText(err: unknown): string {
  const e = err as { code?: string; message?: string } | null
  if (e?.code === 'PT409') return 'This change was already sent with different details. Close and try again.'
  if (e?.code?.startsWith('PT') && e.message) return e.message
  return 'Couldn’t reach the server. Check your connection and try again.'
}
