import { useEffect, useRef, useState, useMemo } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { zodResolver } from '@hookform/resolvers/zod'
import { useTheme } from '@/lib/theme-context'
import { fmt, localIso, localTime, round2, selectOnFocus } from '@/lib/utils'
import { Glyph } from './Glyph'
import { CategorySelect } from './CategorySelect'
import { MasterSelect } from './MasterSelect'
import { matchMasterByName, normalizeMasterName, isMasterTaggable, MASTER_TYPE_LABEL, findMasterMentioned, masterById, splitMerchantPhrase, stripMerchantMention } from '@/lib/masters'
import { planPrefill, normalizeDescription, type Suggestion, type SuggestionRow } from '@/lib/quick-suggest'
import { useQuickSuggestions } from '@/hooks/useQuickSuggestions'
import { DescriptionSuggestions } from './DescriptionSuggestions'
import { AmountOperatorRow } from './AmountOperatorRow'
import { QuickAmountBody } from './QuickAmountSheet'
import { ReceiptField } from './ReceiptField'
import { MintAnimation } from './MintAnimation'
import { useReceiptAttach } from '@/hooks/useReceiptAttach'
import { receiptDescription } from '@/lib/receipt'
import { MoreOptions } from './MoreOptions'
import { Camera, Clock, CloudOff, Sparkles, Undo2, X } from 'lucide-react'
import type { PickedReceipt } from '@/lib/imageCompress'
import { SplitLegsEditor } from './SplitLegsEditor'
import { isSplitValid, splitHint } from '@/lib/splitGroups'
import type { AppState, Transaction, TransactionType, Category, SplitLegInput, Settings, Master } from '@/types'
import type { MasterFormValues } from '@/features/masters/components/MasterFormSheet'
import { MASTER_TYPES } from '@/types'
import { parseExpenseWithAI, aiUsagePatch, type AIReceiptExtraction } from '@/lib/gemini'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { INCOME_GROUP, TRANSFER_GROUP, BORROWING_GROUP } from '@/lib/constants'
import { findCategoryMatches, guessCategory, findHistoricalCategory } from '@/lib/categorize'
import { LinkReimbursementSheet } from './LinkReimbursementSheet'
import { EmergencyUseField } from './EmergencyUseField'
import { emergencyFundErrorText, type EmergencyFundResult } from '@/lib/emergency-fund'
import { ShareWithHouseholdField } from '@/features/household/components/ShareWithHouseholdField'
import { matchHouseholdCategory, shareBlock, ShareNotConfirmedError, SHARE_BLOCK_TEXT, type HouseholdShareContext } from '@/features/household/lib/share'

const schema = z.object({
  date: z.string().min(1),
  time: z.string(),
  description: z.string().min(1, 'Description required'),
  amount: z.number().positive('Amount must be positive'),
  category_id: z.string(),
  from_account_id: z.string().min(1),
})
type FormValues = z.infer<typeof schema>

const STRIP_WORDS = new Set([
  'from', 'for', 'at', 'in', 'on', 'to', 'the', 'a', 'an', 'by', 'via', 'with', 'using', 'through', 'of',
  'bought', 'purchased', 'paid', 'spent', 'got', 'buy', 'get', 'paying',
  'rs', 'inr', 'rupees', 'rupee',
])

function parseSmartInput(
  text: string,
  accounts: { id: string; name: string }[],
  categories: Category[]
): { description: string; amount: number | null; accountId: string | null; categoryId: string | null; merchant: string | null } {
  const tokens = text.trim().split(/\s+/)
  let amount: number | null = null
  let amountIdx = -1
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^₹/, '')
    const n = parseFloat(t)
    if (!isNaN(n) && n > 0) { amount = n; amountIdx = i; break }
  }
  const remaining = tokens.filter((_, i) => i !== amountIdx)
  let accountId: string | null = null
  let accountIdx = -1
  for (let i = 0; i < remaining.length; i++) {
    const token = remaining[i].toLowerCase()
    const match = accounts.find(a =>
      a.name.toLowerCase().split(/\s+/).some(w => w.startsWith(token)) ||
      a.name.toLowerCase().includes(token)
    )
    if (match) { accountId = match.id; accountIdx = i; break }
  }
  // An explicit "at / @ / from <merchant>" is split off before filler words go,
  // since "at" and "from" are themselves filler (masters.ts splitMerchantPhrase).
  const { descTokens: beforeMerchant, merchant } = splitMerchantPhrase(remaining.filter((_, i) => i !== accountIdx))
  const descTokens = beforeMerchant.filter(t => !STRIP_WORDS.has(t.toLowerCase()))
  const description = descTokens.join(' ')
  const categoryId = description ? guessCategory(description, categories) : null
  return { description, amount, accountId, categoryId, merchant }
}

interface FABProps { onClick: () => void }

export function FAB({ onClick }: FABProps) {
  const c = useTheme()
  return (
    <button
      onClick={onClick}
      aria-label="Quick add"
      data-tour="fab"
      style={{
        position: 'absolute', right: 18, bottom: 26, zIndex: 40,
        width: 60, height: 60, borderRadius: 999, border: 'none', cursor: 'pointer',
        background: c.accent, color: '#fff',
        boxShadow: `0 8px 22px ${c.accent}66, 0 2px 6px rgba(0,0,0,0.2)`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
    >
      <Glyph name="plus" color="#fff" size={26} />
    </button>
  )
}

/** What a failed shared save tells the user. The shared save is atomic, so every
 *  server refusal means nothing was saved; an unanswered one may have been. */
function shareErrorText(err: unknown): string {
  if (err instanceof ShareNotConfirmedError) return err.message
  const e = err as { code?: string; message?: string } | null
  if (e?.code === 'PT409') return 'This may already be saved with different details. Check your transactions before saving again.'
  if (e?.message === 'guest_not_allowed') return 'Save your account to share with a household. Nothing was saved.'
  if (e?.code?.startsWith('PT') && e.message) return `${e.message} Nothing was saved.`
  return 'Couldn’t save. Nothing was saved — try again.'
}

interface QuickAddSheetProps {
  open: boolean
  onClose: () => void
  onSave: (
    data: Omit<Transaction, 'id' | 'created_at' | 'to_account_id' | 'notes'> & { to_account_id?: string | null },
    /** Set only when "Share with Household" is on (see HouseholdShareContext). */
    share?: { id: string; householdCategoryId: string },
    /** emergencyFollowUp: "Paid from emergency fund" will be applied right after
     *  this save (onEmergencyUse), so the budget-alert check waits for it. */
    opts?: { emergencyFollowUp?: boolean },
  ) => Promise<Transaction | undefined>
  /** Saves one expense funded by several accounts. Absent = split mode unavailable. */
  onSaveSplit?: (
    form: { transaction_date: string; transaction_time?: string | null; description: string; amount: number; category_id: string | null; master_id?: string | null },
    legs: SplitLegInput[],
  ) => Promise<Transaction[]>
  state: AppState
  onAddCategory: (name: string, group_name: string) => Promise<string>
  autopilotEnabled?: boolean
  trackBorrowings?: boolean
  onUpdateSettings?: (patch: Partial<Settings>) => void
  onBusyChange?: (busy: boolean) => void
  defaultTxType?: 'expense' | 'income' | 'transfer'
  defaultCategoryId?: string | null
  /** Preselects this account (the income's account, or the transfer's From) —
   *  the Accounts card's per-account Income / Transfer buttons. */
  defaultAccountId?: string | null
  defaultEventId?: string | null
  defaultMasterId?: string | null
  onAddMaster: (form: MasterFormValues) => Promise<Master | undefined>
  /** Opens straight into reimbursement mode against this expense — the reverse
   *  entry point, from the expense detail. `remaining` prefills the amount. */
  defaultReimbursement?: { targetId: string; remaining: number }
  onUploadReceipt?: (transactionId: string, receipt: PickedReceipt) => Promise<void>
  onReceiptFailed?: (transaction: Transaction, receipt: PickedReceipt, error: unknown) => void
  showSmartInputTip?: boolean
  /** One-time explainer for the Income / Reimbursement choice. */
  showReimbursementTip?: boolean
  onDismissReimbursementTip?: () => void
  onDismissSmartInputTip?: () => void
  /** No network: the entry is queued on this device (offline-queue.ts). Split,
   *  receipt, reimbursement, creating categories/masters and AI parsing all need
   *  the server, so they are hidden — or, if already set, block Save with a reason. */
  offline?: boolean
  /** The user's active household, or null/absent when not in one (or VITE_HOUSEHOLD
   *  is off): "Share with Household" appears only with a household. */
  household?: HouseholdShareContext | null
  /** "Paid from emergency fund" (docs/claude/emergency-fund.md). Absent hides the switch. */
  onEmergencyUse?: (input: { clientId: string; transactionId: string; amount: number }) => Promise<EmergencyFundResult>
  /** Smart Quick Add's one-per-session history fetch (useSupabaseData). Absent =
   *  suggestions run on state.transactions alone. */
  loadSuggestionHistory?: () => Promise<Map<string, SuggestionRow> | null>
}

/** The pre-history starter chips, as suggestions with nothing to prefill. */
const STARTER_CHIPS: Suggestion[] = ['Tea', 'Petrol', 'Groceries', 'Medical', 'Shopping'].map(label => ({
  key: label.toLowerCase(), label, n: 0, score: 0, isHabit: false, usualNow: false,
  categoryId: null, accountId: null, masterId: null, typicalAmount: null, lastDate: '',
}))

export function QuickAddSheet({ open, onClose, onSave, onSaveSplit, state, onAddCategory, autopilotEnabled: autopilotSetting = false, offline = false, trackBorrowings = true, onUpdateSettings, onBusyChange, defaultTxType, defaultCategoryId, defaultAccountId, defaultEventId, defaultMasterId, onAddMaster, defaultReimbursement, onUploadReceipt, onReceiptFailed, showSmartInputTip, onDismissSmartInputTip, showReimbursementTip, onDismissReimbursementTip, household = null, onEmergencyUse, loadSuggestionHistory }: QuickAddSheetProps) {
  // "Share with Household": OFF on every open, never remembered. shareKey is this
  // form's idempotency key — reused by a retry, so a lost answer can't double-save.
  const [shareOn, setShareOn] = useState(false)
  // "Paid from emergency fund": OFF on every open. efClientId is the set_use
  // idempotency key for this form — a Retry resends it, so it can't take twice.
  // efFollowUp holds a saved expense whose fund step failed (retryable) or
  // couldn't run (queued offline): Save is locked so the expense isn't saved twice.
  const [efOn, setEfOn] = useState(false)
  const [efClientId, setEfClientId] = useState(() => crypto.randomUUID())
  const [efFollowUp, setEfFollowUp] = useState<{ tx: Transaction; amount: number; retryable: boolean } | null>(null)
  const [efBusy, setEfBusy] = useState(false)
  const [shareCategoryId, setShareCategoryId] = useState<string | null>(null)
  const [shareKey, setShareKey] = useState(() => crypto.randomUUID())
  const [sharing, setSharing] = useState(false)
  // AI parsing needs the network; offline the local keyword parser takes over.
  const autopilotEnabled = autopilotSetting && !offline
  const c = useTheme()
  const [txType, setTxType] = useState<'expense' | 'income' | 'transfer'>(defaultTxType ?? 'expense')
  const [transferToAccountId, setTransferToAccountId] = useState('')
  // null = split mode off, which is the default and what essentially everyone sees.
  // Every piece of split UI is gated behind this being non-null.
  const [splitLegs, setSplitLegs] = useState<SplitLegInput[] | null>(null)
  const [eventId, setEventId] = useState('')
  // Who/where this expense involved. Plain useState like eventId, NOT a zod field:
  // adding it to the schema would drag it into isValid and the baseValid gate.
  const [masterId, setMasterId] = useState('')
  // Income purpose: ordinary earnings, or money back for an expense you already
  // recorded. Not a transaction type — a reimbursement is still an income row and
  // still credits the account; only the analytics reading changes.
  const [incomePurpose, setIncomePurpose] = useState<'income' | 'reimbursement'>('income')
  const [reimbursementFor, setReimbursementFor] = useState<string | null>(null)
  const [reimbursementRemaining, setReimbursementRemaining] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const activeEvents = useMemo(() => state.events.filter(e => e.status === 'active'), [state.events])
  const [pendingReceipt, setPendingReceipt] = useState<PickedReceipt | null>(null)
  const amountRef = useRef<HTMLInputElement | null>(null)
  const [amountFocused, setAmountFocused] = useState(false)

  // Long press quick save
  const [longPressChip, setLongPressChip] = useState<{ label: string; category_id: string | null } | null>(null)
  // Optional-fields disclosure. A pure client UI preference, so localStorage
  // rather than a Settings column — it never needs to leave the device, and a DB
  // migration for it would be all cost. Key convention: mp-kebab-case for
  // non-user-scoped UI state (cf. mp-journey-view), mp_snake_case_<userId> for
  // per-user one-time flags. try/catch because it throws in private mode.
  // An AI-extracted name with no master behind it yet. Held so we can offer to
  // create it rather than silently inventing directory entries for every petrol
  // pump and one-off shop.
  const [masterOffer, setMasterOffer] = useState<string | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(() => {
    try { return localStorage.getItem('mp-quickadd-advanced') === '1' } catch { return false }
  })
  const toggleAdvanced = () => setShowAdvanced(v => {
    const next = !v
    try { localStorage.setItem('mp-quickadd-advanced', next ? '1' : '0') } catch { /* private mode */ }
    return next
  })
  const [quickAmount, setQuickAmount] = useState('')
  const [quickAccountId, setQuickAccountId] = useState('')
  const [smartInput, setSmartInput] = useState('')
  const [smartParsed, setSmartParsed] = useState<{ description: string; amount: number | null; accountName: string | null; categoryName: string | null; merchantName: string | null } | null>(null)
  const smartInputRef = useRef<HTMLInputElement | null>(null)
  // The Smart Input camera shortcut's own picker. It can't borrow the Receipt
  // field's, which lives inside More options and is unmounted while collapsed.
  const receiptShortcutInputRef = useRef<HTMLInputElement | null>(null)
  const initialCategoryIdRef = useRef('')
  // A category / account the user chose themselves. Automatic fills (description
  // typing, smart input, voice, receipt auto-apply, suggestions) never replace
  // it; only an explicit accept (receipt banner, a category chip) can.
  const categoryTouchedRef = useRef(false)
  const accountTouchedRef = useRef(false)
  // Description autocomplete: open only while the user is typing in that field.
  const [descFocused, setDescFocused] = useState(false)
  const [descTyped, setDescTyped] = useState(false)
  const [descQuery, setDescQuery] = useState('')
  const [descActive, setDescActive] = useState(-1)
  // A master the description names, offered as a pill; dismissed per sheet open.
  const [dismissedMentionId, setDismissedMentionId] = useState<string | null>(null)
  const [suggestedMasterId, setSuggestedMasterId] = useState<string | null>(null)
  // The master smart input / voice set itself — replaceable as the text changes,
  // unlike one the user picked (applyMerchantFromParse).
  const autoMasterRef = useRef<string | null>(null)
  const initialDateRef = useRef('')
  // The time field opens on "now"; only a changed value is saved (see pickedTime).
  const initialTimeRef = useRef('')
  const enterSubmittedRef = useRef(false)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressFired = useRef(false)
  const dragStartY = useRef<number | null>(null)
  const [dragY, setDragY] = useState(0)

  const handleGrabStart = (e: React.TouchEvent) => { dragStartY.current = e.touches[0].clientY }
  const handleGrabMove = (e: React.TouchEvent) => {
    if (dragStartY.current === null) return
    const delta = e.touches[0].clientY - dragStartY.current
    if (delta > 0) setDragY(delta)
  }
  const handleGrabEnd = () => {
    if (dragY > 100) { onClose(); setLongPressChip(null) }
    setDragY(0)
    dragStartY.current = null
  }

  const [aiParsing, setAiParsing] = useState(false)
  const [aiSuccess, setAiSuccess] = useState(false)
  const [aiSuggestion, setAiSuggestion] = useState<{ name: string; group: string } | null>(null)
  const [receiptSuggestion, setReceiptSuggestion] = useState<AIReceiptExtraction | null>(null)
  // A low-confidence scan filled the empty form: say so until dismissed.
  const [receiptFilledUnsure, setReceiptFilledUnsure] = useState(false)
  const [catSuggestions, setCatSuggestions] = useState<Category[]>([])
  const [listening, setListening] = useState(false)
  const aiJustParsed = useRef(false)
  const recognitionRef = useRef<any>(null)
  const SpeechRec = typeof window !== 'undefined'
    ? ((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition)
    : null

  const accs = state.accounts.filter(a => a.is_active)

  // Where a reimbursed expense was paid from, so "Received in" can default to it —
  // a refund usually goes back to the same card or account. A split was paid from
  // several, so it has no single answer and keeps the current choice.
  const paidFromAccountId = (targetId: string): string | null => {
    const target = state.transactions.find(t => t.id === targetId)
    if (!target || target.split_group_id) return null
    const id = target.from_account_id ?? target.credit_card_id ?? null
    return id && (accs.some(a => a.id === id) || (state.credit_cards || []).some(cc => cc.id === id)) ? id : null
  }
  const isGroupVisible = (groupName: string) => {
    const g = state.groups.find(g => g.name === groupName)
    return g ? g.is_visible !== false && (trackBorrowings || g.name !== BORROWING_GROUP) : true
  }
  const cats = state.categories.filter(c => c.is_visible !== false && isGroupVisible(c.group_name))
  const catsRef = useRef(cats)
  catsRef.current = cats

  // Smart Quick Add: personal suggestions ranked by habit, recency and time of
  // day (src/lib/quick-suggest.ts, docs/claude/quick-add-suggestions.md).
  const suggestions = useQuickSuggestions({ open, txType, state, cats, offline, loadSuggestionHistory })

  // Long press handlers
  const startLongPress = (label: string, category_id: string | null) => {
    longPressFired.current = false
    longPressTimer.current = setTimeout(() => {
      longPressFired.current = true
      const key = normalizeDescription(label)
      const lastTx = state.transactions.find(t => t.transaction_type === 'expense' && normalizeDescription(t.description) === key)
      const lastAcc = state.accounts.find(a => a.is_active)
      setQuickAmount(lastTx ? String(lastTx.amount) : '')
      setQuickAccountId(lastTx?.from_account_id || lastAcc?.id || '')
      setLongPressChip({ label, category_id })
    }, 500)
  }

  const cancelLongPress = () => {
    if (longPressTimer.current) clearTimeout(longPressTimer.current)
  }

  const handleChipTouchEnd = (s: Suggestion) => {
    if (!longPressFired.current) {
      cancelLongPress()
      if (!longPressChip) applySuggestion(s)
    }
    longPressFired.current = false
  }

  const handleQuickSave = () => {
    const amt = evaluateAmountExpression(quickAmount)
    if (amt === null || amt <= 0 || !longPressChip) return
    const catId = longPressChip.category_id || guessCategory(longPressChip.label, cats) || null
    const saved = onSave({
      transaction_date: localIso(new Date()),
      description: longPressChip.label,
      amount: round2(amt),
      transaction_type: 'expense',
      category_id: catId,
      from_account_id: quickAccountId,
    })
    // Offline, close only once this device has actually stored it.
    if (offline) {
      saved
        .then(() => { setLongPressChip(null); onClose() })
        .catch(err => setSaveError(err instanceof Error && err.message ? err.message : 'Couldn’t save this on your device. Try again.'))
      return
    }
    setLongPressChip(null)
    onClose()
  }

  const { register, handleSubmit, setValue, watch, reset, formState: { errors, isValid } } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: 'onChange',
    defaultValues: {
      date: localIso(new Date()),
      time: localTime(new Date()),
      description: '',
      amount: 0,
      category_id: '',
      from_account_id: '',
    },
  })

  const amountField = register('amount', {
    setValueAs: v => {
      // RHF also invokes this on programmatic setValue('amount', <number>, ...)
      // calls (AI/smart-input parsing, chip taps) — those already carry a
      // resolved number, not user-typed text, so pass them through untouched.
      if (typeof v === 'number') return Number.isFinite(v) ? round2(v) : NaN
      const r = evaluateAmountExpression(v)
      return r === null ? NaN : round2(r)
    },
  })

  // Reset with correct first account & category each time sheet opens
  useEffect(() => {
    if (open) {
      const initType = defaultTxType ?? 'expense'
      // Credit cards are only offered as a funding source on expenses, so they only
      // count as "last used" there. Scan back through history rather than trusting
      // transactions[0] — the newest row can be a card charge, an optimistically
      // prepended card-opening entry, or anything else with no usable source account.
      const isSelectableSource = (id: string | null | undefined) =>
        !!id && (accs.some(a => a.id === id)
          || (initType === 'expense' && (state.credit_cards || []).some(cc => cc.id === id)))
      const lastUsedAccountId = state.transactions.find(t => isSelectableSource(t.from_account_id))?.from_account_id
      const presetAccountId = defaultAccountId && accs.some(a => a.id === defaultAccountId) ? defaultAccountId : null
      const firstAccount = presetAccountId || lastUsedAccountId || accs[0]?.id || ''
      const secondAccount = accs.find(a => a.id !== firstAccount)?.id || ''
      const firstCat = initType === 'income'
        ? (defaultCategoryId || cats.find(c => c.group_name === 'Income')?.id || cats[0]?.id || '')
        : (cats.find(c => c.group_name === 'Lifestyle')?.id || cats[0]?.id || '')
      const target = defaultReimbursement
        ? state.transactions.find(t => t.id === defaultReimbursement.targetId)
        : undefined
      const now = new Date()
      reset({
        date: localIso(now),
        time: localTime(now),
        // A transfer has no description field, but the schema still requires one —
        // seed what the Move tab sets, or opening straight into a transfer can't submit.
        description: target ? `Reimbursement · ${target.description}` : initType === 'transfer' ? 'Transfer' : '',
        amount: defaultReimbursement?.remaining ?? 0,
        category_id: defaultReimbursement ? '' : firstCat,
        from_account_id: (defaultReimbursement && paidFromAccountId(defaultReimbursement.targetId)) || firstAccount,
      })
      initialCategoryIdRef.current = firstCat
      categoryTouchedRef.current = false
      // An account chosen by the entry point (Accounts card, reimbursement target)
      // is as deliberate as one picked by hand.
      accountTouchedRef.current = !!presetAccountId || !!defaultReimbursement
      setDescFocused(false)
      setDescTyped(false)
      setDescQuery('')
      setDescActive(-1)
      setDismissedMentionId(null)
      setSuggestedMasterId(null)
      autoMasterRef.current = null
      initialDateRef.current = localIso(now)
      initialTimeRef.current = localTime(now)
      setTxType(initType)
      setTransferToAccountId(secondAccount)
      setSplitLegs(null)
      setSmartInput('')
      setSmartParsed(null)
      setAiSuggestion(null)
      setCatSuggestions([])
      setAiParsing(false)
      setAiSuccess(false)
      setPendingReceipt(null)
      setEventId(defaultEventId ?? '')
      setMasterId(defaultMasterId ?? '')
      setMasterOffer(null)
      setIncomePurpose(defaultReimbursement ? 'reimbursement' : 'income')
      setReimbursementFor(defaultReimbursement?.targetId ?? null)
      setReimbursementRemaining(defaultReimbursement?.remaining ?? 0)
      setPickerOpen(false)
      setSaveError(null)
      setReceiptSuggestion(null)
      setReceiptFilledUnsure(false)
      // A scan still running from the last open must not fill this one.
      receiptAttach.cancel()
      receiptAttach.clearStatus()
      setShareOn(false)
      setEfOn(false)
      setEfClientId(crypto.randomUUID())
      setEfFollowUp(null)
      setEfBusy(false)
      setShareCategoryId(null)
      setShareKey(crypto.randomUUID())
      setSharing(false)
    }
  }, [open, reset])

  const descriptionVal = watch('description')
  const amountVal = watch('amount')
  const categoryVal = watch('category_id')
  const dateVal = watch('date')
  const timeVal = watch('time')

  // Description autocomplete runs on a short debounce — in-memory matching, but
  // no need to re-rank on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDescQuery(descriptionVal ?? ''), 120)
    return () => clearTimeout(t)
  }, [descriptionVal])

  // Auto-categorize: history match → name match → keyword fallback
  // Uses catsRef so adding a new category doesn't re-trigger this effect
  useEffect(() => {
    if (aiJustParsed.current) { aiJustParsed.current = false; return }
    if (!descriptionVal.trim()) { setAiSuggestion(null); setCatSuggestions([]); return }
    // A category the user picked stays picked, whatever they type afterwards.
    if (categoryTouchedRef.current) { setAiSuggestion(null); setCatSuggestions([]); return }

    if (txType === 'income') {
      setAiSuggestion(null); setCatSuggestions([])
      const incomeCats = catsRef.current.filter(c => c.group_name === INCOME_GROUP)
      const historical = findHistoricalCategory(descriptionVal, 'income', state.transactions)
      if (historical && incomeCats.some(c => c.id === historical)) {
        setValue('category_id', historical, { shouldValidate: true })
        return
      }
      const guessed = guessCategory(descriptionVal, incomeCats)
      if (guessed) setValue('category_id', guessed, { shouldValidate: true })
      return
    }

    const expenseCats = catsRef.current.filter(c => c.group_name !== INCOME_GROUP && c.group_name !== TRANSFER_GROUP)

    // 0. Reuse the category picked last time this exact description was used
    const historical = findHistoricalCategory(descriptionVal, 'expense', state.transactions)
    if (historical && expenseCats.some(c => c.id === historical)) {
      setValue('category_id', historical, { shouldValidate: true })
      setCatSuggestions([]); setAiSuggestion(null)
      return
    }

    // 1. Match against actual category names
    const nameMatches = findCategoryMatches(descriptionVal, expenseCats)
    if (nameMatches.length === 1) {
      setValue('category_id', nameMatches[0].id, { shouldValidate: true })
      setCatSuggestions([]); setAiSuggestion(null)
      return
    }
    if (nameMatches.length > 1) {
      setValue('category_id', nameMatches[0].id, { shouldValidate: true })
      setCatSuggestions(nameMatches); setAiSuggestion(null)
      return
    }

    // 2. Keyword fallback
    setCatSuggestions([])
    const guessed = guessCategory(descriptionVal, expenseCats)
    if (guessed) setValue('category_id', guessed, { shouldValidate: true })
    setAiSuggestion(null)
  }, [descriptionVal, setValue, txType])

  const handleSmartInput = (text: string) => {
    setSmartInput(text)
    if (aiSuccess) setAiSuccess(false)
    if (!text.trim()) { setSmartParsed(null); setAiParsing(false) }
    if (showSmartInputTip) onDismissSmartInputTip?.()
  }

  // Debounced local parse: fills amount/description in real-time as user types
  // AI path (autopilotEnabled) still triggers on blur/Enter to avoid excess API calls
  useEffect(() => {
    if (autopilotEnabled || !smartInput.trim() || smartInput.trim().length < 2) return
    const timer = setTimeout(() => {
      const allAccs = [
        ...accs.map(a => ({ id: a.id, name: a.name })),
        ...(state.credit_cards || []).map(cc => ({ id: cc.id, name: cc.name })),
      ]
      const parsed = parseSmartInput(smartInput.trim(), allAccs, cats)
      const { description, merchantName } = applyMerchantFromParse(smartInput.trim(), parsed.merchant, parsed.description)
      if (description) setValue('description', description, { shouldValidate: true })
      if (parsed.amount !== null) setValue('amount', parsed.amount, { shouldValidate: true })
      // The preview row names only what was actually filled in.
      const accountId = accountTouchedRef.current ? null : parsed.accountId
      const categoryId = categoryTouchedRef.current ? null : parsed.categoryId
      if (accountId) setValue('from_account_id', accountId, { shouldValidate: true })
      if (categoryId) setValue('category_id', categoryId, { shouldValidate: true })
      setSmartParsed({
        description,
        merchantName,
        amount: parsed.amount,
        accountName: allAccs.find(a => a.id === accountId)?.name ?? null,
        categoryName: cats.find(c => c.id === categoryId)?.name ?? null,
      })
    }, 400)
    return () => clearTimeout(timer)
  }, [smartInput, autopilotEnabled, accs, cats, state.credit_cards, setValue])

  const submitText = async (text: string) => {
    if (text.length < 2) return
    smartInputRef.current?.blur()

    const allAccs = [
      ...accs.map(a => ({ id: a.id, name: a.name })),
      ...(state.credit_cards || []).map(cc => ({ id: cc.id, name: cc.name })),
    ]

    if (autopilotEnabled) {
      setAiParsing(true); onBusyChange?.(true)
      const catNames = catsRef.current.filter(c => c.group_name !== INCOME_GROUP).map(c => c.name)
      const accNames = allAccs.map(a => a.name)
      const result = await parseExpenseWithAI(text, catNames, accNames, state.groups.map(g => g.name), (n, pct, enf) => onUpdateSettings?.(aiUsagePatch(n, pct, enf)))
      setAiParsing(false); onBusyChange?.(false)
      if (!result) return

      aiJustParsed.current = true
      setCatSuggestions([])
      setAiSuggestion(null)
      const { description, merchantName } = applyMerchantFromParse(text, result.merchant, result.description ?? '')
      if (description) setValue('description', description, { shouldValidate: true })
      if (result.amount !== null) setValue('amount', result.amount, { shouldValidate: true })
      // A hand-picked account / category stays; the preview names only what was filled.
      const acc = !accountTouchedRef.current && result.account ? allAccs.find(a => a.name === result.account) : undefined
      if (acc) setValue('from_account_id', acc.id, { shouldValidate: true })
      const cat = !categoryTouchedRef.current && result.category ? catsRef.current.find(c => c.name === result.category) : undefined
      if (cat) setValue('category_id', cat.id, { shouldValidate: true })
      setSmartParsed({
        description,
        merchantName,
        amount: result.amount ?? null,
        accountName: acc ? (result.account ?? null) : null,
        categoryName: cat ? (result.category ?? null) : null,
      })
      setAiSuccess(true)
    } else {
      const parsed = parseSmartInput(text, allAccs, cats)
      const accountId = accountTouchedRef.current ? null : parsed.accountId
      const categoryId = categoryTouchedRef.current ? null : parsed.categoryId
      const { description, merchantName } = applyMerchantFromParse(text, parsed.merchant, parsed.description)
      if (description) setValue('description', description, { shouldValidate: true })
      if (parsed.amount !== null) setValue('amount', parsed.amount, { shouldValidate: true })
      if (accountId) setValue('from_account_id', accountId, { shouldValidate: true })
      if (categoryId) setValue('category_id', categoryId, { shouldValidate: true })
      setSmartParsed({
        description,
        merchantName,
        amount: parsed.amount,
        accountName: allAccs.find(a => a.id === accountId)?.name ?? null,
        categoryName: cats.find(c => c.id === categoryId)?.name ?? null,
      })
      setAiSuccess(true)
    }
  }

  const handleSmartSubmit = () => submitText(smartInput.trim())

  // Shared by both the high-confidence auto-fill path and the low-confidence
  // tap-to-fill suggestion's accept action — one place that actually touches setValue.
  /** Tag the master from a name the AI or the local parser produced.
   *
   *  Two rules that matter more than the matching itself:
   *  - A master the user picked by hand always wins. Extraction runs after the
   *    user may already have chosen, and silently re-pointing their tag would be
   *    worse than not tagging at all.
   *  - Never auto-create. An unmatched name becomes an OFFER; the directory only
   *    ever contains masters the user chose to make. */
  const applyMasterFromName = (name: string | null | undefined) => {
    if (!name || masterId) return
    const hit = matchMasterByName(state.masters, name)
    if (hit) { setMasterId(hit.id); setMasterOffer(null) }
    else setMasterOffer(normalizeMasterName(name))
  }

  /** `explicit`: the user tapped "tap to fill", so the receipt's category wins
   *  over one they picked by hand — and counts as their pick from then on. */
  /** Smart input / voice → Who / where. Returns the description to use.
   *
   *  1. A merchant the parse named (the AI's `merchant`, or an "at …" phrase):
   *     a saved one is set; a new one is OFFERED, by its own name — never the
   *     whole sentence, and never created without a tap.
   *  2. Otherwise a saved merchant the text names is set, and its name is taken
   *     out of the description ("evening tea ul cyber park" → "evening tea").
   *  3. Otherwise nothing — no offer built from the description.
   *
   *  A merchant the user picked by hand is never replaced. One this function set
   *  itself may be: the local parse re-runs as the user keeps typing. */
  const applyMerchantFromParse = (text: string, merchant: string | null, description: string): { description: string; merchantName: string | null } => {
    const setAuto = (id: string) => {
      setMasterId(prev => {
        if (prev && prev !== autoMasterRef.current) return prev
        autoMasterRef.current = id
        return id
      })
      setSuggestedMasterId(id)
      setMasterOffer(null)
    }
    // A merchant an earlier parse set belonged to the earlier text: once the text
    // names a different (or no) merchant, it goes — "tea at ul cyberpark" then
    // "tea at ticofi" must not leave UL Cyberpark set, which would also hide the
    // offer for Ticofi. The user's own pick is never cleared.
    const clearAuto = () => {
      // Captured now: the updater runs later, after the ref is reset below.
      const auto = autoMasterRef.current
      if (!auto) return
      setMasterId(prev => (prev === auto ? '' : prev))
      autoMasterRef.current = null
      setSuggestedMasterId(null)
    }
    // merchantName is for the preview row: what was set or offered. Null when the
    // user's own pick stands, so the row never names a merchant that won't be saved.
    const userPicked = !!masterId && masterId !== autoMasterRef.current
    if (merchant) {
      const hit = matchMasterByName(state.masters, merchant)
      if (hit) setAuto(hit.id)
      else {
        clearAuto()
        if (!userPicked) setMasterOffer(normalizeMasterName(merchant))
      }
      return { description, merchantName: userPicked ? null : hit?.name ?? normalizeMasterName(merchant) }
    }
    const mentioned = findMasterMentioned(state.masters, text)
    if (mentioned) {
      setAuto(mentioned.id)
      return { description: stripMerchantMention(description, mentioned.name), merchantName: userPicked ? null : mentioned.name }
    }
    clearAuto()
    setMasterOffer(null)
    return { description, merchantName: null }
  }

  const applyExtractionToForm = (result: AIReceiptExtraction, explicit = false) => {
    aiJustParsed.current = true
    setCatSuggestions([])
    setAiSuggestion(null)
    // The description is what was bought ("Tea, Idly, Egg puffs"); the shop goes
    // to Who / where below. No readable items → the shop name, as before.
    const description = receiptDescription(result.items, result.merchant ?? result.description)
    if (description) setValue('description', description, { shouldValidate: true })
    if (result.amount !== null) setValue('amount', result.amount, { shouldValidate: true })
    if (result.transaction_date) setValue('date', result.transaction_date, { shouldValidate: true })
    if (result.time) setValue('time', result.time, { shouldValidate: true })
    // `description` is the shop name too; `merchant` is preferred so this keeps
    // working if the two ever diverge.
    applyMasterFromName(result.merchant ?? result.description)
    if (categoryTouchedRef.current && !explicit) return
    if (result.category) {
      const cat = catsRef.current.find(c => c.name === result.category)
      if (cat) {
        setValue('category_id', cat.id, { shouldValidate: true })
        if (explicit) categoryTouchedRef.current = true
      }
    } else if (result.suggestion) {
      setAiSuggestion(result.suggestion)
    }
  }

  // If the form already contains meaningful values that receipt extraction could
  // overwrite, require an explicit tap instead of auto-applying — avoid "simplifying"
  // this back to just description/amount as more fields are added here later.
  const hasMeaningfulReceiptTargets = () =>
    !!descriptionVal.trim() ||
    amountVal > 0 ||
    !!masterId ||
    // Receipts never set the account, so only a picked category matters here.
    categoryTouchedRef.current ||
    (!!categoryVal && categoryVal !== initialCategoryIdRef.current) ||
    dateVal !== initialDateRef.current ||
    timeVal !== initialTimeRef.current

  /** An empty form is filled straight away, whatever the confidence: nothing
   *  of the user's can be lost, and a low-confidence fill says "check these"
   *  (receiptFilledUnsure). A form the user already started gets the
   *  "tap to fill" banner instead, so a scan never overwrites their values. */
  const handleReceiptExtracted = (result: AIReceiptExtraction) => {
    if (hasMeaningfulReceiptTargets()) { setReceiptSuggestion(result); return }
    applyExtractionToForm(result)
    setReceiptSuggestion(null)
    setReceiptFilledUnsure(result.confidence !== 'high')
  }

  const applyReceiptSuggestion = () => {
    if (!receiptSuggestion) return
    applyExtractionToForm(receiptSuggestion, true)
    setReceiptFilledUnsure(receiptSuggestion.confidence !== 'high')
    setReceiptSuggestion(null)
  }

  const receiptAttach = useReceiptAttach({
    onPick: setPendingReceipt,
    scan: autopilotEnabled,
    categoryNames: () => catsRef.current.filter(c => c.group_name !== INCOME_GROUP).map(c => c.name),
    groupNames: () => state.groups.map(g => g.name),
    onExtracted: handleReceiptExtracted,
    onAiUsed: (n, pct, enf) => onUpdateSettings?.(aiUsagePatch(n, pct, enf)),
  })

  /** A new photo replaces the old one, so whatever the old scan said goes too. */
  const attachReceipt = (file: File) => {
    setReceiptSuggestion(null)
    setReceiptFilledUnsure(false)
    void receiptAttach.attach(file)
  }

  /** Camera shortcut / paste: also open More options, so the attached photo is
   *  visible and removable. Not remembered as the user's open/closed choice. */
  const attachReceiptFromShortcut = (file: File) => {
    setShowAdvanced(true)
    attachReceipt(file)
  }

  const removePendingReceipt = () => {
    receiptAttach.cancel()
    receiptAttach.clearStatus()
    setPendingReceipt(null)
    setReceiptSuggestion(null)
    setReceiptFilledUnsure(false)
  }

  const stopVoice = () => {
    recognitionRef.current?.stop()
    recognitionRef.current = null
    setListening(false)
  }

  const startVoice = () => {
    if (!SpeechRec || listening) return
    const recognition = new SpeechRec()
    recognition.lang = 'en-IN'
    recognition.continuous = false
    recognition.interimResults = false
    recognition.maxAlternatives = 1
    recognition.onstart = () => setListening(true)
    recognition.onend = () => setListening(false)
    recognition.onerror = () => setListening(false)
    recognition.onresult = (e: any) => {
      const transcript: string = e.results[0]?.[0]?.transcript ?? ''
      if (transcript) {
        setSmartInput(transcript)
        submitText(transcript)
      }
    }
    recognitionRef.current = recognition
    recognition.start()
  }

  /** A chip or a description match was tapped. Fills only what history supports
   *  (planPrefill) and never a field the user set; never the amount; never saves. */
  const applySuggestion = (s: Suggestion) => {
    const patch = planPrefill(s, {
      categoryTouched: categoryTouchedRef.current,
      accountTouched: accountTouchedRef.current,
      masterId,
      splitMode: !!splitLegs,
    })
    setDescTyped(false)
    setDescActive(-1)
    if (patch.category_id) {
      // Skip the auto-categorize pass this description change would trigger, or
      // its most-recent-row match would replace the habitual category. Only when
      // the description actually changes — otherwise no pass runs to consume it.
      if (patch.description !== descriptionVal) aiJustParsed.current = true
      setValue('category_id', patch.category_id, { shouldValidate: true })
    } else if (!categoryTouchedRef.current && patch.description === descriptionVal) {
      // Same text, so the auto-categorize pass won't run: do its keyword step here.
      const guessed = guessCategory(patch.description, cats)
      if (guessed) setValue('category_id', guessed, { shouldValidate: true })
    }
    setValue('description', patch.description, { shouldValidate: true })
    if (patch.from_account_id) setValue('from_account_id', patch.from_account_id, { shouldValidate: true })
    if (patch.master_id) { setMasterId(patch.master_id); setMasterOffer(null); setSuggestedMasterId(patch.master_id) }
    // Only steal focus to the amount field if the user hasn't already entered one
    if (!amountVal) {
      setTimeout(() => {
        amountRef.current?.focus()
        amountRef.current?.select()
      }, 50)
    }
  }

  const runEmergencyUse = (tx: Transaction, amount: number) => {
    if (!onEmergencyUse) return
    setEfBusy(true)
    setSaveError(null)
    onEmergencyUse({ clientId: efClientId, transactionId: tx.id, amount })
      .then(() => { setEfFollowUp(null); onClose() })
      .catch(err => {
        setEfFollowUp({ tx, amount, retryable: true })
        setSaveError(`Saved. Couldn’t take it from your emergency fund: ${emergencyFundErrorText(err)}`)
      })
      .finally(() => setEfBusy(false))
  }

  const onSubmit = (data: FormValues) => {
    // The expense is already saved; only Retry / Keep may act now.
    if (efFollowUp) return
    const receiptToUpload = pendingReceipt
    // Untouched = "when it was recorded" (null), which created_at already says —
    // saves a follow-up write on every ordinary entry.
    const pickedTime = data.time && data.time !== initialTimeRef.current ? data.time : undefined
    setSaveError(null)
    // Offline, anything the server has to do can't be queued. Never drop it
    // silently: say why, and leave the input for the user to change.
    if (offline) {
      const blocker = splitLegs
        ? 'Split payments need a connection. Turn off split, or save this when you’re online.'
        : receiptToUpload
          ? 'Receipts can’t be attached offline. Remove the receipt, or save this when you’re online.'
          : txType === 'income' && incomePurpose === 'reimbursement'
            ? 'Reimbursements need a connection. Switch to Income, or save this when you’re online.'
            : null
      if (blocker) { setSaveError(blocker); return }
    }
    let pending: Promise<Transaction | undefined> | null = null
    if (txType === 'transfer') {
      pending = onSave({
        transaction_date: data.date,
        transaction_time: pickedTime,
        description: data.description.trim() || 'Transfer',
        amount: data.amount,
        transaction_type: 'transfer',
        category_id: null,
        from_account_id: data.from_account_id,
        to_account_id: transferToAccountId || null,
      })
    } else if (splitLegs && onSaveSplit) {
      // Split validation lives here rather than in the zod schema, so the ordinary
      // single-account path keeps running exactly the validation it always has.
      if (!isSplitValid(splitLegs, data.amount)) return
      onSaveSplit({
        transaction_date: data.date,
        transaction_time: pickedTime,
        description: data.description,
        amount: data.amount,
        category_id: data.category_id || null,
        // Every leg gets tagged (see addSplitTransaction) — the whole bill was
        // spent at this merchant, and the legs partition the total.
        master_id: masterId || null,
      }, splitLegs).then(rows => {
        // One receipt per expense is the V1 model, so it rides on the first leg.
        const first = rows[0]
        if (receiptToUpload && first) {
          onUploadReceipt?.(first.id, receiptToUpload)?.catch(err => onReceiptFailed?.(first, receiptToUpload, err))
        }
      })
    } else {
      const payload = {
        transaction_date: data.date,
        transaction_time: pickedTime,
        description: data.description,
        amount: data.amount,
        transaction_type: txType as TransactionType,
        // A reimbursement belongs to no income category — it is not earnings of any
        // kind, and giving it one would put it in income category charts.
        category_id: isReimbursing ? null : (data.category_id || null),
        from_account_id: data.from_account_id,
        to_account_id: null,
        // Only expenses belong to a life event; income/transfers never do.
        event_id: txType === 'expense' && eventId ? eventId : null,
        // Expenses AND income: "Rahul paid me back" names a person just as much
        // as a shop does, and Lend & Borrow now creates those people. A transfer
        // moves money between the user's own accounts, so it names nobody.
        master_id: isMasterTaggable(txType) && masterId ? masterId : null,
        reimbursement_for: isReimbursing ? reimbursementFor : null,
      }
      // Shared: personal + household copy in one database transaction. Unlike an
      // ordinary save, hold the sheet until both are confirmed, and keep it (with
      // its idempotency key) if they aren't — never report a success that didn't happen.
      if (shareActive) {
        if (!shareCategoryEffective) { setSaveError('Pick a household category for the shared copy.'); return }
        setSharing(true)
        onSave(payload, { id: shareKey, householdCategoryId: shareCategoryEffective })
          .then(tx => {
            if (receiptToUpload && tx) onUploadReceipt?.(tx.id, receiptToUpload)?.catch(err => onReceiptFailed?.(tx, receiptToUpload, err))
            onClose()
          })
          .catch(err => setSaveError(shareErrorText(err)))
          .finally(() => setSharing(false))
        return
      }
      const useFund = efAvailable && efOn
      const saved = onSave(payload, undefined, { emergencyFollowUp: useFund })
      pending = saved
      const withReceipt = (tx: Transaction | undefined) => {
        if (receiptToUpload && tx) {
          // Queued after a network failure: the row isn't on the server yet, so
          // there is nothing to attach to. Hand it to the existing retry path.
          if (tx.pending_sync) { onReceiptFailed?.(tx, receiptToUpload, new Error('Receipt not attached: this transaction is waiting to sync.')); return }
          onUploadReceipt?.(tx.id, receiptToUpload)?.catch(err => onReceiptFailed?.(tx, receiptToUpload, err))
        }
      }
      if (isReimbursing) {
        // The link is written as a follow-up update, so it can be rejected by
        // mp_validate_reimbursement after the row already exists. Closing here
        // would leave the user with a row silently counting as income — exactly
        // the bug this feature exists to fix — so hold the sheet and say so.
        saved.then(tx => { withReceipt(tx); onClose() }).catch(err => {
          setSaveError(err?.code === 'PT422'
            ? `${err.message} It was saved as ordinary income — edit it to link the expense.`
            : 'Saved, but could not link it to that expense. Edit it to try again.')
        })
        return
      }
      if (useFund) {
        // Follow-up after mp_execute_transaction (it owns the balance deltas). Hold
        // the sheet until the fund step is confirmed — never close on a mismatch.
        saved.then(tx => {
          withReceipt(tx)
          if (!tx) { onClose(); return }
          if (tx.pending_sync) {
            setEfFollowUp({ tx, amount: data.amount, retryable: false })
            setSaveError('Saved on this device, but it couldn’t come from your emergency fund until it syncs. Edit it once it’s synced to turn this on.')
            return
          }
          runEmergencyUse(tx, data.amount)
        }).catch(() => setSaveError('Couldn’t save. Try again.'))
        return
      }
      saved.then(withReceipt)
    }
    // Offline, this device's storage is the only copy. Close only once it has
    // actually been written; otherwise keep the sheet and its data, and say why.
    if (offline && pending) {
      pending
        .then(() => onClose())
        .catch(err => setSaveError(err instanceof Error && err.message ? err.message : 'Couldn’t save this on your device. Try again.'))
      return
    }
    onClose()
  }

  const inputStyle: React.CSSProperties = {
    width: '100%', boxSizing: 'border-box',
    border: `1.5px solid ${c.faint}`, background: c.surface2,
    borderRadius: 13, padding: '12px 14px',
    font: '600 15px Plus Jakarta Sans', color: c.ink, outline: 'none',
  }
  const labelStyle: React.CSSProperties = {
    font: '700 12px Plus Jakarta Sans', color: c.muted, marginBottom: 6, display: 'block',
  }
  // Category and Account sit side by side, and Account's label shares its row with the
  // Split payment action. Both headers use this fixed height so the two fields line up
  // on the same baseline regardless of what the row contains.
  const fieldHeaderStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    gap: 8, height: 16, marginBottom: 6,
  }

  const isExpense = txType === 'expense'
  const isTransfer = txType === 'transfer'

  // Quick chips are a shortcut for starting from nothing — tapping one fills the
  // description. Once the user has committed to any other input path they can
  // only overwrite work, so the row collapses and gives its height back exactly
  // when the form is longest.
  //
  // smartInput counts even though it doesn't populate `description` until the AI
  // parse returns: it sits directly above the chips, and leaving them up while
  // someone types a sentence into it is the same clutter this removes.
  //
  // longPressChip forces them to stay: the quick-save popup is rendered INSIDE
  // the chips map, so collapsing mid-gesture would tear it down under the user's
  // finger.
  const showQuickChips = !!longPressChip ||
    (!descriptionVal?.trim() && !(amountVal > 0) && !smartInput.trim())

  // Count only what the user INTENTIONALLY set, so a collapsed section never
  // hides a value silently. pendingReceipt is an actually attached photo;
  // receiptSuggestion is unapplied OCR output and must not count, or the badge
  // would claim "1 set" when nothing will be saved.
  const advancedCount = [eventId, masterId, pendingReceipt].filter(Boolean).length

  // Derived, NOT setShowAdvanced(true) in the reset effect. QuickAddSheet stays
  // mounted between openings (it is driven by an `open` prop, not conditionally
  // rendered), so writing to state here would survive the sheet closing: open
  // once from a prefilled deep link and every later manual open would be
  // expanded too, silently overriding a preference the user set deliberately.
  const effectiveShowAdvanced = showAdvanced || !!defaultEventId || !!defaultMasterId

  // Nothing inside? Render no toggle at all rather than an empty disclosure.
  // On an expense there is always at least the receipt (ReceiptField has no
  // further gate). On income the only child is who/where, which is itself gated
  // on the directory being non-empty — so that gate has to be repeated here or
  // the toggle opens onto nothing. Transfers name nobody and hold no receipt.
  const hasAdvancedFields = isExpense || (txType === 'income' && state.masters.length > 0)
  const isReimbursing = txType === 'income' && incomePurpose === 'reimbursement'

  // Smart Quick Add surfaces. Starter chips only on Out and only before there is
  // any history, exactly as before; In shows chips only from the user's own history.
  const chipList = suggestions.chips.length > 0 ? suggestions.chips : isExpense ? STARTER_CHIPS : []
  const descMatches = !isTransfer && !isReimbursing && descFocused && descTyped ? suggestions.match(descQuery) : []
  const descActiveIdx = descActive < descMatches.length ? descActive : -1
  const suggestionDetail = (s: Suggestion): string => {
    const parts: string[] = []
    const cat = s.categoryId ? state.categories.find(x => x.id === s.categoryId) : undefined
    if (cat) parts.push(cat.name)
    const acc = s.accountId
      ? state.accounts.find(a => a.id === s.accountId) ?? (state.credit_cards ?? []).find(cc => cc.id === s.accountId)
      : undefined
    if (acc) parts.push(acc.name)
    if (s.typicalAmount !== null) parts.push(`usually ${fmt(s.typicalAmount)}`)
    const m = masterById(state.masters, s.masterId)
    if (m) parts.push(`at ${m.name}`)
    return parts.join(' · ')
  }
  // A master the user's own words name — offered, never set (findMasterMentioned).
  const mentionedMaster = !masterId && isMasterTaggable(txType) && !isReimbursing && descriptionVal?.trim()
    ? findMasterMentioned(state.masters, descriptionVal)
    : null
  const mentionOffer = mentionedMaster && mentionedMaster.id !== dismissedMentionId ? mentionedMaster : null
  // A master a suggestion filled in. The Who / where field may be folded away in
  // More options, so it is shown by the description rather than set out of sight.
  const suggestedMaster = suggestedMasterId && suggestedMasterId === masterId ? masterById(state.masters, masterId) : null
  // The "+ Add as a merchant" offer also lives inside More options; when that is
  // folded away it is shown by the description instead, so it isn't missed.
  const offerByDescription = !!masterOffer && !masterId && !offline && !effectiveShowAdvanced && isMasterTaggable(txType)
  /** One tap from the user: save the offered name as a merchant and tag this entry. */
  const addOfferedMaster = async () => {
    if (!masterOffer) return
    const created = await onAddMaster({
      name: masterOffer,
      type: MASTER_TYPES.MERCHANT,
      phone: null,
      notes: null,
      category_id: null,
      photo_url: null,
    })
    if (created) { setMasterId(created.id); setMasterOffer(null); setSuggestedMasterId(created.id) }
  }

  // Share with Household — offered only with a household and a shareable form.
  // Derived, not reset by an effect: switching to a transfer / reimbursement /
  // split turns sharing off visibly (shareBlocked note) and never saves a share.
  const shareBlockReason = household ? shareBlock({ txType, reimbursing: isReimbursing, split: !!splitLegs, offline }) : null
  const shareActive = !!household && shareOn && shareBlockReason === null
  const shareKind: 'expense' | 'income' = txType === 'income' ? 'income' : 'expense'
  const pickedShareCategory = household?.categories.find(cat => cat.id === shareCategoryId && cat.kind === shareKind && !cat.is_archived)
  const shareCategoryEffective = household
    ? pickedShareCategory?.id ?? matchHouseholdCategory(state.categories.find(cat => cat.id === categoryVal)?.name, shareKind, household.categories)
    : null
  const linkedExpense = reimbursementFor
    ? state.transactions.find(t => t.id === reimbursementFor) ?? null
    : null
  const fromAccountId = watch('from_account_id')
  // Same rules as mp_emergency_fund_set_use (emergencyUseBlock): a bank / cash /
  // wallet expense only. Online only (the RPC can't be queued); not with a split
  // or a household share (their own atomic saves); only when there is a reserve.
  // Must stay BELOW fromAccountId — reading it earlier is a TDZ crash at render.
  const emergencyReserve = state.settings.emergency_fund ?? 0
  const fromIsCard = (state.credit_cards ?? []).some(cc => cc.id === fromAccountId)
  const efAvailable = isExpense && !!onEmergencyUse && !offline && !splitLegs && !shareActive && !fromIsCard && emergencyReserve > 0
  const typeColor = isTransfer ? c.accent : isExpense ? c.bad : c.good
  const transferValid = isTransfer && accs.length >= 2 && amountVal > 0 && !!fromAccountId && !!transferToAccountId && transferToAccountId !== fromAccountId
  // A reimbursement needs a linked expense instead of a category, and can never
  // exceed what is still owed on it — checked here so the user sees it before the
  // round-trip, with mp_validate_reimbursement as the real backstop.
  const reimbursementValid = !isReimbursing
    || (!!reimbursementFor && amountVal > 0 && amountVal <= reimbursementRemaining)
  const baseValid = isValid && amountVal > 0 && !!descriptionVal.trim()
    && (txType === 'income' || !!categoryVal) && reimbursementValid
  const valid = isTransfer
    ? transferValid
    : splitLegs
      // `isValid` covers the shared fields; from_account_id is unused in split mode,
      // so the legs balancing to the total is the extra condition.
      ? amountVal > 0 && !!descriptionVal.trim() && !!categoryVal && isSplitValid(splitLegs, amountVal)
      : baseValid

  // Split payment is a rare workflow: the affordance exists only on the Expense tab,
  // and only when there's more than one place the money could have come from.
  const splitSources = [...accs, ...(state.credit_cards || [])]
  const canSplit = isExpense && !!onSaveSplit && splitSources.length >= 2 && (!offline || !!splitLegs)

  const enableSplit = () => {
    const first = fromAccountId || splitSources[0]?.id || ''
    const second = splitSources.find(s => s.id !== first)?.id || ''
    setSplitLegs([{ accountId: first, amount: amountVal || 0 }, { accountId: second, amount: 0 }])
  }

  const disableSplit = () => {
    const [first] = splitLegs ?? []
    if (first?.accountId) setValue('from_account_id', first.accountId, { shouldValidate: true })
    setSplitLegs(null)
  }

  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 60, pointerEvents: open ? 'auto' : 'none', touchAction: open ? 'none' : 'auto' }}>
      <div data-testid="sheet-backdrop" onClick={() => { onClose(); setLongPressChip(null) }} style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.6)', opacity: open ? 1 : 0, transition: 'opacity 0.3s' }} />
      <div style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, background: c.surface,
        borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: '8px 18px calc(30px + env(safe-area-inset-bottom, 0px))',
        transform: open ? `translateY(${dragY}px)` : 'translateY(110%)',
        transition: dragY > 0 ? 'none' : 'transform 0.34s cubic-bezier(0.32,0.72,0,1)',
        boxShadow: '0 -10px 40px rgba(0,0,0,0.18)', maxHeight: '88svh', overflowY: 'auto',
        overscrollBehavior: 'contain', touchAction: 'pan-y',
      }}>
        <div
          onTouchStart={handleGrabStart}
          onTouchMove={handleGrabMove}
          onTouchEnd={handleGrabEnd}
          style={{ width: '100%', display: 'flex', justifyContent: 'center', padding: '4px 0 10px', cursor: 'grab', touchAction: 'none' }}
        >
          <div style={{ width: 40, height: 5, borderRadius: 999, background: c.faint }} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <div style={{ font: '800 19px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em' }}>
            {isTransfer ? 'Transfer' : isExpense ? 'Add Expense' : 'Add Income'}
          </div>
          <button aria-label="Close" onClick={onClose} style={{ width: 34, height: 34, borderRadius: 999, background: c.surface2, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
            <Glyph name="close" color={c.sub} size={16} />
          </button>
        </div>

        {/* Expense / Income / Transfer toggle */}
        <div style={{ display: 'flex', background: c.surface2, borderRadius: 14, padding: 4, marginBottom: 16, gap: 4 }}>
          {(['expense', 'income', 'transfer'] as const).map(t => {
            const active = txType === t
            const bg = active ? (t === 'income' ? c.good : t === 'transfer' ? c.accent : c.bad) : 'transparent'
            return (
              <button key={t} type="button" onClick={() => {
                setTxType(t)
                // Split payment is an expense-only idea — leaving the tab leaves the mode.
                if (t !== 'expense') setSplitLegs(null)
                // Cards fund expenses (and receive refunds, which start on the Income
                // purpose); their options vanish on the other tabs, so a card left in the
                // field would submit an id the select can no longer show.
                if (t !== 'expense' &&(state.credit_cards || []).some(cc => cc.id === fromAccountId)) {
                  setValue('from_account_id', accs[0]?.id || '', { shouldValidate: true })
                  // The picked card is gone, so there is no longer a pick to protect.
                  accountTouchedRef.current = false
                }
                setDescTyped(false)
                setSuggestedMasterId(null)
                setDismissedMentionId(null)
                // Leaving the income tab leaves reimbursement mode with it.
                if (t !== 'income') {
                  setIncomePurpose('income')
                  setReimbursementFor(null)
                }
                if (t === 'transfer') {
                  setValue('description', 'Transfer', { shouldValidate: true })
                } else {
                  // Reset description and category when switching between expense/income
                  setValue('description', '', { shouldValidate: false })
                  setValue('category_id', '', { shouldValidate: false })
                  // The category was just cleared — nothing picked to protect.
                  categoryTouchedRef.current = false
                  setSmartInput('')
                  setSmartParsed(null)
                }
              }} style={{
                flex: 1, border: 'none', borderRadius: 11, padding: '9px 0',
                font: '700 13px Plus Jakarta Sans',
                background: bg, color: active ? '#fff' : c.muted,
                cursor: 'pointer', transition: 'all 0.15s',
              }}>
                {t === 'expense' ? '↑ Out' : t === 'income' ? '↓ In' : '⇄ Move'}
              </button>
            )
          })}
        </div>

        {/* Income purpose. Only two options, and only on the income tab, so the
            common case (ordinary income) stays one tap away. */}
        {txType === 'income' && (!offline || incomePurpose === 'reimbursement') && (
          <div style={{ display: 'flex', background: c.surface2, borderRadius: 14, padding: 4, marginBottom: 16, gap: 4 }}>
            {([['income', 'Income'], ['reimbursement', 'Reimbursement']] as const).map(([p, label]) => {
              const active = incomePurpose === p
              return (
                <button key={p} type="button" onClick={() => {
                  setIncomePurpose(p)
                  if (p === 'income') {
                    setReimbursementFor(null)
                    // Ordinary income can't land on a card, and the card options vanish here.
                    if ((state.credit_cards || []).some(cc => cc.id === fromAccountId)) {
                      setValue('from_account_id', accs[0]?.id || '', { shouldValidate: true })
                    }
                  } else {
                    setValue('category_id', '', { shouldValidate: false })
                    categoryTouchedRef.current = false
                    // Choosing it teaches it better than reading about it does.
                    if (showReimbursementTip) onDismissReimbursementTip?.()
                  }
                }} style={{
                  flex: 1, border: 'none', borderRadius: 11, padding: '8px 0',
                  font: '700 12.5px Plus Jakarta Sans',
                  background: active ? c.good : 'transparent', color: active ? '#fff' : c.muted,
                  cursor: 'pointer', transition: 'all 0.15s',
                }}>
                  {label}
                </button>
              )
            })}
          </div>
        )}

        {/* Explains the choice at the moment it's offered, rather than in a
            carousel nobody re-reads. Appears only on the income tab, which is
            rare enough not to nag and is exactly when the concept matters. */}
        {txType === 'income' && showReimbursementTip && (
          <div style={{
            marginBottom: 16,
            background: c.accentSoft, border: `1px solid ${c.accent}33`, borderRadius: 12, padding: '10px 12px',
          }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <Undo2 size={14} color={c.accent} style={{ flexShrink: 0, marginTop: 1 }} />
              <div style={{ flex: 1 }}>
                <div style={{ font: '700 12px Plus Jakarta Sans', color: c.ink, marginBottom: 2 }}>Got paid back for something?</div>
                <div style={{ font: '500 11.5px Plus Jakarta Sans', color: c.muted, lineHeight: 1.5 }}>
                  Use <strong style={{ color: c.ink }}>Reimbursement</strong> when someone returns money for an expense you already recorded. It increases your account balance, but doesn't count as income.
                </div>
                {/* The example carries the idea faster than the explanation does,
                    so it gets its own line rather than trailing the paragraph. */}
                <div style={{ font: '600 11px Plus Jakarta Sans', color: c.accent, lineHeight: 1.5, marginTop: 6 }}>
                  Example: Gift ₹408 → Friend pays back ₹400 → Your actual expense is ₹8.
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
              <button
                type="button"
                onClick={onDismissReimbursementTip}
                style={{ background: 'none', border: 'none', color: c.accent, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', padding: '4px 6px' }}
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Smart input */}
        {isExpense && !isTransfer && (
          <div style={{ marginBottom: 14 }}>
            <div style={{ position: 'relative' }}>
              <span style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', display: 'flex', alignItems: 'center' }}>
                {aiParsing
                  ? <img src="/mint-thinking-loop.svg" width="20" height="20" alt="" style={{ display: 'block' }} />
                  : <svg width="20" height="20" viewBox="101 117 310 279" fill="none">
                      <path d="M101 395.49C236.782 395.49 330.786 318.895 363.861 177.89C228.078 177.89 134.075 254.485 101 395.49Z" fill={aiSuccess ? '#16C98A' : c.muted}/>
                      <path opacity="0.6" d="M119.93 377.33C187.33 296.93 259.29 245.87 354.43 186.33" stroke={aiSuccess ? '#F8F8F8' : c.muted} strokeWidth="12.288" strokeLinecap="round"/>
                      <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z" fill={aiSuccess ? '#9DE5CC' : c.muted}/>
                    </svg>
                }
              </span>
              <input
                ref={smartInputRef}
                value={smartInput}
                onChange={e => handleSmartInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    enterSubmittedRef.current = true
                    handleSmartSubmit()
                  }
                }}
                onBlur={() => {
                  if (enterSubmittedRef.current) { enterSubmittedRef.current = false; return }
                  if (smartInput.trim().length >= 2) handleSmartSubmit()
                }}
                onPaste={e => {
                  const items = e.clipboardData.items
                  for (const item of items) {
                    // Offline: no receipts (Save would refuse), same as the hidden camera button.
                    if (item.type.startsWith('image/') && onUploadReceipt && !offline) {
                      e.preventDefault()
                      const file = item.getAsFile()
                      if (file) attachReceiptFromShortcut(file)
                      return
                    }
                  }
                }}
                placeholder={autopilotEnabled ? 'e.g. "paid electricity bill 1200 via HDFC"' : 'e.g. "petrol 500 axis"'}
                enterKeyHint="done"
                style={{ ...inputStyle, paddingLeft: 36, paddingRight: SpeechRec ? 80 : 44 }}
              />
              {isExpense && !offline && !!onUploadReceipt && (
                <input
                  ref={receiptShortcutInputRef}
                  type="file"
                  accept="image/*"
                  aria-label="Choose receipt photo"
                  onChange={e => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) attachReceiptFromShortcut(file)
                  }}
                  style={{ display: 'none' }}
                />
              )}
              {isExpense && !offline && !!onUploadReceipt && (
                <button
                  type="button"
                  onClick={() => receiptShortcutInputRef.current?.click()}
                  aria-label="Attach receipt photo"
                  style={{
                    position: 'absolute', right: SpeechRec ? 44 : 8, top: '50%', transform: 'translateY(-50%)',
                    width: 32, height: 32, borderRadius: 999, border: 'none',
                    background: pendingReceipt ? c.accentSoft : c.surface,
                    color: pendingReceipt ? c.accent : c.sub,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    cursor: 'pointer', flexShrink: 0,
                  }}
                >
                  <Camera size={16} />
                </button>
              )}
              {SpeechRec && (
                <button
                  type="button"
                  onPointerDown={e => { e.preventDefault(); listening ? stopVoice() : startVoice() }}
                  aria-label={listening ? 'Stop recording' : 'Speak'}
                  style={{
                    position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                    width: 32, height: 32, borderRadius: 999, border: 'none',
                    background: listening ? '#EF4444' : c.surface,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    cursor: 'pointer', flexShrink: 0,
                    boxShadow: listening ? '0 0 0 5px #EF444430, 0 0 0 10px #EF444415' : 'none',
                    transition: 'background 0.15s, box-shadow 0.2s',
                  }}
                >
                  {listening ? (
                    <div style={{ display: 'flex', gap: 2.5, alignItems: 'center' }}>
                      {[0, 0.14, 0.28, 0.42].map((delay, i) => (
                        <div key={i} style={{
                          width: 3, height: 14, borderRadius: 2,
                          background: '#fff',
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
            </div>
            {/* Receipt status. Here, not inside More options, because the photo
                usually comes from the camera shortcut above and a collapsed
                section must never hide what the scan did. */}
            {(() => {
              const note = (text: string, color: string, onDismiss?: () => void) => (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 8, font: '600 12px Plus Jakarta Sans', color, lineHeight: 1.45 }}>
                  <span style={{ flex: 1 }}>{text}</span>
                  {onDismiss && (
                    <button type="button" aria-label="Dismiss" onClick={onDismiss}
                      style={{ background: 'none', border: 'none', padding: 2, cursor: 'pointer', color: c.muted, flexShrink: 0 }}>
                      <X size={14} />
                    </button>
                  )}
                </div>
              )
              if (receiptAttach.extracting) return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                  <MintAnimation variant="thinking" size={16} style={{ borderRadius: 4, flexShrink: 0 }} />
                  <span style={{ font: '600 12px Plus Jakarta Sans', color: c.muted }}>Reading receipt…</span>
                </div>
              )
              if (receiptAttach.error) return note(receiptAttach.error, '#EF4444', receiptAttach.clearStatus)
              if (receiptSuggestion) {
                const r = receiptSuggestion
                const parts = [
                  r.merchant ?? r.description,
                  r.items.length > 0 ? receiptDescription(r.items, null) : null,
                  r.amount != null ? fmt(r.amount) : null,
                  r.transaction_date,
                ].filter(Boolean)
                return (
                  <button
                    type="button"
                    onClick={applyReceiptSuggestion}
                    style={{
                      width: '100%', marginTop: 8, border: `1.5px dashed ${c.accent}`,
                      background: c.accentSoft, borderRadius: 10, padding: '8px 10px',
                      font: '600 12px Plus Jakarta Sans', color: c.accent, cursor: 'pointer', textAlign: 'left',
                    }}
                  >
                    From the receipt: {parts.join(' · ')}. Tap to fill
                  </button>
                )
              }
              if (receiptFilledUnsure) return note('Filled from the receipt, but some of it was hard to read. Check the details before saving.', c.sub, () => setReceiptFilledUnsure(false))
              if (receiptAttach.scanFailure === 'failed') return note('Couldn’t read the receipt just now. The photo is still attached, so fill in the details yourself.', c.sub, receiptAttach.clearStatus)
              if (receiptAttach.scanFailure === 'unreadable') return note('This photo doesn’t look like a receipt. It’s still attached, so fill in the details yourself.', c.sub, receiptAttach.clearStatus)
              if (pendingReceipt && !autopilotEnabled) return note('Receipt attached. Turn on Mint AI in Settings to fill in the details from receipts automatically.', c.muted)
              return null
            })()}
            {showSmartInputTip && (
              <div style={{
                marginTop: 8,
                background: c.accentSoft, border: `1px solid ${c.accent}33`, borderRadius: 12, padding: '10px 12px',
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                  <Sparkles size={14} color={c.accent} style={{ flexShrink: 0, marginTop: 1 }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ font: '700 12px Plus Jakarta Sans', color: c.ink, marginBottom: 2 }}>Try Smart Input</div>
                    <div style={{ font: '500 11.5px Plus Jakarta Sans', color: c.muted, lineHeight: 1.5 }}>
                      Type naturally, like "paid electricity bill 1200 via HDFC", and it fills in the details for you.{onUploadReceipt && ' Or paste a screenshot, or tap the camera icon, to attach a receipt photo — it reads the details automatically.'}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                  <button
                    type="button"
                    onClick={onDismissSmartInputTip}
                    style={{ background: 'none', border: 'none', color: c.accent, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', padding: '4px 6px' }}
                  >
                    Got it
                  </button>
                </div>
              </div>
            )}
            {smartParsed && (smartParsed.description || smartParsed.amount !== null) && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {smartParsed.description && (
                  <span style={{ background: c.accentSoft, color: c.accent, borderRadius: 999, padding: '3px 10px', font: '700 12px Plus Jakarta Sans' }}>
                    {smartParsed.description}
                  </span>
                )}
                {smartParsed.amount !== null && (
                  <span style={{ background: c.surface2, color: c.ink, borderRadius: 999, padding: '3px 10px', font: '700 12px Plus Jakarta Sans' }}>
                    ₹{smartParsed.amount}
                  </span>
                )}
                {smartParsed.merchantName && (
                  <span style={{ background: c.surface2, color: c.sub, borderRadius: 999, padding: '3px 10px', font: '600 12px Plus Jakarta Sans' }}>
                    at {smartParsed.merchantName}
                  </span>
                )}
                {smartParsed.categoryName && (
                  <span style={{ background: c.surface2, color: c.sub, borderRadius: 999, padding: '3px 10px', font: '600 12px Plus Jakarta Sans' }}>
                    {smartParsed.categoryName}
                  </span>
                )}
                {smartParsed.accountName && (
                  <span style={{ background: c.surface2, color: c.sub, borderRadius: 999, padding: '3px 10px', font: '600 12px Plus Jakarta Sans' }}>
                    {smartParsed.accountName}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* Quick chips — personal suggestions for Out and In (useQuickSuggestions).
            Collapses once the user starts entering the transaction another way;
            see showQuickChips. Hold-to-save stays expense-only, as before. */}
        {!isTransfer && !isReimbursing && chipList.length > 0 && (
          <div style={{
            // 240px is a deliberate over-estimate, NOT the measured height. The
            // row is ~110px today, but chip labels wrap on small screens, under
            // long localized labels, and at large accessibility font scales — a
            // snug max-height would clip them. Over-shooting only makes the
            // collapse start slightly faster; it cannot clip. Do not "tighten"
            // this to the observed height.
            maxHeight: showQuickChips ? '240px' : '0px',
            opacity: showQuickChips ? 1 : 0,
            overflow: 'hidden',
            marginBottom: showQuickChips ? 18 : 0,
            transition: 'max-height 0.3s cubic-bezier(0.4,0,0.2,1), opacity 0.2s ease, margin-bottom 0.3s cubic-bezier(0.4,0,0.2,1)',
          }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', maxHeight: '72px', overflow: 'hidden' }}>
              {chipList.map(s => {
                const { label } = s
                const active = descriptionVal === label
                const isLongPressed = longPressChip?.label === label
                const hold = () => { if (isExpense) startLongPress(label, s.categoryId) }
                return (
                  <div key={s.key} style={{ position: 'relative' }}>
                    <button
                      type="button"
                      onClick={() => !longPressChip && applySuggestion(s)}
                      onMouseDown={hold}
                      onMouseUp={cancelLongPress}
                      onMouseLeave={cancelLongPress}
                      onTouchStart={e => { e.preventDefault(); hold() }}
                      onTouchEnd={e => { e.preventDefault(); handleChipTouchEnd(s) }}
                      onContextMenu={e => e.preventDefault()}
                      style={{
                        border: `1.5px solid ${active || isLongPressed ? c.accent : c.faint}`,
                        cursor: 'pointer',
                        background: active || isLongPressed ? c.accentSoft : c.surface,
                        color: active || isLongPressed ? c.accent : c.sub,
                        borderRadius: 999, padding: '8px 14px',
                        font: '700 13px Plus Jakarta Sans', whiteSpace: 'nowrap',
                        userSelect: 'none', WebkitUserSelect: 'none',
                        // @ts-ignore
                        WebkitTouchCallout: 'none',
                      }}
                    >
                      {label}
                    </button>

                    {/* Mini quick-save popup on long press — fixed to avoid clipping */}
                    {isLongPressed && (
                      <div style={{
                        position: 'fixed', bottom: 'calc(50% - 60px)', left: '50%',
                        transform: 'translateX(-50%)',
                        background: c.surface, borderRadius: 16, padding: 14,
                        boxShadow: '0 8px 28px rgba(0,0,0,0.22)', border: `1px solid ${c.faint}`,
                        zIndex: 200, minWidth: 220, width: '80vw', maxWidth: 300,
                      }}>
                        <QuickAmountBody
                          title={`Quick Save — ${label}`}
                          accounts={state.accounts}
                          creditCards={state.credit_cards || []}
                          accountId={quickAccountId}
                          onAccountChange={setQuickAccountId}
                          amount={quickAmount}
                          onAmountChange={setQuickAmount}
                          onSave={handleQuickSave}
                          onCancel={() => setLongPressChip(null)}
                          autoFocus
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
            <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, marginTop: 6 }}>
              {suggestions.caption === 'usual-now' ? 'Usual around now · '
                : suggestions.caption === 'frequent' ? 'Suggested for you · ' : ''}
              {isExpense ? 'Tap to fill · Hold to quick save' : 'Tap to fill'}
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit(onSubmit)}>
          <div style={{ textAlign: 'center', marginBottom: 18 }}>
            <span style={{ font: '700 22px Plus Jakarta Sans', color: typeColor, verticalAlign: 'middle', marginRight: 4 }}>
              {isTransfer ? '⇄₹' : isExpense ? '−₹' : '+₹'}
            </span>
            <input
              {...amountField}
              ref={e => { amountField.ref(e); amountRef.current = e }}
              type="text"
              inputMode="decimal"
              placeholder="0"
              onFocus={e => { selectOnFocus(e.target); setAmountFocused(true) }}
              onChange={e => {
                const v = sanitizeAmountInput(e.target.value)
                if (v !== e.target.value) e.target.value = v
                amountField.onChange(e)
              }}
              onBlur={e => {
                setAmountFocused(false)
                const r = evaluateAmountExpression(e.target.value)
                e.target.value = r === null ? '' : String(round2(r))
                e.target.dispatchEvent(new Event('input', { bubbles: true }))
              }}
              onKeyDown={e => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                const r = evaluateAmountExpression(e.currentTarget.value)
                e.currentTarget.value = r === null ? '' : String(round2(r))
                e.currentTarget.dispatchEvent(new Event('input', { bubbles: true }))
              }}
              style={{ border: 'none', background: 'transparent', outline: 'none', width: 160, textAlign: 'center', font: '800 44px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.03em' }}
            />
            {amountFocused && (
              <div style={{ maxWidth: 220, margin: '8px auto 0' }}>
                <AmountOperatorRow
                  inputRef={amountRef}
                  onChange={next => {
                    if (!amountRef.current) return
                    amountRef.current.value = next
                    amountRef.current.dispatchEvent(new Event('input', { bubbles: true }))
                  }}
                />
              </div>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {!isTransfer && (
              <div>
                <label style={labelStyle}>Description</label>
                <div style={{ position: 'relative' }}>
                  <input {...register('description', { onChange: () => { setDescTyped(true); setDescActive(-1) } })}
                    placeholder={isExpense ? 'e.g. Evening Tea' : 'e.g. Salary'}
                    autoComplete="off"
                    role="combobox"
                    aria-expanded={descMatches.length > 0}
                    aria-autocomplete="list"
                    onFocus={() => setDescFocused(true)}
                    onBlur={() => { setDescFocused(false); setDescTyped(false) }}
                    onKeyDown={e => {
                      if (descMatches.length > 0) {
                        if (e.key === 'ArrowDown') { e.preventDefault(); setDescActive((descActiveIdx + 1) % descMatches.length); return }
                        if (e.key === 'ArrowUp') { e.preventDefault(); setDescActive(descActiveIdx <= 0 ? descMatches.length - 1 : descActiveIdx - 1); return }
                        if (e.key === 'Escape') { e.preventDefault(); setDescTyped(false); return }
                        if (e.key === 'Enter' && descActiveIdx >= 0) { e.preventDefault(); applySuggestion(descMatches[descActiveIdx]); return }
                      }
                      if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur() }
                    }}
                    style={{ ...inputStyle, borderColor: errors.description ? c.bad : c.faint }} />
                  <DescriptionSuggestions
                    items={descMatches}
                    activeIndex={descActiveIdx}
                    detail={suggestionDetail}
                    onPick={applySuggestion}
                    onHover={setDescActive}
                  />
                </div>
                {/* Merchant from history (filled) or named in the description
                    (offered). Shown here because Who / where may be folded away. */}
                {(suggestedMaster || mentionOffer || offerByDescription) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                    {!suggestedMaster && !mentionOffer && offerByDescription ? (
                      <button type="button" onClick={addOfferedMaster}
                        style={{
                          border: `1.5px dashed ${c.accent}`, background: c.accentSoft, color: c.accent,
                          borderRadius: 999, padding: '3px 10px', cursor: 'pointer', maxWidth: '100%',
                          font: '600 11.5px Plus Jakarta Sans', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                        }}>
                        + Add "{masterOffer}" as a {MASTER_TYPE_LABEL[MASTER_TYPES.MERCHANT].toLowerCase()}
                      </button>
                    ) : suggestedMaster ? (
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 6, borderRadius: 999,
                        padding: '4px 6px 4px 10px', background: c.accentSoft, color: c.accent,
                        font: '600 11.5px Plus Jakarta Sans', maxWidth: '100%',
                      }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>At {suggestedMaster.name}</span>
                        <button type="button" aria-label={`Remove ${suggestedMaster.name}`}
                          onClick={() => { setMasterId(''); setSuggestedMasterId(null) }}
                          style={{ border: 'none', background: 'transparent', color: c.accent, cursor: 'pointer', padding: '0 4px', font: '700 13px Plus Jakarta Sans', lineHeight: 1 }}>
                          ×
                        </button>
                      </span>
                    ) : mentionOffer && (
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 2, borderRadius: 999,
                        border: `1.5px dashed ${c.accent}`, color: c.accent, maxWidth: '100%',
                      }}>
                        <button type="button"
                          onClick={() => { setMasterId(mentionOffer.id); setMasterOffer(null); setSuggestedMasterId(mentionOffer.id) }}
                          style={{ border: 'none', background: 'transparent', color: c.accent, cursor: 'pointer', padding: '3px 2px 3px 10px', font: '600 11.5px Plus Jakarta Sans', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          At {mentionOffer.name}?
                        </button>
                        <button type="button" aria-label="Dismiss"
                          onClick={() => setDismissedMentionId(mentionOffer.id)}
                          style={{ border: 'none', background: 'transparent', color: c.accent, cursor: 'pointer', padding: '3px 8px 3px 4px', font: '700 13px Plus Jakarta Sans', lineHeight: 1 }}>
                          ×
                        </button>
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {isTransfer && accs.length < 2 ? (
              <div style={{ background: c.surface2, borderRadius: 14, padding: '18px 16px', textAlign: 'center' }}>
                <div style={{ font: '700 14px Plus Jakarta Sans', color: c.ink, marginBottom: 6 }}>Need at least 2 accounts</div>
                <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, lineHeight: 1.6 }}>
                  Add another account (e.g. Cash, Savings) from the Accounts section to enable transfers.
                </div>
              </div>
            ) : isTransfer ? (
              /* Transfer: From → To accounts */
              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <div style={{ flex: 1 }}>
                  <label style={labelStyle}>From</label>
                  <select {...register('from_account_id')} style={inputStyle}>
                    {accs.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
                <div style={{ color: c.accent, font: '700 18px Plus Jakarta Sans', marginTop: 18, flexShrink: 0 }}>→</div>
                <div style={{ flex: 1 }}>
                  <label style={labelStyle}>To</label>
                  <select
                    value={transferToAccountId}
                    onChange={e => setTransferToAccountId(e.target.value)}
                    style={{ ...inputStyle, borderColor: transferToAccountId === fromAccountId && fromAccountId ? c.bad : c.faint }}
                  >
                    {accs.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
              </div>
            ) : (
              // Split mode needs the full width for its leg rows, so the two columns
              // stack. Same block, same position — it just gets wider.
              <div style={{ display: 'flex', gap: 12, flexDirection: splitLegs ? 'column' : 'row' }}>
                <div style={{ flex: 1 }}>
                  {isReimbursing ? (
                    /* The linked expense takes the category slot: a reimbursement
                       has no category of its own, and this is the field that
                       actually needs filling in. */
                    <>
                      <label style={labelStyle}>Reimburses</label>
                      <button
                        type="button"
                        onClick={() => setPickerOpen(true)}
                        style={{
                          ...inputStyle, cursor: 'pointer', textAlign: 'left',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                          borderColor: reimbursementFor ? c.accent : c.faint,
                          color: reimbursementFor ? c.ink : c.muted,
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {linkedExpense ? linkedExpense.description : 'Choose expense'}
                        </span>
                        <span style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, flexShrink: 0, marginLeft: 8 }}>
                          {reimbursementFor ? `${fmt(reimbursementRemaining)} left` : '+'}
                        </span>
                      </button>
                      {reimbursementFor && amountVal > reimbursementRemaining && (
                        <div style={{ font: '600 11px Plus Jakarta Sans', color: c.bad, marginTop: 6 }}>
                          Only {fmt(reimbursementRemaining)} can still be reimbursed on this expense.
                        </div>
                      )}
                    </>
                  ) : (<>
                  <div style={fieldHeaderStyle}>
                    <label style={{ ...labelStyle, marginBottom: 0, display: 'flex', alignItems: 'center', gap: 5 }}>
                      Category
                      {txType === 'income' && <span style={{ color: c.muted, fontWeight: 400 }}>(optional)</span>}
                    </label>
                  </div>
                  <CategorySelect
                    value={categoryVal}
                    onChange={v => { categoryTouchedRef.current = true; setValue('category_id', v, { shouldValidate: true }) }}
                    state={state}
                    onAddCategory={onAddCategory}
                    allowAdd={!offline}
                    style={inputStyle}
                    includeEmpty={txType === 'income'}
                    emptyLabel="No category"
                    filterGroup={txType === 'income' ? INCOME_GROUP : undefined}
                    excludeGroups={txType === 'expense' ? [INCOME_GROUP, TRANSFER_GROUP] : undefined}
                    trackBorrowings={trackBorrowings}
                  />
                  {catSuggestions.length > 1 && (
                    <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {catSuggestions.map(cat => {
                        const active = categoryVal === cat.id
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => { categoryTouchedRef.current = true; setValue('category_id', cat.id, { shouldValidate: true }); setCatSuggestions([]) }}
                            style={{
                              border: `1.5px solid ${active ? c.accent : c.faint}`,
                              background: active ? c.accentSoft : c.surface2,
                              borderRadius: 8, padding: '5px 10px', cursor: 'pointer',
                              font: '600 12px Plus Jakarta Sans',
                              color: active ? c.accent : c.ink,
                              display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1,
                            }}
                          >
                            {cat.name}
                            <span style={{ font: '500 10px Plus Jakarta Sans', color: c.muted }}>{cat.group_name}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {aiSuggestion && !offline && (
                    <button
                      type="button"
                      onClick={async () => {
                        const newId = await onAddCategory(aiSuggestion.name, aiSuggestion.group)
                        categoryTouchedRef.current = true
                        setValue('category_id', newId, { shouldValidate: true })
                        setAiSuggestion(null)
                      }}
                      style={{
                        marginTop: 6, width: '100%', border: `1.5px dashed ${c.accent}`,
                        background: c.accentSoft, borderRadius: 10, padding: '7px 10px',
                        font: '600 12px Plus Jakarta Sans', color: c.accent,
                        cursor: 'pointer', textAlign: 'left',
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" style={{ verticalAlign: -1, marginRight: 4 }}><path d="M12 2l2.2 6.3L21 11l-6.8 2.7L12 20l-2.2-6.3L3 11l6.8-2.7z"/></svg>Create "{aiSuggestion.name}" in {aiSuggestion.group}?
                    </button>
                  )}
                  </>)}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={fieldHeaderStyle}>
                    <label style={{ ...labelStyle, marginBottom: 0 }}>{isReimbursing ? 'Received in' : 'Account'}</label>
                    {canSplit && (
                      <button
                        type="button"
                        onClick={() => splitLegs ? disableSplit() : enableSplit()}
                        // `font` is a shorthand and resets line-height, so it must come
                        // before lineHeight or the reset wins.
                        style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, font: '600 11px Plus Jakarta Sans', lineHeight: 1, color: splitLegs ? c.muted : c.accent }}
                      >
                        {splitLegs ? '✕ Split payment' : '+ Split payment'}
                      </button>
                    )}
                  </div>
                  {splitLegs ? (
                    <SplitLegsEditor
                      legs={splitLegs}
                      onChange={setSplitLegs}
                      total={amountVal}
                      accounts={accs}
                      creditCards={state.credit_cards || []}
                    />
                  ) : (
                    <select {...register('from_account_id', { onChange: () => { accountTouchedRef.current = true } })} style={inputStyle}>
                      <optgroup label="Bank / Cash">
                        {accs.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </optgroup>
                      {/* A card can also receive money back: a merchant refund to the card it
                          was paid with lowers what the card owes. */}
                      {(isExpense || isReimbursing) && (state.credit_cards || []).length > 0 && (
                        <optgroup label="Credit Cards">
                          {(state.credit_cards || []).map(cc => <option key={cc.id} value={cc.id}>{cc.name}</option>)}
                        </optgroup>
                      )}
                    </select>
                  )}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <div style={{ flex: 1.4, minWidth: 0 }}>
                <label style={labelStyle}>Date</label>
                <input type="date" {...register('date')} style={inputStyle} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Clock size={12} strokeWidth={2.5} /> Time
                </label>
                <input type="time" {...register('time')} style={inputStyle} />
              </div>
            </div>

            {hasAdvancedFields && (
              <MoreOptions open={effectiveShowAdvanced} onToggle={toggleAdvanced} setCount={advancedCount}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 12 }}>
                    <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted }}>
                      {isExpense && !offline ? 'Optional tags and receipt' : 'Optional tags'}
                    </div>

                    {isExpense && activeEvents.length > 0 && (
                      <div>
                        <label style={labelStyle}>Life event <span style={{ color: c.muted, fontWeight: 400 }}>(optional)</span></label>
                        <select value={eventId} onChange={e => setEventId(e.target.value)} style={{ ...inputStyle, cursor: 'pointer' }}>
                          <option value="">None</option>
                          {activeEvents.map(ev => (
                            <option key={ev.id} value={ev.id}>{ev.name}</option>
                          ))}
                        </select>
                      </div>
                    )}

                    {isMasterTaggable(txType) && state.masters.length > 0 && (
                      <div>
                        <label style={labelStyle}>{txType === 'income' ? 'Who from' : 'Who / where'} <span style={{ color: c.muted, fontWeight: 400 }}>(optional)</span></label>
                        <MasterSelect
                          value={masterId}
                          onChange={setMasterId}
                          state={state}
                          onAddMaster={onAddMaster}
                          allowAdd={!offline}
                          includeEmpty
                          emptyLabel="None"
                          style={{ ...inputStyle, cursor: 'pointer' }}
                        />
                      </div>
                    )}

                    {/* An AI-extracted name we don't have a master for. Offered,
                        never auto-created: the directory should only hold entities
                        the user chose to track, not every petrol pump on a receipt. */}
                    {masterOffer && !masterId && !offline && (
                      <button
                        type="button"
                        onClick={addOfferedMaster}
                        style={{
                          width: '100%', border: `1.5px dashed ${c.accent}`,
                          background: c.accentSoft, borderRadius: 10, padding: '8px 10px',
                          font: '600 12px Plus Jakarta Sans', color: c.accent,
                          cursor: 'pointer', textAlign: 'left',
                        }}
                      >
                        + Add "{masterOffer}" as a {MASTER_TYPE_LABEL[MASTER_TYPES.MERCHANT].toLowerCase()}
                      </button>
                    )}

                    {/* Offline: hidden, unless one is already picked — then it stays so
                        the user can remove it (Save explains why it's blocked). */}
                    {isExpense && !!onUploadReceipt && (!offline || !!pendingReceipt) && (
                      // Files go through useReceiptAttach, like the camera shortcut;
                      // scan status and errors show under Smart Input.
                      <ReceiptField
                        pendingReceipt={pendingReceipt}
                        existingPath={null}
                        onPick={setPendingReceipt}
                        onRemovePending={removePendingReceipt}
                        onFile={attachReceipt}
                      />
                    )}
                  </div>
              </MoreOptions>
            )}

            {efAvailable && !efFollowUp && (
              <EmergencyUseField on={efOn} onToggle={setEfOn} reserve={emergencyReserve} amount={amountVal > 0 ? amountVal : 0} />
            )}

            {household && shareBlockReason === null && (
              <ShareWithHouseholdField
                on={shareOn}
                onToggle={setShareOn}
                householdName={household.householdName}
                kind={shareKind}
                categories={household.categories}
                categoryId={shareCategoryEffective}
                onCategory={setShareCategoryId}
                disabled={sharing}
              />
            )}
            {household && shareOn && shareBlockReason !== null && (
              <div role="status" style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, textAlign: 'center', lineHeight: 1.5 }}>
                Sharing with Household is off — {SHARE_BLOCK_TEXT[shareBlockReason]}
              </div>
            )}

            {offline && (
              <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, textAlign: 'center', lineHeight: 1.5, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                <CloudOff size={13} strokeWidth={2.5} /> Offline. This will be saved when you review it online.
              </div>
            )}

            {saveError && (
              <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, textAlign: 'center', lineHeight: 1.5 }}>
                {saveError}
              </div>
            )}

            {efFollowUp && (
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" onClick={() => { setEfFollowUp(null); onClose() }} disabled={efBusy} style={{ flex: 1, background: c.surface2, color: c.muted, border: 'none', borderRadius: 14, padding: '12px', font: '700 13px Plus Jakarta Sans', cursor: 'pointer' }}>
                  {efFollowUp.retryable ? 'Keep without fund' : 'Close'}
                </button>
                {efFollowUp.retryable && (
                  <button type="button" onClick={() => runEmergencyUse(efFollowUp.tx, efFollowUp.amount)} disabled={efBusy} style={{ flex: 2, background: c.warn, color: '#fff', border: 'none', borderRadius: 14, padding: '12px', font: '700 13px Plus Jakarta Sans', cursor: efBusy ? 'not-allowed' : 'pointer', opacity: efBusy ? 0.7 : 1 }}>
                    {efBusy ? 'Retrying…' : 'Retry'}
                  </button>
                )}
              </div>
            )}

            {isTransfer && transferToAccountId === fromAccountId && fromAccountId && (
              <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, textAlign: 'center' }}>
                From and To accounts must be different
              </div>
            )}
          </div>

          <button type="submit" disabled={!valid || sharing || !!efFollowUp || efBusy} aria-busy={sharing || efBusy || undefined} style={{
            width: '100%', marginTop: 20, border: 'none', borderRadius: 15, padding: '15px 0',
            font: '800 16px Plus Jakarta Sans', cursor: valid ? 'pointer' : 'not-allowed',
            background: valid ? typeColor : c.faint, color: valid ? '#fff' : c.muted,
            boxShadow: valid ? `0 6px 16px ${typeColor}55` : 'none', transition: 'all 0.2s',
          }}>
            {sharing
              ? 'Saving to you and your household…'
              : valid
              ? isTransfer
                ? `Transfer  ·  ${fmt(amountVal)}`
                : `${isExpense ? 'Save Expense' : isReimbursing ? 'Save Reimbursement' : 'Add Income'}  ·  ${fmt(amountVal)}`
              : isReimbursing && !reimbursementFor
                ? 'Choose the expense this repays'
              : isTransfer
                ? 'Enter amount & select accounts'
                // Same hint the leg editor shows, so the button states the actual reason
                // rather than a generic one that can contradict it.
                : splitLegs && splitHint(splitLegs, amountVal).text
                  ? splitHint(splitLegs, amountVal).text
                  : 'Enter amount & description'}
          </button>
        </form>
      </div>

      <LinkReimbursementSheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        state={state}
        onPick={(targetId, remaining) => {
          setReimbursementFor(targetId)
          setReimbursementRemaining(remaining)
          const paidFrom = paidFromAccountId(targetId)
          if (paidFrom) setValue('from_account_id', paidFrom, { shouldValidate: true })
          // Prefill what is still owed: the whole point of opening this sheet is
          // usually to recover exactly that.
          if (!amountVal) setValue('amount', remaining, { shouldValidate: true })
          const target = state.transactions.find(t => t.id === targetId)
          if (target && !descriptionVal.trim()) {
            setValue('description', `Reimbursement · ${target.description}`, { shouldValidate: true })
          }
        }}
      />
    </div>
  )
}
