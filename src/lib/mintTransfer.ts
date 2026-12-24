import type { Account, CreditCard } from '@/types'

/**
 * "transfer 100 from federal to axis" in Mint chat: read by code, never the AI.
 *
 * Mint used to send this through the expense parse, which can only produce an
 * expense or an income, so it recorded an expense and moved nothing into the
 * other account. This parser runs first and covers bank and cash accounts only,
 * the same scope as Quick Add's Transfer. Card moves are their own flows (Pay Bill,
 * Transfer to Bank with its fee rows), so a card on either side is referred there.
 *
 * It returns null, leaving the old path unchanged, unless a transfer verb, an
 * amount and a destination account are all present. That way "sent 2000 from
 * federal to amma" is still an expense paid to a person.
 */
export type TransferRequest =
  | { kind: 'card'; side: 'from' | 'to'; cardName: string }
  | { kind: 'draft'; draft: TransferDraft }

/** A transfer still being pinned down. A side is either known (`…Id`), narrowed to
 *  the accounts the text could mean (`…Candidates`), or open (both null: any account). */
export type TransferDraft = {
  amount: number
  fromId: string | null
  toId: string | null
  fromCandidates: string[] | null
  toCandidates: string[] | null
  /** The text named the same account on both sides, so the source is asked again. */
  sameAccount?: boolean
}

export type TransferStep =
  | { kind: 'save'; amount: number; from: Account; to: Account }
  | { kind: 'ask'; side: 'from' | 'to'; options: Account[]; reason: 'missing' | 'ambiguous' | 'same' }

/** What to do next: save, or ask for one side with these accounts as the buttons.
 *  Destination first. Each tap fills one side, then this runs again. */
export function nextTransferStep(draft: TransferDraft, accounts: Account[]): TransferStep {
  const active = accounts.filter(a => a.is_active)
  const byId = (id: string | null) => (id ? active.find(a => a.id === id) ?? null : null)
  const from = byId(draft.fromId)
  const to = byId(draft.toId)
  const options = (candidates: string[] | null, exclude: string | null) =>
    (candidates ? active.filter(a => candidates.includes(a.id)) : active).filter(a => a.id !== exclude)

  if (!to) return { kind: 'ask', side: 'to', options: options(draft.toCandidates, draft.fromId), reason: draft.toCandidates ? 'ambiguous' : 'missing' }
  if (!from) return {
    kind: 'ask', side: 'from', options: options(draft.fromCandidates, draft.toId),
    reason: draft.sameAccount ? 'same' : draft.fromCandidates ? 'ambiguous' : 'missing',
  }
  return { kind: 'save', amount: draft.amount, from, to }
}

const TRANSFER_VERB = /\b(transfer|transferred|transfering|transferring|move|moved|shift|shifted|send|sent)\b/
// Words that describe an account without naming it: "federal account", "axis bank".
const GENERIC_WORDS = new Set(['bank', 'account', 'acc', 'ac', 'a/c', 'acct', 'savings', 'saving', 'current', 'the', 'my'])
const STOP_AT_TO = /\b(?:to|into)\b/
const STOP_AT_FROM = /\bfrom\b/

type Named = { id: string; name: string }

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/[^\p{L}\p{N}/]+/gu, ' ').split(' ').filter(Boolean)
}

/** The words that identify an account; "Federal Bank" → ["federal"]. All-generic names keep every word. */
function nameTokens(name: string): string[] {
  const all = tokens(name)
  const specific = all.filter(t => !GENERIC_WORDS.has(t))
  return specific.length > 0 ? specific : all
}

/** At most one edit apart: "fedral" ↔ "federal". */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

function tokenMatches(word: string, nameToken: string): boolean {
  if (word === nameToken) return true
  // Typos only on words long enough for one slip not to make a different name.
  return word.length >= 5 && nameToken.length >= 5 && withinOneEdit(word, nameToken)
}

/** The accounts a phrase names: any specific word of the name ("sbi" names "SBI Joint"). Ties are settled in resolve. */
function matchesIn<T extends Named>(phrase: string, items: T[]): T[] {
  const words = tokens(phrase)
  return items.filter(item => nameTokens(item.name).some(n => words.some(w => tokenMatches(w, n))))
}

/** The phrase after a keyword, up to the other keyword or the end. */
function segmentAfter(q: string, keyword: RegExp, stop: RegExp): string | null {
  const m = keyword.exec(q)
  if (!m) return null
  const rest = q.slice(m.index + m[0].length)
  const end = stop.exec(rest)
  return end ? rest.slice(0, end.index) : rest
}

function parseAmount(q: string, accounts: Named[]): number | null {
  // Digits that belong to an account name ("SBI 4521") are not the amount.
  const nameDigits = new Set(accounts.flatMap(a => tokens(a.name)).filter(t => /^\d+$/.test(t)))
  const re = /(?:₹|rs\.?\s*)?(\d[\d,]*(?:\.\d+)?)/g
  for (let m = re.exec(q); m; m = re.exec(q)) {
    const raw = m[1].replace(/,/g, '')
    if (nameDigits.has(raw)) continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

type Side<T> = { kind: 'none' } | { kind: 'one'; item: T } | { kind: 'many'; items: T[] }

function resolve<T extends Named>(phrase: string | null, items: T[]): Side<T> {
  if (!phrase) return { kind: 'none' }
  const hits = matchesIn(phrase, items)
  if (hits.length === 0) return { kind: 'none' }
  if (hits.length === 1) return { kind: 'one', item: hits[0] }
  // "HDFC" vs "HDFC Salary": of the names written out in full, the longest wins
  // ("to hdfc salary" → HDFC Salary, "to hdfc" → HDFC). Otherwise ask.
  const words = tokens(phrase)
  const whole = hits.filter(h => nameTokens(h.name).every(t => words.some(w => tokenMatches(w, t))))
  const longest = Math.max(0, ...whole.map(h => nameTokens(h.name).length))
  const best = whole.filter(h => nameTokens(h.name).length === longest)
  if (best.length === 1) return { kind: 'one', item: best[0] }
  return { kind: 'many', items: hits }
}

export function parseTransferRequest(
  text: string,
  accounts: Account[],
  cards: CreditCard[],
): TransferRequest | null {
  const q = text.toLowerCase()
  if (!TRANSFER_VERB.test(q)) return null

  const active = accounts.filter(a => a.is_active)
  const activeCards = cards.filter(c => c.is_active)
  const amount = parseAmount(q, [...active, ...activeCards])
  if (amount == null) return null

  const fromPhrase = segmentAfter(q, STOP_AT_FROM, STOP_AT_TO)
  const toPhrase = segmentAfter(q, STOP_AT_TO, STOP_AT_FROM)

  const fromAcc = resolve(fromPhrase, active)
  const toAcc = resolve(toPhrase, active)
  const fromCard = fromAcc.kind === 'none' ? resolve(fromPhrase, activeCards) : { kind: 'none' as const }
  const toCard = toAcc.kind === 'none' ? resolve(toPhrase, activeCards) : { kind: 'none' as const }

  // With no account or card as the destination this is a payment ("sent 500 to amma"), not a transfer.
  if (toAcc.kind === 'none' && toCard.kind === 'none') return null

  // A card on either side is its own flow; which card doesn't change where to send the user.
  const cardNames = (s: Side<CreditCard>) => s.kind === 'one' ? s.item.name : s.kind === 'many' ? s.items.map(c => c.name).join(' or ') : null
  const fromCardName = cardNames(fromCard)
  if (fromCardName) return { kind: 'card', side: 'from', cardName: fromCardName }
  const toCardName = cardNames(toCard)
  if (toCardName) return { kind: 'card', side: 'to', cardName: toCardName }

  const draft: TransferDraft = {
    amount,
    fromId: fromAcc.kind === 'one' ? fromAcc.item.id : null,
    toId: toAcc.kind === 'one' ? toAcc.item.id : null,
    fromCandidates: fromAcc.kind === 'many' ? fromAcc.items.map(a => a.id) : null,
    toCandidates: toAcc.kind === 'many' ? toAcc.items.map(a => a.id) : null,
  }
  if (draft.fromId && draft.fromId === draft.toId) { draft.fromId = null; draft.sameAccount = true }
  return { kind: 'draft', draft }
}
