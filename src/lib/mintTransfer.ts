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
  | { kind: 'ok'; amount: number; from: Account; to: Account }
  | { kind: 'card'; side: 'from' | 'to'; card: CreditCard }
  | { kind: 'same'; account: Account }
  | { kind: 'needFrom'; amount: number; to: Account }
  | { kind: 'ambiguous'; side: 'from' | 'to'; options: string[] }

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

type Side<T> = { kind: 'none' } | { kind: 'one'; item: T } | { kind: 'many'; names: string[] }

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
  return { kind: 'many', names: hits.map(h => h.name) }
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

  if (fromCard.kind === 'one') return { kind: 'card', side: 'from', card: fromCard.item }
  if (toCard.kind === 'one') return { kind: 'card', side: 'to', card: toCard.item }
  const toMany = toAcc.kind === 'many' ? toAcc.names : toCard.kind === 'many' ? toCard.names : null
  if (toMany) return { kind: 'ambiguous', side: 'to', options: toMany }
  const fromMany = fromAcc.kind === 'many' ? fromAcc.names : fromCard.kind === 'many' ? fromCard.names : null
  if (fromMany) return { kind: 'ambiguous', side: 'from', options: fromMany }
  if (toAcc.kind !== 'one') return null  // unreachable: no card matched, so an account did
  if (fromAcc.kind !== 'one') return { kind: 'needFrom', amount, to: toAcc.item }
  if (fromAcc.item.id === toAcc.item.id) return { kind: 'same', account: toAcc.item }
  return { kind: 'ok', amount, from: fromAcc.item, to: toAcc.item }
}
