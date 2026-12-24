import { useRef, useState, useEffect } from 'react'
import type { ReactNode } from 'react'
import { useTheme } from '@/lib/theme-context'
import { supabase } from '@/lib/supabase'
import type { ColorTokens } from '@/lib/tokens'
import { parseExpenseWithAI, extractReceiptWithAI, aiUsagePatch, type AIReceiptExtraction } from '@/lib/gemini'
import { compressImage, type PickedReceipt } from '@/lib/imageCompress'
import { localIso, round2 } from '@/lib/utils'
import { matchMasterByName, masterById, normalizeMasterName } from '@/lib/masters'
import { receiptDescriptionKeepingShop } from '@/lib/receipt'
import { forSpendAnalytics, spendAmount, isReimbursement } from '@/lib/reimbursements'
import { ringFencedEventIds, countsTowardBudget, eventSpent } from '@/lib/events'
import { MintAnimation } from './MintAnimation'
import { CategorySelect } from './CategorySelect'
import {
  Camera, Sparkles,
  CheckCircle, AlertCircle, XCircle,
  Info, ChevronDown, ChevronUp,
  Lightbulb, AlertTriangle, TrendingUp,
  Wallet, Calendar, BarChart2, Target, ShoppingBag, Banknote, Building2, TrendingDown,
  FileDown,
} from 'lucide-react'
import { detectMintAction } from '@/lib/mintActions'
import type { MintAction } from '@/lib/mintActions'
import { exportTransactionsCsv } from '@/lib/exportTransactionsCsv'
import { ActionCard } from '@/components/mint-actions/ActionCard'
import { parseBankSms } from '@/lib/bankSms'
import type { AppState, DerivedMetrics, Transaction, Category, Settings, NewTransactionInput } from '@/types'
import { parseTransferRequest, nextTransferStep, type TransferDraft } from '@/lib/mintTransfer'
import { detectLoan, type LoanHint } from '@/lib/mintLoan'
import { categoryOptions, personOptions, looksLikeName } from '@/lib/mintChoices'
import { useAnalyticsLedger } from '@/hooks/useAnalyticsLedger'
import { computeSpendPace, spendPaceFacts, type SpendPace } from '@/lib/spend-pace'
import { INCOME_GROUP, ADJUSTMENT_GROUP } from '@/lib/constants'
import { getIncomePattern } from '@/lib/income-pattern'
import { getCurrentFinancialCycle } from '@/lib/financial-cycle'
import { computeChallenge } from '@/lib/challenge'
import { mentionsSavingsChallenge, challengeMintFacts } from '@/features/savings-challenge/lib/mint-context'
import { getStrategyPcts, getCategoryBucket } from './BudgetStrategyCard'
import { getCreditCardBilling } from '@/lib/credit-card'
import { getMovementClass, type MovementClass } from '@/lib/money-movement'
import { classifyCfoIntent, parseBareForecastDate, LOCAL_ONLY_INTENTS, type CfoIntent, type CfoIntentKind } from '@/lib/cfo-intent'
import { buildDisplayedForecast, balanceAtEndOf, forecastHorizonEnd, forecastOnDate } from '@/features/forecast/lib/forecastOnDate'
import { buildCfoSnapshot, pickDecision, buildMonthStory, affordVerdict, snapshotFacts, equationFacts, inr, type CfoSnapshot } from '@/lib/cfo-snapshot'
import { loadChecks, saveCheck, pickBaseline, computeDeltas } from '@/lib/cfo-history'
import { CfoCard } from './mint/CfoCard'
import { cfoHeadline, type CfoCardData } from './mint/cfoCardText'
import { FindResultCard, type FindResultData } from './mint/FindResultCard'
import { isCardToBankTransfer, isCardTransferLeg, cardTransferParts, CARD_TRANSFER_LOCKED_MESSAGE } from '@/lib/card-transfer'
import {
  classifyFindIntent, parseFindQuery, rowQuery, findIn, executeFind, findSummary, editCandidates, pickOutcome,
} from '@/lib/mint-find'
import type { TransactionFilterState } from '@/lib/transactionFilters'
import type { SearchTransactionsFn } from '@/hooks/useTransactionSearch'

const EDGE_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/ai-categorize`

const CHART_COLORS = ['#16C98A', '#F97316', '#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B']

const REVEAL_TICK_MS = 60
const REVEAL_WORDS_CALM = 1
const REVEAL_WORDS_CATCHUP = 2
const REVEAL_WORDS_FAST = 4
const BACKLOG_CATCHUP_CHARS = 150
const BACKLOG_FAST_CHARS = 400
const SENTENCE_LOOKAHEAD_CHARS = 24
const NEAR_BOTTOM_PX = 120

type SavedExpense = { description: string; amount: number; account: string; category: string; date: string; transaction: Transaction }
/** A complete expense/income, ready for onSave. */
type PendingEntry = { description: string; amount: number; txType: 'income' | 'expense'; categoryId: string | null; categoryName: string; accountId: string; accountName: string }
/** A parsed entry still being pinned down, carried through each question so a tap
 *  carries on from where it stopped and nothing has to be retyped. Order: account → loan? → category → save. */
type EntryDraft = {
  description: string; amount: number; txType: 'income' | 'expense'
  categoryId: string | null; categoryName: string | null
  /** The category is settled, possibly as Uncategorized by the user's own tap. */
  categoryDecided: boolean
  accountId: string | null; accountName: string | null
  loan: LoanHint | null
}
/** "lent 1000 to Hani": record an expense, or a Lent & Borrow entry? Asked, never guessed. */
type LoanChoice = { draft: EntryDraft; direction: 'lent' | 'borrowed'; person: string | null; busy?: boolean }
/** "Which account / category / person?" as buttons. Nothing is saved until one is tapped. */
type PickTask =
  | { kind: 'entryAccount'; draft: EntryDraft }
  | { kind: 'entryCategory'; draft: EntryDraft }
  | { kind: 'transfer'; side: 'from' | 'to'; draft: TransferDraft }
  | { kind: 'loanPerson'; choice: LoanChoice }
  | { kind: 'loanAccount'; choice: LoanChoice }
type OptionPrompt = { task: PickTask; options: { label: string; value: string }[]; busy?: boolean }
const PICK_NONE = '__none__'    // "Uncategorized"
const PICK_OTHER = '__other__'  // "Someone else": the next message is the name
type AddBorrowingFn = (
  form: { person_name: string; total_amount: number; paid_amount: number; notes: string | null; direction: 'lent' | 'borrowed'; transaction_date?: string; repayment_date?: string | null },
  addTransaction: boolean,
  accountId: string | null,
) => Promise<void>
type EditPrompt = {
  transaction: Transaction
  field: 'amount' | 'description' | 'category'
  newAmount?: number
  newDescription?: string
  newCategoryId?: string
  newCategoryName?: string
}
type DeletePrompt = { transaction: Transaction }
type ChartItem = { name: string; amount: number; pct: number; color: string }
type ChartData =
  | { type: 'categories'; items: ChartItem[]; total: number }
  | { type: 'budget'; spent: number; budget: number }
  | { type: 'monthly'; thisMonth: number; lastMonth: number; income: number }
type SummaryCard = { icon: ReactNode; label: string; value: string; sub?: string; tone?: 'good' | 'warn' | 'bad' | 'neutral' }
type ReceiptPrompt = {
  receipt?: PickedReceipt  // absent when parsed from bank SMS
  description: string
  amount: number
  transactionDate: string
  categoryId: string | null
  categorySuggestion: { name: string; group: string } | null
  accountId: string
  // Matched against the directory from the extracted merchant name. Match-only:
  // the chat card offers no "create master" action, so an unrecognised merchant
  // simply stays untagged rather than inventing a directory entry from a screen
  // the user is only glancing at.
  masterId: string | null
  confidence: 'high' | 'low'
}
// An edit/delete that matched several rows equally well, waiting for the user to
// pick one. `edit` is everything the edit prompt needs except the row.
type FindPick = { kind: 'edit'; edit: Omit<EditPrompt, 'transaction'> } | { kind: 'delete' }
type Message = { role: 'user' | 'ai'; text: string; savedExpense?: SavedExpense; loanChoice?: LoanChoice; optionPrompt?: OptionPrompt; warning?: boolean; editPrompt?: EditPrompt; deletePrompt?: DeletePrompt; chartData?: ChartData; summaryCards?: SummaryCard[]; actionChips?: FollowUpChip[]; receiptPrompt?: ReceiptPrompt; imagePreviewUrl?: string; actionCard?: MintAction; cfoCard?: CfoCardData; cfoInsight?: boolean; findResult?: FindResultData; findId?: number; findPick?: FindPick }
// prefill: the chip needs more from the user (an amount), so it fills the input instead of sending.
type FollowUpChip = { label: string; q: string; prefill?: boolean }

function shouldShowChart(question: string): 'categories' | 'budget' | 'monthly' | null {
  const q = question.toLowerCase()
  if (/\b(last month|compare|this month vs)\b/.test(q)) return 'monthly'
  if (/\b(budget|weekly budget|overspend|recovery|on track)\b/.test(q)) return 'budget'
  if (/\b(categor|breakdown|story|summary|where did|spending|happened|balance low|where.?my|what drove)\b/.test(q)) return 'categories'
  return null
}

function buildCategoryChart(state: AppState): ChartData {
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const catTotals: Record<string, number> = {}
  forSpendAnalytics(state.transactions)
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'expense')
    .forEach(t => {
      const name = state.categories.find(c => c.id === t.category_id)?.name ?? 'Uncategorized'
      catTotals[name] = (catTotals[name] ?? 0) + spendAmount(t)
    })
  const sorted = Object.entries(catTotals).sort((a, b) => b[1] - a[1]).slice(0, 6)
  // The header says "Spending this month", so it is every category, not just the 6 listed.
  // Whole rupees: netted amounts can carry paisa ("₹26,504.5").
  const total = Math.round(Object.values(catTotals).reduce((s, v) => s + v, 0))
  return {
    type: 'categories',
    total,
    items: sorted.map(([name, raw], i) => ({
      name, amount: Math.round(raw),
      pct: total > 0 ? Math.round((raw / total) * 100) : 0,
      color: CHART_COLORS[i % CHART_COLORS.length],
    })),
  }
}

function buildBudgetChart(d: DerivedMetrics): ChartData {
  return { type: 'budget', spent: d.weeklySpent, budget: d.weeklyBudget }
}

function buildMonthlyChart(state: AppState): ChartData {
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0)
  const spendTxns = forSpendAnalytics(state.transactions)
  const thisMonth = spendTxns
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'expense')
    .reduce((s, t) => s + spendAmount(t), 0)
  const lastMonth = spendTxns
    .filter(t => { const dt = new Date(t.transaction_date); return dt >= lastMonthStart && dt <= lastMonthEnd && t.transaction_type === 'expense' })
    .reduce((s, t) => s + spendAmount(t), 0)
  const income = spendTxns
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'income')
    .reduce((s, t) => s + t.amount, 0)
  return { type: 'monthly', thisMonth, lastMonth, income }
}

// Mint's equation, never d.realFreeMoney's bare low point — shown as "Short by"
// when there's a gap, so no tile ever reads "₹-109,123".
function freeMoneyCard(state: AppState, d: DerivedMetrics): SummaryCard {
  const s = buildCfoSnapshot(state, d)
  return s.fundingGap > 0
    ? { icon: <Wallet size={11} />, label: 'Short by', value: inr(s.fundingGap), sub: 'before income', tone: 'bad' }
    : { icon: <Wallet size={11} />, label: 'Free Money', value: inr(s.freeMoney), tone: s.freeMoney < 2000 ? 'warn' : 'good' }
}

function buildSummaryCards(state: AppState, d: DerivedMetrics, question: string): SummaryCard[] | null {
  const q = question.toLowerCase()

  if (/chart|story|this week|what happened|financial story/i.test(q)) {
    const daysLeft  = d.cycleDaysLeft ?? 0
    const nowD = new Date()
    const mStart = new Date(nowD.getFullYear(), nowD.getMonth(), 1)
    const monthSpend = forSpendAnalytics(state.transactions)
      .filter(t => new Date(t.transaction_date) >= mStart && t.transaction_type === 'expense')
      .reduce((s, t) => s + spendAmount(t), 0)
    return [
      { icon: <TrendingDown size={11} />, label: 'Month Spend', value: `₹${monthSpend.toLocaleString()}`, tone: 'neutral' },
      freeMoneyCard(state, d),
      { icon: <Calendar size={11} />,     label: 'Days Left',   value: `${daysLeft}`,                     tone: daysLeft <= 3 ? 'warn' : 'neutral' },
    ]
  }

  if (/survive|afford|enough|make it|tight|last until/i.test(q)) {
    const daysLeft = d.cycleDaysLeft ?? 0
    const dailySafe = Math.max(0, Math.round(d.safeDailySpend ?? 0))
    return [
      freeMoneyCard(state, d),
      {
        icon: <Calendar size={11} />, label: 'Days Left',
        value: `${daysLeft}`,
        sub: 'until salary',
        tone: daysLeft <= 3 ? 'warn' : 'neutral',
      },
      {
        icon: <BarChart2 size={11} />, label: 'Daily Safe Spend',
        value: `₹${dailySafe.toLocaleString()}/day`,
        tone: dailySafe < 500 ? 'warn' : 'good',
      },
    ]
  }

  if (/budget|overspend|weekly spend/i.test(q)) {
    const pct = d.weeklyBudget > 0 ? Math.round((d.weeklySpent / d.weeklyBudget) * 100) : 0
    const remaining = d.weeklyBudget - d.weeklySpent
    const over = d.weeklySpent - d.weeklyBudget
    return [
      {
        icon: <Target size={11} />, label: 'Weekly Budget',
        value: `₹${d.weeklyBudget.toLocaleString()}`,
        tone: 'neutral',
      },
      {
        icon: <ShoppingBag size={11} />, label: 'Spent',
        value: `₹${d.weeklySpent.toLocaleString()}`,
        sub: over > 0 ? `${inr(over)} over` : `${pct}% used`,
        tone: pct > 100 ? 'bad' : pct > 80 ? 'warn' : 'good',
      },
      {
        icon: <Banknote size={11} />, label: 'Remaining',
        value: `₹${Math.max(0, remaining).toLocaleString()}`,
        tone: remaining < 0 ? 'bad' : 'good',
      },
    ]
  }

  if (/financial health|how am i doing|overall/i.test(q)) {
    const activeAccs = state.accounts.filter(a => a.is_active)
    const totalBalance = activeAccs.reduce((s, a) => s + a.current_balance, 0)
    const now = new Date()
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
    const monthlySpend = forSpendAnalytics(state.transactions)
      .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'expense')
      .reduce((s, t) => s + spendAmount(t), 0)
    return [
      { icon: <Building2 size={11} />, label: 'Balance', value: `₹${totalBalance.toLocaleString()}`, tone: 'neutral' },
      { icon: <TrendingDown size={11} />, label: 'Month Spend', value: `₹${monthlySpend.toLocaleString()}`, tone: 'neutral' },
      freeMoneyCard(state, d),
    ]
  }

  return null
}

// The questions behind the follow-up chips — each one routes to a CFO card.
const CFO_QUESTIONS = {
  gap: "What's my funding gap?",
  free: "What's my real free money?",
  upcoming: 'What payments are coming before my next salary?',
  weekly: 'How much have I spent this week?',
  afford: 'Can I afford ₹',
} as const

// Shown after every AI / CFO answer so the conversation keeps moving without
// retyping. The chip for the question just answered is dropped.
function followUpChips(answered: CfoIntentKind | null, snap: CfoSnapshot): FollowUpChip[] {
  const chips: (FollowUpChip & { kind: CfoIntentKind })[] = [
    snap.fundingGap > 0
      ? { kind: 'gap', label: 'Funding gap', q: CFO_QUESTIONS.gap }
      : { kind: 'free', label: 'Free money', q: CFO_QUESTIONS.free },
    { kind: 'upcoming', label: 'Upcoming bills', q: CFO_QUESTIONS.upcoming },
    { kind: 'weekly', label: 'Weekly budget', q: CFO_QUESTIONS.weekly },
    { kind: 'afford', label: 'Affordability', q: CFO_QUESTIONS.afford, prefill: true },
  ]
  return chips.filter(ch => ch.kind !== answered).map(({ label, q, prefill }) => ({ label, q, prefill }))
}

// Builds the deterministic card for a CFO question. Code owns every number and
// the decision; the AI (when used) only adds a short insight underneath.
/** Average daily spend + monthly need over the full history, not the 200-row window.
 *  The one call both the pace card and the chat context make, so they can't disagree. */
function paceFor(state: AppState, d: DerivedMetrics, rows: Transaction[]): SpendPace {
  return computeSpendPace({
    transactions: rows,
    events: state.events,
    commitments: state.commitments,
    savings: state.savings,
    cycleStart: (d.financialCycle ?? getCurrentFinancialCycle(state)).cycleStart,
  })
}

function buildCfoAnswer(
  intent: CfoIntent, state: AppState, d: DerivedMetrics, userId: string,
  history: ContextHistory = { rows: state.transactions, complete: true },
): {
  card: CfoCardData; snap: CfoSnapshot; localOnly: boolean; context: string
} {
  const snap = buildCfoSnapshot(state, d)
  const decision = pickDecision(snap)
  const deltasNow = () => {
    const base = pickBaseline(loadChecks(userId))
    return base ? computeDeltas(base, snap, state) : null
  }

  let card: CfoCardData
  let extra = ''
  switch (intent.kind) {
    case 'status':
      card = { kind: 'status', snap, decision, story: buildMonthStory(state, d, decision), deltas: deltasNow() }
      break
    case 'gap':
      card = { kind: 'gap', snap, decision }
      break
    case 'changed':
      card = { kind: 'changed', snap, deltas: deltasNow() }
      break
    case 'afford': {
      const verdict = intent.amount != null ? affordVerdict(snap, intent.amount) : null
      card = { kind: 'afford', snap, amount: intent.amount, verdict }
      if (verdict && intent.amount != null) {
        extra = `\nPurchase: ${inr(intent.amount)} → verdict ${verdict.verdict}, free money after ${inr(verdict.after)}, safety cushion ${inr(verdict.buffer)}` +
          (verdict.pausesSavings ? ', only works by skipping flexible savings' : '')
      }
      break
    }
    case 'balanceOn':
      card = { kind: 'balanceOn', snap, result: forecastOnDate(state, d, intent.date) }
      break
    case 'pace': {
      const pace = paceFor(state, d, history.rows)
      card = { kind: 'pace', snap, pace, focus: intent.focus, complete: history.complete }
      extra = `\n${spendPaceFacts(pace)}`
      break
    }
    default:
      card = { kind: intent.kind, snap }
  }

  // Deltas are read BEFORE saving, so a check is never compared with itself.
  if (intent.kind === 'status' || intent.kind === 'gap' || intent.kind === 'free' || intent.kind === 'changed') {
    saveCheck(userId, snap)
  }

  return {
    card, snap,
    localOnly: LOCAL_ONLY_INTENTS.has(intent.kind) || (intent.kind === 'afford' && intent.amount == null),
    context: `[CFO-INSIGHT:${intent.kind}]\n${snapshotFacts(snap, decision)}${extra}`,
  }
}

function guessTransactionType(text: string): 'income' | 'expense' {
  const lower = text.toLowerCase()
  return /\b(received|receive|salary|income|earned|earn|credited|got paid|deposited|deposit)\b/.test(lower)
    ? 'income'
    : 'expense'
}

const FINANCE_QUERY_WORDS = [
  'expense', 'expenses', 'spend', 'spent', 'spending',
  'budget', 'balance', 'category', 'categories',
  'transaction', 'transactions', 'summary', 'report',
  'analytics', 'compare', 'remaining', 'total', 'monthly', 'weekly',
  'saving', 'savings', 'investment', 'investments', 'invest',
  'sip', 'mutual fund', 'fd', 'fixed deposit', 'rd', 'recurring deposit',
  'gold', 'ppf', 'nps', 'chit', 'kuri', 'portfolio', 'contribution',
  'maturity', 'prized', 'corpus',
]

function classifyIntent(text: string): 'question' | 'edit' | 'delete' | 'transaction' {
  const q = text.toLowerCase().trim()

  // Stage 1: question keywords or finance query words → never try to parse as transaction
  if (/\b(what|how|why|show|compare|give|list|tell|which|when|am i|did i|can i)\b/.test(q)) return 'question'
  if (FINANCE_QUERY_WORDS.some(w => q.includes(w))) return 'question'

  // Stage 2a: delete intent
  if (/\b(delete|remove)\b/.test(q)) return 'delete'

  // Stage 2b: edit intent
  if (/\b(change|edit|update|fix|wrong|replace|correct|rename|recategorize|categorize)\b/.test(q)) return 'edit'

  // Stage 3: contains a number → likely a transaction entry
  if (/\d/.test(q)) return 'transaction'

  return 'question'
}

// Intent selects which context modules get sent to the AI.
// Hard caps on list lengths keep token cost fixed regardless of transaction history size.
type ContextIntent = 'spending' | 'budget' | 'financial_health' | 'networth' | 'goals' | 'borrowings' | 'investments' | 'general'

// Module token budgets — these caps are what keep context size stable as data grows.
const CTX_LIMITS = {
  categories: 5,   // top N spending categories
  recurring: 3,    // top N recurring patterns
  recent: 4,       // most recent transactions
  goals: 3,        // active goals shown
  events: 5,       // life events shown (active first)
  eventCats: 3,    // top N categories per life event
  borrowers: 5,    // people in lent/owed lists (each side)
  forecastEvents: 25, // named forecast events (lifestyle days are summed, never listed)
}

function classifyContextIntent(text: string): ContextIntent {
  const q = text.toLowerCase()
  // Before the budget rule: there, a bare "challenge" means the daily spending challenge.
  if (mentionsSavingsChallenge(q)) return 'goals'
  if (/\b(invest|sip|mutual fund|portfolio|gold|chit|kuri|ppf|nps|rd|fd|fixed deposit|recurring deposit)\b/.test(q)) return 'investments'
  if (/\b(goal|target|save for|saving up|wedding|trip|house|plan for)\b/.test(q)) return 'goals'
  if (/\b(who owes|owe me|lent to|borrowed from|cc bill|outstanding dues?)\b/.test(q)) return 'borrowings'
  if (/\b(net worth|total wealth|how much do i have)\b/.test(q)) return 'networth'
  // financial_health: situational questions that need the full picture but not category drill-down
  if (/\b(how am i doing|am i doing (ok|well|good)|good position|afford|can i buy|current situation|financial health|overall|real situation|position right now|safe to|is it ok to)\b/.test(q)) return 'financial_health'
  if (/\b(budget|weekly|overspend|daily limit|challenge|on track|recovery|free money|free cash|strategy|needs|wants|50.30|60.20|allocation)\b/.test(q)) return 'budget'
  if (/\b(spend|spent|spending|categor|summary|where did|breakdown|expense|this month|last month|compare|story|happened|balance low)\b/.test(q)) return 'spending'
  return 'general'
}

// "spent ₹21,296 of ₹1,100 weekly budget (₹20,196 over)" — never a % above 100,
// which is correct but reads as nonsense ("1936% used").
function budgetStatus(d: DerivedMetrics): string {
  const spent = Math.round(d.weeklySpent)
  const budget = Math.round(d.weeklyBudget)
  if (budget <= 0) return `spent ${inr(spent)} (no budget set)`
  return spent > budget
    ? `spent ${inr(spent)} of ${inr(budget)} budget (${inr(spent - budget)} over)`
    : `spent ${inr(spent)} of ${inr(budget)} budget (${inr(budget - spent)} left, ${Math.round(spent / budget * 100)}% used)`
}

/** The rows Mint's period totals read. `state.transactions` is only the latest 200,
 *  so a heavy user's last month, 90-day patterns and cycle story were undercounted.
 *  `rows` = loaded window + every row since `contextHistoryFrom` (useAnalyticsLedger);
 *  `complete` is false while that fetch runs or after it failed. */
type ContextHistory = { rows: Transaction[]; complete: boolean }

/** How long a question waits for that fetch before going out with what is loaded. */
const HISTORY_WAIT_MS = 3000

/** The oldest date any period in buildContext reaches: Recurring(90d) and the
 *  current financial cycle (MoneyMovement, BudgetStrategy). Last month is inside 90 days. */
function contextHistoryFrom(state: AppState, d: DerivedMetrics, now: Date = new Date()): string {
  const ninety = localIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 90))
  const cycle = localIso((d.financialCycle ?? getCurrentFinancialCycle(state)).cycleStart)
  return cycle < ninety ? cycle : ninety
}

function buildContext(
  state: AppState, d: DerivedMetrics, intent: ContextIntent = 'general',
  eventLedger: Transaction[] = state.transactions,
  history: ContextHistory = { rows: state.transactions, complete: true },
): string {
  const ledger = history.rows
  const activeAccs = state.accounts.filter(a => a.is_active)
  const totalBalance = activeAccs.reduce((s, a) => s + a.current_balance, 0)

  const now = new Date()
  const localDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0)

  const isBorrowingTx = (t: Transaction) =>
    t.transaction_type === 'borrowing' || t.transaction_type === 'borrowing_repayment'

  const isSystemTx = (t: Transaction) =>
    t.transaction_type === 'opening_balance' ||
    t.transaction_type === 'balance_adjustment' ||
    t.transaction_type === 'cc_opening_balance' ||
    t.transaction_type === 'cc_balance_adjustment'

  // ── Pre-compute aggregates used across multiple modules ──
  // Mint must never tell the user they earned money they were only paid back.
  const spendTxns = forSpendAnalytics(ledger)
  const thisMonthTxns = spendTxns.filter(t =>
    new Date(t.transaction_date) >= monthStart && t.transaction_type === 'expense' && !isSystemTx(t)
  )
  const lastMonthTxns = spendTxns.filter(t => {
    const dt = new Date(t.transaction_date)
    return dt >= lastMonthStart && dt <= lastMonthEnd && t.transaction_type === 'expense' && !isSystemTx(t)
  })
  const thisMonthIncome = spendTxns
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'income' && !isSystemTx(t))
    .reduce((s, t) => s + t.amount, 0)
  // Internal moves only — a transfer out of a credit card is borrowed money and
  // gets its own line below, so Mint never reads it as a shuffle between accounts.
  const thisMonthTransfers = ledger
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'transfer' && !isCardToBankTransfer(t))
    .reduce((s, t) => s + t.amount, 0)
  const cardAdvanceLines = ledger
    .filter(t => new Date(t.transaction_date) >= monthStart && isCardToBankTransfer(t))
    .map(t => {
      const parts = cardTransferParts(t, ledger)
      const card = state.credit_cards.find(c => c.id === t.credit_card_id)?.name ?? 'credit card'
      const to = state.accounts.find(a => a.id === t.to_account_id)?.name ?? 'bank'
      const fee = parts?.fee?.amount ?? 0
      return `${t.transaction_date} ₹${t.amount.toLocaleString()} ${card} → ${to}` +
        (fee > 0 ? ` + processing fee ₹${fee.toLocaleString()} (an expense) = card charge ₹${(parts?.total ?? t.amount).toLocaleString()}` : '')
    })
  const savingsContrib = ledger
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'savings_contribution')
    .reduce((s, t) => s + t.amount, 0)
  const savingsWithdraw = ledger
    .filter(t => new Date(t.transaction_date) >= monthStart && t.transaction_type === 'savings_withdrawal')
    .reduce((s, t) => s + t.amount, 0)

  const monthlySpend = thisMonthTxns.reduce((s, t) => s + spendAmount(t), 0)
  // Life-event spend is inside monthlySpend (the money really left) but is ring-fenced
  // from budget pacing — say so, or Mint reads a trip as lifestyle drift.
  const ringFenced = ringFencedEventIds(state.events)
  const eventTag = (t: Transaction) => {
    const name = t.event_id ? state.events.find(e => e.id === t.event_id)?.name : undefined
    return name ? ` {life-event:${name}}` : ''
  }
  const monthlyEventSpend = thisMonthTxns
    .filter(t => !countsTowardBudget(t, ringFenced))
    .reduce((s, t) => s + spendAmount(t), 0)
  const eventSpendNote = monthlyEventSpend > 0
    ? ` (incl. ₹${monthlyEventSpend.toLocaleString()} life-event spend kept outside the budget; lifestyle ₹${(monthlySpend - monthlyEventSpend).toLocaleString()})`
    : ''
  const lastMonthSpend = lastMonthTxns.reduce((s, t) => s + spendAmount(t), 0)
  const monthStartBalance = Math.round(totalBalance + monthlySpend - thisMonthIncome)
  const trackingDays = new Set(thisMonthTxns.map(t => t.transaction_date)).size
  const trackingCount = thisMonthTxns.length

  const transferNote = (thisMonthTransfers > 0 ? ` | transfers:₹${thisMonthTransfers.toLocaleString()} (internal)` : '') +
    (cardAdvanceLines.length > 0 ? ` | card-to-bank (borrowed from the card, NOT income, NOT spending): ${cardAdvanceLines.join('; ')}` : '')
  const savingsNote = (savingsContrib > 0 || savingsWithdraw > 0)
    ? ` | savings-contrib:₹${savingsContrib.toLocaleString()} savings-withdraw:₹${savingsWithdraw.toLocaleString()}`
    : ''

  // ── MODULE: Core (always sent) ──
  // Free money is sent as its equation, never as a bare number: a lone
  // "FreeMoney:₹-109123" was read by the model as "spending ₹1,09,123 a week".
  const cfo = buildCfoSnapshot(state, d)
  const safeDailyStr = d.safeDailySpend > 0 ? `₹${Math.round(d.safeDailySpend).toLocaleString()}` : 'none (funding gap)'
  const safeWeeklyStr = d.safeWeeklySpend > 0 ? `₹${Math.round(d.safeWeeklySpend).toLocaleString()}` : 'none (funding gap)'
  const parts: string[] = []
  parts.push(
    `Date:${localDateStr} Balance:₹${totalBalance.toLocaleString()} MonthStartBalance(approx):₹${monthStartBalance.toLocaleString()} Emergency:₹${d.emergencyFund.toLocaleString()}` +
    `\n${equationFacts(cfo)}` +
    `\nAccounts: ${activeAccs.map(a => `${a.name}:₹${a.current_balance.toLocaleString()}`).join(' | ')}` +
    `\nSpend: this-month ₹${monthlySpend.toLocaleString()}${eventSpendNote} | income ₹${thisMonthIncome.toLocaleString()} | last-month ₹${lastMonthSpend.toLocaleString()}${transferNote}${savingsNote}` +
    `\nTracking: ${trackingCount} transactions across ${trackingDays} days this month` +
    `\n${spendPaceFacts(paceFor(state, d, ledger))}` +
    (history.complete ? '' : `\nHistory: older transactions are still loading or failed to load — only the latest ${ledger.length} are counted, so last-month, 90-day and cycle totals may be too low. Say so if your answer relies on them.`) +
    (d.isWaitingForIncome
      ? `\nFinancial-Cycle: WAITING for income (expected ${d.expectedIncomeDate ? new Date(d.expectedIncomeDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'unknown'}). Current cycle started ${d.financialCycle?.startLabel ?? 'unknown'}. Salary/income has NOT been received yet. Safe daily spend: ₹0 until income is recorded.`
      : d.financialCycle
      ? `\nFinancial-Cycle: active since ${d.financialCycle.startLabel}, ${d.cycleDaysLeft}d left, safe-daily:${safeDailyStr} safe-weekly:${safeWeeklyStr}`
      : '')
  )

  // ── MODULE: Life events (sent whenever any exist — a few short lines) ──
  // A trip or wedding is a tag on real expenses, so without this Mint sees only
  // "Shopping ₹2,188" and can't tell it apart from everyday spend.
  {
    const live = (state.events ?? [])
      .filter(e => e.status !== 'archived')
      .sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
        || (b.start_date ?? b.created_at ?? '').localeCompare(a.start_date ?? a.created_at ?? ''))
      .slice(0, CTX_LIMITS.events)
    if (live.length > 0) {
      // Tagged rows older than the 200-row window still belong to the event.
      const eventSpendTxns = forSpendAnalytics(eventLedger)
      const lines = live.map(e => {
        const txns = eventSpendTxns
          .filter(t => t.event_id === e.id && t.transaction_type === 'expense')
          .sort((a, b) => b.transaction_date.localeCompare(a.transaction_date))
        const spent = eventSpent(eventLedger, e.id)
        const byCat: Record<string, number> = {}
        for (const t of txns) {
          const name = state.categories.find(c => c.id === t.category_id)?.name ?? 'Uncategorized'
          byCat[name] = (byCat[name] ?? 0) + spendAmount(t)
        }
        const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, CTX_LIMITS.eventCats)
          .map(([n, v]) => `${n} ₹${v.toLocaleString()}`).join(', ')
        const target = e.target_amount
          ? ` of target ₹${e.target_amount.toLocaleString()} (${Math.round(spent / e.target_amount * 100)}%)`
          : ' (no target)'
        const dates = e.start_date || e.end_date ? ` dates:${e.start_date ?? '?'}→${e.end_date ?? 'open'}` : ''
        const latest = txns[0]
        return `- ${e.name} [${e.status}, ${e.excluded_from_budget ? 'outside-budget' : 'counts-in-budget'}] spent ₹${spent.toLocaleString()}${target}${dates}` +
          ` | ${txns.length} expenses` +
          (cats ? ` | by-category: ${cats}` : '') +
          (latest ? ` | latest: ${latest.transaction_date} ${latest.description} ₹${spendAmount(latest).toLocaleString()}` : '')
      })
      parts.push(
        'LifeEvents (one-off events tagged on real expenses — balances and cash flow include them; ' +
        'outside-budget ones are excluded from weekly budget, pacing and strategy, so never call them overspending):\n' +
        lines.join('\n')
      )
    }
  }

  // ── MODULE: Cash flow forecast (always sent — answers "enough before salary?" / affordability) ──
  // The Cash Flow Forecast page's own forecast (same options, same mode), every
  // named event in its horizon and end-of-week balances. It used to be the
  // default forecast cut to 8 events, so a date past the 8th was guessed — and
  // the model invented reasons when the page disagreed.
  {
    const { mode, forecast: fc } = buildDisplayedForecast(state, d)
    const horizonEnd = forecastHorizonEnd(state, localDateStr)
    const named = fc.projections.filter(p => p.event.source !== 'lifestyle')
    const upcoming = named.slice(0, CTX_LIMITS.forecastEvents)
      .map(p => `${p.event.date} ${p.event.type === 'income' ? '+' : '-'}₹${p.event.amount.toLocaleString()} ${p.event.title}(${p.event.source})→₹${p.balanceAfter.toLocaleString()}`)
      .join(' | ')
    const moreNamed = named.length - CTX_LIMITS.forecastEvents
    const lifestyle = fc.projections.filter(p => p.event.source === 'lifestyle')
    const lifestyleTotal = lifestyle.reduce((s, p) => s + p.event.amount, 0)
    const checkpoints: string[] = []
    for (let i = 7; ; i += 7) {
      const iso = localIso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + i))
      const at = iso < horizonEnd ? iso : horizonEnd
      checkpoints.push(`${at} ₹${balanceAtEndOf(fc, at).toLocaleString()}`)
      if (at === horizonEnd) break
    }
    parts.push(
      `Cash-flow forecast — the SAME numbers as the user's Cash Flow Forecast page (${mode} mode, ${localDateStr} to ${horizonEnd}; ` +
      `available-today ₹${fc.currentBalance.toLocaleString()} = balance − emergency fund):` +
      (mode === 'lifestyle'
        ? `\nIncludes estimated daily spending every day (${lifestyle.length} days, ₹${Math.round(lifestyleTotal).toLocaleString()} total) — the → balances below already subtract it.`
        : '\nPlanned mode: scheduled items only — day-to-day spending (groceries, fuel) is NOT subtracted.') +
      `\nLowest projected ₹${fc.lowestBalance.toLocaleString()}${fc.lowestBalanceDate ? ` on ${fc.lowestBalanceDate}` : ''}` +
      `${fc.nextSalaryDate
        ? ` | ${getIncomePattern(state.settings) === 'monthly' ? 'next salary' : 'next income'} ${fc.nextSalaryDate}`
        : getIncomePattern(state.settings) === 'monthly'
        ? ' | next salary: unknown'
        : getIncomePattern(state.settings) === 'weekly'
        ? ' | next income: unknown'
        : ' | no projected income available yet'}` +
      `${upcoming ? `\nUpcoming (date ±amount title(source)→balance after): ${upcoming}${moreNamed > 0 ? ` | +${moreNamed} more` : ''}` : ''}` +
      `\nBalance at end of day: ${checkpoints.join(' | ')}` +
      `\nFORECAST RULES: a balance on a date = the → balance of the last item on or before that date${mode === 'lifestyle' ? ' minus the daily spending since' : ''}. ` +
      `After ${horizonEnd} there is no forecast — say so, never extrapolate. ` +
      `Never invent an event or a reason two numbers differ; if the user sees another figure, say you are reading the Cash Flow Forecast (${mode} mode) and quote the items above.`
    )
  }

  // ── MODULE: Spending breakdown ──
  // spending: full detail (categories, recurring, recent) capped at CTX_LIMITS
  // general: same but also shown as a broad fallback
  // financial_health / budget: NOT included — those don't need category drill-down
  if (['spending', 'general'].includes(intent)) {
    const todayTxns = forSpendAnalytics(ledger).filter(t =>
      t.transaction_date === localDateStr && t.transaction_type === 'expense'
    )
    const todaySpend = todayTxns.reduce((s, t) => s + spendAmount(t), 0)
    const todayStr = todayTxns.length > 0
      ? todayTxns.map(t => `${t.description} ₹${spendAmount(t).toLocaleString()} (${state.categories.find(c => c.id === t.category_id)?.name ?? 'Uncategorized'})${eventTag(t)}`).join(' | ')
      : 'none'

    const catTotals: Record<string, number> = {}
    thisMonthTxns.forEach(t => {
      const name = state.categories.find(c => c.id === t.category_id)?.name ?? 'Uncategorized'
      // Net of reimbursements, like the this-month total above it and the Analytics page.
      catTotals[name] = (catTotals[name] ?? 0) + spendAmount(t)
    })
    const topCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]).slice(0, CTX_LIMITS.categories)
      .map(([n, v]) => `${n}: ₹${v.toLocaleString()}`).join(', ')

    const ninetyDaysAgo = new Date(now); ninetyDaysAgo.setDate(now.getDate() - 90)
    const descCount: Record<string, { count: number; total: number }> = {}
    forSpendAnalytics(ledger)
      .filter(t => new Date(t.transaction_date) >= ninetyDaysAgo && t.transaction_type === 'expense')
      .forEach(t => {
        const key = t.description.toLowerCase().trim()
        if (!descCount[key]) descCount[key] = { count: 0, total: 0 }
        descCount[key].count++; descCount[key].total += spendAmount(t)
      })
    const recurring = Object.entries(descCount).filter(([, v]) => v.count >= 3)
      .sort((a, b) => b[1].total - a[1].total).slice(0, CTX_LIMITS.recurring)
      .map(([name, v]) => `${name} (${v.count}x, avg ₹${Math.round(v.total / v.count).toLocaleString()})`).join(', ')

    const recent = state.transactions.slice(0, CTX_LIMITS.recent).map(t => {
      const catName = state.categories.find(c => c.id === t.category_id)?.name ?? ''
      return `${t.transaction_date} ${t.description} ₹${t.amount} ${catName} [${isBorrowingTx(t) ? 'balance-sheet' : t.transaction_type}]${eventTag(t)}`
    }).join('\n')

    parts.push(
      `Today(${localDateStr}): ₹${todaySpend.toLocaleString()} | ${todayStr}` +
      `\nCategories(month): ${topCats || 'no data'}` +
      `\nRecurring(90d): ${recurring || 'none'}` +
      `\nRecent:\n${recent}`
    )
  }

  // ── MODULE: MoneyMovement — complete cash-flow picture for financial story telling ──
  // Answers: where did money come from? where did it go? what is the net effect? what's the pressure?
  if (['spending', 'general'].includes(intent)) {
    // Period: current financial cycle (most meaningful window); fall back to calendar month
    const periodStart = d.financialCycle?.cycleStart ?? monthStart
    const periodLabel = d.financialCycle
      ? `Salary Cycle (${d.financialCycle.startLabel} → ${localDateStr})`
      : `This Month`
    const periodTxns = ledger.filter(t =>
      new Date(t.transaction_date) >= periodStart && !isSystemTx(t)
    )

    // Classify each transaction into a movement role
    const byClass: Partial<Record<MovementClass, { total: number; items: Transaction[] }>> = {}
    for (const t of periodTxns) {
      const cls = getMovementClass(t)
      if (!byClass[cls]) byClass[cls] = { total: 0, items: [] }
      byClass[cls]!.total += t.amount
      byClass[cls]!.items.push(t)
    }
    const clsTotal = (c: MovementClass) => byClass[c]?.total ?? 0
    const clsItems = (c: MovementClass) => byClass[c]?.items ?? []

    // Cash IN buckets
    const recurringIn   = clsTotal('recurring-income')
    const temporaryCash = clsTotal('temporary-cash')       // borrowed money received — LIABILITY
    const oneTimeIn     = clsTotal('one-time-source')      // savings withdrawn, gifts, refunds
    const recoverableIn = clsTotal('recoverable-realized') // repaid back to you
    const totalCashIn   = recurringIn + temporaryCash + oneTimeIn + recoverableIn

    // Cash OUT buckets (non-expense flows)
    const expenseOut  = clsTotal('expense')
    const lentOut     = clsTotal('lent-out')               // money lent — recoverable asset
    const debtPayment = clsTotal('debt-payment')
    const savingsOut  = clsTotal('savings-contributed')
    const totalCashOut = expenseOut + lentOut + debtPayment + savingsOut

    const netChange = totalCashIn - totalCashOut
    const tempPct   = totalCashIn > 0 && temporaryCash > 0 ? Math.round(temporaryCash / totalCashIn * 100) : 0

    // Starting balance approximation: current balance + period expenses - period income
    const periodIncomeTotal = recurringIn
    const periodExpenseTotal = expenseOut
    const startingBalance = Math.round(totalBalance + periodExpenseTotal - periodIncomeTotal)

    // Timeline — newest first, max 12 non-expense events
    const timelineTxns = periodTxns
      .filter(t => getMovementClass(t) !== 'expense')
      .sort((a, b) => b.transaction_date.localeCompare(a.transaction_date))
      .slice(0, 12)
    const timeline = timelineTxns.map(t => {
      const cls = getMovementClass(t)
      const sign = ['recurring-income', 'temporary-cash', 'one-time-source', 'recoverable-realized'].includes(cls) ? '+' : '-'
      return `${t.transaction_date} ${sign}₹${t.amount.toLocaleString()} [${cls}] ${t.description}`
    }).join('\n')

    // Largest events (pre-computed so AI doesn't have to search)
    const biggestExpense = clsItems('expense').sort((a, b) => b.amount - a.amount)[0]
    const biggestCashIn  = [...clsItems('recurring-income'), ...clsItems('temporary-cash'), ...clsItems('one-time-source')].sort((a, b) => b.amount - a.amount)[0]
    const largestIn  = biggestCashIn  ? `${biggestCashIn.transaction_date} +₹${biggestCashIn.amount.toLocaleString()} [${getMovementClass(biggestCashIn)}] ${biggestCashIn.description}` : ''
    const largestOut = biggestExpense ? `${biggestExpense.transaction_date} -₹${biggestExpense.amount.toLocaleString()} [expense] ${biggestExpense.description}` : ''

    // Derived: Financial Pressure — from Mint's equation (cfo), the same free
    // money the user sees on every CFO card.
    const freeMoney   = cfo.freeMoney
    const daysLeft    = d.cycleDaysLeft ?? 99
    const budgetPct   = d.weeklyBudget > 0 ? Math.round(d.weeklySpent / d.weeklyBudget * 100) : 0

    const outstandingOwed = state.borrowings.filter(b => b.direction === 'borrowed' && b.remaining_amount > 0)
    const outstandingLent = state.borrowings.filter(b => b.direction === 'lent'     && b.remaining_amount > 0)
    const hasOverdue = outstandingOwed.some(b => b.repayment_date && new Date(b.repayment_date) < now)

    const pressureLevel =
      freeMoney < 0 || hasOverdue || (daysLeft <= 3 && freeMoney < 1000)      ? 'high'
      : freeMoney < 2000 || (daysLeft <= 7 && freeMoney < 3000) || budgetPct > 90 ? 'medium'
      : 'low'
    const pressureReason =
      freeMoney < 0             ? `Short by ${inr(cfo.fundingGap)} before next income`
      : hasOverdue              ? 'Overdue repayment obligation'
      : daysLeft <= 3 && freeMoney < 1000 ? `Only ${inr(freeMoney)} with ${daysLeft} days left`
      : budgetPct > 90          ? budgetStatus(d)
      : freeMoney < 2000        ? 'Low free money buffer'
      : 'Sufficient buffer for remaining cycle'

    // Story confidence
    const storyConfidence =
      !d.financialCycle                                        ? 'low — no salary cycle configured'
      : d.isWaitingForIncome                                   ? 'medium — salary not yet received this cycle'
      : periodIncomeTotal === 0 && periodTxns.length < 5       ? 'medium — limited data'
      : 'high — complete cycle data available'

    // Next important event
    const nextDue = outstandingOwed.filter(b => b.repayment_date).sort((a, b) => (a.repayment_date!).localeCompare(b.repayment_date!))[0]
    const nextEventStr = nextDue
      ? `you-owe-repayment: YOU must pay ₹${nextDue.remaining_amount.toLocaleString()} to ${nextDue.person_name} (a liability, not incoming money) due:${nextDue.repayment_date}`
      : 'none'

    // Outstanding liabilities / assets
    const liabLines  = outstandingOwed.slice(0, 3).map(b => `${b.person_name} ₹${b.remaining_amount.toLocaleString()}${b.repayment_date ? ` due:${b.repayment_date}` : ''}`).join(', ')
    const assetLines = outstandingLent.slice(0, 3).map(b => `${b.person_name} ₹${b.remaining_amount.toLocaleString()}`).join(', ')

    parts.push(
      `MoneyMovement(period:${periodLabel}):` +
      // ── Facts ──
      `\n[Facts]` +
      `\nStartingBalance: ₹${startingBalance.toLocaleString()}` +
      `\nCashIn(total:₹${totalCashIn.toLocaleString()}): recurring-income:₹${recurringIn.toLocaleString()}` +
        (temporaryCash > 0 ? ` | temporary-cash(LIABILITY-${tempPct}%-of-cash-in):₹${temporaryCash.toLocaleString()}` : '') +
        (oneTimeIn     > 0 ? ` | one-time-source:₹${oneTimeIn.toLocaleString()}` : '') +
        (recoverableIn > 0 ? ` | recoverable-realized:₹${recoverableIn.toLocaleString()}` : '') +
      `\nCashOut(total:₹${totalCashOut.toLocaleString()}): expenses:₹${expenseOut.toLocaleString()}` +
        (lentOut     > 0 ? ` | lent-out(recoverable-asset):₹${lentOut.toLocaleString()}` : '') +
        (debtPayment > 0 ? ` | debt-payment:₹${debtPayment.toLocaleString()}` : '') +
        (savingsOut  > 0 ? ` | savings-contributed:₹${savingsOut.toLocaleString()}` : '') +
      `\nEndingBalance: ₹${totalBalance.toLocaleString()}` +
      (largestIn  ? `\nLargestCashIn:  ${largestIn}` : '') +
      (largestOut ? `\nLargestExpense: ${largestOut}` : '') +
      (timeline   ? `\nTimeline(newest-first):\n${timeline}` : '') +
      // ── Derived insights ──
      `\n[DerivedInsights]` +
      `\nNetCashChange: ${netChange >= 0 ? '+' : ''}₹${netChange.toLocaleString()}` +
      `\nFinancialPressure: ${pressureLevel} — ${pressureReason}` +
      `\nNextImportantEvent: ${nextEventStr}` +
      (liabLines  ? `\nLiabilities(you-owe): ${liabLines}` : '') +
      (assetLines ? `\nRecoverableAssets(owed-to-you): ${assetLines}` : '') +
      // ── Current position ──
      `\n[CurrentPosition]` +
      `\n${cfo.fundingGap > 0 ? `FundingGap: ${inr(cfo.fundingGap)} (see CashFlow)` : `FreeMoney: ${inr(freeMoney)} (see CashFlow)`}` +
      `\nBudget: ${budgetStatus(d)}` +
      (d.cycleDaysLeft  != null ? `\nDaysLeftInCycle: ${d.cycleDaysLeft}` : '') +
      `\nSafeDailySpend: ${safeDailyStr}` +
      `\nStoryConfidence: ${storyConfidence}`
    )
  }

  // ── MODULE: Budget & challenge ──
  // spending gets just the budget line (no challenge detail — not relevant to category analysis)
  // budget / financial_health / general get the full challenge block
  if (['budget', 'spending', 'financial_health', 'general'].includes(intent)) {
    parts.push(`Budget: ${budgetStatus(d)}`)

    if (state.settings.challenge_enabled && intent !== 'spending') {
      const diff = state.settings.challenge_difficulty ?? 'medium'
      const ch = computeChallenge(state, diff, d.realFreeMoney, d.financialCycle)
      const streak = state.settings.challenge_streak ?? 0
      const totalDays = state.settings.challenge_total_days ?? 0
      const successDays = state.settings.challenge_success_days ?? 0
      const successRate = totalDays >= 3 ? `${Math.round((successDays / totalDays) * 100)}% (${successDays}/${totalDays})` : 'starting'
      parts.push(`DailyChallenge: difficulty:${diff} target:₹${Math.round(ch.adjustedTarget).toLocaleString()} spent-today:₹${Math.round(ch.spentToday).toLocaleString()} remaining:₹${Math.round(ch.remaining).toLocaleString()} status:${ch.status} streak:${streak}-days success-rate:${successRate} plant:${ch.plantGrowth.milestoneLabel} salary-pace:${ch.survivalStatus} safe-daily:₹${Math.round(ch.safeDailyLimit).toLocaleString()}`)
    }
  }

  // ── MODULE: Credit cards ──
  // NOT sent for spending or budget (they don't need CC details)
  if (['borrowings', 'networth', 'financial_health', 'general'].includes(intent)) {
    const activeCCs = (state.credit_cards ?? []).filter(cc => cc.is_active)
    if (activeCCs.length > 0) {
      parts.push(`CreditCards: ${activeCCs.map(cc => {
        const last = cc.last_four ? ` •${cc.last_four}` : ''
        const billing = getCreditCardBilling(cc, state.transactions)
        return `${cc.name}${last} total ₹${Math.round(cc.current_balance).toLocaleString('en-IN')} (billed ₹${Math.round(billing.billedAmount).toLocaleString('en-IN')} + unbilled ₹${Math.round(billing.unbilledAmount).toLocaleString('en-IN')}) / limit ₹${Math.round(cc.credit_limit).toLocaleString('en-IN')}`
      }).join(' | ')}`)
    }
  }

  // ── MODULE: Borrowings ──
  // borrowings / networth: full per-person list (capped at CTX_LIMITS.borrowers each side)
  // financial_health / general: totals only — enough for situational awareness
  // spending / budget: omitted — category drill-down doesn't need balance-sheet data
  if (state.settings.track_borrowings) {
    const lent = state.borrowings.filter(b => b.direction === 'lent' && b.remaining_amount > 0)
    const borrowed = state.borrowings.filter(b => b.direction === 'borrowed' && b.remaining_amount > 0)
    const totalLent = lent.reduce((s, b) => s + b.remaining_amount, 0)
    const totalOwed = borrowed.reduce((s, b) => s + b.remaining_amount, 0)

    if (['borrowings', 'networth'].includes(intent)) {
      const lentStr = lent.slice(0, CTX_LIMITS.borrowers).map(b => `${b.person_name} ₹${b.remaining_amount.toLocaleString()}`).join(', ') || 'none'
      const owedStr = borrowed.slice(0, CTX_LIMITS.borrowers).map(b => `${b.person_name} ₹${b.remaining_amount.toLocaleString()}`).join(', ') || 'none'
      parts.push(`Borrowings[balance-sheet]: owed-to-you: ${lentStr} (₹${totalLent.toLocaleString()}) | you-owe: ${owedStr} (₹${totalOwed.toLocaleString()})`)
    } else if (['financial_health', 'general'].includes(intent) && (totalLent > 0 || totalOwed > 0)) {
      parts.push(`Borrowings[balance-sheet]: owed-to-you:₹${totalLent.toLocaleString()} you-owe:₹${totalOwed.toLocaleString()} (recoverable, not real spend)`)
    }
  }

  // ── MODULE: Bills & obligations ──
  // spending intent omitted — bills are commitments, not category spend
  if (['budget', 'goals', 'financial_health', 'general'].includes(intent)) {
    const activeCommitments = (state.commitments ?? []).filter(c => c.is_active)
    if (activeCommitments.length > 0) {
      parts.push(`BillsAndObligations: ${activeCommitments.map(c => {
        const paid = c.remaining < c.amount
        const dueStr = c.due_day ? ` due-day:${c.due_day}` : c.frequency === 'yearly' && c.due_date ? ` due:${new Date(c.due_date + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} every year` : ''
        return `${c.name} ₹${c.amount.toLocaleString()}${dueStr} [${paid ? 'paid' : 'unpaid'}]`
      }).join(' | ')} | remaining-unpaid: ₹${d.remainingCommitments.toLocaleString()}`)
    }
  }

  // ── MODULE: Goals ──
  // financial_health gets goals too — needed to answer "can I afford X" questions
  if (['goals', 'financial_health', 'general'].includes(intent)) {
    const activeGoals = (state.goals ?? []).filter(g => g.is_active)
    if (activeGoals.length > 0) {
      parts.push(`Goals: ${activeGoals.slice(0, CTX_LIMITS.goals).map(g => {
        const pct = g.goal_amount > 0 ? Math.round((g.current_saved / g.goal_amount) * 100) : 0
        // A savings challenge may have no deadline (target_date null).
        const tDate = g.target_date ? new Date(g.target_date + 'T00:00:00').toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }) : null
        const base = `${g.name}(${g.goal_type}) ${pct}% · ₹${g.current_saved.toLocaleString()}/${g.goal_amount.toLocaleString()}${tDate ? ` by ${tDate}` : ', no deadline'}`
        return g.goal_type === 'savings_challenge'
          ? `${base} · ${challengeMintFacts(g, state.goal_contributions ?? [], localIso(new Date()))}`
          : base
      }).join(' | ')}`)
    }
  }

  // ── MODULE: Savings & investments ──
  // investments / goals / networth: full per-instrument detail
  // financial_health / general: summary totals only
  // spending / budget: omitted
  const activeSavings = (state.savings ?? []).filter(s => s.is_active)
  if (activeSavings.length > 0) {
    const totalMonthly = activeSavings.filter(s => s.is_recurring && s.frequency === 'monthly').reduce((a, s) => a + s.amount, 0)
    const totalContributed = activeSavings.reduce((a, s) => a + s.current_installment * s.amount, 0)
    const totalPortfolio = activeSavings.filter(s => s.current_value > 0).reduce((a, s) => a + s.current_value, 0)

    if (['investments', 'goals', 'networth'].includes(intent)) {
      const portfolioStr = totalPortfolio > 0 ? ` | portfolio-value:₹${totalPortfolio.toLocaleString()}` : ''
      const items = activeSavings.map(s => {
        const contributed = s.current_installment * s.amount
        const progress = s.total_installments ? `${s.current_installment}/${s.total_installments}` : `${s.current_installment} done`
        const valueStr = s.current_value > 0 ? ` current-value:₹${s.current_value.toLocaleString()}` : ''
        const prizedStr = s.type === 'chit'
          ? s.is_prized
            ? ` [prized at month ${s.prize_month ?? '?'} prize-received:₹${s.current_value.toLocaleString()}${s.total_installments && s.current_installment < s.total_installments ? ` remaining:${s.total_installments - s.current_installment}-installments=₹${((s.total_installments - s.current_installment) * s.amount).toLocaleString()}` : ''}]`
            : ` [unprized]`
          : ''
        const dueStr = s.due_day ? ` due-day:${s.due_day}` : ''
        return `${s.name}(${s.type}) ₹${s.amount.toLocaleString()}/${s.frequency ?? 'one-time'} contributed:₹${contributed.toLocaleString()} [${progress}]${valueStr}${prizedStr}${dueStr}`
      }).join(' | ')
      parts.push(`SavingsAndInvestments: monthly-commitment:₹${totalMonthly.toLocaleString()} total-contributed:₹${totalContributed.toLocaleString()}${portfolioStr} | ${items}`)
    } else if (['financial_health', 'general'].includes(intent)) {
      const portfolioStr = totalPortfolio > 0 ? ` portfolio-value:₹${totalPortfolio.toLocaleString()}` : ''
      parts.push(`Savings: monthly-commitment:₹${totalMonthly.toLocaleString()} total-contributed:₹${totalContributed.toLocaleString()}${portfolioStr}`)
    }
  }

  // ── MODULE: Budget Strategy ──
  // Relevant for financial_health / budget / general
  if (['financial_health', 'budget', 'general'].includes(intent)) {
    const stratPcts = getStrategyPcts(state.budget_strategy_settings)
    if (stratPcts) {
      const stratStart = (d.financialCycle ?? getCurrentFinancialCycle(state)).cycleStart
      const stratIncome = ledger
        .filter(t => t.transaction_type === 'income' && !isReimbursement(t) && new Date(t.transaction_date) >= stratStart)
        .reduce((s, t) => s + t.amount, 0)
      const catMap = Object.fromEntries(state.categories.map(c => [c.id, c]))
      const actuals: Record<string, number> = { needs: 0, wants: 0, savings: 0 }
      for (const t of forSpendAnalytics(ledger)) {
        if (new Date(t.transaction_date) < stratStart) continue
        if (!countsTowardBudget(t, ringFenced)) continue  // same exclusion as computeStrategyData
        const cat = catMap[t.category_id ?? '']
        if (!cat) continue
        let bucket: string | null = null
        if (t.transaction_type === 'opening_balance' || t.transaction_type === 'balance_adjustment' || t.transaction_type === 'credit_card_payment' || t.transaction_type === 'cc_opening_balance' || t.transaction_type === 'cc_balance_adjustment') {
          continue  // system transactions never count toward strategy
        } else if (t.transaction_type === 'savings_contribution') {
          bucket = 'savings'
        } else if (t.transaction_type === 'expense' || t.transaction_type === 'commitment') {
          bucket = getCategoryBucket(cat, state.groups)
        } else if (t.transaction_type === 'borrowing_repayment' && !t.is_credit) {
          bucket = cat.budget_bucket ?? 'needs'
        }
        if (!bucket) continue
        actuals[bucket] += spendAmount(t)
      }
      const targets = {
        needs:   Math.round(stratIncome * stratPcts.needs   / 100),
        wants:   Math.round(stratIncome * stratPcts.wants   / 100),
        savings: Math.round(stratIncome * stratPcts.savings / 100),
      }
      const pctUsed = (actual: number, target: number) => target > 0 ? `${Math.round(actual / target * 100)}%` : 'no-target'
      parts.push(
        `BudgetStrategy: ${stratPcts.label} | income:₹${stratIncome.toLocaleString()} | ` +
        `needs:₹${actuals.needs.toLocaleString()}/₹${targets.needs.toLocaleString()}(${pctUsed(actuals.needs, targets.needs)}) ` +
        `wants:₹${actuals.wants.toLocaleString()}/₹${targets.wants.toLocaleString()}(${pctUsed(actuals.wants, targets.wants)}) ` +
        `savings:₹${actuals.savings.toLocaleString()}/₹${targets.savings.toLocaleString()}(${pctUsed(actuals.savings, targets.savings)})`
      )
    }
  }

  // No overall character ceiling. 'general' used to have one (1,600 chars) that
  // dropped Goals, Savings and BillsAndObligations until it fit, but the forecast
  // and MoneyMovement blocks, which it may not cut, are larger than that on their
  // own. So it always deleted those three, the smallest blocks and the ones an
  // "overall" question needs, while saving ~10%. Size is held by the CTX_LIMITS
  // caps on each list and by sending modules per intent.
  return parts.join('\n')
}

type ParsedEdit =
  | { type: 'amount'; description: string; oldAmount: number | null; newAmount: number }
  | { type: 'description'; oldDescription: string; newDescription: string }
  | { type: 'category'; description: string; newCategoryId: string; newCategoryName: string }
  | { type: 'category_not_found'; description: string; attempted: string }

function findCategory(name: string, categories: Category[]): Category | null {
  const lower = name.toLowerCase().trim()
  return (
    categories.find(c => c.name.toLowerCase() === lower) ??
    categories.find(c => c.name.toLowerCase().includes(lower)) ??
    categories.find(c => lower.includes(c.name.toLowerCase())) ??
    null
  )
}

function parseEditIntent(text: string, categories: Category[]): ParsedEdit | null {
  const t = text.trim()

  // Amount: "change fuel 500 to 300"
  const withOld = t.match(/(?:change|fix|update|edit|correct|replace)\s+(.+?)\s+(\d+(?:\.\d+)?)\s+to\s+(\d+(?:\.\d+)?)/i)
  if (withOld) return { type: 'amount', description: withOld[1].trim(), oldAmount: parseFloat(withOld[2]), newAmount: parseFloat(withOld[3]) }

  // Amount: "change fuel to 300"
  const amountOnly = t.match(/(?:change|fix|update|edit|correct|replace)\s+(.+?)\s+to\s+(\d+(?:\.\d+)?)\s*$/i)
  if (amountOnly) return { type: 'amount', description: amountOnly[1].trim(), oldAmount: null, newAmount: parseFloat(amountOnly[2]) }

  // Category: "recategorize petrol to Travel" / "move petrol to Travel"
  const recatMatch = t.match(/(?:recategorize|categorize|move)\s+(.+?)\s+to\s+(.+)/i)
  if (recatMatch) {
    const desc = recatMatch[1].trim()
    const attempt = recatMatch[2].trim()
    const cat = findCategory(attempt, categories)
    return cat ? { type: 'category', description: desc, newCategoryId: cat.id, newCategoryName: cat.name }
               : { type: 'category_not_found', description: desc, attempted: attempt }
  }

  // Category: "change petrol category to Travel"
  const changeCatMatch = t.match(/(?:change|update|set)\s+(.+?)\s+category\s+to\s+(.+)/i)
  if (changeCatMatch) {
    const desc = changeCatMatch[1].trim()
    const attempt = changeCatMatch[2].trim()
    const cat = findCategory(attempt, categories)
    return cat ? { type: 'category', description: desc, newCategoryId: cat.id, newCategoryName: cat.name }
               : { type: 'category_not_found', description: desc, attempted: attempt }
  }

  // Description rename: "rename tea to Coffee Shop" / "change tea to Coffee Shop"
  const renameMatch = t.match(/(?:rename|change|update)\s+(.+?)\s+to\s+(.+)/i)
  if (renameMatch) {
    const newDesc = renameMatch[2].trim()
    if (!/^\d+(?:\.\d+)?$/.test(newDesc)) {
      return { type: 'description', oldDescription: renameMatch[1].trim(), newDescription: newDesc }
    }
  }

  return null
}

function parseDeleteIntent(text: string): { description: string; amount: number | null } | null {
  // "delete tea 20" or "remove petrol 500"
  const withAmount = text.match(/(?:delete|remove)\s+(.+?)\s+(\d+(?:\.\d+)?)\s*$/i)
  if (withAmount) return { description: withAmount[1].trim(), amount: parseFloat(withAmount[2]) }
  // "delete tea" or "remove petrol"
  const noAmount = text.match(/(?:delete|remove)\s+(.+)/i)
  if (noAmount) return { description: noAmount[1].trim(), amount: null }
  return null
}

// ── Rich text renderer ──────────────────────────────────────────────────────

type Block =
  | { type: 'quick'; text: string }
  | { type: 'section'; kind: 'why' | 'recommend' | 'warn' | 'goodnews' }
  | { type: 'para'; text: string }
  | { type: 'bullets'; items: string[] }

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.split('\n')
  let firstContentDone = false
  let bulletAcc: string[] = []
  let paraAcc: string | null = null

  const flush = () => {
    if (bulletAcc.length) { blocks.push({ type: 'bullets', items: [...bulletAcc] }); bulletAcc = [] }
    if (paraAcc !== null) { blocks.push({ type: 'para', text: paraAcc }); paraAcc = null }
  }

  for (const line of lines) {
    const t = line.trim()
    if (!t) { flush(); continue }

    if (/^\*\*Why:\*\*/.test(t)) { flush(); blocks.push({ type: 'section', kind: 'why' }); continue }
    if (/^\*\*Recommendations?:\*\*/.test(t)) { flush(); blocks.push({ type: 'section', kind: 'recommend' }); continue }
    if (/^\*\*Watch Out:\*\*/.test(t)) { flush(); blocks.push({ type: 'section', kind: 'warn' }); continue }
    if (/^\*\*Good News:\*\*/.test(t)) { flush(); blocks.push({ type: 'section', kind: 'goodnews' }); continue }

    if (t.startsWith('- ')) {
      if (paraAcc !== null) flush()
      bulletAcc.push(t.slice(2))
      continue
    }

    if (!firstContentDone) {
      flush()
      blocks.push({ type: 'quick', text: t })
      firstContentDone = true
      continue
    }

    if (bulletAcc.length) flush()
    paraAcc = paraAcc !== null ? paraAcc + ' ' + t : t
  }
  flush()
  return blocks
}

function advanceWords(text: string, from: number, words: number): number {
  let i = from
  for (let w = 0; w < words; w++) {
    while (i < text.length && /\s/.test(text[i])) i++
    while (i < text.length && !/\s/.test(text[i])) i++
  }
  return i
}

function extendToSentenceEnd(full: string, target: number): number {
  const window = full.slice(target, target + SENTENCE_LOOKAHEAD_CHARS)
  const m = window.match(/^[^.!?\n]*[.!?]/)
  return m ? target + m[0].length : target
}

function safeRevealBoundary(full: string, target: number, streamDone: boolean): number {
  const upTo = full.slice(0, target)
  if ((upTo.match(/\*\*/g) || []).length % 2 === 0) return target
  const closeIdx = full.indexOf('**', target)
  if (closeIdx !== -1) return closeIdx + 2
  return streamDone ? target : upTo.lastIndexOf('**')
}

function renderCursor(active: boolean, c: ColorTokens): ReactNode {
  return (
    <span style={{
      color: c.accent, fontWeight: 700,
      ...(active
        ? { animation: 'blink 1s step-end infinite' }
        : { opacity: 0, transition: 'opacity 150ms ease-out' }),
    }}>▋</span>
  )
}

function renderInline(text: string, c: ColorTokens): ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      const inner = part.slice(2, -2)
      return (
        <strong key={i} style={{ fontWeight: 700, color: /[₹%]/.test(inner) ? c.accent : c.ink }}>
          {inner}
        </strong>
      )
    }
    return <span key={i}>{part}</span>
  })
}

// Bullet renderer: detects "Category: **₹amount**" → two-column spending row
function renderBullet(item: string, c: ColorTokens, bulletColor: string, isLast: boolean): ReactNode {
  const spendMatch = item.match(/^(.+?):\s*\*\*₹([\d,]+(?:\.\d+)?)\*\*(.*)$/)
  if (spendMatch) {
    return (
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: isLast ? 0 : 7 }}>
        <span style={{ font: '500 13px Plus Jakarta Sans', color: c.sub, flex: 1 }}>{renderInline(spendMatch[1].trim(), c)}</span>
        <strong style={{ font: '700 14px Plus Jakarta Sans', color: c.accent, marginLeft: 8, flexShrink: 0 }}>₹{spendMatch[2]}</strong>
      </div>
    )
  }
  return (
    <div style={{ display: 'flex', gap: 7, alignItems: 'flex-start', marginBottom: isLast ? 0 : 5 }}>
      <span style={{ color: bulletColor, fontSize: 17, lineHeight: '21px', flexShrink: 0 }}>•</span>
      <span style={{ font: '500 14px Plus Jakarta Sans', color: c.ink, lineHeight: 1.6 }}>{renderInline(item, c)}</span>
    </div>
  )
}

type SectionedGroup =
  | { type: 'quick'; text: string }
  | { type: 'why'; paras: string[]; bullets: string[] }
  | { type: 'recommend'; bullets: string[] }
  | { type: 'warn'; paras: string[]; bullets: string[] }
  | { type: 'goodnews'; paras: string[]; bullets: string[] }
  | { type: 'loose'; paras: string[]; bullets: string[] }

function groupBlocks(blocks: Block[]): SectionedGroup[] {
  const groups: SectionedGroup[] = []
  let cur: SectionedGroup | null = null

  const flush = () => { if (cur) { groups.push(cur); cur = null } }

  for (const block of blocks) {
    if (block.type === 'quick') {
      flush(); groups.push({ type: 'quick', text: block.text }); continue
    }
    if (block.type === 'section') {
      flush()
      if (block.kind === 'why') cur = { type: 'why', paras: [], bullets: [] }
      else if (block.kind === 'recommend') cur = { type: 'recommend', bullets: [] }
      else if (block.kind === 'warn') cur = { type: 'warn', paras: [], bullets: [] }
      else cur = { type: 'goodnews', paras: [], bullets: [] }
      continue
    }
    if (!cur) cur = { type: 'loose', paras: [], bullets: [] }
    if (block.type === 'para' && 'paras' in cur) (cur as { paras: string[] }).paras.push(block.text)
    if (block.type === 'bullets' && 'bullets' in cur) (cur as { bullets: string[] }).bullets.push(...block.items)
  }
  flush()
  return groups
}

const Divider = ({ c }: { c: ColorTokens }) => (
  <div style={{ height: 1, background: c.faint, margin: '12px 0' }} />
)

function renderRichText(
  text: string,
  c: ColorTokens,
  expanded: boolean,
  onToggle: () => void,
  summaryCards?: SummaryCard[],
): ReactNode {
  if (!text) return null
  const groups = groupBlocks(parseBlocks(text))

  const detailLen = groups.reduce((s, g) => {
    if (g.type === 'quick') return s
    const paras = 'paras' in g ? (g as { paras: string[] }).paras.join(' ') : ''
    const buls = 'bullets' in g ? (g as { bullets: string[] }).bullets.join(' ') : ''
    return s + paras.length + buls.length
  }, 0)
  const canCollapse = detailLen > 400

  return (
    <>
      {groups.map((group, gi) => {
        if (group.type === 'quick') {
          // Status icon: 🟢 U+1F7E2 / 🟠 U+1F7E0 / 🔴 U+1F534 — use codePoint for reliable match
          const cp = group.text.codePointAt(0)
          const statusColor = cp === 0x1F7E2 ? c.good : cp === 0x1F7E0 ? '#F59713' : cp === 0x1F534 ? '#EF4444' : null
          const StatusIcon = cp === 0x1F7E2 ? CheckCircle : cp === 0x1F7E0 ? AlertCircle : cp === 0x1F534 ? XCircle : null
          // Supplementary plane emoji = 2 UTF-16 code units; skip 2 chars then trim leading space
          const displayText = statusColor !== null ? group.text.slice(2).trimStart() : group.text

          return (
            <div key={gi}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                {StatusIcon && statusColor && (
                  <span style={{ flexShrink: 0, marginTop: 2, display: 'flex' }}>
                    <StatusIcon size={17} color={statusColor} strokeWidth={2.5} />
                  </span>
                )}
                <p style={{ font: '600 17px Plus Jakarta Sans', color: statusColor ?? c.ink, lineHeight: 1.5, margin: 0 }}>
                  {renderInline(displayText, c)}
                </p>
              </div>
              {/* Summary cards injected after quick answer, inside the bubble */}
              {summaryCards && summaryCards.length > 0 && (
                <>
                  <Divider c={c} />
                  <div style={{ display: 'grid', gridTemplateColumns: `repeat(${summaryCards.length}, 1fr)`, gap: 6 }}>
                    {summaryCards.map((card, ci) => (
                      <div key={ci}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                          <span style={{ color: c.muted, display: 'flex', flexShrink: 0 }}>{card.icon}</span>
                          <span style={{ font: '400 10px Plus Jakarta Sans', color: c.muted }}>{card.label}</span>
                        </div>
                        <div style={{
                          font: `700 ${card.value.length > 9 ? '14' : '16'}px Plus Jakarta Sans`,
                          color: card.tone === 'bad' ? '#EF4444' : card.tone === 'warn' ? '#F59713' : card.tone === 'good' ? c.good : c.ink,
                        }}>{card.value}</div>
                        {card.sub && <div style={{ font: '400 10px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>{card.sub}</div>}
                      </div>
                    ))}
                  </div>
                  <Divider c={c} />
                </>
              )}
            </div>
          )
        }

        if (group.type === 'why') {
          const isCollapsed = canCollapse && !expanded
          return (
            <div key={gi} style={{ marginTop: summaryCards ? 0 : 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 6 }}>
                <Info size={13} color={c.ink} strokeWidth={2.5} />
                <span style={{ font: '700 14px Plus Jakarta Sans', color: c.ink }}>Why?</span>
              </div>
              {!isCollapsed && (
                <>
                  {group.paras.map((para, pi) => (
                    <p key={pi} style={{ font: '500 14px Plus Jakarta Sans', color: c.sub, lineHeight: 1.6, margin: '0 0 7px 0' }}>
                      {renderInline(para, c)}
                    </p>
                  ))}
                  {group.bullets.map((item, bi) => (
                    <div key={bi}>{renderBullet(item, c, c.accent, bi === group.bullets.length - 1)}</div>
                  ))}
                </>
              )}
              {canCollapse && (
                <button onClick={onToggle} style={{
                  background: 'none', border: 'none', padding: '4px 0 2px', cursor: 'pointer',
                  font: '500 12px Plus Jakarta Sans', color: c.accent, display: 'block',
                }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                    {isCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                    {isCollapsed ? 'Show details' : 'Hide details'}
                  </span>
                </button>
              )}
            </div>
          )
        }

        if (group.type === 'recommend') {
          if (!group.bullets.length) return null
          return (
            <div key={gi} style={{ background: c.goodSoft, border: `1px solid ${c.good}33`, borderRadius: 12, padding: '11px 14px', marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <Lightbulb size={13} color={c.good} strokeWidth={2.5} />
                <span style={{ font: '700 13px Plus Jakarta Sans', color: c.good }}>Recommendations</span>
              </div>
              {group.bullets.map((item, bi) => (
                <div key={bi}>{renderBullet(item, c, c.good, bi === group.bullets.length - 1)}</div>
              ))}
            </div>
          )
        }

        if (group.type === 'warn') {
          if (!group.paras.length && !group.bullets.length) return null
          return (
            <div key={gi} style={{ background: '#FEF3C7', border: '1px solid #FCD34D', borderRadius: 12, padding: '11px 14px', marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                <AlertTriangle size={13} color="#D97706" strokeWidth={2.5} />
                <span style={{ font: '700 13px Plus Jakarta Sans', color: '#D97706' }}>Watch Out</span>
              </div>
              {group.paras.map((para, pi) => (
                <p key={pi} style={{ font: '500 13px Plus Jakarta Sans', color: '#92400E', lineHeight: 1.6, margin: pi < group.paras.length - 1 ? '0 0 5px 0' : 0 }}>
                  {renderInline(para, c)}
                </p>
              ))}
              {group.bullets.map((item, bi) => (
                <div key={bi}>{renderBullet(item, c, '#D97706', bi === group.bullets.length - 1)}</div>
              ))}
            </div>
          )
        }

        if (group.type === 'goodnews') {
          if (!group.paras.length && !group.bullets.length) return null
          return (
            <div key={gi} style={{ background: c.goodSoft, border: `1px solid ${c.good}33`, borderRadius: 12, padding: '11px 14px', marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                <TrendingUp size={13} color={c.good} strokeWidth={2.5} />
                <span style={{ font: '700 13px Plus Jakarta Sans', color: c.good }}>Good News</span>
              </div>
              {group.paras.map((para, pi) => (
                <p key={pi} style={{ font: '500 13px Plus Jakarta Sans', color: c.ink, lineHeight: 1.6, margin: pi < group.paras.length - 1 ? '0 0 5px 0' : 0 }}>
                  {renderInline(para, c)}
                </p>
              ))}
              {group.bullets.map((item, bi) => (
                <div key={bi}>{renderBullet(item, c, c.good, bi === group.bullets.length - 1)}</div>
              ))}
            </div>
          )
        }

        // loose — body content before any named section
        return (
          <div key={gi} style={{ marginTop: gi > 0 ? 6 : 0 }}>
            {group.paras.map((para, pi) => (
              <p key={pi} style={{ font: '500 14px Plus Jakarta Sans', color: c.sub, lineHeight: 1.6, margin: '0 0 7px 0' }}>
                {renderInline(para, c)}
              </p>
            ))}
            {group.bullets.map((item, bi) => (
              <div key={bi}>{renderBullet(item, c, c.accent, bi === group.bullets.length - 1)}</div>
            ))}
          </div>
        )
      })}
    </>
  )
}

// ───────────────────────────────────────────────────────────────────────────

async function streamChat(
  message: string,
  history: { role: Message['role']; text: string }[],
  context: string,
  signal: AbortSignal,
  onToken: (token: string) => void,
): Promise<{ used: number | null; usagePct: number | null; enforcing: boolean | null }> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('unauthenticated')

  const res = await fetch(EDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ mode: 'chat', feature: 'chat', message, history, context }),
    signal,
  })

  // 429 = OUR daily allowance is spent (retrying today will not help).
  // 503 = Groq is rate-limiting or down (retrying in a moment usually does).
  // Collapsing both into one message told users to give up on a transient blip.
  if (res.status === 429) throw new Error('quota_exceeded')
  if (res.status === 503) throw new Error('ai_busy')
  if (!res.ok) throw new Error('ai_error')

  const used = res.headers.get('X-Used')
  // X-Used is a PREDICTED request count, flushed with the headers before the
  // stream starts. The true token percentage is only known once Groq sends its
  // usage chunk, so the server emits it as one extra SSE event just before
  // [DONE]. Holding the old value until then is more honest than showing an
  // estimate as though it were final.
  let usagePct: number | null = null
  let enforcing: boolean | null = null
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  const handleLine = (line: string): boolean => {
    if (!line.startsWith('data: ')) return false
    const data = line.slice(6).trim()
    if (data === '[DONE]') return true
    try {
      const parsed = JSON.parse(data)
      if (typeof parsed?.mp_usage_pct === 'number') { usagePct = parsed.mp_usage_pct; enforcing = parsed.enforcing ?? null; return false }
      const token = parsed.choices?.[0]?.delta?.content ?? ''
      if (token) onToken(token)
    } catch { /* malformed line, skip */ }
    return false
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? '' // keep the last, possibly-incomplete line for the next read
    for (const line of lines) {
      if (handleLine(line)) return { used: used ? Number(used) : null, usagePct, enforcing }
    }
  }
  // flush any trailing complete line that had no newline
  for (const line of buffer.split('\n')) {
    if (handleLine(line)) break
  }
  return { used: used ? Number(used) : null, usagePct, enforcing }
}

interface AIChatSheetProps {
  open: boolean
  onClose: () => void
  state: AppState
  d: DerivedMetrics
  /** Loaded window + every event-tagged row from the DB — see useEventLedger. */
  eventLedger?: Transaction[]
  userId: string
  onSave: (data: NewTransactionInput) => Promise<Transaction | undefined>
  onUpdate: (old: Transaction, form: Omit<Transaction, 'id' | 'created_at' | 'to_account_id' | 'notes'>) => Promise<void>
  onDelete: (t: Transaction) => Promise<void>
  onUpdateSettings?: (patch: Partial<Settings>) => void
  onBusyChange?: (busy: boolean) => void
  onAddCategory: (name: string, group_name: string) => Promise<string>
  onUploadReceipt?: (transactionId: string, receipt: PickedReceipt) => Promise<void>
  onReceiptFailed?: (transaction: Transaction, receipt: PickedReceipt, error: unknown) => void
  onEditTransaction?: (t: Transaction) => void
  showReceiptTip?: boolean
  onDismissReceiptTip?: () => void
  initialMessage?: string | null
  onInitialMessageConsumed?: () => void
  /** Find reaches past the loaded window through the Transactions page's search. */
  allTransactionsLoaded?: boolean
  onSearchTransactions?: SearchTransactionsFn
  onViewAllTransactions?: (filters: TransactionFilterState) => void
  /** Lent & Borrow's own save (loan + account transaction together). Omitted = Mint never offers it. */
  onAddBorrowing?: AddBorrowingFn
}

export function AIChatSheet({ open, onClose, state, d, eventLedger, userId, onSave, onUpdate, onDelete, onUpdateSettings, onBusyChange, onAddCategory, onUploadReceipt, onReceiptFailed, onEditTransaction, showReceiptTip, onDismissReceiptTip, initialMessage, onInitialMessageConsumed, allTransactionsLoaded, onSearchTransactions, onViewAllTransactions, onAddBorrowing }: AIChatSheetProps) {
  const c = useTheme()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [chatListening, setChatListening] = useState(false)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const dragStartY = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const chatRecognitionRef = useRef<any>(null)
  const [dragY, setDragY] = useState(0)
  const [keyboardH, setKeyboardH] = useState(0)
  const [expandedMessages, setExpandedMessages] = useState<Set<number>>(new Set())
  const [extractingReceipt, setExtractingReceipt] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [savingReceiptIdx, setSavingReceiptIdx] = useState<number | null>(null)
  const receiptFileRef = useRef<HTMLInputElement | null>(null)
  const objectUrlsRef = useRef<Set<string>>(new Set())

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)
  const prevMsgCountRef = useRef(0)

  const [hasContent, setHasContent] = useState(false)
  const [cursorOn, setCursorOn] = useState(false)
  const pendingRef = useRef('')
  const revealedLenRef = useRef(0)
  const streamDoneRef = useRef(false)
  const revealTimerRef = useRef<number | null>(null)

  const onBusyChangeRef = useRef(onBusyChange)
  useEffect(() => { onBusyChangeRef.current = onBusyChange }, [onBusyChange])

  // Guards the initialMessage auto-send below against React StrictMode's double-effect-fire
  // in dev (which would otherwise send the same message twice) and against re-firing on
  // unrelated re-renders while the sheet stays open.
  const initialMessageFiredRef = useRef(false)

  useEffect(() => {
    return () => { if (revealTimerRef.current != null) window.clearInterval(revealTimerRef.current) }
  }, [])

  const handleMintAction = async (action: MintAction) => {
    if (action.type === 'export_transactions') {
      await exportTransactionsCsv(
        userId,
        { categories: state.categories, accounts: state.accounts, creditCards: state.credit_cards ?? [], events: state.events, masters: state.masters },
        action.filters,
        action.sortKey,
      )
    }
  }

  const SpeechRec = typeof window !== 'undefined'
    ? ((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition)
    : null

  // History behind the period totals in buildContext: the loaded window plus every
  // row since contextHistoryFrom. Fetched only while open, afresh on each open and
  // after Mint's own edit/delete, so a fetched copy of an older row can't go stale.
  const [historyGen, setHistoryGen] = useState(0)
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setHistoryGen(g => g + 1)
  }
  const history = useAnalyticsLedger({
    userId,
    loaded: state.transactions,
    allLoaded: !!allTransactionsLoaded || !open,
    from: contextHistoryFrom(state, d),
    generation: historyGen,
  })
  const historyRef = useRef(history)
  historyRef.current = history

  // Revoke uploaded-photo preview object URLs once the sheet closes (it stays
  // mounted while autopilot is on, so `open` — not unmount — is the real signal).
  useEffect(() => {
    if (!open) { objectUrlsRef.current.forEach(url => URL.revokeObjectURL(url)); objectUrlsRef.current.clear() }
  }, [open])

  useEffect(() => {
    const onResize = () => {
      if (window.visualViewport) {
        const kh = window.innerHeight - window.visualViewport.height
        setKeyboardH(kh > 150 ? kh : 0)
      }
    }
    const vv = window.visualViewport
    if (vv) {
      vv.addEventListener('resize', onResize)
      return () => vv.removeEventListener('resize', onResize)
    }
  }, [])

  useEffect(() => {
    if (open) {
      if (messages.length === 0) {
        if (initialMessage && !initialMessageFiredRef.current) {
          initialMessageFiredRef.current = true
          send(initialMessage)
          onInitialMessageConsumed?.()
        } else {
          const weeklyBudget = d.weeklyBudget
          const weeklySpent = d.weeklySpent
          const pct = weeklyBudget > 0 ? Math.round((weeklySpent / weeklyBudget) * 100) : 0

          let greeting = "Hey! I'm Mint, your finance coach. Ask me anything — or tap a suggestion below to get started."
          if (pct >= 100) {
            // Never a percentage above 100 — "1936%" is correct and meaningless.
            greeting = `You're ${inr(weeklySpent - weeklyBudget)} over your ${inr(weeklyBudget)} weekly budget. That happens — let's look at what drove it and find a way forward. Try "help me recover my budget" or ask me anything.`
          } else if (pct >= 80) {
            greeting = `You've used ${pct}% of your weekly budget. You're still in control — ask me where you can ease up, or anything else about your finances.`
          }
          setMessages([{ role: 'ai', text: greeting }])
        }
      }
      setTimeout(() => inputRef.current?.focus(), 300)
      // iOS-safe scroll lock: pinning the body with position:fixed actually stops
      // the page scrolling behind the sheet (overflow:hidden alone doesn't on iOS).
      const scrollY = window.scrollY
      const body = document.body
      const prev = {
        position: body.style.position, top: body.style.top, left: body.style.left,
        right: body.style.right, width: body.style.width, overflow: body.style.overflow,
      }
      body.style.position = 'fixed'
      body.style.top = `-${scrollY}px`
      body.style.left = '0'
      body.style.right = '0'
      body.style.width = '100%'
      body.style.overflow = 'hidden'
      return () => {
        body.style.position = prev.position
        body.style.top = prev.top
        body.style.left = prev.left
        body.style.right = prev.right
        body.style.width = prev.width
        body.style.overflow = prev.overflow
        window.scrollTo(0, scrollY)
        // Sheet stays mounted across opens (only `open` toggles), so this ref needs an
        // explicit reset on close — otherwise a second "Continue Conversation" tap later
        // would silently no-op instead of auto-sending again.
        initialMessageFiredRef.current = false
      }
    }
  }, [open])

  useEffect(() => {
    const isNewMessage = messages.length !== prevMsgCountRef.current
    prevMsgCountRef.current = messages.length
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (isNewMessage) {
      nearBottomRef.current = true
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
    } else if (nearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto' })
    }
  }, [messages])

  const stopChatVoice = () => {
    chatRecognitionRef.current?.stop()
    chatRecognitionRef.current = null
    setChatListening(false)
  }

  const startChatVoice = () => {
    if (!SpeechRec || chatListening) return
    const recognition = new SpeechRec()
    recognition.lang = 'en-IN'
    recognition.continuous = false
    recognition.interimResults = false
    recognition.maxAlternatives = 1
    recognition.onstart = () => setChatListening(true)
    recognition.onend = () => setChatListening(false)
    recognition.onerror = () => setChatListening(false)
    recognition.onresult = (e: any) => {
      const transcript: string = e.results[0]?.[0]?.transcript ?? ''
      if (transcript) send(transcript)
    }
    chatRecognitionRef.current = recognition
    recognition.start()
  }

  const handleReceiptFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) handleReceiptImage(file)
  }

  const handleChatPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData.items
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault()
        const file = item.getAsFile()
        if (file) handleReceiptImage(file)
        return
      }
    }
    // no image on the clipboard — fall through to normal text paste
  }

  const handleReceiptImage = async (file: File) => {
    if (loading) return
    if (showReceiptTip) onDismissReceiptTip?.()

    let receipt: PickedReceipt
    try {
      receipt = await compressImage(file)
    } catch (err) {
      setMessages(m => [...m, { role: 'ai', text: err instanceof Error ? err.message : 'Could not read that photo.' }])
      return
    }

    const previewUrl = URL.createObjectURL(receipt.blob)
    objectUrlsRef.current.add(previewUrl)
    setMessages(m => [...m, { role: 'user', text: '📎 Receipt photo', imagePreviewUrl: previewUrl }])
    setLoading(true)
    setExtractingReceipt(true)
    onBusyChange?.(true)

    const allAccObjs = [
      ...state.accounts.filter(a => a.is_active),
      ...(state.credit_cards ?? []),
    ]
    const catNames = state.categories.filter(cat => cat.group_name !== INCOME_GROUP).map(cat => cat.name)
    const groupNames = state.groups.map(g => g.name)

    const result: AIReceiptExtraction | null = await extractReceiptWithAI(
      receipt.blob, catNames, groupNames, (n, pct, enf) => onUpdateSettings?.(aiUsagePatch(n, pct, enf))
    )

    if (!result) {
      // extractReceiptWithAI returns null on a network/timeout/quota/API failure —
      // distinct from a successful call that genuinely found no receipt (below),
      // since "try a clearer shot" is bad advice when the real issue is technical.
      setMessages(m => [...m, { role: 'ai', text: "Something went wrong reading that photo — please try again." }])
    } else if (result.amount == null) {
      setMessages(m => [...m, { role: 'ai', text: "I couldn't find a receipt in that photo — try a clearer shot, or ask me something else." }])
    } else {
      const amount = result.amount
      const category = result.category
        ? state.categories.find(cat => cat.name.toLowerCase() === result.category!.toLowerCase())
        : null
      // `merchant` is the shop; `description` is the same value from older Edge Function builds.
      const shop = result.merchant ?? result.description
      const master = matchMasterByName(state.masters, shop)
      const leadIn = result.confidence === 'high'
        ? "Receipt detected — here's what I found:"
        : "I found a receipt, but I'm not fully confident — please review before saving:"
      setMessages(m => [...m, {
        role: 'ai',
        text: leadIn,
        receiptPrompt: {
          receipt,
          // What was bought; the shop stays in the text unless a saved merchant tags it.
          description: receiptDescriptionKeepingShop(result.items, shop, !!master) ?? 'Receipt',
          amount,
          transactionDate: result.transaction_date ?? localIso(new Date()),
          categoryId: category?.id ?? null,
          categorySuggestion: !category ? (result.suggestion ?? null) : null,
          accountId: allAccObjs[0]?.id ?? '',
          masterId: master?.id ?? null,
          confidence: result.confidence,
        },
      }])
    }

    setLoading(false)
    setExtractingReceipt(false)
    onBusyChange?.(false)
  }

  const finishReveal = () => {
    if (revealTimerRef.current != null) {
      window.clearInterval(revealTimerRef.current)
      revealTimerRef.current = null
    }
    setLoading(false)
    onBusyChangeRef.current?.(false)
    setTimeout(() => setCursorOn(false), 150)
  }

  const tick = () => {
    const full = pendingRef.current
    const shown = revealedLenRef.current
    if (shown < full.length) {
      const backlog = full.length - shown
      const words = backlog > BACKLOG_FAST_CHARS ? REVEAL_WORDS_FAST
        : backlog > BACKLOG_CATCHUP_CHARS ? REVEAL_WORDS_CATCHUP
        : REVEAL_WORDS_CALM
      const wordBoundary = extendToSentenceEnd(full, advanceWords(full, shown, words))
      const next = safeRevealBoundary(full, wordBoundary, streamDoneRef.current)
      if (next > shown) {
        revealedLenRef.current = next
        if (shown === 0) setHasContent(true)
        setMessages(m => {
          const copy = [...m]
          copy[copy.length - 1] = { ...copy[copy.length - 1], text: full.slice(0, next) }
          return copy
        })
      }
    } else if (streamDoneRef.current) {
      finishReveal()
    }
  }

  /** Save a parsed entry as an ordinary expense/income, and the reply that says so. */
  const saveEntry = async (e: PendingEntry): Promise<Message> => {
    try {
      const today = localIso(new Date())
      const tx = await onSave({
        transaction_date: today,
        description: e.description,
        amount: e.amount,
        transaction_type: e.txType,
        category_id: e.categoryId,
        from_account_id: e.accountId,
      })
      if (!tx) throw new Error('Save failed')
      const savedExpense: SavedExpense = { description: e.description, amount: e.amount, account: e.accountName, category: e.categoryName, date: today, transaction: tx }
      const verb = e.txType === 'income' ? 'income' : 'expense'
      return {
        role: 'ai',
        text: `Done! Recorded ${verb} "${e.description}" ₹${e.amount} under ${e.categoryName} from ${e.accountName}.`,
        savedExpense,
      }
    } catch {
      return { role: 'ai', text: "I couldn't save that transaction. Please try again." }
    }
  }

  // ── Ask, don't guess ──────────────────────────────────────────────────────
  // Each advance* step either asks one question (as buttons) or finishes. A tap
  // fills in the answer and runs the same step again, so an entry that is clear
  // from the start is saved in one go, exactly as before.

  /** Accounts an expense/income can use: the same list the save path always offered. */
  const entryAccounts = () => [...state.accounts.filter(a => a.is_active), ...(state.credit_cards ?? [])]
  const inr0 = (n: number) => `₹${n.toLocaleString()}`
  /** A "lent"/"borrowed" entry is only asked about while Lent & Borrow is tracked (the Quick Add switch). */
  const loanAllowed = () => !!onAddBorrowing && (state.settings.track_borrowings ?? true)

  const advanceDraft = async (draft: EntryDraft): Promise<Message> => {
    let dr = draft
    if (!dr.accountId) {
      const accs = entryAccounts()
      if (accs.length === 0) return { role: 'ai', text: 'Add an account first, then I can record this.' }
      if (accs.length > 1) {
        return {
          role: 'ai',
          text: `Which account was ${inr0(dr.amount)} "${dr.description}" ${dr.txType === 'income' ? 'received in' : 'paid from'}?`,
          optionPrompt: { task: { kind: 'entryAccount', draft: dr }, options: accs.map(a => ({ label: a.name, value: a.id })) },
        }
      }
      dr = { ...dr, accountId: accs[0].id, accountName: accs[0].name }  // only one: nothing to ask
    }

    if (dr.loan && loanAllowed()) {
      const who = dr.loan.person ? (dr.loan.direction === 'lent' ? ` to ${dr.loan.person}` : ` from ${dr.loan.person}`) : ''
      return {
        role: 'ai',
        text: dr.loan.direction === 'lent'
          ? `Did you lend ${inr0(dr.amount)}${who}, or was it spending? In Lent & Borrow it's tracked until it's paid back.`
          : `Did you borrow ${inr0(dr.amount)}${who}? In Lent & Borrow it's tracked until you pay it back.`,
        loanChoice: { draft: dr, direction: dr.loan.direction, person: dr.loan.person },
      }
    }

    if (!dr.categoryId && !dr.categoryDecided) {
      const cats = categoryOptions(dr.description, dr.txType, state.categories, state.groups, state.transactions)
      if (cats.length > 0) {
        return {
          role: 'ai',
          text: `Which category is ${inr0(dr.amount)} "${dr.description}"?`,
          optionPrompt: {
            task: { kind: 'entryCategory', draft: dr },
            options: [...cats.map(c => ({ label: c.name, value: c.id })), { label: 'Uncategorized', value: PICK_NONE }],
          },
        }
      }
    }

    return saveEntry({
      description: dr.description, amount: dr.amount, txType: dr.txType,
      categoryId: dr.categoryId,
      categoryName: dr.categoryName ?? (dr.txType === 'income' ? 'Income' : 'Uncategorized'),
      accountId: dr.accountId!, accountName: dr.accountName ?? '',
    })
  }

  const advanceTransfer = async (draft: TransferDraft): Promise<Message> => {
    const s = nextTransferStep(draft, state.accounts)
    const amt = inr0(draft.amount)
    if (s.kind === 'ask') {
      if (s.options.length === 0) return { role: 'ai', text: 'A transfer needs two bank or cash accounts. Add another account first.' }
      const sameName = state.accounts.find(a => a.id === draft.toId)?.name
      const text =
        s.reason === 'same' ? `Both sides were ${sameName}. Which account should ${amt} come from?`
        : s.reason === 'ambiguous' ? `Which account did you mean for ${s.side === 'to' ? 'where it goes' : 'where it comes from'}?`
        : s.side === 'to' ? `Which account should ${amt} go to?`
        : `Which account should ${amt} come from?`
      return { role: 'ai', text, optionPrompt: { task: { kind: 'transfer', side: s.side, draft }, options: s.options.map(a => ({ label: a.name, value: a.id })) } }
    }
    try {
      const tx = await onSave({
        transaction_date: localIso(new Date()),
        description: 'Transfer',
        amount: s.amount,
        transaction_type: 'transfer',
        category_id: null,
        from_account_id: s.from.id,
        to_account_id: s.to.id,
      })
      if (!tx) throw new Error('Save failed')
      return {
        role: 'ai',
        text: `Done! Moved ${inr0(s.amount)} from ${s.from.name} to ${s.to.name}. Tap the card to change it.`,
        savedExpense: { description: 'Transfer', amount: s.amount, account: `${s.from.name} → ${s.to.name}`, category: 'Transfer', date: tx.transaction_date, transaction: tx },
      }
    } catch {
      return { role: 'ai', text: "I couldn't record that transfer. Please try again." }
    }
  }

  /** "Someone else" was tapped: the next message is the person's name. */
  const awaitingNameRef = useRef<LoanChoice | null>(null)
  useEffect(() => { if (!open) awaitingNameRef.current = null }, [open])  // closing the sheet abandons the question

  const advanceLoan = async (choice: LoanChoice): Promise<Message> => {
    const { draft, direction, person } = choice
    const lent = direction === 'lent'
    const amt = inr0(draft.amount)
    if (!person) {
      return {
        role: 'ai',
        text: `Who did you ${lent ? 'lend' : 'borrow'} ${amt} ${lent ? 'to' : 'from'}?`,
        optionPrompt: {
          task: { kind: 'loanPerson', choice },
          options: [...personOptions(state.masters ?? [], state.borrowings ?? []).map(n => ({ label: n, value: n })), { label: 'Someone else', value: PICK_OTHER }],
        },
      }
    }
    // Lent & Borrow moves a bank or cash balance, never a card (same as its own form).
    if (!state.accounts.some(a => a.id === draft.accountId && a.is_active)) {
      const banks = state.accounts.filter(a => a.is_active)
      if (banks.length === 0) return { role: 'ai', text: 'Lent & Borrow needs a bank or cash account. Add one first.' }
      return {
        role: 'ai',
        text: `Lent & Borrow records money in a bank or cash account, not a card. Which account did ${amt} ${lent ? 'go out from' : 'come into'}?`,
        optionPrompt: { task: { kind: 'loanAccount', choice }, options: banks.map(a => ({ label: a.name, value: a.id })) },
      }
    }
    try {
      await onAddBorrowing!({
        person_name: person,
        total_amount: draft.amount,
        paid_amount: 0,
        notes: null,
        direction,
        transaction_date: localIso(new Date()),
        repayment_date: null,
      }, true, draft.accountId)
      return { role: 'ai', text: lent
        ? `Done! Recorded ${amt} lent to ${person} from ${draft.accountName} in Lent & Borrow.`
        : `Done! Recorded ${amt} borrowed from ${person} into ${draft.accountName} in Lent & Borrow.` }
    } catch {
      // Keep the buttons so the user can try again or pick the other option.
      return { role: 'ai', text: "I couldn't record that in Lent & Borrow. Please try again.", loanChoice: { ...choice, busy: false } }
    }
  }

  const replaceMessage = (msgIndex: number, msg: Message) => setMessages(m => m.map((x, i) => i !== msgIndex ? x : msg))

  const handleLoanChoice = async (msgIndex: number, choice: LoanChoice, pick: 'entry' | 'loan') => {
    if (choice.busy) return
    setMessages(m => m.map((x, i) => i !== msgIndex || !x.loanChoice ? x : { ...x, loanChoice: { ...x.loanChoice, busy: true } }))
    replaceMessage(msgIndex, pick === 'entry'
      ? await advanceDraft({ ...choice.draft, loan: null })
      : await advanceLoan(choice))
  }

  const handlePick = async (msgIndex: number, prompt: OptionPrompt, value: string) => {
    if (prompt.busy) return
    setMessages(m => m.map((x, i) => i !== msgIndex || !x.optionPrompt ? x : { ...x, optionPrompt: { ...x.optionPrompt, busy: true } }))
    const { task } = prompt
    let next: Message
    if (task.kind === 'entryAccount') {
      const acc = entryAccounts().find(a => a.id === value)
      next = await advanceDraft({ ...task.draft, accountId: value, accountName: acc?.name ?? '' })
    } else if (task.kind === 'entryCategory') {
      const cat = value === PICK_NONE ? null : state.categories.find(c => c.id === value) ?? null
      next = await advanceDraft({ ...task.draft, categoryId: cat?.id ?? null, categoryName: cat?.name ?? null, categoryDecided: true })
    } else if (task.kind === 'transfer') {
      next = await advanceTransfer(task.side === 'to' ? { ...task.draft, toId: value } : { ...task.draft, fromId: value, sameAccount: false })
    } else if (task.kind === 'loanPerson') {
      if (value === PICK_OTHER) {
        awaitingNameRef.current = task.choice
        const lent = task.choice.direction === 'lent'
        next = { role: 'ai', text: `Type the name of the person you ${lent ? 'lent' : 'borrowed'} ${inr0(task.choice.draft.amount)} ${lent ? 'to' : 'from'}.` }
        setTimeout(() => inputRef.current?.focus(), 50)
      } else {
        next = await advanceLoan({ ...task.choice, person: value })
      }
    } else {
      const acc = state.accounts.find(a => a.id === value)
      next = await advanceLoan({ ...task.choice, draft: { ...task.choice.draft, accountId: value, accountName: acc?.name ?? '' } })
    }
    replaceMessage(msgIndex, next)
  }

  const send = async (textOverride?: string) => {
    const text = (textOverride ?? input).trim()
    if (!text || loading) return
    if (!textOverride) setInput('')
    const next: Message[] = [...messages, { role: 'user', text }]
    setMessages(next)
    setLoading(true)
    onBusyChange?.(true)
    setHasContent(false)

    // The reply to "Type the name…" after "Someone else" was tapped. Only the very
    // next message, and only if it looks like a name: "lunch 200" is a new entry.
    const awaitingLoan = awaitingNameRef.current
    awaitingNameRef.current = null
    if (awaitingLoan && looksLikeName(text)) {
      const done = await advanceLoan({ ...awaitingLoan, person: normalizeMasterName(text) })
      setMessages(m => [...m, done])
      setLoading(false); onBusyChange?.(false)
      return
    }

    // Bank SMS — detect before intent classifier to avoid the amount parser grabbing it
    const smsData = parseBankSms(text, state)
    if (smsData) {
      const defaultAccId = smsData.accountId || state.accounts.find(a => a.is_active)?.id || ''
      setMessages(m => [...m, {
        role: 'ai',
        text: '',
        receiptPrompt: {
          description: smsData.description,
          amount: smsData.amount,
          transactionDate: smsData.transactionDate,
          accountId: defaultAccId,
          categoryId: smsData.categoryId,
          categorySuggestion: smsData.categorySuggestion,
          masterId: matchMasterByName(state.masters, smsData.description)?.id ?? null,
          confidence: 'high',
        },
      }])
      setLoading(false); onBusyChange?.(false)
      return
    }

    const allAccObjs = [
      ...state.accounts.filter(a => a.is_active),
      ...(state.credit_cards ?? []),
    ]
    const allAccNames = allAccObjs.map(a => a.name)
    const intent = classifyIntent(text)

    // Find — located by code, never the AI. Runs before the AI expense parse
    // ("find 450" has a digit, so classifyIntent calls it a transaction), after
    // nothing that could claim it except edit/delete and export, which win.
    if (intent !== 'edit' && intent !== 'delete' && classifyFindIntent(text) && !detectMintAction(text, state, d)) {
      await runFind(text)
      setLoading(false); onBusyChange?.(false)
      return
    }

    // Balance on a date — read off the Cash Flow Forecast page's own numbers, no
    // AI. Before the expense parse: "by 5 november" has a digit. A bare date
    // right after such an answer ("5 December") asks again for that date.
    if (intent !== 'edit' && intent !== 'delete') {
      const asked = classifyCfoIntent(text)
      const lastAi = [...messages].reverse().find(m => m.role === 'ai')
      const date = asked?.kind === 'balanceOn' ? asked.date
        : lastAi?.cfoCard?.kind === 'balanceOn' ? parseBareForecastDate(text)
        : null
      if (date) {
        const cfo = buildCfoAnswer({ kind: 'balanceOn', date }, state, d, userId)
        setMessages(m => [...m, { role: 'ai', text: '', cfoCard: cfo.card, actionChips: followUpChips('balanceOn', cfo.snap) }])
        setLoading(false); onBusyChange?.(false)
        return
      }
    }

    // Transfer between two of the user's accounts: read by code, before the
    // expense parse, which can only produce an expense or an income and used to
    // record "transfer 100 from federal to axis" as a ₹100 expense.
    if (intent === 'transaction') {
      const transfer = parseTransferRequest(text, state.accounts, state.credit_cards ?? [])
      if (transfer) {
        const reply: Message = transfer.kind === 'card'
          ? { role: 'ai', text: transfer.side === 'from'
              ? `Moving money from ${transfer.cardName} to a bank account has a fee, so it is recorded with the Transfer to Bank button (the arrows next to Pay Bill) on that card in Credit Cards. I haven't recorded anything.`
              : `Paying ${transfer.cardName} is a card bill payment. Record it with Pay Bill on that card in Credit Cards. I haven't recorded anything.` }
          : await advanceTransfer(transfer.draft)
        setMessages(m => [...m, reply])
        setLoading(false); onBusyChange?.(false)
        return
      }
    }

    const txType = guessTransactionType(text)
    const catNames = txType === 'income'
      ? state.categories.filter(c => c.group_name === INCOME_GROUP).map(c => c.name)
      : state.categories.filter(c => c.group_name !== INCOME_GROUP).map(c => c.name)

    const parsed = intent === 'transaction'
      ? await parseExpenseWithAI(text, catNames, allAccNames, state.groups.map(g => g.name), (n, pct, enf) => onUpdateSettings?.(aiUsagePatch(n, pct, enf)))
      : null

    if (parsed && parsed.amount && parsed.amount > 0) {
      const matchedAccount = parsed.account
        ? allAccObjs.find(a => a.name.toLowerCase() === parsed.account!.toLowerCase())
        : null

      // Whatever isn't clear (account, loan or not, category) is asked as buttons.
      const category = state.categories.find(c => c.name.toLowerCase() === (parsed.category ?? '').toLowerCase())
      const reply = await advanceDraft({
        description: parsed.description ?? text,
        amount: parsed.amount,
        txType,
        categoryId: category?.id ?? null,
        categoryName: category?.name ?? null,
        categoryDecided: !!category,
        accountId: matchedAccount?.id ?? null,
        accountName: matchedAccount?.name ?? null,
        loan: loanAllowed() ? detectLoan(text, parsed.category, state.categories, state.accounts, parsed.merchant) : null,
      })
      setMessages(m => [...m, reply])
      setLoading(false); onBusyChange?.(false)
      return
    }

    // Edit / delete — locate the row over the full history (the same finder as
    // "find"), then confirm. Several equally good rows → ask which one.
    if (intent === 'edit') {
      const parsed = parseEditIntent(text, state.categories)
      if (parsed?.type === 'category_not_found') {
        const available = state.categories.slice(0, 8).map(c => c.name).join(', ')
        setMessages(m => [...m, {
          role: 'ai',
          text: `I couldn't find a category called "${parsed.attempted}". Available categories: ${available}.`,
        }])
      } else if (parsed) {
        const [description, oldAmount, edit]: [string, number | null, Omit<EditPrompt, 'transaction'>] =
          parsed.type === 'amount' ? [parsed.description, parsed.oldAmount, { field: 'amount', newAmount: parsed.newAmount }]
          : parsed.type === 'description' ? [parsed.oldDescription, null, { field: 'description', newDescription: parsed.newDescription }]
          : [parsed.description, null, { field: 'category', newCategoryId: parsed.newCategoryId, newCategoryName: parsed.newCategoryName }]
        await locateAndConfirm(description, oldAmount, { kind: 'edit', edit })
      } else {
        setMessages(m => [...m, {
          role: 'ai',
          text: 'To edit a transaction, try:\n• "change fuel 500 to 300" — update amount\n• "rename tea to Coffee Shop" — rename description\n• "recategorize petrol to Travel" — change category',
        }])
      }
      setLoading(false); onBusyChange?.(false)
      return
    }

    if (intent === 'delete') {
      const parsedDel = parseDeleteIntent(text)
      if (parsedDel) {
        await locateAndConfirm(parsedDel.description, parsedDel.amount, { kind: 'delete' })
      } else {
        setMessages(m => [...m, {
          role: 'ai',
          text: 'To delete a transaction, say something like: "delete tea 20" or "remove petrol 500".',
        }])
      }
      setLoading(false); onBusyChange?.(false)
      return
    }

    // Mint Action — bypass AI entirely for recognized intents (export, etc.)
    const mintAction = detectMintAction(text, state, d)
    if (mintAction) {
      setMessages(m => [...m, { role: 'ai', text: '', actionCard: mintAction }])
      setLoading(false); onBusyChange?.(false)
      return
    }

    // Core money questions → a deterministic CFO card. Balances, liquid cash and
    // "what changed" are answered entirely locally (no AI request, no quota).
    const cfoIntent = classifyCfoIntent(text)
    let context: string
    let placeholder: Message
    // Pace and free-form answers read the history beyond the 200-row window.
    // A question sent the moment the sheet opens (initialMessage) would beat
    // that fetch: wait briefly. Still loading after that → the answer says the
    // totals may be low.
    if (!cfoIntent || cfoIntent.kind === 'pace') {
      for (let waited = 0; historyRef.current.loading && waited < HISTORY_WAIT_MS; waited += 100) {
        await new Promise(r => setTimeout(r, 100))
      }
    }
    const h = historyRef.current
    const historyNow: ContextHistory = { rows: h.transactions, complete: h.complete }
    if (cfoIntent) {
      const cfo = buildCfoAnswer(cfoIntent, state, d, userId, historyNow)
      const chips = followUpChips(cfoIntent.kind, cfo.snap)
      if (cfo.localOnly) {
        setMessages(m => [...m, { role: 'ai', text: '', cfoCard: cfo.card, actionChips: chips }])
        setLoading(false); onBusyChange?.(false)
        return
      }
      context = cfo.context
      placeholder = { role: 'ai', text: '', cfoCard: cfo.card, cfoInsight: true, actionChips: chips }
    } else {
      // No amount found — treat as Q&A (streamed).
      context = buildContext(state, d, classifyContextIntent(text), eventLedger, historyNow)
      // Cards/chips generated immediately from local data; tokens fill the text in.
      placeholder = {
        role: 'ai', text: '',
        summaryCards: buildSummaryCards(state, d, text) ?? undefined,
        actionChips: followUpChips(null, buildCfoSnapshot(state, d)),
      }
    }
    abortRef.current = new AbortController()
    setMessages(m => [...m, placeholder])
    // The card itself is content — don't also show the "Mint is thinking…" row under it.
    if (placeholder.cfoCard) setHasContent(true)

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
    if (!reducedMotion) {
      if (revealTimerRef.current != null) {
        window.clearInterval(revealTimerRef.current)
        revealTimerRef.current = null
      }
      pendingRef.current = ''
      revealedLenRef.current = 0
      streamDoneRef.current = false
      setCursorOn(true)
      revealTimerRef.current = window.setInterval(tick, REVEAL_TICK_MS)
    }

    try {
      const { used, usagePct, enforcing } = await streamChat(
        text,
        // Only role + text reach the model. A local CFO answer has no text, so
        // its headline stands in — the model then knows what was already said.
        // A find card sends its one-line summary, never the rows.
        next.slice(-6).map(m => ({
          role: m.role,
          text: m.text || (m.cfoCard ? cfoHeadline(m.cfoCard) : m.findResult ? findSummary(m.findResult.outcome) : ''),
        })),
        context,
        abortRef.current.signal,
        reducedMotion
          ? (token: string) => {
              setHasContent(true)
              setMessages(m => {
                const copy = [...m]
                copy[copy.length - 1] = { ...copy[copy.length - 1], text: copy[copy.length - 1].text + token }
                return copy
              })
            }
          : (token: string) => { pendingRef.current += token },
      )
      if (used != null) onUpdateSettings?.(aiUsagePatch(used, usagePct ?? undefined, enforcing ?? undefined))

      const chartType = cfoIntent ? null : shouldShowChart(text)
      if (chartType) {
        const chartData = chartType === 'categories' ? buildCategoryChart(state)
          : chartType === 'budget' ? buildBudgetChart(d)
          : buildMonthlyChart(state)
        setMessages(m => {
          const copy = [...m]
          copy[copy.length - 1] = { ...copy[copy.length - 1], chartData }
          return copy
        })
      }
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError'
      if (!isAbort) {
        const code = err instanceof Error ? err.message : ''
        const msg =
          code === 'quota_exceeded' ? 'Mint has reached its daily AI usage limit. Your usage resets tomorrow.'
          : code === 'ai_busy'      ? 'Mint is busy right now — please try that again in a moment.'
          : 'Something went wrong. Please try again.'
        pendingRef.current = msg
        revealedLenRef.current = msg.length
        setHasContent(true)
        setMessages(m => {
          const copy = [...m]
          copy[copy.length - 1] = { ...copy[copy.length - 1], text: msg }
          return copy
        })
      }
    } finally {
      abortRef.current = null
      streamDoneRef.current = true
      if (reducedMotion) { setLoading(false); onBusyChangeRef.current?.(false) }
    }
  }

  // ── Find ────────────────────────────────────────────────────────────────
  const findSeq = useRef(0)

  const txNames = (t: Transaction) => ({
    account: [...state.accounts, ...(state.credit_cards ?? [])]
      .find(a => a.id === (t.from_account_id ?? t.credit_card_id))?.name ?? '',
    category: state.categories.find(cat => cat.id === t.category_id)?.name ?? '',
  })

  /** Answer from the loaded rows at once, then replace it with the full-history
   *  answer. The card is addressed by `findId`, not index. */
  const runFind = async (text: string) => {
    const query = parseFindQuery(text, state, d.financialCycle?.cycleStart)
    if (query.empty) {
      setMessages(m => [...m, {
        role: 'ai',
        text: 'Tell me what to look for, like:\n• "when did I pay the plumber"\n• "find swiggy in August"\n• "find 450 last week"',
      }])
      return
    }
    const loadedCount = state.transactions.length
    const needsDb = !allTransactionsLoaded && !!onSearchTransactions
    const findId = ++findSeq.current
    const local = findIn(state.transactions, state.categories, query, allTransactionsLoaded ? 'complete' : 'local')
    setMessages(m => [...m, { role: 'ai', text: '', findId, findResult: { outcome: local, searching: needsDb, loadedCount } }])
    // The card says "Searching all history…" itself; no "Mint is thinking" under it.
    setHasContent(true)
    if (!needsDb) return
    const outcome = await executeFind(query, state.transactions, state.categories, false, onSearchTransactions)
    setMessages(m => m.map(msg => msg.findId !== findId ? msg : { ...msg, findResult: { outcome, searching: false, loadedCount } }))
  }

  const editConfirm = (t: Transaction, edit: Omit<EditPrompt, 'transaction'>): Message => {
    const { account, category } = txNames(t)
    const found = `Found: "${t.description}" ₹${t.amount.toLocaleString()} · ${t.transaction_date} · ${account || 'Unknown'}`
    const ask = edit.field === 'amount' ? `. Update amount to ₹${edit.newAmount!.toLocaleString()}?`
      : edit.field === 'description' ? `. Rename to "${edit.newDescription}"?`
      : ` (${category || 'Uncategorized'}). Move to ${edit.newCategoryName}?`
    return { role: 'ai', text: found + ask, editPrompt: { transaction: t, ...edit } }
  }

  const deleteConfirm = (t: Transaction): Message => {
    const { account, category } = txNames(t)
    // Either leg of a credit-card-to-bank transfer deletes the pair — say so first.
    const pair = cardTransferParts(t, state.transactions)
    const pairNote = pair
      ? ` This is part of a credit card to bank transfer${pair.transfer ? ` (₹${pair.transfer.amount.toLocaleString()})` : ''}` +
        `${pair.fee ? ` with a ₹${pair.fee.amount.toLocaleString()} processing fee` : ''} — ${pair.fee || t.fee_for ? 'both transactions' : 'it'} will be deleted and the balances restored.`
      : ''
    return {
      role: 'ai',
      text: `Found: "${t.description}" ₹${t.amount.toLocaleString()} · ${t.transaction_date} · ${account || 'Unknown'} · ${category || 'Uncategorized'}.${pairNote} Delete this?`,
      deletePrompt: { transaction: t },
    }
  }

  const confirmFor = (t: Transaction, pick: FindPick): Message =>
    pick.kind === 'edit' ? editConfirm(t, pick.edit) : deleteConfirm(t)

  /** Edit/delete: one best row → the confirm prompt; several tied → "which one?". */
  const locateAndConfirm = async (description: string, amount: number | null, pick: FindPick) => {
    const query = rowQuery(description, amount)
    const outcome = query && await executeFind(query, state.transactions, state.categories, !!allTransactionsLoaded, onSearchTransactions)
    const candidates = outcome ? editCandidates(outcome) : []
    if (!outcome || candidates.length === 0) {
      const scope = outcome?.status === 'local' ? ` in your latest ${state.transactions.length} (couldn't reach full history)` : ''
      setMessages(m => [...m, { role: 'ai', text: `I couldn't find a matching "${description}" transaction${scope}.` }])
    } else if (candidates.length === 1) {
      setMessages(m => [...m, confirmFor(candidates[0], pick)])
    } else {
      setMessages(m => [...m, {
        role: 'ai', text: '', findPick: pick,
        findResult: { outcome: pickOutcome(outcome, candidates), searching: false, loadedCount: state.transactions.length, pick: pick.kind },
      }])
    }
  }

  const handleFindPick = (msgIndex: number, t: Transaction) => {
    setMessages(m => m.map((msg, i) => i !== msgIndex || !msg.findPick ? msg : confirmFor(t, msg.findPick)))
  }

  const handleEditConfirm = async (msgIndex: number, ep: EditPrompt) => {
    try {
      await onUpdate(ep.transaction, {
        transaction_date: ep.transaction.transaction_date,
        description: ep.field === 'description' ? ep.newDescription! : ep.transaction.description,
        amount: ep.field === 'amount' ? ep.newAmount! : ep.transaction.amount,
        transaction_type: ep.transaction.transaction_type,
        category_id: ep.field === 'category' ? ep.newCategoryId! : ep.transaction.category_id,
        from_account_id: ep.transaction.from_account_id ?? ep.transaction.credit_card_id ?? null,
      })
      setHistoryGen(g => g + 1)  // the fetched copy of an older row is now stale

      let text = ''
      if (ep.field === 'amount') {
        text = `Done! Updated "${ep.transaction.description}" from ₹${ep.transaction.amount.toLocaleString()} to ₹${ep.newAmount!.toLocaleString()}.`
      } else if (ep.field === 'description') {
        text = `Done! Renamed "${ep.transaction.description}" to "${ep.newDescription}".`
      } else {
        const oldCat = state.categories.find(c => c.id === ep.transaction.category_id)?.name ?? 'Uncategorized'
        text = `Done! Moved "${ep.transaction.description}" from ${oldCat} to ${ep.newCategoryName}.`
      }
      setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : { role: 'ai', text }))
    } catch (err) {
      // A locked card-to-bank leg is a real answer, not a glitch — say why.
      const locked = isCardTransferLeg(ep.transaction)
      setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : {
        role: 'ai',
        text: locked ? CARD_TRANSFER_LOCKED_MESSAGE : 'Something went wrong updating the transaction. Please try again.',
      }))
      if (!locked) console.error('Mint edit failed:', err)
    }
  }

  const handleEditCancel = (msgIndex: number) => {
    setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : { role: 'ai', text: 'Cancelled. No changes made.' }))
  }

  const handleDeleteConfirm = async (msgIndex: number, dp: DeletePrompt) => {
    try {
      await onDelete(dp.transaction)
      setHistoryGen(g => g + 1)  // the fetched copy of an older row is now gone
      const acc = [...state.accounts, ...(state.credit_cards ?? [])].find(a => a.id === dp.transaction.from_account_id)
      setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : {
        role: 'ai',
        text: `Done! Deleted "${dp.transaction.description}" ₹${dp.transaction.amount.toLocaleString()} from ${acc?.name ?? 'account'}.`,
      }))
    } catch {
      setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : { role: 'ai', text: 'Something went wrong deleting the transaction. Please try again.' }))
    }
  }

  const handleDeleteCancel = (msgIndex: number) => {
    setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : { role: 'ai', text: 'Cancelled. No changes made.' }))
  }

  const updateReceiptPrompt = (msgIndex: number, patch: Partial<ReceiptPrompt>) => {
    setMessages(m => m.map((msg, i) => i !== msgIndex || !msg.receiptPrompt ? msg : {
      ...msg,
      receiptPrompt: { ...msg.receiptPrompt, ...patch },
    }))
  }

  const handleCreateReceiptCategory = async (msgIndex: number, suggestion: { name: string; group: string }) => {
    const newId = await onAddCategory(suggestion.name, suggestion.group)
    updateReceiptPrompt(msgIndex, { categoryId: newId, categorySuggestion: null })
  }

  const handleReceiptSave = async (msgIndex: number, rp: ReceiptPrompt) => {
    setSavingReceiptIdx(msgIndex)
    try {
      const category = state.categories.find(cat => cat.id === rp.categoryId)
      const account = [...state.accounts, ...(state.credit_cards ?? [])].find(a => a.id === rp.accountId)
      const tx = await onSave({
        transaction_date: rp.transactionDate,
        description: rp.description,
        amount: rp.amount,
        transaction_type: 'expense',
        category_id: rp.categoryId,
        from_account_id: rp.accountId,
        master_id: rp.masterId,
      })
      if (!tx) throw new Error('Save failed')
      if (rp.receipt) {
        onUploadReceipt?.(tx.id, rp.receipt)?.catch(err => onReceiptFailed?.(tx, rp.receipt!, err))
      }

      const savedExpense: SavedExpense = {
        description: rp.description, amount: rp.amount,
        account: account?.name ?? '', category: category?.name ?? 'Uncategorized', date: rp.transactionDate,
        transaction: tx,
      }
      setMessages(m => m.map((msg, i) => i !== msgIndex ? msg : {
        role: 'ai',
        text: `Done! Recorded expense "${rp.description}" ₹${rp.amount.toLocaleString()} under ${savedExpense.category} from ${savedExpense.account}.${masterById(state.masters, rp.masterId) ? ` Tagged to ${masterById(state.masters, rp.masterId)!.name}.` : ''}${rp.receipt ? ' Receipt attached.' : ''}`,
        savedExpense,
      }))
    } catch {
      setMessages(m => [...m, { role: 'ai', text: "I couldn't save that transaction. Please try again." }])
    }
    setSavingReceiptIdx(null)
  }

  const handleGrabStart = (e: React.TouchEvent) => { dragStartY.current = e.touches[0].clientY }
  const handleGrabMove = (e: React.TouchEvent) => {
    if (dragStartY.current === null) return
    const delta = e.touches[0].clientY - dragStartY.current
    if (delta > 0) setDragY(delta)
  }
  const handleGrabEnd = () => {
    if (dragY > 100) onClose()
    setDragY(0)
    dragStartY.current = null
  }

  return (
    <div inert={!open} style={{ position: 'fixed', inset: 0, zIndex: 200, pointerEvents: open ? 'auto' : 'none', touchAction: open ? 'none' : 'auto' }}>
      <div
        onClick={onClose}
        style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.6)', opacity: open ? 1 : 0, transition: 'opacity 0.3s' }}
      />
      <div style={{
        position: 'absolute', left: 0, right: 0, bottom: open ? keyboardH : 0,
        background: c.surface,
        borderTopLeftRadius: 28, borderTopRightRadius: 28,
        display: 'flex', flexDirection: 'column',
        height: '82svh',
        transform: open ? `translateY(${dragY}px)` : 'translateY(115%)',
        transition: dragY > 0 ? 'none' : 'transform 0.34s cubic-bezier(0.32,0.72,0,1)',
        boxShadow: '0 -10px 40px rgba(0,0,0,0.18)',
      }}>
        {/* Drag handle */}
        <div
          onTouchStart={handleGrabStart}
          onTouchMove={handleGrabMove}
          onTouchEnd={handleGrabEnd}
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '10px 18px 0', touchAction: 'none', cursor: 'grab' }}
        >
          <div style={{ width: 40, height: 5, borderRadius: 999, background: c.faint, marginBottom: 14 }} />
          <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ width: 30, height: 30, borderRadius: 8, overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <img src="/mint-ai-logo.svg" width="30" height="30" alt="Mint" />
              </div>
              <span style={{ font: '800 17px Plus Jakarta Sans', letterSpacing: '-0.02em', display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ color: '#16C98A' }}>Mint</span>
                <span style={{ font: '700 7px Plus Jakarta Sans', color: '#F97316', background: '#F9731622', borderRadius: 4, padding: '1px 4px', letterSpacing: '0.05em' }}>BETA</span>
                <span style={{ color: 'inherit' }}>Chat</span>
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {messages.length > 1 && (
                <button
                  onClick={() => setMessages([{ role: 'ai', text: 'Hey! Ask me anything about your finances.' }])}
                  style={{ height: 32, borderRadius: 999, background: c.surface2, border: 'none', padding: '0 12px', font: '600 11px Plus Jakarta Sans', color: c.muted, cursor: 'pointer' }}
                >
                  Clear
                </button>
              )}
              <button
                onClick={onClose}
                style={{ width: 32, height: 32, borderRadius: 999, background: c.surface2, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={c.sub} strokeWidth="2.5" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          </div>
        </div>

        {/* Messages */}
        <div
          ref={scrollContainerRef}
          onDragOver={e => { e.preventDefault(); setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => {
            e.preventDefault()
            setDragOver(false)
            const file = Array.from(e.dataTransfer.files).find(f => f.type.startsWith('image/'))
            if (file) handleReceiptImage(file)
          }}
          onScroll={() => {
            const el = scrollContainerRef.current
            if (el) nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
          }}
          style={{
            flex: 1, overflowY: 'auto', overscrollBehavior: 'contain', touchAction: 'pan-y', padding: '0 16px', display: 'flex', flexDirection: 'column', gap: 10,
            border: dragOver ? `2px dashed ${c.accent}` : '2px dashed transparent',
            transition: 'border-color 0.15s',
          }}
        >
          <div style={{ flex: 1 }} />
          {messages.map((m, i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: m.role === 'user' ? 'flex-end' : 'flex-start', gap: 6 }}>
              {m.actionCard && (
                <ActionCard action={m.actionCard} onAction={handleMintAction} c={c} />
              )}
              {m.findResult && (
                <div style={{ width: 'min(92%, 640px)' }}>
                  <FindResultCard
                    c={c}
                    data={m.findResult}
                    names={txNames}
                    onOpen={t => onEditTransaction?.(t)}
                    onPick={t => handleFindPick(i, t)}
                    onViewAll={onViewAllTransactions && (() => onViewAllTransactions(m.findResult!.outcome.query.filters))}
                  />
                </div>
              )}
              {m.warning ? (
                <div style={{
                  maxWidth: '82%', display: 'flex', alignItems: 'flex-start', gap: 10,
                  background: '#FEF3C7', border: '1px solid #FCD34D',
                  borderRadius: '18px 18px 18px 4px', padding: '12px 16px',
                }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#D97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: 2 }}>
                    <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                    <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
                  </svg>
                  <span style={{ font: '500 13px Plus Jakarta Sans', color: '#92400E', lineHeight: 1.6 }}>{m.text}</span>
                </div>
              ) : (
              m.role === 'ai' && !m.text && !m.cfoCard ? null : <div style={{
                maxWidth: m.role === 'user' ? '82%' : 'min(90%, 640px)',
                // A CFO card is a structured panel — let it use the full bubble width.
                width: m.cfoCard ? 'min(92%, 640px)' : undefined,
                boxSizing: 'border-box',
                background: m.role === 'user' ? c.accent : c.surface2,
                color: m.role === 'user' ? '#fff' : c.ink,
                borderRadius: m.role === 'user' ? '18px 18px 4px 18px' : '18px 18px 18px 4px',
                padding: m.role === 'user' ? '10px 14px' : '14px 16px',
                border: m.role === 'ai' ? `1px solid ${c.faint}` : 'none',
              }}>
                {m.role === 'user' ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {m.imagePreviewUrl && (
                      <img src={m.imagePreviewUrl} alt="Uploaded receipt" style={{ width: 40, height: 40, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }} />
                    )}
                    <span style={{ font: '500 14px Plus Jakarta Sans', lineHeight: 1.5 }}>{m.text}</span>
                  </div>
                ) : m.cfoCard ? (
                  <CfoCard
                    card={m.cfoCard}
                    c={c}
                    insight={m.text}
                    insightPending={i === messages.length - 1 && loading}
                    withInsight={!!m.cfoInsight}
                    cursor={i === messages.length - 1 && cursorOn && hasContent && m.text ? renderCursor(loading, c) : undefined}
                  />
                ) : (
                  <>
                    {renderRichText(
                      m.text, c,
                      expandedMessages.has(i),
                      () => setExpandedMessages(s => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n }),
                      m.summaryCards,
                    )}
                    {i === messages.length - 1 && cursorOn && hasContent && renderCursor(loading, c)}
                  </>
                )}
              </div>
              )
              }
              {/* Follow-up chips — below the AI bubble, once the answer has finished */}
              {m.role === 'ai' && !m.warning && m.actionChips && m.actionChips.length > 0 && !(i === messages.length - 1 && loading) && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxWidth: 'min(92%, 640px)' }}>
                  {m.actionChips.map(chip => (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() => {
                        if (chip.prefill) {
                          setInput(chip.q)
                          setTimeout(() => inputRef.current?.focus(), 50)
                        } else {
                          send(chip.q)
                        }
                      }}
                      style={{
                        height: 30, padding: '0 12px', borderRadius: 999,
                        background: c.surface2, border: `1px solid ${c.faint}`,
                        font: '500 12px Plus Jakarta Sans', color: c.sub,
                        display: 'flex', alignItems: 'center', cursor: 'pointer',
                      }}
                    >{chip.label}</button>
                  ))}
                </div>
              )}
              {m.savedExpense && (
                <div
                  onClick={() => onEditTransaction?.(m.savedExpense!.transaction)}
                  style={{
                    background: c.goodSoft, border: `1.5px solid ${c.good}33`,
                    borderRadius: 14, padding: '10px 14px',
                    display: 'flex', alignItems: 'center', gap: 10, maxWidth: '82%',
                    cursor: onEditTransaction ? 'pointer' : 'default',
                  }}
                >
                  <div style={{ width: 28, height: 28, borderRadius: 999, background: c.good, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  </div>
                  <div>
                    <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink }}>{m.savedExpense.description} · ₹{m.savedExpense.amount.toLocaleString()}</div>
                    <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>{m.savedExpense.category} · {m.savedExpense.account}</div>
                  </div>
                </div>
              )}
              {m.editPrompt && (
                <div style={{ display: 'flex', gap: 8, maxWidth: '82%' }}>
                  <button
                    onClick={() => handleEditConfirm(i, m.editPrompt!)}
                    style={{ flex: 1, height: 36, borderRadius: 10, background: c.accent, border: 'none', font: '600 13px Plus Jakarta Sans', color: '#fff', cursor: 'pointer' }}
                  >
                    Yes, update
                  </button>
                  <button
                    onClick={() => handleEditCancel(i)}
                    style={{ flex: 1, height: 36, borderRadius: 10, background: c.surface2, border: 'none', font: '600 13px Plus Jakarta Sans', color: c.sub, cursor: 'pointer' }}
                  >
                    Cancel
                  </button>
                </div>
              )}
              {m.optionPrompt && (() => {
                const op = m.optionPrompt
                return (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, maxWidth: '82%' }}>
                    {op.options.map(o => {
                      const fallback = o.value === PICK_NONE || o.value === PICK_OTHER
                      return (
                        <button
                          key={o.value}
                          disabled={op.busy}
                          onClick={() => handlePick(i, op, o.value)}
                          style={{
                            minHeight: 36, padding: '8px 14px', borderRadius: 10,
                            background: fallback ? 'transparent' : c.surface2,
                            border: fallback ? `1.5px dashed ${c.muted}66` : 'none',
                            color: fallback ? c.sub : c.ink, font: '600 13px Plus Jakarta Sans',
                            cursor: op.busy ? 'default' : 'pointer', opacity: op.busy ? 0.6 : 1,
                          }}
                        >
                          {o.label}
                        </button>
                      )
                    })}
                  </div>
                )
              })()}
              {m.loanChoice && (() => {
                const lc = m.loanChoice
                const btn = (primary: boolean): React.CSSProperties => ({
                  flex: 1, minHeight: 36, padding: '8px 10px', borderRadius: 10, border: 'none',
                  background: primary ? c.accent : c.surface2, color: primary ? '#fff' : c.sub,
                  font: '600 13px Plus Jakarta Sans', cursor: lc.busy ? 'default' : 'pointer', opacity: lc.busy ? 0.6 : 1,
                })
                return (
                  <div style={{ display: 'flex', gap: 8, maxWidth: '82%' }}>
                    <button disabled={lc.busy} onClick={() => handleLoanChoice(i, lc, 'entry')} style={btn(false)}>
                      {lc.draft.txType === 'income' ? 'Record as income' : 'Record as an expense'}
                    </button>
                    <button disabled={lc.busy} onClick={() => handleLoanChoice(i, lc, 'loan')} style={btn(true)}>
                      Record in Lent &amp; Borrow
                    </button>
                  </div>
                )
              })()}
              {m.deletePrompt && (
                <div style={{ display: 'flex', gap: 8, maxWidth: '82%' }}>
                  <button
                    onClick={() => handleDeleteConfirm(i, m.deletePrompt!)}
                    style={{ flex: 1, height: 36, borderRadius: 10, background: '#EF4444', border: 'none', font: '600 13px Plus Jakarta Sans', color: '#fff', cursor: 'pointer' }}
                  >
                    Yes, delete
                  </button>
                  <button
                    onClick={() => handleDeleteCancel(i)}
                    style={{ flex: 1, height: 36, borderRadius: 10, background: c.surface2, border: 'none', font: '600 13px Plus Jakarta Sans', color: c.sub, cursor: 'pointer' }}
                  >
                    Cancel
                  </button>
                </div>
              )}
              {m.receiptPrompt && (() => {
                const rp = m.receiptPrompt
                const accs = state.accounts.filter(a => a.is_active)
                const ccs = state.credit_cards ?? []
                const allAccs = [...accs, ...ccs]
                const saving = savingReceiptIdx === i
                const rowStyle: React.CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 0', gap: 10 }
                const labelStyle: React.CSSProperties = { font: '500 12px Plus Jakarta Sans', color: c.muted, flexShrink: 0 }
                const valueStyle: React.CSSProperties = { font: '700 13px Plus Jakarta Sans', color: c.ink }
                const editableStyle: React.CSSProperties = {
                  font: '700 12px Plus Jakarta Sans', color: c.ink, background: c.surface2,
                  border: `1px solid ${c.faint}`, borderRadius: 8, padding: '4px 6px', outline: 'none',
                  textAlign: 'right', minWidth: 0,
                }
                return (
                  <div style={{ maxWidth: '92%', width: '100%', background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 16, padding: '12px 14px' }}>
                    {!rp.receipt && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <Info size={13} color={c.accent} strokeWidth={2.2} />
                        <span style={{ font: '600 12px Plus Jakarta Sans', color: c.accent }}>From bank SMS</span>
                      </div>
                    )}
                    {rp.receipt && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                        <Camera size={13} color={c.accent} strokeWidth={2.2} />
                        <span style={{ font: '600 12px Plus Jakarta Sans', color: c.accent }}>From receipt photo</span>
                      </div>
                    )}
                    {/* "Description", not "Merchant": a receipt's text now names what
                        was bought. The merchant, when a saved one matched, is shown
                        on its own row since that is what gets tagged. */}
                    <div style={rowStyle}>
                      <span style={labelStyle}>Description</span>
                      <input
                        type="text"
                        value={rp.description}
                        onChange={e => updateReceiptPrompt(i, { description: e.target.value })}
                        style={{ ...editableStyle, flex: 1 }}
                      />
                    </div>
                    {masterById(state.masters, rp.masterId) && (
                      <div style={rowStyle}>
                        <span style={labelStyle}>Merchant</span>
                        <span style={{ ...valueStyle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                          {masterById(state.masters, rp.masterId)!.name}
                        </span>
                      </div>
                    )}
                    <div style={rowStyle}>
                      <span style={labelStyle}>Amount</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span style={valueStyle}>₹</span>
                        <input
                          type="number"
                          inputMode="decimal"
                          value={rp.amount}
                          onChange={e => updateReceiptPrompt(i, { amount: round2(Math.max(0, Number(e.target.value) || 0)) })}
                          style={{ ...editableStyle, width: 90 }}
                        />
                      </div>
                    </div>
                    <div style={rowStyle}>
                      <span style={labelStyle}>Date</span>
                      <input
                        type="date"
                        value={rp.transactionDate}
                        onChange={e => updateReceiptPrompt(i, { transactionDate: e.target.value })}
                        style={editableStyle}
                      />
                    </div>
                    <div style={rowStyle}>
                      <span style={labelStyle}>Category</span>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, minWidth: 0 }}>
                        {rp.categorySuggestion && (
                          <button
                            type="button"
                            onClick={() => handleCreateReceiptCategory(i, rp.categorySuggestion!)}
                            style={{ border: `1.5px dashed ${c.accent}`, background: c.accentSoft, borderRadius: 8, padding: '3px 8px', font: '600 11px Plus Jakarta Sans', color: c.accent, cursor: 'pointer' }}
                          >
                            + Create "{rp.categorySuggestion.name}"
                          </button>
                        )}
                        <CategorySelect
                          value={rp.categoryId ?? ''}
                          onChange={v => updateReceiptPrompt(i, { categoryId: v || null, categorySuggestion: null })}
                          state={state}
                          onAddCategory={onAddCategory}
                          includeEmpty
                          emptyLabel="Uncategorized"
                          style={editableStyle}
                        />
                      </div>
                    </div>
                    <div style={rowStyle}>
                      <span style={labelStyle}>Account</span>
                      {allAccs.length > 1 ? (
                        <select
                          value={rp.accountId}
                          onChange={e => updateReceiptPrompt(i, { accountId: e.target.value })}
                          style={editableStyle}
                        >
                          <optgroup label="Bank / Cash">
                            {accs.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                          </optgroup>
                          {ccs.length > 0 && (
                            <optgroup label="Credit Cards">
                              {ccs.map(cc => <option key={cc.id} value={cc.id}>{cc.name}</option>)}
                            </optgroup>
                          )}
                        </select>
                      ) : (
                        <span style={valueStyle}>{allAccs[0]?.name ?? '—'}</span>
                      )}
                    </div>
                    {rp.confidence === 'low' && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, font: '600 11px Plus Jakarta Sans', color: '#D97706', marginTop: 6 }}>
                        <AlertTriangle size={12} color="#D97706" strokeWidth={2.5} style={{ flexShrink: 0 }} />
                        Low confidence — please review before saving.
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => handleReceiptSave(i, rp)}
                      disabled={saving || !rp.accountId}
                      style={{
                        width: '100%', height: 36, borderRadius: 10, border: 'none', marginTop: 10,
                        background: (saving || !rp.accountId) ? c.faint : c.accent,
                        font: '700 13px Plus Jakarta Sans', color: '#fff',
                        cursor: (saving || !rp.accountId) ? 'default' : 'pointer',
                      }}
                    >
                      {saving ? 'Saving…' : !rp.accountId ? 'Add an account first' : 'Save Transaction'}
                    </button>
                  </div>
                )
              })()}
              {m.chartData && (
                <div style={{ maxWidth: '92%', background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 16, padding: '12px 14px' }}>
                  {m.chartData.type === 'categories' && (() => {
                    const cd = m.chartData as Extract<ChartData, { type: 'categories' }>
                    return (
                    <>
                      <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, marginBottom: 10, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
                        Spending this month · ₹{cd.total.toLocaleString()}
                      </div>
                      {cd.items.map((item, idx) => (
                        <div key={idx} style={{ marginBottom: idx < cd.items.length - 1 ? 9 : 0 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                            <span style={{ font: '500 12px Plus Jakarta Sans', color: c.sub }}>{item.name}</span>
                            <span style={{ font: '700 12px Plus Jakarta Sans', color: c.ink }}>₹{item.amount.toLocaleString()}</span>
                          </div>
                          <div style={{ height: 5, background: c.faint, borderRadius: 3, overflow: 'hidden' }}>
                            <div style={{ height: '100%', width: `${item.pct}%`, background: item.color, borderRadius: 3 }} />
                          </div>
                        </div>
                      ))}
                    </>
                    )
                  })()}
                  {m.chartData.type === 'budget' && (() => {
                    const pct = m.chartData.budget > 0 ? Math.round((m.chartData.spent / m.chartData.budget) * 100) : 0
                    const over = m.chartData.spent > m.chartData.budget
                    return (
                      <>
                        <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, marginBottom: 10, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Weekly Budget</div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                          <span style={{ font: '500 12px Plus Jakarta Sans', color: c.sub }}>Spent</span>
                          <span style={{ font: '700 12px Plus Jakarta Sans', color: over ? '#EF4444' : c.ink }}>₹{m.chartData.spent.toLocaleString()} / ₹{m.chartData.budget.toLocaleString()}</span>
                        </div>
                        <div style={{ height: 8, background: c.faint, borderRadius: 4, overflow: 'hidden' }}>
                          <div style={{ height: '100%', width: `${Math.min(100, pct)}%`, background: over ? '#EF4444' : '#16C98A', borderRadius: 4, transition: 'width 0.4s ease' }} />
                        </div>
                        <div style={{ font: '500 11px Plus Jakarta Sans', color: over ? '#EF4444' : c.muted, marginTop: 5, textAlign: 'right' }}>
                          {pct}% used{over ? ` · ₹${(m.chartData.spent - m.chartData.budget).toLocaleString()} over` : ''}
                        </div>
                      </>
                    )
                  })()}
                  {m.chartData.type === 'monthly' && (() => {
                    const max = Math.max(m.chartData.thisMonth, m.chartData.lastMonth, m.chartData.income, 1)
                    const diff = m.chartData.lastMonth > 0 ? Math.round(((m.chartData.thisMonth - m.chartData.lastMonth) / m.chartData.lastMonth) * 100) : null
                    const rows = [
                      { label: 'This month', amount: m.chartData.thisMonth, color: '#3B82F6' },
                      { label: 'Last month', amount: m.chartData.lastMonth, color: '#94A3B8' },
                      ...(m.chartData.income > 0 ? [{ label: 'Income (this month)', amount: m.chartData.income, color: '#16C98A' }] : []),
                    ]
                    return (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                          <span style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Monthly Comparison</span>
                          {diff !== null && (
                            <span style={{ font: '600 11px Plus Jakarta Sans', color: diff > 0 ? '#EF4444' : '#16C98A' }}>
                              {diff > 0 ? '+' : ''}{diff}% vs last month
                            </span>
                          )}
                        </div>
                        {rows.map((row, idx) => (
                          <div key={idx} style={{ marginBottom: idx < rows.length - 1 ? 9 : 0 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                              <span style={{ font: '500 12px Plus Jakarta Sans', color: c.sub }}>{row.label}</span>
                              <span style={{ font: '700 12px Plus Jakarta Sans', color: c.ink }}>₹{row.amount.toLocaleString()}</span>
                            </div>
                            <div style={{ height: 5, background: c.faint, borderRadius: 3, overflow: 'hidden' }}>
                              <div style={{ height: '100%', width: `${Math.round((row.amount / max) * 100)}%`, background: row.color, borderRadius: 3 }} />
                            </div>
                          </div>
                        ))}
                      </>
                    )
                  })()}
                </div>
              )}
            </div>
          ))}
          {loading && (extractingReceipt || !hasContent) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <MintAnimation variant="thinking" size={38} style={{ borderRadius: 9, flexShrink: 0 }} />
              <div style={{
                background: c.surface2, borderRadius: '18px 18px 18px 4px',
                padding: '10px 14px', font: '500 14px Plus Jakarta Sans', color: c.muted,
              }}>
                {extractingReceipt ? 'Reading receipt…' : 'Mint is thinking…'}
              </div>
            </div>
          )}
          <div ref={bottomRef} style={{ height: 8 }} />
        </div>

        {/* Suggestion chips */}
        {messages.length <= 1 && (
          <div style={{ padding: '8px 14px 4px', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {[
              // The core CFO questions first — each answers with a deterministic card.
              { label: 'Financial status', q: "What's my current financial status?" },
              { label: 'Funding gap', q: CFO_QUESTIONS.gap },
              { label: 'Money I have', q: 'How much money do I actually have?' },
              { label: 'Upcoming bills', q: CFO_QUESTIONS.upcoming },
              { label: 'Free money', q: CFO_QUESTIONS.free },
              { label: 'This week', q: CFO_QUESTIONS.weekly },
              { label: 'Affordability', q: CFO_QUESTIONS.afford },
              { label: 'What changed?', q: 'What changed since my last check?' },
              { label: 'My financial story', q: "Give me my financial story this month — where did my money go, what's recoverable, and how am I actually doing?" },
              { label: 'Who owes me?', q: 'Who owes me money and how much in total? When might I get it back?' },
              { label: 'My investments', q: 'Show me a summary of my savings and investments and how they are progressing.' },
            ].map(({ label, q }) => (
              <button
                key={q}
                onClick={() => { setInput(q); setTimeout(() => { inputRef.current?.focus(); }, 50) }}
                style={{
                  border: `1.5px solid ${c.faint}`, background: c.surface2,
                  borderRadius: 999, padding: '7px 13px',
                  font: '500 12px Plus Jakarta Sans', color: c.sub,
                  cursor: 'pointer', whiteSpace: 'nowrap',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Receipt tip — shown until dismissed, once per user */}
        {showReceiptTip && (
          <div style={{ padding: '0 14px 8px' }}>
            <div style={{
              background: c.accentSoft, border: `1px solid ${c.accent}33`, borderRadius: 12, padding: '10px 12px',
            }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <Sparkles size={14} color={c.accent} style={{ flexShrink: 0, marginTop: 1 }} />
                <div style={{ flex: 1 }}>
                  <div style={{ font: '700 12px Plus Jakarta Sans', color: c.ink, marginBottom: 2 }}>Add receipts, fast</div>
                  <div style={{ font: '500 11.5px Plus Jakarta Sans', color: c.muted, lineHeight: 1.5 }}>
                    Paste a screenshot, drag & drop an image here, or tap the camera icon below — Mint reads the receipt and adds the transaction for you.
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                <button
                  type="button"
                  onClick={onDismissReceiptTip}
                  style={{ background: 'none', border: 'none', color: c.accent, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', padding: '4px 6px' }}
                >
                  Got it
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Input */}
        <div style={{
          padding: `12px 12px ${keyboardH > 0 ? '12px' : 'calc(18px + env(safe-area-inset-bottom, 0px))'}`,
          borderTop: `1px solid ${c.faint}`,
          display: 'flex', gap: 6, alignItems: 'center', background: c.surface,
        }}>
          <input
            ref={inputRef}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && send()}
            onPaste={handleChatPaste}
            placeholder={chatListening ? 'Listening…' : 'Ask about your finances…'}
            enterKeyHint="send"
            style={{
              flex: 1, minWidth: 0, border: `1.5px solid ${chatListening ? '#EF4444' : c.faint}`,
              background: c.surface2, borderRadius: 22, padding: '11px 16px',
              font: '500 14px Plus Jakarta Sans', color: c.ink, outline: 'none',
              transition: 'border-color 0.2s',
            }}
          />
          <input
            ref={receiptFileRef}
            type="file"
            accept="image/*"
            onChange={handleReceiptFileInput}
            style={{ display: 'none' }}
          />
          <button
            type="button"
            onClick={() => receiptFileRef.current?.click()}
            disabled={loading}
            aria-label="Attach receipt photo"
            style={{
              width: 42, height: 42, borderRadius: 999, border: 'none',
              background: c.surface2,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: loading ? 'default' : 'pointer', flexShrink: 0,
              opacity: loading ? 0.5 : 1,
            }}
          >
            <Camera size={17} color={c.sub} />
          </button>
          {SpeechRec && (
            <button
              onPointerDown={e => { e.preventDefault(); chatListening ? stopChatVoice() : startChatVoice() }}
              aria-label={chatListening ? 'Stop recording' : 'Speak'}
              style={{
                width: 42, height: 42, borderRadius: 999, border: 'none',
                background: chatListening ? '#EF4444' : c.surface2,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer', flexShrink: 0,
                boxShadow: chatListening ? '0 0 0 5px #EF444430, 0 0 0 10px #EF444415' : 'none',
                transition: 'background 0.15s, box-shadow 0.2s',
              }}
            >
              {chatListening ? (
                <div style={{ display: 'flex', gap: 2.5, alignItems: 'center' }}>
                  {[0, 0.14, 0.28, 0.42].map((delay, i) => (
                    <div key={i} style={{
                      width: 3, height: 14, borderRadius: 2, background: '#fff',
                      transformOrigin: 'center',
                      animation: 'voiceBar 0.7s ease-in-out infinite',
                      animationDelay: `${delay}s`,
                    }} />
                  ))}
                </div>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={c.sub} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="2" width="6" height="11" rx="3"/>
                  <path d="M5 10a7 7 0 0 0 14 0"/>
                  <line x1="12" y1="19" x2="12" y2="22"/>
                  <line x1="8" y1="22" x2="16" y2="22"/>
                </svg>
              )}
            </button>
          )}
          <button
            onClick={() => send()}
            disabled={!input.trim() || loading}
            style={{
              width: 42, height: 42, borderRadius: 999, border: 'none',
              background: input.trim() && !loading ? c.accent : c.faint,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: input.trim() && !loading ? 'pointer' : 'default',
              flexShrink: 0, transition: 'background 0.2s',
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="22" y1="2" x2="11" y2="13" />
              <polygon points="22 2 15 22 11 13 2 9 22 2" />
            </svg>
          </button>
        </div>
      </div>

    </div>
  )
}
