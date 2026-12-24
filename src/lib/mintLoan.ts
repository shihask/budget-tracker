import type { Account, Category } from '@/types'
import { BORROWING_GROUP } from '@/lib/constants'

/**
 * "lent 1000 to Hani from axis" in Mint chat. The AI expense parse reads it as
 * an expense under Lent Money, which is not tracked in Lent & Borrow, so the
 * money never shows as coming back. When an entry looks like a loan, Mint asks
 * whether to record an expense or a Lent & Borrow entry instead of picking one.
 * This module only notices the loan and finds the person; the chat asks the question.
 */
export type LoanHint = { direction: 'lent' | 'borrowed'; person: string | null }

const LENT_WORDS = /\b(lent|lend|lends|lending|loaned|loan(?:ed)? to|gave\b.{0,30}\bloan)\b/
const BORROWED_WORDS = /\b(borrowed|borrow|borrows|borrowing|loan from|took\b.{0,30}\bloan|got\b.{0,30}\bloan)\b/
// Words that end a person's name: "to Hani from axis", "from Ravi for rent".
const NAME_STOP = /\s+(?:from|to|via|using|through|by|on|for|with|in|at|as|and|today|yesterday|tomorrow)\b|\s+\d|[,.;!?]|$/

const LENT_MONEY = 'lent money'
const BORROWED_MONEY = 'borrowed money'

function titleCase(s: string): string {
  return s.replace(/\b\p{L}/gu, ch => ch.toUpperCase())
}

/** The name after `keyword` ("to hani" → "Hani"), unless it is one of the user's accounts. */
function nameAfter(text: string, keyword: 'to' | 'from', accounts: Account[]): string | null {
  const re = new RegExp(`\\b${keyword}\\s+`, 'gi')
  const accountWords = new Set(accounts.flatMap(a => a.name.toLowerCase().split(/\s+/)))
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const rest = text.slice(m.index + m[0].length)
    const end = NAME_STOP.exec(rest)
    const name = (end ? rest.slice(0, end.index) : rest).replace(/^(?:my|the|a)\s+/i, '').trim()
    if (!name || /\d/.test(name)) continue
    // "from axis" names the account, not the person.
    if (name.toLowerCase().split(/\s+/).every(w => accountWords.has(w))) continue
    return titleCase(name)
  }
  return null
}

export function detectLoan(
  text: string,
  parsedCategory: string | null,
  categories: Category[],
  accounts: Account[],
  merchant: string | null = null,
): LoanHint | null {
  const q = text.toLowerCase()
  const cat = parsedCategory
    ? categories.find(c => c.name.toLowerCase() === parsedCategory.toLowerCase() && c.group_name === BORROWING_GROUP)
    : undefined
  const catName = cat?.name.toLowerCase()

  const lentAt = q.search(LENT_WORDS)
  const borrowedAt = q.search(BORROWED_WORDS)
  // The word that comes first wins. Failing that, the category the AI chose.
  const direction: LoanHint['direction'] | null =
    lentAt >= 0 && (borrowedAt < 0 || lentAt < borrowedAt) ? 'lent'
    : borrowedAt >= 0 ? 'borrowed'
    : catName === LENT_MONEY ? 'lent'
    : catName === BORROWED_MONEY ? 'borrowed'
    : null
  if (!direction) return null

  const person = nameAfter(text, direction === 'lent' ? 'to' : 'from', accounts)
    ?? (merchant && !accounts.some(a => a.name.toLowerCase() === merchant.toLowerCase()) ? titleCase(merchant) : null)
  return { direction, person }
}
