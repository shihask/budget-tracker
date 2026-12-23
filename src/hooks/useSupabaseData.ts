import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { SAVINGS_CHALLENGE_ENABLED } from '@/features/savings-challenge/lib/flag'
import { CONTRIBUTION_WINDOW, mergeContributionWindows, addContributions } from '@/features/savings-challenge/lib/contributions'
import type { ChallengeCreateInput, ChallengeCompleteResult, ChallengeUndoResult, ChallengePatch } from '@/features/savings-challenge/lib/rpc'
import { acceptsFreeformContribution } from '@/lib/goals'
import type { AppState, Account, Transaction, Commitment, Group, Category, CreditCard, Goal, GoalContribution, Savings, PlannedExpense, BudgetBucket, ForecastSettings, BudgetStrategySettings, SplitLegInput, UserAchievement, AchievementMetadata, Habit, HabitCompletion, HabitStatus, HabitCompletionStatus, HabitCompletionMetadata, HabitFrequency, LifeEvent, Master, EmergencyFundEntry, SavingsChallengeCell } from '@/types'
import { emergencyUseOf, type EmergencyFundResult } from '@/lib/emergency-fund'
import { evaluateEvent } from '@/lib/achievement-engine'
import { computeChallengeResultUpdate } from '@/lib/challenge'
import { computeHabitUpdate, type HabitCounters } from '@/lib/habit-engine'
import { INCOME_GROUP, TRANSFER_GROUP, BORROWING_GROUP, SAVINGS_GROUP, ADJUSTMENT_GROUP } from '@/lib/constants'
import { getCreditCardBilling } from '@/lib/credit-card'
import { normalizeMasterName, duplicateMasterMessage, ensurePersonMaster, masterPaid, masterReceived, masterActivity } from '@/lib/masters'
import { withTimeout, iso, localIso, txTime, TODAY, fmt, round2 } from '@/lib/utils'
import type { PickedReceipt } from '@/lib/imageCompress'
import { delta, cardDelta, txDeltas, applyDeltas } from '@/lib/transaction-deltas'
import { executeTransaction } from '@/lib/execute-transaction'
import { ShareNotConfirmedError } from '@/features/household/lib/share'
import { paidForChoices, type PaidSchedule } from '@/lib/recurring'
import { getCurrentFinancialCycle } from '@/lib/financial-cycle'
import { amountBounds, categoriesMatchingSearch, escapeIlike, mastersMatchingSearch, quotePostgrest, SEARCH_MAX_ROWS, type TransactionFilterState } from '@/lib/transactionFilters'
import { createHistoryLoader, reconcileHistory, SUGGESTION_COLUMNS, HISTORY_DAYS, HISTORY_MAX_ROWS, type HistoryLoader, type SuggestionRow } from '@/lib/quick-suggest'
import {
  readQueue, updateQueue, buildQueueItem, toPendingTransaction, applyQueuedDeltas, reconcileQueue,
  removeQueuedFromState, isOnline, isNetworkError, toQueueError, type QueuedTransaction,
} from '@/lib/offline-queue'
import {
  isCardTransferLeg, cardTransferId, feeCategoryPlacement, FEE_CATEGORY_NAME, CARD_TRANSFER_LOCKED_MESSAGE,
  CardTransferNotConfirmedError, type CardTransferSave,
} from '@/lib/card-transfer'
import type { NewTransactionInput } from '@/types'

const RECEIPT_NETWORK_TIMEOUT_MS = 20_000

// Lives in lib/transaction-deltas (shared with the offline queue); re-exported
// here for existing importers.
export { delta }

/** Thrown by addTransaction when an offline entry could not be written to this
 *  device's storage — the caller must keep the form open, never report it saved. */
export class OfflineStoreError extends Error {}
/** Thrown by addTransaction for input that can't be queued offline (reimbursements). */
export class OfflineUnsupportedError extends Error {}

export interface SaveOfflineResult {
  saved: number
  failed: number
  /** A network error stopped the run; the rest is still queued. */
  networkStopped: boolean
  /** Another Save all was already running; this call did nothing. */
  skipped: boolean
}

/** Which queued ids the server already has. `null` = can't know (offline, or
 *  the lookup itself failed) — and "can't know" must never count as "saved".
 *  Looks up every queued id, not only 'uncertain' ones: another tab may have
 *  saved an item this tab still holds as 'offline'. */
async function lookupServerIds(ids: string[]): Promise<Set<string> | null> {
  if (ids.length === 0) return new Set()
  if (!isOnline()) return null
  try {
    const { data, error } = await supabase.from('transactions').select('id').in('id', ids)
    if (error) return null
    return new Set((data as { id: string }[]).map(r => r.id))
  } catch {
    return null
  }
}

/** Reads the stored queue and drops what the server already has — ALWAYS before
 *  any overlay is applied, so a save whose response was lost is never counted
 *  twice. Offline it changes nothing. */
async function reconcileStoredQueue(userId: string): Promise<{ remaining: QueuedTransaction[]; alreadySaved: string[] }> {
  const queue = readQueue(userId)
  if (queue.length === 0) return { remaining: [], alreadySaved: [] }
  const { remaining, alreadySaved } = reconcileQueue(queue, await lookupServerIds(queue.map(q => q.id)))
  if (alreadySaved.length > 0) {
    const done = new Set(alreadySaved.map(q => q.id))
    updateQueue(userId, q => q.filter(x => !done.has(x.id)))
  }
  return { remaining, alreadySaved: alreadySaved.map(q => q.id) }
}

/** Displayed state after a server snapshot: the fresh parts plus the queue's
 *  overlay, applied exactly once. Only parts that were actually fetched are
 *  overlaid — a part that failed to load keeps its current (already overlaid)
 *  value, so nothing is ever layered twice. Pending rows are always re-derived
 *  from the queue, never carried over. */
function overlaySnapshot(
  s: AppState,
  fresh: { accounts?: Account[] | null; credit_cards?: CreditCard[] | null; transactions?: Transaction[] | null },
  queue: QueuedTransaction[],
): AppState {
  const baseTxns = fresh.transactions ?? s.transactions.filter(t => !t.pending_sync)
  const o = applyQueuedDeltas(
    { accounts: fresh.accounts ?? [], credit_cards: fresh.credit_cards ?? [], transactions: baseTxns },
    queue, s.categories,
  )
  return {
    ...s,
    accounts: fresh.accounts ? o.accounts : s.accounts,
    credit_cards: fresh.credit_cards ? o.credit_cards : s.credit_cards,
    transactions: o.transactions,
  }
}

/** Resolves a leg's mixed account/card id into the right column, mirroring the
 *  `isCreditCard` branch in addTransaction. Amount signs stay server-side. */
const toSplitLegPayload = (leg: SplitLegInput, creditCardIds: Set<string>) => ({
  id:             leg.id ?? null,
  account_id:     creditCardIds.has(leg.accountId) ? null : leg.accountId,
  credit_card_id: creditCardIds.has(leg.accountId) ? leg.accountId : null,
  amount:         leg.amount,
})

const EMPTY_STATE: AppState = {
  accounts: [],
  categories: [],
  groups: [],
  credit_cards: [],
  settings: { id: '', weekly_budget: 5000, emergency_fund: 0, emergency_target_months: 3, salary_date: null, track_credit_cards: false, track_borrowings: true, autopilot_enabled: false, weekly_budget_scope: null, ai_requests_used: 0, ai_requests_reset_at: null, ai_tokens_used: 0, ai_usage_pct: 0, ai_usage_enforcing: false, budget_period: 'weekly', weekly_start_day: 1, monthly_start_date: 1, notifications_enabled: false, notify_daily_reminder: true, notify_budget_alert: true, notify_commitments: true, notify_weekly_summary: true, notify_evening_recap: true, track_savings: false, budget_mode: 'auto', hero_mode: 'remaining', challenge_enabled: false, challenge_difficulty: 'medium', challenge_streak: 0, challenge_pot: 0, challenge_leaves: 0, challenge_month_leaves: 0, challenge_last_date: null, challenge_excluded_txn_ids: [], challenge_total_days: 0, challenge_success_days: 0, challenge_clean_streak: 0, reflection_days_count: 0, last_reflection_date: null, monthly_salary: null, income_pattern: 'monthly', weekly_income: null, income_day: null, average_daily_income: null, working_days_per_week: null, business_monthly_drawings: null, primary_income_category_id: null, cycle_start_free_money: null, cycle_snapshot_key: null, affordability_snapshot_date: null, affordability_snapshot_daily_lifestyle: null, affordability_snapshot_bills_total: null, track_aa_sync: false },
  forecast_settings: { id: '', enabled: true, days: 30, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' },
  budget_strategy_settings: { id: '', budget_strategy: 'none', custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' },
  commitments: [],
  borrowings: [],
  transactions: [],
  goals: [],
  goal_contributions: [],
  user_achievements: [],
  habits: [],
  savings: [],
  planned_expenses: [],
  events: [],
  masters: [],
}

const DEFAULT_SETTINGS = { weekly_budget: 5000, emergency_fund: 0, salary_date: null, track_credit_cards: false, track_projects: false }

const DEFAULT_GROUPS: { name: string; is_system?: boolean; is_editable?: boolean; is_deletable?: boolean; type?: string }[] = [
  { name: 'Lifestyle',   type: 'discretionary' },
  { name: 'Utilities',   type: 'essential' },
  { name: 'Transport',   type: 'essential' },
  { name: 'Health',      type: 'essential' },
  { name: 'Family',      type: 'essential' },
  { name: 'Obligations', type: 'commitment' },
  { name: 'Other',       type: 'discretionary' },
  { name: TRANSFER_GROUP,   is_system: true, is_editable: false, is_deletable: false, type: 'transfer' },
  { name: INCOME_GROUP,     is_system: true, is_editable: false, is_deletable: false, type: 'income' },
  { name: ADJUSTMENT_GROUP, is_system: true, is_editable: false, is_deletable: false, type: 'adjustment' },
]

const DEFAULT_CATEGORIES: { name: string; group_name: string; is_system?: boolean }[] = [
  // Lifestyle
  { name: 'Food',                 group_name: 'Lifestyle' },
  { name: 'Tea & Snacks',         group_name: 'Lifestyle' },
  { name: 'Groceries',            group_name: 'Lifestyle' },
  { name: 'Shopping',             group_name: 'Lifestyle' },
  { name: 'Entertainment',        group_name: 'Lifestyle' },
  { name: 'Personal Care',        group_name: 'Lifestyle' },
  { name: 'Clothing',             group_name: 'Lifestyle' },
  { name: 'Gifts',                group_name: 'Lifestyle' },
  // Utilities
  { name: 'Electricity',          group_name: 'Utilities' },
  { name: 'Water',                group_name: 'Utilities' },
  { name: 'Internet',             group_name: 'Utilities' },
  { name: 'Mobile Recharge',      group_name: 'Utilities' },
  { name: 'Cooking Gas',          group_name: 'Utilities' },
  { name: 'Subscription',         group_name: 'Utilities' },
  { name: 'Household Supplies',   group_name: 'Utilities' },
  // Transport
  { name: 'Fuel',                 group_name: 'Transport' },
  { name: 'Bus',                  group_name: 'Transport' },
  { name: 'Train',                group_name: 'Transport' },
  { name: 'Taxi & Ride',           group_name: 'Transport' },
  { name: 'Parking',              group_name: 'Transport' },
  { name: 'Vehicle Maintenance',  group_name: 'Transport' },
  // Health
  { name: 'Medical',              group_name: 'Health' },
  { name: 'Pharmacy',             group_name: 'Health' },
  { name: 'Doctor Consultation',  group_name: 'Health' },
  { name: 'Lab Test',             group_name: 'Health' },
  // Family
  { name: 'Child Care',           group_name: 'Family' },
  { name: 'Education',            group_name: 'Family' },
  { name: 'Pet Care',             group_name: 'Family' },
  { name: 'Family Expense',       group_name: 'Family' },
  // Obligations
  { name: 'Loan EMI',             group_name: 'Obligations' },
  { name: 'Credit Card Bill',     group_name: 'Obligations' },
  { name: 'Insurance Premium',    group_name: 'Obligations' },
  { name: 'Rent',                 group_name: 'Obligations' },
  { name: 'School Fees',          group_name: 'Obligations' },
  // Other
  { name: 'Other Expense',        group_name: 'Other' },
  // System categories
  { name: 'Transfer',             group_name: TRANSFER_GROUP,   is_system: true },
  { name: 'Salary',               group_name: INCOME_GROUP,     is_system: true },
  { name: 'Freelance',            group_name: INCOME_GROUP,     is_system: true },
  { name: 'Refund',               group_name: INCOME_GROUP,     is_system: true },
  { name: 'Other Income',         group_name: INCOME_GROUP,     is_system: true },
  { name: 'Opening Balance',      group_name: ADJUSTMENT_GROUP, is_system: true },
  { name: 'Balance Adjustment',   group_name: ADJUSTMENT_GROUP, is_system: true },
]

const DEFAULT_INCOME_CATEGORIES = ['Salary', 'Freelance', 'Refund', 'Other Income']
const BORROWING_CATEGORIES = ['Lent Money', 'Lent Repayment', 'Borrowed Money', 'Borrow Repayment']
const ADJUSTMENT_CATEGORIES = ['Opening Balance', 'Balance Adjustment']

// Metadata applied to system groups on load/migration
const SYSTEM_GROUP_META: Record<string, { type: string; is_editable: boolean; is_deletable: boolean }> = {
  [INCOME_GROUP]:     { type: 'income',     is_editable: false, is_deletable: false },
  [TRANSFER_GROUP]:   { type: 'transfer',   is_editable: false, is_deletable: false },
  [BORROWING_GROUP]:  { type: 'borrowing',  is_editable: false, is_deletable: false },
  [SAVINGS_GROUP]:    { type: 'savings',    is_editable: false, is_deletable: false },
  [ADJUSTMENT_GROUP]: { type: 'adjustment', is_editable: false, is_deletable: false },
}

const SAVINGS_TYPE_LABEL: Record<string, string> = {
  sip:     'SIP / Mutual Fund',
  gold:    'Gold Scheme',
  rd:      'Recurring Deposit',
  fd:      'Fixed Deposit',
  ppf_nps: 'PPF / NPS',
  ppf:     'PPF',
  nps:     'NPS',
  chit:    'Chit Fund',
  custom:  'Savings',
}
// Which due date a recorded payment is for. undefined = the caller didn't ask the
// user (RemindersBar) → the same default the picker would show; null = leave it.
function resolvePaidThrough(
  state: AppState,
  item: PaidSchedule,
  lastPaidDate: string | null,
  paidFor: string | null | undefined,
): string | null {
  if (paidFor !== undefined) return paidFor
  const choice = paidForChoices(item, lastPaidDate, new Date(), getCurrentFinancialCycle(state).cycleStart)
  return choice ? localIso(choice.defaultDue) : null
}

const savingsContribNote = (type: string) => `${SAVINGS_TYPE_LABEL[type] ?? 'Savings'} Contribution`
const savingsWithdrawNote = (type: string, isChit: boolean) =>
  isChit ? 'Chit Fund Payout' : `${SAVINGS_TYPE_LABEL[type] ?? 'Savings'} Redemption`
const SAVINGS_CATEGORIES = ['SIP', 'Mutual Fund', 'Gold Scheme', 'Recurring Deposit', 'Fixed Deposit', 'PPF', 'NPS', 'Chit Fund']

/** The writable half of a Master. Omitting 'display_name' is what makes writing
 *  the GENERATED ALWAYS column a compile error rather than a runtime 428C9 from
 *  Postgres — so patches take Partial<MasterForm>, never Partial<Master>. */
export type MasterForm = Omit<Master, 'id' | 'user_id' | 'display_name' | 'created_at' | 'updated_at' | 'deleted_at'>

const TXN_PAGE_SIZE = 200

export function useSupabaseData(userId: string) {
  const [state, setState] = useState<AppState>(EMPTY_STATE)
  const [loading, setLoading] = useState(true)
  const [usingSupabase, setUsingSupabase] = useState(false)
  const [allTransactionsLoaded, setAllTransactionsLoaded] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const receiptUrlCache = useRef(new Map<string, { url: string; expiresAt: number }>())
  // Display copy of this user's offline queue. localStorage (offline-queue.ts)
  // is the source of truth; this only drives the banner and review sheet.
  // Tagged with its owner and exposed only when it matches `userId`, so a
  // previous user's queue can never render — not even for one frame mid-switch.
  const [queueView, setQueueView] = useState<{ uid: string; items: QueuedTransaction[] }>({ uid: userId, items: [] })
  const setOfflineQueue = useCallback((items: QueuedTransaction[]) => setQueueView({ uid: userId, items }), [userId])
  const offlineQueue = queueView.uid === userId ? queueView.items : []
  const savingOfflineRef = useRef(false)

  useEffect(() => {
    async function load() {
      try {
        const [
          { data: settingsRow },
          { data: accounts },
          { data: categories },
          { data: groups },
          { data: credit_cards },
          { data: borrowings },
          { data: commitments },
          { data: transactions },
          { data: goals },
          { data: goalContribs },
          { data: userAchievements },
          { data: habitsRows },
          { data: savingsRows },
          { data: forecastRow },
          { data: budgetStrategyRow },
          { data: plannedExpenses },
          { data: eventRows },
          { data: masterRows },
          { data: challengeContribs },
        ] = await Promise.all([
          supabase.from('settings').select('*').eq('user_id', userId).limit(1).single(),
          supabase.from('accounts').select('*').eq('is_active', true).eq('user_id', userId).order('name'),
          supabase.from('categories').select('*').eq('user_id', userId).order('group_name'),
          supabase.from('groups').select('*').eq('user_id', userId).order('name'),
          supabase.from('credit_cards').select('*').eq('user_id', userId).eq('is_active', true).order('name'),
          supabase.from('borrowings').select('*').eq('user_id', userId).order('person_name'),
          supabase.from('commitments').select('*').eq('user_id', userId).order('name'),
          supabase.from('transactions')
            .select('*, category:categories(*)')
            .eq('user_id', userId)
            .order('transaction_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(TXN_PAGE_SIZE),
          supabase.from('goals').select('*').eq('user_id', userId).eq('is_active', true).order('created_at', { ascending: false }),
          // Flag off: exactly the pre-feature query. Flag on: two windows of 200 so
          // savings-challenge cells can't push other goals' history out (see
          // mergeContributionWindows). The .neq needs the migration's source value.
          SAVINGS_CHALLENGE_ENABLED
            ? supabase.from('goal_contributions').select('*').eq('user_id', userId).neq('source', 'savings_challenge').order('created_at', { ascending: false }).limit(CONTRIBUTION_WINDOW)
            : supabase.from('goal_contributions').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
          supabase.from('user_achievements').select('*').eq('user_id', userId).order('unlocked_at', { ascending: false }),
          supabase.from('habits').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
          supabase.from('savings').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
          supabase.from('forecast_settings').select('*').eq('user_id', userId).limit(1).single(),
          supabase.from('budget_strategy_settings').select('*').eq('user_id', userId).limit(1).single(),
          supabase.from('planned_expenses').select('*').eq('user_id', userId).order('planned_date'),
          supabase.from('events').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
          // `deleted_at IS NULL` is the entire cost of soft-deleting this table.
          // This is the ONLY read of `masters` in v1.60 — keep it that way, or
          // repeat the filter wherever the next one appears.
          supabase.from('masters').select('*').eq('user_id', userId).is('deleted_at', null).order('name'),
          // The savings-challenge window (flag on only). No request at all with the flag off.
          SAVINGS_CHALLENGE_ENABLED
            ? supabase.from('goal_contributions').select('*').eq('user_id', userId).eq('source', 'savings_challenge').order('created_at', { ascending: false }).limit(CONTRIBUTION_WINDOW)
            : Promise.resolve({ data: null }),
        ])

        // First login — seed settings
        let settings = settingsRow
        if (!settings) {
          const { data: created, error } = await supabase
            .from('settings')
            .insert({ ...DEFAULT_SETTINGS, user_id: userId })
            .select('*').single()
          if (error || !created) { console.error('Failed to create settings:', error); setLoading(false); return }
          settings = created
        }

        // First login — seed forecast_settings
        let forecastSettings = forecastRow as ForecastSettings | null
        if (!forecastSettings) {
          const { data: created } = await supabase
            .from('forecast_settings')
            .insert({ user_id: userId, enabled: true, days: 60, commitment_ids: null, savings_ids: null, salary_override: null })
            .select('*').single()
          forecastSettings = (created as ForecastSettings) ?? { id: '', user_id: userId, enabled: true, days: 60, commitment_ids: null, savings_ids: null, salary_override: null, forecast_mode: 'planned' }
        }
        forecastSettings.forecast_mode ??= 'planned'

        // First login — seed budget_strategy_settings
        let budgetStrategySettings = budgetStrategyRow as BudgetStrategySettings | null
        if (!budgetStrategySettings) {
          const defaults = { user_id: userId, budget_strategy: 'none' as const, custom_needs_pct: 50, custom_wants_pct: 30, custom_savings_pct: 20, budget_strategy_base: 'income' as const }
          const { data: created } = await supabase
            .from('budget_strategy_settings')
            .insert(defaults)
            .select('*').single()
          budgetStrategySettings = (created as BudgetStrategySettings) ?? { id: '', ...defaults }
        }

        // First login — seed groups
        let userGroups = groups || []
        if (userGroups.length === 0) {
          const { data: seededGroups } = await supabase
            .from('groups')
            .insert(DEFAULT_GROUPS.map(g => ({ ...g, user_id: userId })))
            .select('*')
          userGroups = seededGroups || []
        }

        // First login — seed categories
        let userCategories = categories || []
        if (userCategories.length === 0) {
          const { data: seededCats } = await supabase
            .from('categories')
            .insert(DEFAULT_CATEGORIES.map(c => ({ ...c, user_id: userId })))
            .select('*')
          userCategories = seededCats || []
        }

        // Dedup ALL groups by name (in-memory — initial query already loaded all rows incl. duplicates)
        const groupsByName = new Map<string, Group[]>()
        for (const g of userGroups as Group[]) {
          const arr = groupsByName.get(g.name) || []
          arr.push(g)
          groupsByName.set(g.name, arr)
        }
        const groupExtras: string[] = []
        const dedupedGroups: Group[] = []
        for (const rows of groupsByName.values()) {
          dedupedGroups.push(rows[0])
          for (const extra of rows.slice(1)) groupExtras.push(extra.id)
        }
        if (groupExtras.length > 0) {
          await supabase.from('groups').delete().in('id', groupExtras)
        }
        userGroups = dedupedGroups

        // Migration: ensure Income group exists with system metadata
        const existingIncomeGroup = userGroups.find(g => g.name === INCOME_GROUP)
        if (!existingIncomeGroup) {
          const { data: newGroup } = await supabase
            .from('groups').insert({ name: INCOME_GROUP, user_id: userId, is_system: true, is_editable: false, is_deletable: false, type: 'income' }).select('*').single()
          if (newGroup) userGroups = [...userGroups, newGroup as Group]
        } else if (!existingIncomeGroup.is_system) {
          await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'income' }).eq('id', existingIncomeGroup.id)
          userGroups = userGroups.map(g => g.id === existingIncomeGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'income' as const } : g)
        }

        // Migration: ensure Transfer group is marked system with metadata
        const existingTransferGroup = userGroups.find(g => g.name === TRANSFER_GROUP)
        if (existingTransferGroup && (!existingTransferGroup.is_system || existingTransferGroup.is_editable !== false)) {
          await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'transfer' }).eq('id', existingTransferGroup.id)
          userGroups = userGroups.map(g => g.id === existingTransferGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'transfer' as const } : g)
        }

        // Migration: ensure Adjustment group exists (always a system group)
        const existingAdjustmentGroup = userGroups.find(g => g.name === ADJUSTMENT_GROUP)
        if (!existingAdjustmentGroup) {
          const { data: newGroup } = await supabase
            .from('groups').insert({ name: ADJUSTMENT_GROUP, user_id: userId, is_system: true, is_editable: false, is_deletable: false, is_visible: false, type: 'adjustment' }).select('*').single()
          if (newGroup) userGroups = [...userGroups, newGroup as Group]
        } else if (!existingAdjustmentGroup.is_system) {
          await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'adjustment' }).eq('id', existingAdjustmentGroup.id)
          userGroups = userGroups.map(g => g.id === existingAdjustmentGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'adjustment' as const } : g)
        }

        // Migration: apply type/is_editable/is_deletable to any known system group that's missing them
        for (const [groupName, meta] of Object.entries(SYSTEM_GROUP_META)) {
          const g = userGroups.find(x => x.name === groupName)
          if (g && g.is_system && g.type == null) {
            await supabase.from('groups').update(meta).eq('id', g.id)
            userGroups = userGroups.map(x => x.id === g.id ? { ...x, ...meta } as Group : x)
          }
        }

        // Dedup ALL categories by (name, group_name) — same in-memory approach
        const catsByKey = new Map<string, Category[]>()
        for (const cat of userCategories as Category[]) {
          const key = `${cat.name}|${cat.group_name}`
          const arr = catsByKey.get(key) || []
          arr.push(cat)
          catsByKey.set(key, arr)
        }
        const catExtras: string[] = []
        const catIdRemap = new Map<string, string>()
        const dedupedCats: Category[] = []
        for (const rows of catsByKey.values()) {
          dedupedCats.push(rows[0])
          for (const extra of rows.slice(1)) {
            catExtras.push(extra.id)
            catIdRemap.set(extra.id, rows[0].id)
          }
        }
        if (catExtras.length > 0) {
          for (const [extraId, canonicalId] of catIdRemap) {
            await supabase.from('transactions').update({ category_id: canonicalId }).eq('category_id', extraId)
          }
          await supabase.from('categories').delete().in('id', catExtras)
        }
        userCategories = dedupedCats

        // Ensure Income categories exist (always seeded, is_system=true)
        const existingIncomeNames = userCategories.filter(c => c.group_name === INCOME_GROUP).map(c => c.name)
        const incomeCatsToAdd = DEFAULT_INCOME_CATEGORIES.filter(n => !existingIncomeNames.includes(n))
        if (incomeCatsToAdd.length > 0) {
          const { data: newCats } = await supabase
            .from('categories')
            .insert(incomeCatsToAdd.map(name => ({ name, group_name: INCOME_GROUP, user_id: userId, is_system: true })))
            .select('*')
          if (newCats) userCategories = [...userCategories, ...(newCats as Category[])]
        }

        // Ensure Adjustment categories exist (always seeded, is_system=true)
        const existingAdjustmentNames = userCategories.filter(c => c.group_name === ADJUSTMENT_GROUP).map(c => c.name)
        const adjustmentCatsToAdd = ADJUSTMENT_CATEGORIES.filter(n => !existingAdjustmentNames.includes(n))
        if (adjustmentCatsToAdd.length > 0) {
          const { data: newCats } = await supabase
            .from('categories')
            .insert(adjustmentCatsToAdd.map(name => ({ name, group_name: ADJUSTMENT_GROUP, user_id: userId, is_system: true })))
            .select('*')
          if (newCats) userCategories = [...userCategories, ...(newCats as Category[])]
        }

        // Ensure Borrowing group and categories exist when tracker is enabled
        if (settings.track_borrowings) {
          const existingBorrowingGroup = userGroups.find(g => g.name === BORROWING_GROUP)
          if (!existingBorrowingGroup) {
            const { data: newGroup } = await supabase
              .from('groups').insert({ name: BORROWING_GROUP, user_id: userId, is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' }).select('*').single()
            if (newGroup) userGroups = [...userGroups, newGroup as Group]
          } else if (!existingBorrowingGroup.is_system) {
            await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' }).eq('id', existingBorrowingGroup.id)
            userGroups = userGroups.map(g => g.id === existingBorrowingGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' as const } : g)
          }
          const existingBorrowingNames = userCategories.filter(c => c.group_name === BORROWING_GROUP).map(c => c.name)
          const borrowingCatsToAdd = BORROWING_CATEGORIES.filter(n => !existingBorrowingNames.includes(n))
          if (borrowingCatsToAdd.length > 0) {
            const { data: newCats } = await supabase
              .from('categories')
              .insert(borrowingCatsToAdd.map(name => ({ name, group_name: BORROWING_GROUP, user_id: userId, is_system: true })))
              .select('*')
            if (newCats) userCategories = [...userCategories, ...(newCats as Category[])]
          }
        }

        const txnList = (transactions as Transaction[]) || []
        const snapshot: AppState = {
          accounts: accounts || [],
          categories: userCategories as Category[],
          groups: userGroups as Group[],
          credit_cards: (credit_cards as CreditCard[]) || [],
          settings,
          forecast_settings: forecastSettings,
          budget_strategy_settings: budgetStrategySettings,
          commitments: (commitments as Commitment[]) || [],
          borrowings: borrowings || [],
          transactions: txnList,
          goals: (goals as Goal[]) || [],
          goal_contributions: SAVINGS_CHALLENGE_ENABLED
            ? mergeContributionWindows((goalContribs as GoalContribution[]) || [], (challengeContribs as GoalContribution[] | null) || [])
            : (goalContribs as GoalContribution[]) || [],
          user_achievements: (userAchievements as UserAchievement[]) || [],
          habits: (habitsRows as Habit[]) || [],
          savings: (savingsRows as Savings[]) || [],
          planned_expenses: (plannedExpenses as PlannedExpense[]) || [],
          events: (eventRows as LifeEvent[]) || [],
          masters: (masterRows as Master[]) || [],
        }
        // Offline queue: reconcile against the server FIRST, then overlay what is
        // still queued onto this fresh snapshot — exactly once. Offline (or served
        // from the service-worker cache) reconciliation proves nothing and
        // changes nothing.
        const { remaining } = await reconcileStoredQueue(userId)
        setState(overlaySnapshot(snapshot, {
          accounts: snapshot.accounts, credit_cards: snapshot.credit_cards, transactions: txnList,
        }, remaining))
        setOfflineQueue(remaining)
        setAllTransactionsLoaded(txnList.length < TXN_PAGE_SIZE)
        setUsingSupabase(true)
      } catch (err) {
        console.error('Supabase load failed:', err)
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [userId, setOfflineQueue])

  const addTransaction = useCallback(async (
    form: NewTransactionInput,
    /** "Share with Household". `id` is held by the caller across retries of the
     *  same form, so a retry after a lost answer returns the existing pair. */
    share?: { id: string; householdCategoryId: string },
  ): Promise<Transaction | undefined> => {
    const s0 = stateRef.current
    const d = txDeltas(form, new Set(s0.credit_cards.map(c => c.id)))
    // Generated ONCE, here. It is the queue key, the p_id on every attempt, and the
    // final server id — never regenerated on retry. That is what makes retries safe.
    const id = share?.id ?? crypto.randomUUID()

    // A shared save needs the server end to end: never queued on this device, and
    // an unanswered attempt is reported, not queued — the caller keeps the form
    // and retries with the same id.
    if (share) {
      if (!isOnline() || form.reimbursement_for) throw new ShareNotConfirmedError()
      const res = await executeTransaction(supabase, userId, form, id, d, { householdCategoryId: share.householdCategoryId })
      if (res.kind === 'network') throw new ShareNotConfirmedError()
      if (res.kind === 'failed') throw res.error
      const sharedTx: Transaction = { ...res.row, category: stateRef.current.categories.find(c => c.id === form.category_id) }
      setState(s => {
        if (s.transactions.some(t => t.id === sharedTx.id)) return s   // a retry that found the saved pair
        const { accounts, cards } = applyDeltas(s.accounts, s.credit_cards, d, 1)
        return { ...s, transactions: [sharedTx, ...s.transactions], accounts, credit_cards: cards }
      })
      return sharedTx
    }

    // Offline entry: store on this device, show it at once, save later on review.
    const queueLocally = (syncState: 'offline' | 'uncertain'): Transaction => {
      const item = buildQueueItem({
        id, form, deltas: d, now: new Date(), syncState,
        accounts: s0.accounts, cards: s0.credit_cards, categories: s0.categories,
      })
      const { ok, queue } = updateQueue(userId, q => [...q.filter(x => x.id !== id), item])
      // Local storage is the only copy now. If it didn't take, the transaction is
      // NOT saved — say so and let the caller keep the form open.
      if (!ok) throw new OfflineStoreError("Couldn't save this on your device. Free up some storage and try again.")
      setOfflineQueue(queue)
      // Incremental: THIS item is new, so its delta is added exactly once. Every
      // later snapshot re-derives the overlay from scratch (overlaySnapshot).
      setState(s => s.transactions.some(t => t.id === id)
        ? s
        : { ...s, ...applyQueuedDeltas({ accounts: s.accounts, credit_cards: s.credit_cards, transactions: s.transactions }, [item], s.categories) })
      return toPendingTransaction(item, s0.categories)
    }

    if (!isOnline()) {
      // A reimbursement link needs the server's validation; the sheet hides the
      // option offline, this is the backstop.
      if (form.reimbursement_for) throw new OfflineUnsupportedError("Reimbursements can't be recorded offline.")
      return queueLocally('offline')
    }

    const res = await executeTransaction(supabase, userId, form, id, d)
    if (res.kind === 'network') {
      // Sent, no answer: it may or may not be saved. Queue it as 'uncertain' —
      // the next online load or Save all asks the server by id before anything
      // is counted again. A reimbursement can't be queued; surface the error.
      if (form.reimbursement_for) { console.error('Failed to save transaction:', res.error); throw res.error }
      return queueLocally('uncertain')
    }
    if (res.kind === 'failed') { console.error('Failed to save transaction:', res.error); throw res.error }

    const newTx: Transaction = {
      ...res.row,
      category: stateRef.current.categories.find(c => c.id === form.category_id),
    }
    setState(s => {
      const { accounts, cards } = applyDeltas(s.accounts, s.credit_cards, d, 1)
      return { ...s, transactions: [newTx, ...s.transactions], accounts, credit_cards: cards }
    })
    return newTx
  }, [userId, setOfflineQueue])

  /** After a delete or edit of an expense, the restore trigger may have moved the
   *  reserve server-side; re-read it so the dashboard matches. Best effort. */
  const refreshEmergencyFund = useCallback(async (transactionId?: string) => {
    const { data, error } = await supabase.from('settings').select('emergency_fund').eq('user_id', userId).limit(1).single()
    if (error || !data) return
    const reserve = Number((data as { emergency_fund: number }).emergency_fund)
    setState(s => s.settings.emergency_fund === reserve ? s : { ...s, settings: { ...s.settings, emergency_fund: reserve } })
    // The restore trigger may also have lowered transactions.emergency_use (the
    // budget reads it): re-read it for the edited row and every loaded row that
    // had a use. A handful of ids at most.
    const ids = new Set(stateRef.current.transactions.filter(t => (t.emergency_use ?? 0) > 0).map(t => t.id))
    if (transactionId) ids.add(transactionId)
    if (ids.size === 0) return
    const { data: rows, error: rowsErr } = await supabase.from('transactions').select('id, emergency_use').in('id', [...ids])
    if (rowsErr || !rows) return
    const fresh = new Map((rows as { id: string; emergency_use: number }[]).map(r => [r.id, Number(r.emergency_use)]))
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t => fresh.has(t.id) && fresh.get(t.id) !== (t.emergency_use ?? 0) ? { ...t, emergency_use: fresh.get(t.id) } : t),
    }))
  }, [userId])

  const deleteTransaction = useCallback(async (t: Transaction) => {
    // Either leg of a credit-card-to-bank transfer deletes the whole pair — from
    // any surface (Transactions, Mint, the dashboard). The server derives every
    // reversal from its stored rows; nothing financial is sent from here.
    if (isCardTransferLeg(t)) {
      const { data, error } = await supabase.rpc('mp_delete_card_to_bank', { p_transfer_id: cardTransferId(t) })
      if (error) { console.error('Failed to delete card transfer:', error); throw error }
      const r = data as { deleted: boolean; transfer_id?: string; fee_id?: string | null; amount?: number; fee?: number; to_account_id?: string | null; credit_card_id?: string | null }
      const gone = new Set([t.id, cardTransferId(t), r.fee_id].filter(Boolean) as string[])
      setState(s => {
        const transactions = s.transactions.filter(x => !gone.has(x.id) && !(x.fee_for && gone.has(x.fee_for)))
        // Already deleted elsewhere: the rows go, and the next load brings the balances.
        if (!r.deleted) return { ...s, transactions }
        const amount = r.amount ?? 0
        const charge = round2(amount + (r.fee ?? 0))
        return {
          ...s,
          transactions,
          accounts: s.accounts.map(a => a.id === r.to_account_id ? { ...a, current_balance: round2(a.current_balance - amount) } : a),
          credit_cards: s.credit_cards.map(c => c.id === r.credit_card_id ? { ...c, current_balance: round2(c.current_balance - charge) } : c),
        }
      })
      return
    }
    try {
      // Compute reversal deltas in TypeScript; RPC applies them atomically
      // then deletes the row — reversals always run before delete.
      let fromDelta: number | null = null
      let toDelta: number | null = null

      if (t.from_account_id) {
        fromDelta = (t.transaction_type === 'borrowing' || t.transaction_type === 'borrowing_repayment')
          ? (t.is_credit ? -t.amount : t.amount)
          : -delta(t.transaction_type, t.amount)
      }
      if ((t.transaction_type === 'transfer' || t.transaction_type === 'savings_withdrawal' || t.transaction_type === 'balance_adjustment') && t.to_account_id) {
        toDelta = -t.amount
      }

      const ccId = t.credit_card_id ?? null
      const ccDelta = ccId ? -cardDelta(t.transaction_type, t.amount, t.is_credit) : null

      const { error } = await supabase.rpc('mp_delete_transaction', {
        p_transaction_id:  t.id,
        p_from_account_id: t.from_account_id ?? null,
        p_from_delta:      fromDelta,
        p_to_account_id:   toDelta !== null ? t.to_account_id : null,
        p_to_delta:        toDelta,
        p_credit_card_id:  ccId,
        p_cc_delta:        ccDelta,
      })
      if (error) throw error

      if (t.receipt_path) {
        try {
          await withTimeout(
            supabase.storage.from('transaction-receipts').remove([t.receipt_path]),
            RECEIPT_NETWORK_TIMEOUT_MS, 'Receipt cleanup timed out'
          )
        }
        catch (err) { console.error('Failed to delete receipt file:', err) }
      }

      setState(s => ({
        ...s,
        transactions: s.transactions.filter(tx => tx.id !== t.id),
        accounts: s.accounts.map(a => {
          let bal = a.current_balance
          if (a.id === t.from_account_id && fromDelta !== null) bal += fromDelta
          if (a.id === t.to_account_id   && toDelta  !== null) bal += toDelta
          return bal !== a.current_balance ? { ...a, current_balance: bal } : a
        }),
        credit_cards: ccId ? s.credit_cards.map(c =>
          c.id === ccId ? { ...c, current_balance: c.current_balance + (ccDelta ?? 0) } : c
        ) : s.credit_cards,
      }))
      // trg_transactions_ef_restore_delete may have given an emergency-fund use back.
      if (t.transaction_type === 'expense') void refreshEmergencyFund()
    } catch (err) { console.error('Failed to delete transaction:', err); throw err }
  }, [refreshEmergencyFund])

  // ── Split payments ────────────────────────────────────────────────────────
  // One expense funded by several accounts. Each leg is stored as an ordinary
  // single-account expense row, so nothing downstream (balances, budget,
  // forecast, analytics) needs to know splits exist — see splitGroups.ts for the
  // presentation-layer grouping.
  //
  // Unlike addTransaction, these do NOT pre-compute deltas: for update/delete the
  // rows already exist, so the server derives the reversal from them rather than
  // trusting the client to say how much to reverse.

  /** Read through stateRef so the split callbacks don't re-create on every card edit. */
  const splitCardIds = useCallback(() => new Set(stateRef.current.credit_cards.map(c => c.id)), [])

  /** Rebuilds local state from the rows an RPC returned, rather than from what we
   *  sent — the server may adjust things we'd otherwise miss (clearing a
   *  split_group_id when a group drops to one leg, moving a rescued receipt). */
  const applySplitRows = useCallback((removedIds: string[], rows: Transaction[]) => {
    setState(s => {
      const returned = new Map(rows.map(r => [r.id, r]))
      const removed = new Set(removedIds)
      const kept = s.transactions
        .filter(t => !removed.has(t.id))
        .map(t => {
          const fresh = returned.get(t.id)
          return fresh ? { ...fresh, category: s.categories.find(c => c.id === fresh.category_id) } : t
        })
      const known = new Set(kept.map(t => t.id))
      const added = rows
        .filter(r => !known.has(r.id))
        .map(r => ({ ...r, category: s.categories.find(c => c.id === r.category_id) }))
      return {
        ...s,
        transactions: [...added, ...kept].sort((a, b) =>
          a.transaction_date !== b.transaction_date
            ? (a.transaction_date < b.transaction_date ? 1 : -1)
            : (a.created_at < b.created_at ? 1 : -1)
        ),
      }
    })
  }, [])

  /** Balances are recomputed server-side across several rows, so rather than
   *  replicating that arithmetic here we re-read the accounts the RPC touched. */
  const refreshBalancesAfterSplit = useCallback(async () => {
    const [{ data: accounts }, { data: cards }] = await Promise.all([
      supabase.from('accounts').select('*').eq('is_active', true).eq('user_id', userId).order('name'),
      supabase.from('credit_cards').select('*').eq('user_id', userId).eq('is_active', true).order('name'),
    ])
    // Fresh server balances don't include still-queued offline entries: re-overlay.
    const { remaining } = await reconcileStoredQueue(userId)
    setState(s => overlaySnapshot(s, {
      accounts: accounts as Account[] | null,
      credit_cards: cards as CreditCard[] | null,
    }, remaining))
    setOfflineQueue(remaining)
    // A split leg edited down or deleted may have given an emergency-fund use back.
    void refreshEmergencyFund()
  }, [userId, setOfflineQueue, refreshEmergencyFund])

  const addSplitTransaction = useCallback(async (
    form: { transaction_date: string; transaction_time?: string | null; description: string; amount: number; category_id: string | null; notes?: string; master_id?: string | null },
    legs: SplitLegInput[],
  ): Promise<Transaction[]> => {
    try {
      const { data, error } = await supabase.rpc('mp_execute_split_transaction', {
        p_transaction_date: form.transaction_date,
        p_description:      form.description,
        p_amount:           form.amount,
        p_category_id:      form.category_id ?? null,
        p_notes:            form.notes ?? '',
        p_legs:             legs.map(l => toSplitLegPayload(l, splitCardIds())),
      })
      if (error) throw error
      let rows = (data as Transaction[]) ?? []

      // mp_execute_split_transaction has no relational parameter — which is also
      // why splits can carry neither an event nor a reimbursement — so the master
      // tag is a follow-up update, same reasoning as addTransaction's.
      //
      // EVERY leg is tagged, not just an anchor: the whole bill was spent at that
      // merchant, and masterPaid() sums legs (which partition the total) rather
      // than measuring a remainder. This differs from reimbursements, which do use
      // an anchor leg, deliberately.
      //
      // It must run BEFORE applySplitRows, or local state is seeded with untagged
      // rows and the UI shows no master until a reload.
      // A user-chosen time rides in the same update, on every leg — they are one purchase.
      if ((form.master_id || form.transaction_time) && rows.length > 0) {
        const tag: { master_id?: string; transaction_time?: string } = {}
        if (form.master_id) tag.master_id = form.master_id
        if (form.transaction_time) tag.transaction_time = form.transaction_time
        const { data: tagged, error: tagErr } = await supabase
          .from('transactions').update(tag)
          .in('id', rows.map(r => r.id)).select('*')
        if (tagErr) console.error('Failed to tag split transaction (master/time):', tagErr)
        else if (tagged && tagged.length > 0) rows = tagged as Transaction[]
      }

      applySplitRows([], rows)
      await refreshBalancesAfterSplit()
      return rows
    } catch (err) { console.error('Failed to save split transaction:', err); throw err }
  }, [applySplitRows, refreshBalancesAfterSplit, splitCardIds])

  const updateSplitGroup = useCallback(async (
    splitGroupId: string,
    form: { transaction_date: string; description: string; amount: number; category_id: string | null; notes?: string },
    legs: SplitLegInput[],
    previousLegIds: string[],
  ): Promise<Transaction[]> => {
    try {
      const { data, error } = await supabase.rpc('mp_update_split_group', {
        p_split_group_id:   splitGroupId,
        p_transaction_date: form.transaction_date,
        p_description:      form.description,
        p_amount:           form.amount,
        p_category_id:      form.category_id ?? null,
        p_notes:            form.notes ?? '',
        p_legs:             legs.map(l => toSplitLegPayload(l, splitCardIds())),
      })
      if (error) throw error
      const rows = (data as Transaction[]) ?? []
      const survivingIds = new Set(rows.map(r => r.id))
      applySplitRows(previousLegIds.filter(id => !survivingIds.has(id)), rows)
      await refreshBalancesAfterSplit()
      return rows
    } catch (err) { console.error('Failed to update split transaction:', err); throw err }
  }, [applySplitRows, refreshBalancesAfterSplit, splitCardIds])

  const deleteSplitGroup = useCallback(async (splitGroupId: string) => {
    try {
      const { data, error } = await supabase.rpc('mp_delete_split_group', {
        p_split_group_id: splitGroupId,
      })
      if (error) throw error
      const removed = (data as Transaction[]) ?? []

      for (const t of removed.filter(r => r.receipt_path)) {
        try {
          await withTimeout(
            supabase.storage.from('transaction-receipts').remove([t.receipt_path!]),
            RECEIPT_NETWORK_TIMEOUT_MS, 'Receipt cleanup timed out'
          )
        }
        catch (err) { console.error('Failed to delete receipt file:', err) }
      }

      applySplitRows(removed.map(t => t.id), [])
      await refreshBalancesAfterSplit()
    } catch (err) { console.error('Failed to delete split transaction:', err); throw err }
  }, [applySplitRows, refreshBalancesAfterSplit])

  const deleteSplitLeg = useCallback(async (leg: Transaction) => {
    try {
      const { data, error } = await supabase.rpc('mp_delete_split_leg', {
        p_transaction_id: leg.id,
      })
      if (error) throw error
      const survivors = (data as Transaction[]) ?? []

      // Only clean up the file if the server did NOT hand this receipt to a survivor.
      const rescued = survivors.some(t => t.receipt_path && t.receipt_path === leg.receipt_path)
      if (leg.receipt_path && !rescued) {
        try {
          await withTimeout(
            supabase.storage.from('transaction-receipts').remove([leg.receipt_path]),
            RECEIPT_NETWORK_TIMEOUT_MS, 'Receipt cleanup timed out'
          )
        }
        catch (err) { console.error('Failed to delete receipt file:', err) }
      }

      applySplitRows([leg.id], survivors)
      await refreshBalancesAfterSplit()
    } catch (err) { console.error('Failed to delete split payment:', err); throw err }
  }, [applySplitRows, refreshBalancesAfterSplit])

  const uploadReceipt = useCallback(async (transactionId: string, receipt: PickedReceipt) => {
    const path = `${userId}/receipts/${transactionId}`
    const receipt_uploaded_at = new Date().toISOString()

    await withTimeout((async () => {
      const { error: uploadErr } = await supabase.storage
        .from('transaction-receipts')
        .upload(path, receipt.blob, { contentType: receipt.blob.type, upsert: true })
      if (uploadErr) throw uploadErr

      const { error } = await supabase
        .from('transactions')
        .update({ receipt_path: path, receipt_uploaded_at })
        .eq('id', transactionId)
      if (error) throw error
    })(), RECEIPT_NETWORK_TIMEOUT_MS, 'Upload timed out')

    setState(s => ({
      ...s,
      transactions: s.transactions.map(tx =>
        tx.id === transactionId ? { ...tx, receipt_path: path, receipt_uploaded_at } : tx
      ),
    }))
  }, [userId])

  const removeReceipt = useCallback(async (transaction: Transaction) => {
    if (!transaction.receipt_path) return

    await withTimeout((async () => {
      await supabase.storage.from('transaction-receipts').remove([transaction.receipt_path!])
      const { error } = await supabase
        .from('transactions')
        .update({ receipt_path: null, receipt_uploaded_at: null })
        .eq('id', transaction.id)
      if (error) throw error
    })(), RECEIPT_NETWORK_TIMEOUT_MS, 'Removing receipt timed out')

    setState(s => ({
      ...s,
      transactions: s.transactions.map(tx =>
        tx.id === transaction.id ? { ...tx, receipt_path: null, receipt_uploaded_at: null } : tx
      ),
    }))
  }, [])

  const getReceiptUrl = useCallback(async (path: string): Promise<string | null> => {
    const cached = receiptUrlCache.current.get(path)
    if (cached && cached.expiresAt > Date.now()) return cached.url

    try {
      const { data, error } = await withTimeout(
        supabase.storage.from('transaction-receipts').createSignedUrl(path, 3600),
        RECEIPT_NETWORK_TIMEOUT_MS, 'Signed URL request timed out'
      )
      if (error || !data?.signedUrl) return null

      receiptUrlCache.current.set(path, { url: data.signedUrl, expiresAt: Date.now() + 3600_000 - 60_000 })
      return data.signedUrl
    } catch {
      return null
    }
  }, [])

  const updateTransaction = useCallback(async (
    old: Transaction,
    form: Omit<Transaction, 'id' | 'created_at' | 'to_account_id' | 'notes'> & { to_account_id?: string | null }
  ) => {
    // Mirrors trg_transactions_card_transfer_lock, so every surface (edit sheet,
    // Mint's editor, the quick-category popup) gets the reason before the server.
    if (isCardTransferLeg(old)) {
      const source = old.credit_card_id ?? old.from_account_id ?? null
      if (form.amount !== old.amount || form.transaction_type !== old.transaction_type
          || form.transaction_date !== old.transaction_date
          || (form.from_account_id ?? null) !== source
          || (old.transaction_type === 'transfer' && (form.to_account_id ?? null) !== (old.to_account_id ?? null))) {
        throw new Error(CARD_TRANSFER_LOCKED_MESSAGE)
      }
    }
    try {
      // adjustBalance stores a money-added adjustment on to_account_id (from = null).
      // The edit sheet shows that account in its single Account field, so it comes
      // back in from_account_id and must be written back to to_account_id.
      const isCreditAdj   = form.transaction_type === 'balance_adjustment' && old.transaction_type === 'balance_adjustment'
        && !!old.to_account_id && !old.from_account_id
      const fromAccountId = isCreditAdj ? null : (form.from_account_id ?? null)
      const toAccountId   = form.transaction_type === 'transfer' ? (form.to_account_id ?? null)
        : isCreditAdj ? (form.from_account_id ?? form.to_account_id ?? null)
        : null
      const oldHasTo      = (old.transaction_type === 'transfer' || old.transaction_type === 'balance_adjustment') && !!old.to_account_id
      const isBorrowingTx = !!old.borrowing_id
      // A card balance adjustment's direction lives only in is_credit; the edit
      // sheet doesn't show it, so it is carried over rather than wiped to null.
      const newIsCredit   = isBorrowingTx
        ? (['Borrowed Money', 'Lent Repayment'] as string[]).includes(
            stateRef.current.categories.find(c => c.id === form.category_id)?.name ?? ''
          )
        : form.transaction_type === 'cc_balance_adjustment' ? (old.is_credit ?? null)
        : null

      // Pre-compute deltas; RPC applies them all atomically
      const borrowDelta = (isCredit: boolean | null | undefined, amount: number) =>
        isCredit ? amount : -amount

      const oldFromDelta = old.from_account_id
        ? -(isBorrowingTx ? borrowDelta(old.is_credit, old.amount) : delta(old.transaction_type, old.amount))
        : null
      const oldToDelta = oldHasTo ? -old.amount : null
      const newFromDelta = fromAccountId
        ? (isBorrowingTx ? borrowDelta(newIsCredit, form.amount) : delta(form.transaction_type, form.amount))
        : null
      const newToDelta = toAccountId ? form.amount : null

      const oldCcId = old.credit_card_id ?? null
      const oldCcDelta = oldCcId ? -cardDelta(old.transaction_type, old.amount, old.is_credit) : null
      // A bill payment's from_account_id is the bank; its card lives only in
      // credit_card_id, so it must be carried over or the edit unlinks the card.
      const isCardPayment = form.transaction_type === 'credit_card_payment'
      const newIsCC = !isCardPayment && stateRef.current.credit_cards.some(c => c.id === form.from_account_id)
      const newCcId = isCardPayment ? oldCcId : newIsCC ? form.from_account_id! : null
      const newCcDelta = newCcId ? cardDelta(form.transaction_type, form.amount, newIsCredit) : null

      const { data, error } = await supabase.rpc('mp_update_transaction', {
        p_transaction_id:      old.id,
        p_transaction_date:    form.transaction_date,
        p_description:         form.description,
        p_amount:              form.amount,
        p_transaction_type:    form.transaction_type,
        p_category_id:         form.category_id ?? null,
        p_from_account_id:     newIsCC ? null : fromAccountId,
        p_to_account_id:       toAccountId,
        p_is_credit:           newIsCredit,
        p_old_from_account_id: old.from_account_id ?? null,
        p_old_from_delta:      oldFromDelta,
        p_old_to_account_id:   oldHasTo ? old.to_account_id : null,
        p_old_to_delta:        oldToDelta,
        p_new_from_delta:      newIsCC ? null : newFromDelta,
        p_new_to_delta:        newToDelta,
        p_borrowing_id:        old.borrowing_id ?? null,
        p_old_amount:          old.amount,
        p_borrowing_type:      old.borrowing_id ? old.transaction_type : null,
        p_old_cc_id:           oldCcId,
        p_old_cc_delta:        oldCcDelta,
        p_new_cc_id:           newCcId,
        p_new_cc_delta:        newCcDelta,
      })
      if (error) throw error

      const result = data as { transaction: Transaction; borrowing: AppState['borrowings'][0] | null }
      let row = result.transaction

      // mp_update_transaction writes named columns only, so an existing event tag
      // survives an ordinary edit untouched. Only a *changed* tag needs writing.
      // An ABSENT event_id means "leave it alone" — callers that don't know about
      // events (the AI chat editor, the quick-category popup) must not silently
      // untag a wedding expense. Clearing requires an explicit null.
      const nextEventId = form.event_id === undefined ? undefined : (form.event_id ?? null)
      if (nextEventId !== undefined && nextEventId !== (old.event_id ?? null)) {
        const { data: tagged, error: tagErr } = await supabase
          .from('transactions').update({ event_id: nextEventId }).eq('id', old.id).select('*').single()
        if (tagErr) console.error('Failed to update transaction event:', tagErr)
        else if (tagged) row = tagged as Transaction
      }

      // Same tri-state rule for the master tag, and for exactly the same reason:
      // an ABSENT master_id means "leave it alone", so an edit made from a surface
      // that knows nothing about masters — the quick-category popup, the AI chat
      // editor, a statement-import merge — can't silently untag a Zomato expense.
      // Only an explicit null clears it.
      //
      // Writing this as `form.master_id ?? null` instead would wipe the tag on
      // every one of those edits. That is the single most dangerous bug in this
      // feature and it has a test at the top of the file.
      const nextMasterId = form.master_id === undefined ? undefined : (form.master_id ?? null)
      if (nextMasterId !== undefined && nextMasterId !== (old.master_id ?? null)) {
        const { data: tagged, error: tagErr } = await supabase
          .from('transactions').update({ master_id: nextMasterId }).eq('id', old.id).select('*').single()
        if (tagErr) console.error('Failed to update transaction master:', tagErr)
        else if (tagged) row = tagged as Transaction
      }

      // Same tri-state rule for the reimbursement link, and for the same reason:
      // an absent reimbursement_for means "leave it alone", so an edit made from
      // a surface that knows nothing about reimbursements can't silently turn a
      // linked recovery back into income. Only an explicit null unlinks.
      const nextReimbursementFor =
        form.reimbursement_for === undefined ? undefined : (form.reimbursement_for ?? null)
      if (nextReimbursementFor !== undefined && nextReimbursementFor !== (old.reimbursement_for ?? null)) {
        const { data: linked, error: linkErr } = await supabase
          .from('transactions').update({ reimbursement_for: nextReimbursementFor })
          .eq('id', old.id).select('*').single()
        if (linkErr) throw linkErr
        if (linked) row = linked as Transaction
      }

      // Same tri-state rule for the time: absent = leave it alone (the AI chat
      // editor and quick-category popup don't know about it). Cosmetic, so a
      // failure is logged, not thrown — the edit itself already saved. Compared
      // against the time the sheet showed, so an untouched field writes nothing.
      const nextTime = form.transaction_time === undefined ? undefined : (form.transaction_time || null)
      if (nextTime !== undefined && nextTime !== txTime(old)) {
        const { data: timed, error: timeErr } = await supabase
          .from('transactions').update({ transaction_time: nextTime }).eq('id', old.id).select('*').single()
        if (timeErr) console.error('Failed to update transaction time:', timeErr)
        else if (timed) row = timed as Transaction
      }

      const updated: Transaction = {
        ...row,
        category: stateRef.current.categories.find(c => c.id === form.category_id),
      }

      setState(s => ({
        ...s,
        transactions: s.transactions.map(t => t.id === old.id ? updated : t),
        borrowings: result.borrowing
          ? s.borrowings.map(b => b.id === old.borrowing_id ? result.borrowing! : b)
          : s.borrowings,
        accounts: s.accounts.map(a => {
          let bal = a.current_balance
          if (a.id === old.from_account_id  && oldFromDelta !== null) bal += oldFromDelta
          if (a.id === old.to_account_id    && oldToDelta  !== null) bal += oldToDelta
          if (!newIsCC && a.id === fromAccountId && newFromDelta !== null) bal += newFromDelta
          if (a.id === toAccountId          && newToDelta  !== null) bal += newToDelta
          return bal !== a.current_balance ? { ...a, current_balance: bal } : a
        }),
        credit_cards: (oldCcId || newCcId) ? s.credit_cards.map(c => {
          let bal = c.current_balance
          if (c.id === oldCcId && oldCcDelta !== null) bal += oldCcDelta
          if (c.id === newCcId && newCcDelta !== null) bal += newCcDelta
          return bal !== c.current_balance ? { ...c, current_balance: bal } : c
        }) : s.credit_cards,
      }))
      // trg_transactions_ef_restore_update gives back a use when an expense is cut
      // below it or stops being an expense.
      if (old.transaction_type === 'expense') void refreshEmergencyFund(old.id)
    } catch (err) { console.error('Failed to update transaction:', err); throw err }
  }, [refreshEmergencyFund])

  const addAccount = useCallback(async (form: { name: string; type: string; current_balance: number }) => {
    const { data, error } = await supabase.from('accounts').insert({ ...form, is_active: true, user_id: userId }).select('*').single()
    if (error) throw error
    const acc = data as AppState['accounts'][0]

    let openingTx = null
    if (form.current_balance !== 0) {
      const today = localIso(new Date())
      const { data: tx } = await supabase.from('transactions').insert({
        transaction_date: today,
        description: 'Opening Balance',
        amount: Math.abs(form.current_balance),
        transaction_type: 'opening_balance',
        category_id: null,
        from_account_id: acc.id,
        to_account_id: null,
        notes: 'Opening Balance',
        user_id: userId,
      }).select('*, category:categories(*)').single()
      openingTx = tx
    }

    setState(s => ({
      ...s,
      accounts: [...s.accounts, acc],
      transactions: openingTx ? [openingTx as Transaction, ...s.transactions] : s.transactions,
    }))
  }, [userId])

  const deleteAccount = useCallback(async (accountId: string) => {
    await supabase.from('accounts').update({ is_active: false }).eq('id', accountId)
    setState(s => ({ ...s, accounts: s.accounts.filter(a => a.id !== accountId) }))
  }, [])

  const updateAccount = useCallback(async (id: string, form: { name: string; type: string; current_balance: number }) => {
    try {
      await supabase.from('accounts').update(form).eq('id', id)
      setState(s => ({ ...s, accounts: s.accounts.map(a => a.id === id ? { ...a, name: form.name, type: form.type as import('@/types').AccountType, current_balance: form.current_balance } : a) }))
    } catch (err) { console.error('Failed to update account:', err); throw err }
  }, [])

  const adjustBalance = useCallback(async (accountId: string, actualBalance: number) => {
    const account = stateRef.current.accounts.find(a => a.id === accountId)
    if (!account) return
    const difference = round2(actualBalance - round2(account.current_balance))
    if (difference === 0) return

    const today = localIso(new Date())
    const isCredit = difference > 0

    await supabase.from('accounts').update({ current_balance: actualBalance }).eq('id', accountId)

    // Credit (positive diff): to_account_id = accountId, from = null
    // Debit  (negative diff): from_account_id = accountId, to = null
    // delta('balance_adjustment') = -amount, so debit via from_account subtracts correctly.
    const { data: tx } = await supabase.from('transactions').insert({
      transaction_date: today,
      description: 'Balance Adjustment',
      amount: Math.abs(difference),
      transaction_type: 'balance_adjustment',
      category_id: null,
      from_account_id: isCredit ? null : accountId,
      to_account_id:   isCredit ? accountId : null,
      notes: `Adjusted: ${fmt(account.current_balance)} → ${fmt(actualBalance)}`,
      user_id: userId,
    }).select('*, category:categories(*)').single()

    setState(s => ({
      ...s,
      accounts: s.accounts.map(a => a.id === accountId ? { ...a, current_balance: actualBalance } : a),
      transactions: tx ? [tx as Transaction, ...s.transactions] : s.transactions,
    }))
  }, [userId])

  // ── Groups CRUD ──────────────────────────────────────────────────────────────
  const addGroup = useCallback(async (name: string) => {
    const { data, error } = await supabase.from('groups').insert({ name, user_id: userId }).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, groups: [...s.groups, data as Group] }))
  }, [userId])

  const updateGroup = useCallback(async (id: string, name: string) => {
    const { data, error } = await supabase.from('groups').update({ name }).eq('id', id).select('*').single()
    if (error) throw error
    // Also update group_name in categories that use this group
    const old = (await supabase.from('groups').select('name').eq('id', id).single()).data
    setState(s => ({
      ...s,
      groups: s.groups.map(g => g.id === id ? data as Group : g),
      categories: s.categories.map(c => c.group_name === old?.name ? { ...c, group_name: (data as Group).name } : c),
    }))
  }, [])

  const deleteGroup = useCallback(async (id: string, groupName: string) => {
    // Delete all categories in this group first
    await supabase.from('categories').delete().eq('group_name', groupName).eq('user_id', userId)
    await supabase.from('groups').delete().eq('id', id)
    setState(s => ({
      ...s,
      groups: s.groups.filter(g => g.id !== id),
      categories: s.categories.filter(c => c.group_name !== groupName),
    }))
  }, [userId])

  // ── Categories CRUD ──────────────────────────────────────────────────────────
  const stateRef = useRef(state)
  stateRef.current = state

  // Same stateRef trick, for a callback instead of state: the borrowing writes
  // create a person master, but addMaster is declared with the rest of the master
  // API far below them. Reading it through a ref keeps the file's declaration
  // order intact and keeps addBorrowing out of the business of re-creating itself
  // whenever the master API does.
  const addMasterRef = useRef<(form: MasterForm) => Promise<Master | undefined>>(async () => undefined)

  const addCategory = useCallback(async (name: string, group_name: string): Promise<string> => {
    // Return existing category if one with the same name already exists (case-insensitive)
    const existing = stateRef.current.categories.find(c => c.name.toLowerCase() === name.toLowerCase())
    if (existing) return existing.id
    const { data, error } = await supabase.from('categories').insert({ name, group_name, user_id: userId }).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, categories: [...s.categories, data as Category] }))
    return (data as Category).id
  }, [userId])

  /** Credit Card → Bank Transfer: the principal transfer and its processing fee,
   *  saved atomically by mp_execute_card_to_bank (src/lib/card-transfer.ts).
   *  Online only and never queued — the pair must exist on the server as one unit.
   *  An unanswered attempt throws CardTransferNotConfirmedError; the sheet keeps
   *  its ids, so the retry finds the saved rows instead of saving twice. */
  const transferCardToBank = useCallback(async (input: CardTransferSave): Promise<{ transfer: Transaction; fee: Transaction | null }> => {
    if (!isOnline()) throw new CardTransferNotConfirmedError(true)

    let feeCategoryId: string | null = null
    if (input.fee > 0) {
      feeCategoryId = input.feeCategoryId
      if (!feeCategoryId) {
        const placement = feeCategoryPlacement(stateRef.current)
        if (placement.kind === 'ask') throw new Error('Choose a category for the processing fee')
        // Created before the transfer and not atomic with it: if the save then
        // fails, the unused category stays and is reused next time.
        feeCategoryId = placement.kind === 'existing' ? placement.categoryId : await addCategory(FEE_CATEGORY_NAME, placement.groupName)
      }
    }

    const { data, error } = await supabase.rpc('mp_execute_card_to_bank', {
      p_transfer_id:      input.transferId,
      p_fee_id:           input.fee > 0 ? input.feeId : null,
      p_credit_card_id:   input.cardId,
      p_to_account_id:    input.toAccountId,
      p_amount:           input.amount,
      p_fee:              input.fee,
      p_fee_category_id:  feeCategoryId,
      p_transaction_date: input.date,
      p_transaction_time: input.time,
      p_description:      input.description.trim() || null,
    })
    if (error) {
      if (isNetworkError(error)) throw new CardTransferNotConfirmedError(!isOnline())
      throw error
    }

    const result = data as { transfer: Transaction; fee: Transaction | null }
    const cats = stateRef.current.categories
    const transfer: Transaction = result.transfer
    const fee: Transaction | null = result.fee ? { ...result.fee, category: cats.find(c => c.id === result.fee!.category_id) } : null
    const cardIds = new Set([input.cardId])
    setState(s => {
      // A retry whose first attempt a refetch already brought in: nothing to add.
      if (s.transactions.some(t => t.id === transfer.id)) return s
      let next = applyDeltas(s.accounts, s.credit_cards, txDeltas({ transaction_type: 'transfer', amount: transfer.amount, from_account_id: input.cardId, to_account_id: input.toAccountId } as NewTransactionInput, cardIds), 1)
      if (fee) next = applyDeltas(next.accounts, next.cards, txDeltas({ transaction_type: 'expense', amount: fee.amount, from_account_id: input.cardId } as NewTransactionInput, cardIds), 1)
      return { ...s, transactions: [...(fee ? [fee] : []), transfer, ...s.transactions], accounts: next.accounts, credit_cards: next.cards }
    })
    return { transfer, fee }
  }, [addCategory])

  const updateCategory = useCallback(async (id: string, name: string, group_name: string) => {
    const { data, error } = await supabase.from('categories').update({ name, group_name }).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, categories: s.categories.map(c => c.id === id ? data as Category : c) }))
  }, [])

  const deleteCategory = useCallback(async (id: string) => {
    await supabase.from('categories').delete().eq('id', id)
    setState(s => ({ ...s, categories: s.categories.filter(c => c.id !== id) }))
  }, [])

  const toggleGroupVisibility = useCallback(async (id: string, visible: boolean) => {
    await supabase.from('groups').update({ is_visible: visible }).eq('id', id)
    setState(s => ({ ...s, groups: s.groups.map(g => g.id === id ? { ...g, is_visible: visible } : g) }))
  }, [])

  const toggleCategoryVisibility = useCallback(async (id: string, visible: boolean) => {
    await supabase.from('categories').update({ is_visible: visible }).eq('id', id)
    setState(s => ({ ...s, categories: s.categories.map(c => c.id === id ? { ...c, is_visible: visible } : c) }))
  }, [])

  const updateCategoryBucket = useCallback(async (id: string, bucket: BudgetBucket | null) => {
    await supabase.from('categories').update({ budget_bucket: bucket }).eq('id', id)
    setState(s => ({ ...s, categories: s.categories.map(c => c.id === id ? { ...c, budget_bucket: bucket } : c) }))
  }, [])

  /** Tag every transaction of one borrowing with the person it is about.
   *
   *  A loan is the one place the app already knows the counterparty's name, so
   *  the person is created in Masters if new and the rows are stamped with them —
   *  the same "who / where" tag a hand-entered expense carries, which is what
   *  makes the master's page show money lent alongside money spent.
   *
   *  Written as a FOLLOW-UP UPDATE rather than through mp_add_borrowing /
   *  mp_record_borrowing_payment, for the same reason event_id is: those RPCs own
   *  the atomic balance deltas and should not grow a column that does not affect
   *  them.
   *
   *  Swallows its own failures. An untagged row is a cosmetic loss; the loan and
   *  the balance it moved are already committed, and failing here would report a
   *  save that actually succeeded. (Unlike reimbursement_for, where an unlinked
   *  row is silently miscounted as income — nothing miscounts an untagged row.)
   *
   *  Unconditional over the whole borrowing, not just new rows: that is what
   *  makes renaming the person on an existing entry re-point its history, and
   *  every row under one borrowing is about that one person anyway. */
  const tagBorrowingPerson = useCallback(async (borrowingId: string, personName: string) => {
    try {
      const master = await ensurePersonMaster(stateRef.current.masters, personName, addMasterRef.current)
      if (!master) return
      const { error } = await supabase
        .from('transactions').update({ master_id: master.id }).eq('borrowing_id', borrowingId)
      if (error) return
      setState(s => ({
        ...s,
        transactions: s.transactions.map(t =>
          t.borrowing_id === borrowingId ? { ...t, master_id: master.id } : t),
      }))
    } catch {
      // See above — a missing tag must never surface as a failed save.
    }
  }, [])

  const addBorrowing = useCallback(async (
    form: { person_name: string; total_amount: number; paid_amount: number; notes: string | null; direction: 'lent' | 'borrowed'; transaction_date?: string; repayment_date?: string | null },
    addTransaction: boolean,
    accountId: string | null,
  ) => {
    const today = form.transaction_date || localIso(new Date())
    let borrowingId: string

    if (addTransaction && accountId) {
      const isBorrowed  = form.direction === 'borrowed'
      const catName     = isBorrowed ? 'Borrowed Money' : 'Lent Money'
      const catId       = stateRef.current.categories.find(c => c.name === catName && c.group_name === BORROWING_GROUP)?.id ?? null
      const accountDelta = isBorrowed ? form.total_amount : -form.total_amount
      const description  = `${form.person_name} – ${isBorrowed ? 'borrowed' : 'lent'}`

      const { data, error } = await supabase.rpc('mp_add_borrowing', {
        p_user_id:          userId,
        p_person_name:      form.person_name,
        p_total_amount:     form.total_amount,
        p_paid_amount:      form.paid_amount,
        p_notes:            form.notes,
        p_direction:        form.direction,
        p_transaction_date: today,
        p_category_id:      catId,
        p_account_id:       accountId,
        p_account_delta:    accountDelta,
        p_is_credit:        isBorrowed,
        p_description:      description,
        p_repayment_date:   form.repayment_date ?? null,
      })
      if (error) throw error

      const result = data as { borrowing: AppState['borrowings'][0]; transaction: Transaction }
      const newTx: Transaction = {
        ...result.transaction,
        category: stateRef.current.categories.find(c => c.id === catId),
      }
      setState(s => ({
        ...s,
        borrowings: [...s.borrowings, result.borrowing],
        transactions: [newTx, ...s.transactions],
        accounts: s.accounts.map(a => a.id === accountId
          ? { ...a, current_balance: a.current_balance + accountDelta }
          : a
        ),
      }))
      borrowingId = result.borrowing.id
    } else {
      // No transaction — just insert the borrowing record
      const { data: bData, error: bErr } = await supabase
        .from('borrowings')
        .insert({ person_name: form.person_name, total_amount: form.total_amount, paid_amount: form.paid_amount, notes: form.notes, direction: form.direction, user_id: userId, repayment_date: form.repayment_date ?? null })
        .select('*').single()
      if (bErr) throw bErr
      setState(s => ({ ...s, borrowings: [...s.borrowings, bData as AppState['borrowings'][0]] }))
      borrowingId = (bData as AppState['borrowings'][0]).id
    }

    // Both branches: the person joins Masters either way. A loan recorded without
    // a transaction has nothing to tag, but the name the user typed is still a
    // person they deal with, and the picker that took it said so.
    await tagBorrowingPerson(borrowingId, form.person_name)
  }, [userId, tagBorrowingPerson])

  const updateBorrowing = useCallback(async (id: string, form: { person_name: string; total_amount: number; paid_amount: number; notes: string | null; direction: 'lent' | 'borrowed'; repayment_date: string | null }) => {
    const current      = stateRef.current
    const oldBorrowing = current.borrowings.find(b => b.id === id)
    const nameChanged   = oldBorrowing?.person_name !== form.person_name
    const amountChanged = oldBorrowing?.total_amount !== form.total_amount

    // Compute account delta if amount changed (RPC finds the linked tx server-side)
    let accountDelta: number | null = null
    if (amountChanged && oldBorrowing) {
      const initialTx = current.transactions.find(t => t.borrowing_id === id && t.transaction_type === 'borrowing')
      if (initialTx) {
        const oldImpact = initialTx.is_credit ?  oldBorrowing.total_amount : -oldBorrowing.total_amount
        const newImpact = initialTx.is_credit ?  form.total_amount         : -form.total_amount
        accountDelta = newImpact - oldImpact
      }
    }

    const newDescription = nameChanged || amountChanged
      ? (form.direction === 'lent' ? `${form.person_name} – lent` : `${form.person_name} – borrowed`)
      : null

    const { data, error } = await supabase.rpc('mp_update_borrowing', {
      p_user_id:         userId,
      p_borrowing_id:    id,
      p_person_name:     form.person_name,
      p_total_amount:    form.total_amount,
      p_paid_amount:     form.paid_amount,
      p_notes:           form.notes,
      p_direction:       form.direction,
      p_account_delta:   accountDelta,
      p_new_description: newDescription,
      p_repayment_date:  form.repayment_date,
    })
    if (error) throw error

    const result = data as { borrowing: AppState['borrowings'][0]; transaction: Transaction | null }
    setState(s => ({
      ...s,
      borrowings: s.borrowings.map(b => b.id === id ? result.borrowing : b),
      transactions: result.transaction
        ? s.transactions.map(t => t.id === result.transaction!.id
            ? { ...result.transaction!, category: s.categories.find(c => c.id === result.transaction!.category_id) }
            : t)
        : s.transactions,
      accounts: accountDelta
        ? s.accounts.map(a => {
            const initialTx = current.transactions.find(t => t.borrowing_id === id && t.transaction_type === 'borrowing')
            return a.id === initialTx?.from_account_id
              ? { ...a, current_balance: a.current_balance + accountDelta! }
              : a
          })
        : s.accounts,
    }))

    // Retagged on every save, not only when the name changed: this is also the
    // repair path for an entry created before the tag existed.
    await tagBorrowingPerson(id, form.person_name)
  }, [userId, tagBorrowingPerson])

  const deleteBorrowing = useCallback(async (id: string, deleteTransactions: boolean) => {
    if (deleteTransactions) {
      // RPC atomically reverses all linked transaction effects in a loop,
      // then deletes all transactions and the borrowing in one DB transaction.
      // Previously, any mid-loop failure left partial reversals committed
      // while all transactions were still deleted.
      const { data, error } = await supabase.rpc('mp_delete_borrowing', {
        p_user_id:      userId,
        p_borrowing_id: id,
      })
      if (error) throw error

      const result = data as { deleted_tx_ids: string[] }
      const deletedSet = new Set(result.deleted_tx_ids)
      // Reverse account deltas in client state using the transactions we had loaded
      const linkedTxns = stateRef.current.transactions.filter(t => (t as any).borrowing_id === id)
      setState(s => ({
        ...s,
        borrowings: s.borrowings.filter(b => b.id !== id),
        transactions: s.transactions.filter(t => !deletedSet.has(t.id)),
        accounts: s.accounts.map(a => {
          const affectedTxns = linkedTxns.filter(t => t.from_account_id === a.id)
          if (affectedTxns.length === 0) return a
          const reversal = affectedTxns.reduce((sum, t) =>
            sum + (t.is_credit ? -t.amount : t.amount), 0)
          return { ...a, current_balance: a.current_balance + reversal }
        }),
      }))
    } else {
      await supabase.from('borrowings').delete().eq('id', id)
      setState(s => ({ ...s, borrowings: s.borrowings.filter(b => b.id !== id) }))
    }
  }, [userId])

  const recordBorrowingPayment = useCallback(async (
    borrowing: AppState['borrowings'][0], payment: number, accountId: string | null,
    incoming: boolean, _categoryId: string | null = null, addTransaction: boolean = true,
  ) => {
    const today          = localIso(new Date())
    const newPaid        = Math.min(borrowing.total_amount, borrowing.paid_amount + payment)
    const catName        = incoming ? 'Lent Repayment' : 'Borrow Repayment'
    const repaymentCatId = stateRef.current.categories.find(c => c.name === catName && c.group_name === BORROWING_GROUP)?.id ?? null
    const accountDelta   = incoming ? payment : -payment

    if (addTransaction && accountId) {
      const { data, error } = await supabase.rpc('mp_record_borrowing_payment', {
        p_user_id:          userId,
        p_borrowing_id:     borrowing.id,
        p_new_paid_amount:  newPaid,
        p_payment:          payment,
        p_account_id:       accountId,
        p_account_delta:    accountDelta,
        p_is_credit:        incoming,
        p_category_id:      repaymentCatId,
        p_description:      `${borrowing.person_name} – ${incoming ? 'received repayment' : 'repayment'}`,
        p_transaction_date: today,
      })
      if (error) throw error

      const result = data as { transaction: Transaction; borrowing: AppState['borrowings'][0] }
      const newTx: Transaction = {
        ...result.transaction,
        category: stateRef.current.categories.find(c => c.id === repaymentCatId),
      }
      setState(s => ({
        ...s,
        borrowings: s.borrowings.map(b => b.id === borrowing.id ? result.borrowing : b),
        transactions: [newTx, ...s.transactions],
        accounts: s.accounts.map(a => a.id !== accountId ? a : { ...a, current_balance: a.current_balance + accountDelta }),
      }))
      await tagBorrowingPerson(borrowing.id, borrowing.person_name)
    } else {
      // No transaction — just update the borrowing paid amount
      await supabase.from('borrowings').update({ paid_amount: newPaid }).eq('id', borrowing.id)
      setState(s => ({
        ...s,
        borrowings: s.borrowings.map(b => b.id === borrowing.id
          ? { ...b, paid_amount: newPaid, remaining_amount: b.total_amount - newPaid }
          : b
        ),
      }))
    }
  }, [userId, tagBorrowingPerson])

  const addCommitment = useCallback(async (form: Omit<Commitment, 'id'>) => {
    const { data, error } = await supabase.from('commitments').insert({ ...form, user_id: userId }).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, commitments: [...s.commitments, data as Commitment] }))
  }, [userId])

  const updateCommitment = useCallback(async (id: string, form: Partial<Omit<Commitment, 'id'>>) => {
    const { data, error } = await supabase.from('commitments').update(form).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, commitments: s.commitments.map(c => c.id === id ? data as Commitment : c) }))
  }, [])

  const deleteCommitment = useCallback(async (id: string) => {
    await supabase.from('commitments').delete().eq('id', id)
    setState(s => ({ ...s, commitments: s.commitments.filter(c => c.id !== id) }))
  }, [])

  const markCommitmentPaid = useCallback(async (cm: Commitment, recordExpense: boolean = false, accountId: string | null = null, paidFor?: string | null) => {
    const today          = localIso(new Date())
    const paidThrough    = cm.is_recurring ? resolvePaidThrough(stateRef.current, cm, cm.last_paid_date, paidFor) : null
    const payAmount      = cm.amount || cm.remaining || 0
    const isCreditCard   = state.credit_cards.some(c => c.id === cm.from_account_id)
    const newInstallment = (cm.current_installment || 0) + 1
    const isComplete     = cm.total_installments ? newInstallment >= cm.total_installments : false
    const newRemaining   = !cm.is_recurring ? Math.max(0, cm.remaining - payAmount) : undefined
    const effectiveAccountId = isCreditCard ? cm.from_account_id : (accountId ?? cm.from_account_id)

    const commitmentStateUpdate = (s: AppState, paidThroughSaved: boolean) =>
      s.commitments.map(c => c.id === cm.id ? {
        ...c, last_paid_date: today, current_installment: newInstallment,
        ...(paidThrough && paidThroughSaved ? { paid_through: paidThrough } : {}),
        remaining: newRemaining ?? c.remaining,
        is_active: isComplete ? false : c.is_active,
        from_account_id: effectiveAccountId ?? c.from_account_id,
      } : c)

    // Path A: no balance effects — just update the commitment record
    if (!isCreditCard && !recordExpense) {
      const { error } = await supabase.from('commitments').update({
        last_paid_date: today, current_installment: newInstallment,
        ...(paidThrough ? { paid_through: paidThrough } : {}),
        ...(newRemaining !== undefined ? { remaining: newRemaining } : {}),
        ...(isComplete ? { is_active: false } : {}),
        ...(accountId && accountId !== cm.from_account_id ? { from_account_id: accountId } : {}),
      }).eq('id', cm.id)
      if (error) throw error
      setState(s => ({ ...s, commitments: commitmentStateUpdate(s, true) }))
      return
    }

    // Path B/C: transaction + balance + commitment update — all atomic via RPC
    const { data, error } = await supabase.rpc('mp_mark_commitment_paid', {
      p_user_id:          userId,
      p_commitment_id:    cm.id,
      p_transaction_date: today,
      p_description:      cm.name,
      p_amount:           payAmount,
      p_category_id:      cm.category_id ?? null,
      p_from_account_id:  isCreditCard ? null : accountId,
      p_credit_card_id:   isCreditCard ? cm.from_account_id : null,
      p_from_delta:       isCreditCard ? null : -payAmount,
      p_cc_delta:         isCreditCard ? payAmount : null,
      p_last_paid_date:   today,
      p_new_installment:  newInstallment,
      p_new_remaining:    newRemaining ?? null,
      p_new_is_active:    isComplete ? false : null,
    })
    if (error) throw error

    // The RPC owns the atomic balance deltas; which due this paid is a follow-up
    // update (same shape as the event tag). A failure leaves the calendar rule in
    // charge rather than undoing a payment that really happened.
    let paidThroughSaved = false
    if (paidThrough) {
      const { error: ptErr } = await supabase.from('commitments').update({ paid_through: paidThrough }).eq('id', cm.id)
      if (ptErr) console.error('[markCommitmentPaid] paid_through update failed', ptErr)
      paidThroughSaved = !ptErr
    }

    const newTx: Transaction = {
      ...(data as Transaction),
      category: stateRef.current.categories.find(c => c.id === cm.category_id),
    }
    setState(s => ({
      ...s,
      transactions: [newTx, ...s.transactions],
      commitments: commitmentStateUpdate(s, paidThroughSaved),
      accounts: accountId && !isCreditCard
        ? s.accounts.map(a => a.id === accountId ? { ...a, current_balance: a.current_balance - payAmount } : a)
        : s.accounts,
      credit_cards: isCreditCard
        ? s.credit_cards.map(c => c.id === cm.from_account_id ? { ...c, current_balance: c.current_balance + payAmount } : c)
        : s.credit_cards,
    }))
  }, [userId, state.credit_cards])

  // ── Goals CRUD ───────────────────────────────────────────────────────────────
  const addGoal = useCallback(async (form: Omit<Goal, 'id' | 'user_id' | 'created_at'>) => {
    const { data, error } = await supabase.from('goals').insert({ ...form, user_id: userId }).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, goals: [data as Goal, ...s.goals] }))
  }, [userId])

  const updateGoal = useCallback(async (id: string, patch: Partial<Goal>) => {
    const { data, error } = await supabase.from('goals').update(patch).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, goals: s.goals.map(g => g.id === id ? data as Goal : g) }))
  }, [])

  const deleteGoal = useCallback(async (id: string) => {
    await supabase.from('goals').delete().eq('id', id)
    setState(s => ({ ...s, goals: s.goals.filter(g => g.id !== id) }))
  }, [])

  const addGoalSavings = useCallback(async (id: string, amount: number, source: 'manual' | 'daily_challenge' = 'manual') => {
    const goal = stateRef.current.goals.find(g => g.id === id)
    if (!goal) return
    // A savings challenge only grows by completing cells (the server refuses this path too).
    if (!acceptsFreeformContribution(goal)) return
    const newSaved = goal.current_saved + amount
    await supabase.from('goals').update({ current_saved: newSaved }).eq('id', id)
    const { data: contrib } = await supabase
      .from('goal_contributions')
      .insert({ goal_id: id, user_id: userId, amount, source })
      .select('*')
      .single()
    setState(s => ({
      ...s,
      goals: s.goals.map(g => g.id === id ? { ...g, current_saved: newSaved } : g),
      goal_contributions: contrib
        ? [contrib as GoalContribution, ...s.goal_contributions]
        : s.goal_contributions,
    }))
  }, [userId])

  // ── Savings Challenge (docs/claude/savings-challenge.md) ──────────────────────
  // Every write is an RPC: the server owns cells, contributions and current_saved
  // together, so the client only mirrors what each RPC returns.

  const createChallenge = useCallback(async (input: ChallengeCreateInput): Promise<Goal> => {
    const { data, error } = await supabase.rpc('mp_challenge_create', {
      p_client_id: input.clientId, p_name: input.name,
      p_start_paise: input.startPaise, p_increment_paise: input.incrementPaise,
      p_cell_count: input.cellCount, p_cells_per_week: input.cellsPerWeek,
      p_start_date: input.startDate, p_target_date: input.targetDate,
      p_reminder_enabled: input.reminderEnabled, p_reminder_time: input.reminderTime,
      p_reminder_days: input.reminderDays, p_reminder_tz: input.reminderTz,
      p_weekly_summary: input.weeklySummary,
    })
    if (error) throw error
    const goal = (data as { goal: Goal | null }).goal
    if (!goal) throw new Error('The challenge was not found')
    setState(s => ({ ...s, goals: [goal, ...s.goals.filter(g => g.id !== goal.id)] }))
    return goal
  }, [])

  const completeChallengeCells = useCallback(async (input: {
    clientId: string; goalId: string; cellIndices: number[]; savedOn: string; note?: string | null
  }): Promise<ChallengeCompleteResult> => {
    const { data, error } = await supabase.rpc('mp_challenge_complete_cells', {
      p_client_id: input.clientId, p_goal_id: input.goalId, p_cell_indices: input.cellIndices,
      p_saved_on: input.savedOn, p_note: input.note ?? null,
    })
    if (error) throw error
    const r = data as ChallengeCompleteResult
    const saved = Number(r.current_saved)
    setState(s => ({
      ...s,
      goals: s.goals.map(g => g.id === input.goalId ? { ...g, current_saved: saved } : g),
      goal_contributions: addContributions(s.goal_contributions, (r.contributions ?? []).map(c => ({ ...c, amount: Number(c.amount) }))),
    }))
    return r
  }, [])

  const undoChallengeCell = useCallback(async (input: { clientId: string; goalId: string; cellIndex: number }): Promise<ChallengeUndoResult> => {
    const { data, error } = await supabase.rpc('mp_challenge_undo_cell', {
      p_client_id: input.clientId, p_goal_id: input.goalId, p_cell_index: input.cellIndex,
    })
    if (error) throw error
    const r = data as ChallengeUndoResult
    const saved = Number(r.current_saved)
    setState(s => ({
      ...s,
      goals: s.goals.map(g => g.id === input.goalId ? { ...g, current_saved: saved } : g),
      goal_contributions: r.removed_contribution_id
        ? s.goal_contributions.filter(c => c.id !== r.removed_contribution_id)
        : s.goal_contributions,
    }))
    return r
  }, [])

  /** Name, pace, deadline, reminders, archive. An archived challenge leaves state.goals (like any inactive goal). */
  const updateChallenge = useCallback(async (goalId: string, patch: ChallengePatch): Promise<Goal> => {
    const { data, error } = await supabase.rpc('mp_challenge_update', { p_goal_id: goalId, p_patch: patch })
    if (error) throw error
    const goal = (data as { goal: Goal }).goal
    setState(s => ({
      ...s,
      goals: goal.is_active ? s.goals.map(g => g.id === goalId ? goal : g) : s.goals.filter(g => g.id !== goalId),
    }))
    return goal
  }, [])

  /** A challenge's cells, in order. Read on demand by the challenge page — never on boot. */
  const fetchChallengeCells = useCallback(async (goalId: string): Promise<SavingsChallengeCell[]> => {
    const { data, error } = await supabase.from('savings_challenge_cells')
      .select('id, goal_id, cell_index, amount_paise, saved_on, completed_at, contribution_id, note')
      .eq('goal_id', goalId).order('cell_index')
    if (error) throw error
    return ((data ?? []) as SavingsChallengeCell[]).map(c => ({ ...c, amount_paise: Number(c.amount_paise) }))
  }, [])

  // ── Achievements ─────────────────────────────────────────────────────────────
  // Single write path for every unlock, whichever evaluation mode found it (see
  // src/lib/achievement-engine.ts). UNIQUE(user_id, achievement_id) on the table makes
  // a duplicate call harmless, but callers already filter to not-yet-unlocked ids first.

  const unlockAchievement = useCallback(async (achievementId: string, metadata: AchievementMetadata = {}) => {
    const { data: unlocked } = await supabase
      .from('user_achievements')
      .insert({ achievement_id: achievementId, user_id: userId, metadata })
      .select('*')
      .single()
    if (unlocked) {
      setState(s => ({ ...s, user_achievements: [unlocked as UserAchievement, ...s.user_achievements] }))
    }
  }, [userId])

  // ── Habits ───────────────────────────────────────────────────────────────────

  const addHabit = useCallback(async (form: {
    title: string
    description?: string | null
    category: string
    preset_key?: string | null
    frequency: HabitFrequency
    days_of_week?: number[]
    weekly_day?: number | null
    monthly_day?: number | null
    target_amount?: number | null
  }) => {
    const todayStr = iso(TODAY)
    const { data: created } = await supabase
      .from('habits')
      .insert({
        user_id: userId,
        title: form.title,
        description: form.description ?? null,
        category: form.category,
        preset_key: form.preset_key ?? null,
        frequency: form.frequency,
        days_of_week: form.days_of_week ?? [],
        weekly_day: form.weekly_day ?? null,
        monthly_day: form.monthly_day ?? null,
        target_amount: form.target_amount ?? null,
        status: 'active',
        created_date: todayStr,
        // Seeded to creation date so the catch-up pass never looks at days before this
        // habit existed.
        last_evaluated_date: todayStr,
      })
      .select('*')
      .single()
    if (created) {
      setState(s => ({ ...s, habits: [created as Habit, ...s.habits] }))
    }
    return created as Habit | null
  }, [userId])

  // Covers on-hold/resume/archive with one function rather than a single-purpose
  // archiveHabit — "on hold" is temporary and resumable, "archived" is a one-way hide.
  const setHabitStatus = useCallback(async (habitId: string, status: HabitStatus) => {
    await supabase.from('habits').update({ status }).eq('id', habitId)
    setState(s => ({ ...s, habits: s.habits.map(h => h.id === habitId ? { ...h, status } : h) }))
  }, [])

  // Today only, user-initiated. Completion is immutable once recorded (Habit Engine
  // Contract) — a same-day re-call is a no-op, not an upsert, so a double-tap reads as
  // "already recorded" instead of surfacing the UNIQUE(habit_id, date) constraint as a
  // raw error.
  const recordHabitCompletion = useCallback(async (habitId: string, status: HabitCompletionStatus, metadata: HabitCompletionMetadata = {}) => {
    const habit = stateRef.current.habits.find(h => h.id === habitId)
    if (!habit) return
    const todayStr = iso(TODAY)
    if (habit.last_evaluated_date === todayStr) return

    await supabase.from('habit_completions').insert({ habit_id: habitId, user_id: userId, date: todayStr, status, metadata })
    const upd = computeHabitUpdate(
      { streak: habit.current_streak, bestStreak: habit.best_streak, completions: habit.total_completions, paused: habit.total_paused, missed: habit.total_missed },
      status,
    )
    const patch: Partial<Habit> = {
      current_streak: upd.streak,
      best_streak: upd.bestStreak,
      total_completions: upd.completions,
      total_paused: upd.paused,
      total_missed: upd.missed,
      last_evaluated_date: todayStr,
      ...(status === 'completed' ? { last_completed_date: todayStr } : {}),
    }
    await supabase.from('habits').update(patch).eq('id', habitId)
    setState(s => ({ ...s, habits: s.habits.map(h => h.id === habitId ? { ...h, ...patch } : h) }))
  }, [userId])

  // Used by useHabitEvaluation's lazy catch-up pass — batches a backlog gap's missed
  // days into one insert and one habits-row update, not one write per day.
  const applyHabitCatchUp = useCallback(async (
    habitId: string,
    missedDates: string[],
    finalCounters: HabitCounters,
    lastEvaluatedDate: string,
  ) => {
    if (missedDates.length > 0) {
      await supabase.from('habit_completions').insert(
        missedDates.map(date => ({ habit_id: habitId, user_id: userId, date, status: 'missed' as const, metadata: {} }))
      )
    }
    const patch: Partial<Habit> = {
      current_streak: finalCounters.streak,
      best_streak: finalCounters.bestStreak,
      total_completions: finalCounters.completions,
      total_paused: finalCounters.paused,
      total_missed: finalCounters.missed,
      last_evaluated_date: lastEvaluatedDate,
    }
    await supabase.from('habits').update(patch).eq('id', habitId)
    setState(s => ({ ...s, habits: s.habits.map(h => h.id === habitId ? { ...h, ...patch } : h) }))
  }, [userId])

  // On-demand, date-bounded only — never part of global AppState (see Grow Phase 4 plan
  // for why: avoids the goal_contributions-style capped-array scale problem).
  const fetchHabitCompletions = useCallback(async (habitId: string, sinceDate: string): Promise<HabitCompletion[]> => {
    const { data } = await supabase
      .from('habit_completions')
      .select('*')
      .eq('habit_id', habitId)
      .gte('date', sinceDate)
      .order('date', { ascending: false })
    return (data as HabitCompletion[]) || []
  }, [])

  // One bounded query across every habit's recent completions — for the Grow "🌿 Habits"
  // summary card's 30-day consistency %. Still date-bounded (never unbounded history),
  // just scoped to "all habits" instead of a single habit's own detail view.
  const fetchHabitConsistency = useCallback(async (sinceDate: string): Promise<{ completed: number; total: number }> => {
    const { data } = await supabase
      .from('habit_completions')
      .select('status')
      .eq('user_id', userId)
      .gte('date', sinceDate)
    const rows = (data as { status: HabitCompletionStatus }[]) || []
    return { completed: rows.filter(r => r.status === 'completed').length, total: rows.length }
  }, [userId])

  // ── Savings CRUD ─────────────────────────────────────────────────────────────

  const addSavings = useCallback(async (form: Omit<Savings, 'id' | 'created_at'>, debitAccountId?: string) => {
    if (form.is_recurring) {
      if (form.frequency === 'monthly' && (form.due_day == null || form.due_day < 1 || form.due_day > 31)) {
        throw new Error('Monthly recurring savings require a contribution day (1–31). Please set the Contribution day field.')
      }
      if (form.frequency === 'weekly' && (form.due_day == null || form.due_day < 0 || form.due_day > 6)) {
        throw new Error('Weekly recurring savings require a contribution weekday (0=Sun, 6=Sat). Please set the Contribution day field.')
      }
    }
    if (debitAccountId) {
      // Create savings + debit account + create transaction atomically.
      // Replaces the faulty application-level rollback that existed here before.
      const today = localIso(new Date())
      const { data: rpcData, error } = await supabase.rpc('mp_add_savings_with_contribution', {
        p_user_id:      userId,
        p_savings_data: JSON.parse(JSON.stringify(form)),  // serialise to plain object for jsonb param
        p_account_id:   debitAccountId,
        p_amount:       form.amount,
        p_transaction_date: today,
        p_description:  form.name,
        p_category_id:  form.category_id ?? null,
        p_notes:        savingsContribNote(form.type),
      })
      if (error) throw error

      const result = rpcData as { savings: Savings; transaction: Transaction }
      const newTx: Transaction = {
        ...result.transaction,
        category: stateRef.current.categories.find(c => c.id === form.category_id),
      }
      setState(s => ({
        ...s,
        savings: [result.savings, ...s.savings],
        accounts: s.accounts.map(a =>
          a.id === debitAccountId ? { ...a, current_balance: a.current_balance - form.amount } : a
        ),
        transactions: [newTx, ...s.transactions],
      }))
    } else {
      // No account debit — direct savings insert is safe without RPC
      const { data, error } = await supabase
        .from('savings').insert({ ...form, user_id: userId }).select('*').single()
      if (error) throw error
      setState(s => ({ ...s, savings: [data as Savings, ...s.savings] }))
    }
  }, [userId])

  const updateSavings = useCallback(async (id: string, patch: Partial<Omit<Savings, 'id' | 'user_id' | 'created_at'>>) => {
    if (patch.is_recurring) {
      if (patch.frequency === 'monthly' && (patch.due_day == null || patch.due_day < 1 || patch.due_day > 31)) {
        throw new Error('Monthly recurring savings require a contribution day (1–31). Please set the Contribution day field.')
      }
      if (patch.frequency === 'weekly' && (patch.due_day == null || patch.due_day < 0 || patch.due_day > 6)) {
        throw new Error('Weekly recurring savings require a contribution weekday (0=Sun, 6=Sat). Please set the Contribution day field.')
      }
    }
    const { data, error } = await supabase.from('savings').update(patch).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, savings: s.savings.map(sv => sv.id === id ? data as Savings : sv) }))
  }, [])

  const deleteSavings = useCallback(async (id: string) => {
    await supabase.from('savings').delete().eq('id', id)
    setState(s => ({ ...s, savings: s.savings.filter(sv => sv.id !== id) }))
  }, [])

  const recordContribution = useCallback(async (
    sv: Savings,
    recordExpense: boolean,
    accountId: string | null,
    paidFor?: string | null,
  ) => {
    const today = localIso(new Date())
    const newInstallment = sv.current_installment + 1
    const paidThrough = resolvePaidThrough(stateRef.current, sv, sv.last_contribution_date, paidFor)
    const patch: Partial<Savings> = {
      current_installment: newInstallment,
      last_contribution_date: today,
      paid_date: today,
      ...(paidThrough ? { paid_through: paidThrough } : {}),
      ...(accountId && accountId !== sv.from_account_id ? { from_account_id: accountId } : {}),
    }

    // Mark complete if all installments done
    if (sv.total_installments && newInstallment >= sv.total_installments) {
      patch.is_active = false
    }

    if (recordExpense && accountId) {
      // Savings update + account debit + transaction all atomically via RPC
      const { data, error } = await supabase.rpc('mp_record_savings_contribution', {
        p_user_id:                userId,
        p_savings_id:             sv.id,
        p_account_id:             accountId,
        p_amount:                 sv.amount,
        p_transaction_date:       today,
        p_description:            sv.name,
        p_category_id:            sv.category_id ?? null,
        p_notes:                  savingsContribNote(sv.type),
        p_new_installment:        newInstallment,
        p_last_contribution_date: today,
        p_mark_complete:          patch.is_active === false,
      })
      if (error) throw error
      // RPC doesn't handle paid_date / paid_through — update them separately. A
      // failure leaves the calendar rule in charge rather than undoing the payment.
      const { error: followErr } = await supabase.from('savings')
        .update({ paid_date: today, ...(paidThrough ? { paid_through: paidThrough } : {}) })
        .eq('id', sv.id)
      if (followErr) {
        console.error('[recordContribution] paid_date/paid_through update failed', followErr)
        delete patch.paid_through
      }

      const newTx: Transaction = {
        ...(data as Transaction),
        category: stateRef.current.categories.find(c => c.id === sv.category_id),
      }
      setState(s => ({
        ...s,
        savings: s.savings.map(item => item.id === sv.id ? { ...item, ...patch } : item),
        accounts: s.accounts.map(a =>
          a.id === accountId ? { ...a, current_balance: a.current_balance - sv.amount } : a
        ),
        transactions: [newTx, ...s.transactions],
      }))
    } else {
      // No balance effects — direct savings update is safe without RPC
      const { error } = await supabase.from('savings').update(patch).eq('id', sv.id)
      if (error) throw error
      setState(s => ({
        ...s,
        savings: s.savings.map(item => item.id === sv.id ? { ...item, ...patch } : item),
      }))
    }
  }, [userId])

  const updateSavingsValue = useCallback(async (id: string, currentValue: number) => {
    await supabase.from('savings').update({ current_value: currentValue }).eq('id', id)
    setState(s => ({ ...s, savings: s.savings.map(sv => sv.id === id ? { ...sv, current_value: currentValue } : sv) }))
  }, [])

  const recordSavingsPayout = useCallback(async (sv: Savings, amount: number, accountId: string) => {
    const today    = localIso(new Date())
    const label    = sv.type === 'chit' ? `${sv.name} — Chit Prize` : `${sv.name} — Redemption`
    const newValue = sv.type === 'chit' ? 0 : Math.max(0, sv.current_value - amount)

    const { data, error } = await supabase.rpc('mp_record_savings_payout', {
      p_user_id:           userId,
      p_savings_id:        sv.id,
      p_account_id:        accountId,
      p_amount:            amount,
      p_new_current_value: newValue,
      p_description:       label,
      p_notes:             savingsWithdrawNote(sv.type, sv.type === 'chit'),
      p_transaction_date:  today,
    })
    if (error) throw error

    const newTx: Transaction = { ...(data as Transaction), category: undefined }
    setState(s => ({
      ...s,
      accounts: s.accounts.map(a => a.id === accountId ? { ...a, current_balance: a.current_balance + amount } : a),
      transactions: [newTx, ...s.transactions],
      savings: s.savings.map(item => item.id === sv.id ? { ...item, current_value: newValue } : item),
    }))
  }, [userId])

  const revertSavingsPayout = useCallback(async (sv: Savings) => {
    // RPC finds the withdrawal server-side (no 200-tx client-state limit),
    // reverses the account credit, deletes the transaction, and restores
    // savings.current_value — all in one atomic operation.
    const { data, error } = await supabase.rpc('mp_revert_savings_payout', {
      p_user_id:    userId,
      p_savings_id: sv.id,
    })
    if (error) throw error

    const result = data as { deleted_tx_id: string; restored_value: number; account_id: string | null }
    setState(s => ({
      ...s,
      transactions: s.transactions.filter(t => t.id !== result.deleted_tx_id),
      accounts: result.account_id
        ? s.accounts.map(a => a.id === result.account_id
            ? { ...a, current_balance: a.current_balance - result.restored_value }
            : a)
        : s.accounts,
      savings: s.savings.map(item => item.id === sv.id ? { ...item, current_value: result.restored_value } : item),
    }))
  }, [userId])

  // ── Planned Expenses ──
  const addPlannedExpense = useCallback(async (form: Omit<PlannedExpense, 'id' | 'created_at'>) => {
    const { data, error } = await supabase.from('planned_expenses').insert({ ...form, user_id: userId }).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, planned_expenses: [...s.planned_expenses, data as PlannedExpense].sort((a, b) => a.planned_date.localeCompare(b.planned_date)) }))
  }, [userId])

  const updatePlannedExpense = useCallback(async (id: string, patch: Partial<PlannedExpense>) => {
    const { data, error } = await supabase.from('planned_expenses').update(patch).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, planned_expenses: s.planned_expenses.map(p => p.id === id ? data as PlannedExpense : p) }))
  }, [])

  const deletePlannedExpense = useCallback(async (id: string) => {
    await supabase.from('planned_expenses').delete().eq('id', id)
    setState(s => ({ ...s, planned_expenses: s.planned_expenses.filter(p => p.id !== id) }))
  }, [])

  // ── Life Events ──
  const addEvent = useCallback(async (form: Omit<LifeEvent, 'id' | 'created_at' | 'updated_at'>) => {
    const { data, error } = await supabase.from('events').insert({ ...form, user_id: userId }).select('*').single()
    // 23505 = the partial unique index on (user_id, lower(name)) for non-archived
    // events. Surface it as something a person can act on.
    if (error?.code === '23505') throw new Error(`You already have an event called "${form.name}".`)
    if (error) throw error
    const ev = data as LifeEvent
    setState(s => ({ ...s, events: [ev, ...s.events] }))
    return ev
  }, [userId])

  const updateEvent = useCallback(async (id: string, patch: Partial<LifeEvent>) => {
    const { data, error } = await supabase.from('events').update(patch).eq('id', id).select('*').single()
    if (error?.code === '23505') throw new Error(`You already have an event called "${patch.name}".`)
    if (error) throw error
    setState(s => ({ ...s, events: s.events.map(e => e.id === id ? data as LifeEvent : e) }))
  }, [])

  const deleteEvent = useCallback(async (id: string) => {
    const { error } = await supabase.from('events').delete().eq('id', id)
    if (error) throw error
    // ON DELETE SET NULL clears event_id server-side; mirror that locally so the
    // rows immediately start counting toward the budget again. The transactions
    // themselves are never touched.
    setState(s => ({
      ...s,
      events: s.events.filter(e => e.id !== id),
      transactions: s.transactions.map(t =>
        t.event_id === id ? { ...t, event_id: null, event_linked_at: null } : t),
    }))
  }, [])

  // ── Master Directory ──
  // A standalone people/merchant directory. Nothing else in the app reads it in
  // v1.60 — `transactions.master_id` lands next release.

  /** Normalize text at the write boundary, and drop `display_name`, which is
   *  GENERATED ALWAYS in Postgres and errors if written. MasterForm already
   *  omits it at the type level; this strips it if an untyped caller slips one
   *  through. Empty strings become null so "cleared the notes" is NULL, not ''.
   *  Phone is trimmed but never reformatted — users type country codes, spaces
   *  and dashes, and no feature depends on the shape yet. */
  const normalizeMaster = <T extends Partial<MasterForm>>(f: T): T => {
    const out = { ...f } as Record<string, unknown>
    delete out.display_name
    if (typeof f.name === 'string') out.name = normalizeMasterName(f.name)
    for (const k of ['phone', 'notes'] as const) {
      if (typeof f[k] === 'string') {
        const v = (f[k] as string).trim()
        out[k] = v === '' ? null : v
      }
    }
    return out as T
  }

  const addMaster = useCallback(async (form: MasterForm) => {
    const clean = normalizeMaster(form)
    const { data, error } = await supabase.from('masters')
      .insert({ ...clean, user_id: userId }).select('*').single()
    // 23505 = the partial unique index on (user_id, type, lower(display_name)).
    if (error?.code === '23505') throw new Error(duplicateMasterMessage(form.name, form.type))
    if (error) throw error
    const m = data as Master
    setState(s => ({ ...s, masters: [...s.masters, m] }))
    return m
  }, [userId])
  // Synced in an effect, not assigned during render like stateRef above: the only
  // reader is an async borrowing save, which cannot run before mount, so there is
  // nothing to gain from the earlier write and a lint rule worth not tripping.
  useEffect(() => { addMasterRef.current = addMaster }, [addMaster])

  /** Optimistic, unlike addEvent/updateEvent's write-through. A rename is a pure
   *  local text change with nothing derived from it, so waiting a round trip to
   *  repaint is latency the user has no reason to see. */
  const updateMaster = useCallback(async (id: string, patch: Partial<MasterForm>) => {
    // Snapshot BEFORE the optimistic write, via stateRef rather than by assigning
    // to an outer variable from inside a setState updater. Updaters are not
    // guaranteed to run synchronously and StrictMode runs them twice, so
    // capturing `previous` in there would make the rollback depend on that timing.
    const previous = stateRef.current.masters.find(m => m.id === id)
    if (!previous) return

    const clean = normalizeMaster(patch)
    setState(s => ({ ...s, masters: s.masters.map(m => m.id === id ? { ...m, ...clean } : m) }))

    const { data, error } = await supabase.from('masters')
      .update(clean).eq('id', id).select('*').single()

    if (error) {
      // Roll back BEFORE throwing, or the sheet shows an error over an edit that
      // still appears to have applied.
      setState(s => ({ ...s, masters: s.masters.map(m => m.id === id ? previous : m) }))
      if (error.code === '23505') {
        throw new Error(duplicateMasterMessage(patch.name ?? previous.name, patch.type ?? previous.type))
      }
      throw error
    }
    // Reconcile with the server row so DB-side values (updated_at, display_name)
    // aren't left stale behind the optimistic patch.
    setState(s => ({ ...s, masters: s.masters.map(m => m.id === id ? data as Master : m) }))
  }, [])

  /** Per-master spend, read from the DATABASE rather than state.transactions.
   *
   *  state.transactions holds only the most recent TXN_PAGE_SIZE (200) rows. That
   *  once looked harmless for life events ("recent and short-lived") — it wasn't: a
   *  wedding scrolled out and read as one expense; see fetchEventLedger. For a
   *  merchant it is equally fatal: "how much have I spent at Lulu?" is inherently a
   *  question about a long span, and summing the in-memory window would report a
   *  fraction of the truth while looking authoritative. A wrong number here is
   *  worse than no number. Same reasoning as CategoriesPage's delete-check count.
   *
   *  Reimbursements are fetched too and run through the SAME forSpendAnalytics /
   *  spendAmount pair the in-memory path uses, so there is one netting
   *  implementation rather than two that can drift. */
  const fetchMasterSpend = useCallback(async (masterId: string): Promise<{
    total: number; count: number; received: number; recent: Transaction[]
  }> => {
    // Both directions in one query: money you receive names a payer just as money
    // you spend names a payee, and a person you lend to is usually both.
    const { data: tagged, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', userId)
      .eq('master_id', masterId)
      .in('transaction_type', ['expense', 'income'])
      .order('transaction_date', { ascending: false })
    if (error) throw error

    const rows = (tagged as Transaction[]) ?? []
    if (rows.length === 0) return { total: 0, count: 0, received: 0, recent: [] }

    // Reimbursements point AT these expenses, so they can't be found by master_id.
    // An untagged one still nets off a tagged expense, which is why this fetch
    // cannot be replaced by filtering the rows already in hand.
    const { data: recoveries, error: recErr } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', userId)
      .in('reimbursement_for', rows.map(r => r.id))
    if (recErr) throw recErr

    // Deduplicated by id: a reimbursement tagged to this same master is already in
    // `rows`, and handing masterPaid the same recovery twice would over-net the
    // expense it repays.
    const byId = new Map<string, Transaction>()
    for (const t of [...rows, ...((recoveries as Transaction[]) ?? [])]) byId.set(t.id, t)
    const all = [...byId.values()]
    return {
      total: masterPaid(all, masterId),
      // Counts only what the totals describe — the tagged rows, not the untagged
      // recoveries fetched to net them.
      count: rows.length,
      received: masterReceived(rows, masterId),
      recent: masterActivity(rows, masterId).slice(0, 10),
    }
  }, [userId])

  /** Soft delete. Nothing references a master in v1.60, so this buys nothing
   *  today — it is here so the release that adds transactions.master_id can
   *  recover who a tagged expense belonged to. See the migration's comment. */
  const deleteMaster = useCallback(async (id: string) => {
    const { error } = await supabase.from('masters')
      .update({ deleted_at: new Date().toISOString() }).eq('id', id)
    if (error) throw error
    setState(s => ({ ...s, masters: s.masters.filter(m => m.id !== id) }))
  }, [])

  /** Bulk tag/untag. Used by the backfill sheet and by clearing an event from a
   *  single transaction. event_linked_at is stamped by DB trigger, so it is read
   *  back rather than sent. */
  const linkTransactionsToEvent = useCallback(async (ids: string[], eventId: string | null) => {
    if (ids.length === 0) return
    const { data, error } = await supabase
      .from('transactions').update({ event_id: eventId }).in('id', ids).select('id, event_id, event_linked_at')
    if (error) throw error
    const patched = new Map((data ?? []).map(r => [r.id as string, r as { event_id: string | null; event_linked_at: string | null }]))
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t => {
        const p = patched.get(t.id)
        return p ? { ...t, event_id: p.event_id, event_linked_at: p.event_linked_at } : t
      }),
    }))
  }, [])

  // ── Emergency fund (docs/claude/emergency-fund.md) ────────────────────────
  // settings.emergency_fund changes ONLY through these two RPCs and the two
  // restore triggers on transactions — a direct settings write is refused by
  // trg_settings_emergency_fund_guard. Every call carries a client id generated
  // once per user action, so a retry after a lost answer can't move money twice.
  const applyEmergencyResult = useCallback((data: unknown): EmergencyFundResult => {
    const r = data as EmergencyFundResult
    if (typeof r?.reserve === 'number' || typeof r?.reserve === 'string') {
      const reserve = Number(r.reserve)
      setState(s => ({ ...s, settings: { ...s.settings, emergency_fund: reserve } }))
      return { ...r, reserve }
    }
    return r
  }, [])

  /** Set aside / take out (amount = how much) or set exact amount (amount = the new reserve). */
  const changeEmergencyFund = useCallback(async (input: {
    clientId: string; kind: 'set_aside' | 'take_out' | 'adjust'; amount: number; date: string; note?: string | null
  }): Promise<EmergencyFundResult> => {
    const { data, error } = await supabase.rpc('mp_emergency_fund_change', {
      p_client_id: input.clientId, p_kind: input.kind, p_amount: input.amount,
      p_entry_date: input.date, p_note: input.note ?? null,
    })
    if (error) throw error
    return applyEmergencyResult(data)
  }, [applyEmergencyResult])

  /** "Paid from emergency fund": how much of this expense the fund covers in
   *  total (0 = none). The server clamps to the reserve; applied_use says what it took. */
  const setEmergencyUse = useCallback(async (input: { clientId: string; transactionId: string; amount: number }): Promise<EmergencyFundResult> => {
    const { data, error } = await supabase.rpc('mp_emergency_fund_set_use', {
      p_client_id: input.clientId, p_transaction_id: input.transactionId, p_amount: input.amount,
    })
    if (error) throw error
    const r = applyEmergencyResult(data)
    // The RPC also wrote transactions.emergency_use = applied_use (replays carry it too).
    if (r?.applied_use !== undefined && r.applied_use !== null) {
      const used = Number(r.applied_use)
      setState(s => ({ ...s, transactions: s.transactions.map(t => t.id === input.transactionId ? { ...t, emergency_use: used } : t) }))
    }
    return r
  }, [applyEmergencyResult])

  /** The ledger, newest first. Read on demand (the page, an edit sheet) — never on boot. */
  const fetchEmergencyLedger = useCallback(async (): Promise<EmergencyFundEntry[]> => {
    const { data, error } = await supabase.from('emergency_fund_entries')
      .select('*').eq('user_id', userId).order('seq', { ascending: false }).limit(500)
    if (error) throw error
    return ((data ?? []) as EmergencyFundEntry[]).map(e => ({ ...e, delta: Number(e.delta), balance_after: Number(e.balance_after) }))
  }, [userId])

  /** What the emergency-fund target averages: spend rows (+ the reimbursements
   *  that net them) since `sinceDate`, and the user's first transaction date
   *  (which months are fully tracked). Reaches past state.transactions' 200-row
   *  window — see computeMonthlyEssentials. */
  const fetchEssentialSpend = useCallback(async (sinceDate: string): Promise<{ rows: Transaction[]; firstTxnDate: string | null }> => {
    const PAGE = 1000
    const rows: Transaction[] = []
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('transactions')
        .select('id, transaction_date, amount, transaction_type, category_id, event_id, reimbursement_for, from_account_id, to_account_id, credit_card_id, description, notes, created_at')
        .eq('user_id', userId)
        .gte('transaction_date', sinceDate)
        .or('transaction_type.in.(expense,commitment),reimbursement_for.not.is.null')
        .order('transaction_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (error) throw error
      rows.push(...(((data ?? []) as Transaction[]).map(t => ({ ...t, amount: Number(t.amount) }))))
      if (!data || data.length < PAGE) break
    }
    const { data: first, error: firstErr } = await supabase
      .from('transactions').select('transaction_date').eq('user_id', userId)
      .order('transaction_date', { ascending: true }).limit(1)
    if (firstErr) throw firstErr
    return { rows, firstTxnDate: (first?.[0] as { transaction_date: string } | undefined)?.transaction_date ?? null }
  }, [userId])

  /** Net reserve one expense uses now (0 when none, or before the migration). */
  /** 'use' rows since `sinceDate` whose expense still exists — what
   *  recentEmergencyUse nets for the rebuild nudge. One small query. */
  const fetchRecentEmergencyUse = useCallback(async (sinceDate: string): Promise<Pick<EmergencyFundEntry, 'transaction_id' | 'delta' | 'entry_date'>[]> => {
    const { data, error } = await supabase.from('emergency_fund_entries')
      .select('transaction_id, delta, entry_date').eq('user_id', userId).eq('kind', 'use')
      .not('transaction_id', 'is', null).gte('entry_date', sinceDate)
    if (error) throw error
    return ((data ?? []) as { transaction_id: string; delta: number; entry_date: string }[]).map(e => ({ ...e, delta: Number(e.delta) }))
  }, [userId])

  const fetchEmergencyUse = useCallback(async (transactionId: string): Promise<number> => {
    const { data, error } = await supabase.from('emergency_fund_entries')
      .select('transaction_id, delta').eq('user_id', userId).eq('transaction_id', transactionId)
    if (error) return 0
    return emergencyUseOf(transactionId, ((data ?? []) as { transaction_id: string; delta: number }[]).map(e => ({ ...e, delta: Number(e.delta) })))
  }, [userId])

  const updateSettings = useCallback(async (patch: Partial<AppState['settings']>) => {
    try {
      await supabase.from('settings').update(patch).eq('id', state.settings.id)
      setState(s => ({ ...s, settings: { ...s.settings, ...patch } }))

      if (patch.track_savings === true) {
        let newGroups = [...stateRef.current.groups]
        let newCategories = [...stateRef.current.categories]

        const existingSavingsGroup = newGroups.find(g => g.name === SAVINGS_GROUP)
        if (!existingSavingsGroup) {
          const { data: newGroup } = await supabase
            .from('groups').insert({ name: SAVINGS_GROUP, user_id: userId, is_system: true, is_editable: false, is_deletable: false, type: 'savings' }).select('*').single()
          if (newGroup) newGroups = [...newGroups, newGroup as Group]
        } else if (!existingSavingsGroup.is_system) {
          await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'savings' }).eq('id', existingSavingsGroup.id)
          newGroups = newGroups.map(g => g.id === existingSavingsGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'savings' as const } : g)
        }

        // Skip creating categories that already exist under any group (avoids duplicates for existing users)
        const allExistingNames = new Set(newCategories.map(c => c.name))
        const existingSavingsNames = newCategories.filter(c => c.group_name === SAVINGS_GROUP).map(c => c.name)
        const savingsCatsToAdd = SAVINGS_CATEGORIES.filter(n => !existingSavingsNames.includes(n) && !allExistingNames.has(n))
        if (savingsCatsToAdd.length > 0) {
          const { data: seededCats } = await supabase
            .from('categories')
            .insert(savingsCatsToAdd.map(name => ({ name, group_name: SAVINGS_GROUP, user_id: userId, is_system: true })))
            .select('*')
          if (seededCats) newCategories = [...newCategories, ...(seededCats as Category[])]
        }

        setState(s => ({ ...s, groups: newGroups, categories: newCategories }))
      }

      if (patch.track_borrowings === true) {
        let newGroups = [...stateRef.current.groups]
        let newCategories = [...stateRef.current.categories]

        const existingBorrowingGroup = newGroups.find(g => g.name === BORROWING_GROUP)
        if (!existingBorrowingGroup) {
          const { data: newGroup } = await supabase
            .from('groups').insert({ name: BORROWING_GROUP, user_id: userId, is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' }).select('*').single()
          if (newGroup) newGroups = [...newGroups, newGroup as Group]
        } else if (!existingBorrowingGroup.is_system) {
          await supabase.from('groups').update({ is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' }).eq('id', existingBorrowingGroup.id)
          newGroups = newGroups.map(g => g.id === existingBorrowingGroup.id ? { ...g, is_system: true, is_editable: false, is_deletable: false, type: 'borrowing' as const } : g)
        }

        const existingBorrowingNames = newCategories.filter(c => c.group_name === BORROWING_GROUP).map(c => c.name)
        const borrowingCatsToAdd = BORROWING_CATEGORIES.filter(n => !existingBorrowingNames.includes(n))
        if (borrowingCatsToAdd.length > 0) {
          const { data: seededCats } = await supabase
            .from('categories')
            .insert(borrowingCatsToAdd.map(name => ({ name, group_name: BORROWING_GROUP, user_id: userId, is_system: true })))
            .select('*')
          if (seededCats) newCategories = [...newCategories, ...(seededCats as Category[])]
        }

        setState(s => ({ ...s, groups: newGroups, categories: newCategories }))
      }
    } catch (err) { console.error('Failed to update settings:', err); throw err }
  }, [state.settings.id, userId])

  const updateForecastSettings = useCallback(async (patch: Partial<ForecastSettings>) => {
    try {
      await supabase.from('forecast_settings').update(patch).eq('id', state.forecast_settings.id)
      setState(s => ({ ...s, forecast_settings: { ...s.forecast_settings, ...patch } }))
    } catch (err) { console.error('Failed to update forecast settings:', err); throw err }
  }, [state.forecast_settings.id])

  const updateBudgetStrategySettings = useCallback(async (patch: Partial<BudgetStrategySettings>) => {
    try {
      await supabase.from('budget_strategy_settings').update(patch).eq('id', state.budget_strategy_settings.id)
      setState(s => ({ ...s, budget_strategy_settings: { ...s.budget_strategy_settings, ...patch } }))
    } catch (err) { console.error('Failed to update budget strategy settings:', err); throw err }
  }, [state.budget_strategy_settings.id])

  // Reverse a borrowing-linked transaction (called when user deletes it from TransactionsPage)
  const reversePayment = useCallback(async (t: Transaction) => {
    if (!t.borrowing_id) return
    // Reverse account balance
    if (t.from_account_id) {
      const { data: acc } = await supabase.from('accounts').select('current_balance').eq('id', t.from_account_id).single()
      if (acc) {
        let newBal: number
        if (t.transaction_type === 'borrowing' || t.transaction_type === 'borrowing_repayment') {
          newBal = t.is_credit
            ? acc.current_balance - t.amount
            : acc.current_balance + t.amount
        } else {
          newBal = acc.current_balance - delta(t.transaction_type, t.amount)
        }
        await supabase.from('accounts').update({ current_balance: newBal }).eq('id', t.from_account_id)
      }
    }
    // Reverse paid_amount on borrowing
    const { data: borrowing } = await supabase.from('borrowings').select('paid_amount, total_amount').eq('id', t.borrowing_id).single()
    if (borrowing) {
      const newPaid = Math.max(0, borrowing.paid_amount - t.amount)
      await supabase.from('borrowings').update({ paid_amount: newPaid }).eq('id', t.borrowing_id)
      setState(s => {
        const isBorrowingType = t.transaction_type === 'borrowing' || t.transaction_type === 'borrowing_repayment'
        const balDelta = isBorrowingType
          ? (t.is_credit ? -t.amount : t.amount)
          : -delta(t.transaction_type, t.amount)
        return {
          ...s,
          borrowings: s.borrowings.map(b => b.id === t.borrowing_id ? { ...b, paid_amount: newPaid, remaining_amount: b.total_amount - newPaid } : b),
          accounts: t.from_account_id ? s.accounts.map(a => a.id === t.from_account_id ? { ...a, current_balance: a.current_balance + balDelta } : a) : s.accounts,
        }
      })
    }
    // Delete the transaction
    await supabase.from('transactions').delete().eq('id', t.id)
    setState(s => ({ ...s, transactions: s.transactions.filter(tx => tx.id !== t.id) }))
  }, [])

  // ── Credit Cards CRUD ────────────────────────────────────────────────────────
  const addCreditCard = useCallback(async (form: Omit<CreditCard, 'id' | 'user_id' | 'is_active'>) => {
    const openingBalance = form.current_balance || 0
    const { data, error } = await supabase.from('credit_cards').insert({ ...form, current_balance: 0, user_id: userId, is_active: true }).select('*').single()
    if (error) throw error
    const card = data as CreditCard

    if (openingBalance > 0) {
      const today = localIso(new Date())
      const { data: txData, error: txErr } = await supabase.rpc('mp_execute_transaction', {
        p_user_id: userId, p_transaction_date: today,
        p_description: `${card.name} Opening Balance`, p_amount: openingBalance,
        p_transaction_type: 'cc_opening_balance',
        p_credit_card_id: card.id, p_cc_delta: openingBalance,
        p_from_account_id: null, p_to_account_id: null, p_from_delta: null, p_to_delta: null,
        p_notes: 'Opening Balance', p_category_id: null, p_borrowing_id: null, p_savings_id: null, p_is_credit: null,
      })
      if (txErr) throw txErr
      card.current_balance = openingBalance
      const openTx: Transaction = { ...(txData as Transaction), category: undefined }
      setState(s => ({ ...s, credit_cards: [...s.credit_cards, card], transactions: [openTx, ...s.transactions] }))
    } else {
      setState(s => ({ ...s, credit_cards: [...s.credit_cards, card] }))
    }
  }, [userId])

  const updateCreditCard = useCallback(async (id: string, form: Omit<CreditCard, 'id' | 'user_id' | 'is_active'>) => {
    const card = stateRef.current.credit_cards.find(c => c.id === id)
    if (!card) return
    const { current_balance: _ignore, ...metaFields } = form
    const { data, error } = await supabase.from('credit_cards').update(metaFields).eq('id', id).select('*').single()
    if (error) throw error
    setState(s => ({ ...s, credit_cards: s.credit_cards.map(c => c.id === id ? data as CreditCard : c) }))
  }, [])

  const deleteCreditCard = useCallback(async (id: string) => {
    await supabase.from('credit_cards').update({ is_active: false }).eq('id', id)
    setState(s => ({ ...s, credit_cards: s.credit_cards.filter(c => c.id !== id) }))
  }, [])

  const payCreditCardBill = useCallback(async (card: CreditCard, amount: number, accountId: string) => {
    const today = localIso(new Date())
    const { data, error } = await supabase.rpc('mp_execute_transaction', {
      p_user_id:          userId,
      p_transaction_date: today,
      p_description:      `${card.name} bill payment`,
      p_amount:           amount,
      p_transaction_type: 'credit_card_payment',
      p_category_id:      null,
      p_from_account_id:  accountId,
      p_to_account_id:    null,
      p_credit_card_id:   card.id,   // stored on tx for audit + used for CC balance update
      p_notes:            '',
      p_borrowing_id:     null,
      p_savings_id:       null,
      p_is_credit:        null,
      p_from_delta:       -amount,   // bank account debited
      p_to_delta:         null,
      p_cc_delta:         -amount,   // CC outstanding reduced
    })
    if (error) throw error

    const newTx: Transaction = { ...(data as Transaction), category: undefined }
    setState(s => ({
      ...s,
      credit_cards: s.credit_cards.map(c => c.id === card.id ? { ...c, current_balance: c.current_balance - amount } : c),
      accounts: s.accounts.map(a => a.id === accountId ? { ...a, current_balance: a.current_balance - amount } : a),
      transactions: [newTx, ...s.transactions],
    }))
  }, [userId])

  /** Every credit-card row since `sinceDate`, read from the DATABASE rather than state.transactions.
   *
   *  Same reasoning as fetchMasterSpend above: state.transactions holds only the most recent
   *  TXN_PAGE_SIZE (200) rows. The Cards tab is fine on that window — it asks about right now. But
   *  "what did each of my statements come to" and "how has card spend moved over six months" are
   *  inherently long-span questions, and summing the in-memory window would report a fraction of the
   *  truth while looking authoritative.
   *
   *  One query covers both tabs: credit_card_payment rows carry credit_card_id too, so spend and the
   *  settlements against it arrive together and the statement engine can allocate in one pass. */
  /** Card transactions since `sinceDate` — every card, or just `cardId`. Paged, because PostgREST caps
   *  a response at 1000 rows and a multi-year single-card archive can pass that; a silently truncated
   *  result would make old statements look empty. `id` breaks date ties so pages never overlap. */
  const fetchCardHistory = useCallback(async (sinceDate: string, cardId?: string): Promise<Transaction[]> => {
    const PAGE = 1000
    const rows: Transaction[] = []
    for (let from = 0; ; from += PAGE) {
      let query = supabase
        .from('transactions')
        .select('*')
        .eq('user_id', userId)
        .gte('transaction_date', sinceDate)
      query = cardId ? query.eq('credit_card_id', cardId) : query.not('credit_card_id', 'is', null)
      const { data, error } = await query
        .order('transaction_date', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (error) throw error
      rows.push(...((data as Transaction[]) ?? []))
      if (!data || data.length < PAGE) return rows
    }
  }, [userId])

  /** Every event-tagged row, plus every reimbursement (they net those rows), read from the
   *  DATABASE rather than state.transactions — same reasoning as fetchMasterSpend. A wedding's
   *  spending scrolls out of the 200-row window within weeks, and the event total then reads as a
   *  fraction of the truth. Merged over the loaded window by `mergeEventLedger`. Paged past
   *  PostgREST's 1000-row cap; `id` ordering keeps pages from overlapping. */
  const fetchEventLedger = useCallback(async (): Promise<Transaction[]> => {
    const PAGE = 1000
    const rows: Transaction[] = []
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('transactions')
        .select('*, category:categories(*)')
        .eq('user_id', userId)
        .or('event_id.not.is.null,reimbursement_for.not.is.null')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (error) throw error
      rows.push(...((data as Transaction[]) ?? []))
      if (!data || data.length < PAGE) return rows
    }
  }, [userId])

  /** Every row that COULD match the Transactions page filters, read from the DATABASE — the page
   *  otherwise searches only the loaded window, so "petrol" found this month's fill-ups and its
   *  "N entries · ₹X" header read as the year's total. Deliberately a superset: the page runs the
   *  same filterAndSortTransactions over the result, so transactionFilters.ts stays the one
   *  definition of a match. `groupCategoryIds` is the group filter resolved to category ids
   *  (null = no group filter). Stops at SEARCH_MAX_ROWS and says so rather than hanging on a
   *  broad date range. */
  const searchTransactions = useCallback(async (
    filters: TransactionFilterState,
    groupCategoryIds: string[] | null,
  ): Promise<{ rows: Transaction[]; truncated: boolean }> => {
    if (groupCategoryIds && groupCategoryIds.length === 0) return { rows: [], truncated: false }
    const PAGE = 1000
    const rows: Transaction[] = []
    for (let from = 0; from < SEARCH_MAX_ROWS; from += PAGE) {
      let q = supabase
        .from('transactions')
        .select('*, category:categories(*)')
        .eq('user_id', userId)
      const term = filters.search.trim()
      if (term) {
        // Description OR a tagged person / merchant OR a category / group whose name matches — the same
        // rule filterAndSortTransactions applies, so the server stays a superset.
        const masterIds = mastersMatchingSearch(stateRef.current.masters, term)
        const categoryIds = categoriesMatchingSearch(stateRef.current.categories, term)
        const pattern = `%${escapeIlike(term)}%`
        const alternatives = [`description.ilike.${quotePostgrest(pattern)}`]
        if (masterIds.length) alternatives.push(`master_id.in.(${masterIds.join(',')})`)
        if (categoryIds.length) alternatives.push(`category_id.in.(${categoryIds.join(',')})`)
        q = alternatives.length > 1 ? q.or(alternatives.join(',')) : q.ilike('description', pattern)
      }
      if (filters.account !== 'all') q = q.or(`from_account_id.eq.${filters.account},credit_card_id.eq.${filters.account}`)
      if (filters.category !== 'all') q = q.eq('category_id', filters.category)
      if (groupCategoryIds) q = q.in('category_id', groupCategoryIds)
      if (filters.event === 'none') q = q.is('event_id', null)
      else if (filters.event !== 'all') q = q.eq('event_id', filters.event)
      if (filters.dateFrom) q = q.gte('transaction_date', filters.dateFrom)
      if (filters.dateTo) q = q.lte('transaction_date', filters.dateTo)
      if (filters.amount != null) {
        const [lo, hi] = amountBounds(filters.amount)
        q = q.gte('amount', lo).lt('amount', hi)
      }
      const { data, error } = await q
        .order('transaction_date', { ascending: false })
        .order('id', { ascending: true })   // ties never straddle pages
        .range(from, from + PAGE - 1)
      if (error) throw error
      rows.push(...((data as Transaction[]) ?? []))
      if (!data || data.length < PAGE) return { rows, truncated: false }
    }
    return { rows, truncated: true }
  }, [userId])

  // Smart Quick Add history (docs/claude/quick-add-suggestions.md): one fetch per
  // user per session, beyond the 200-row window. Opening Quick Add again reads the
  // cache; a failed fetch just leaves Quick Add on state.transactions.
  const historyLoaderRef = useRef<{ uid: string; loader: HistoryLoader } | null>(null)
  const historyLoader = useCallback((): HistoryLoader => {
    if (historyLoaderRef.current?.uid !== userId) {
      historyLoaderRef.current = {
        uid: userId,
        loader: createHistoryLoader(async () => {
          const since = localIso(new Date(Date.now() - HISTORY_DAYS * 86_400_000))
          const { data, error } = await supabase
            .from('transactions')
            .select(SUGGESTION_COLUMNS)
            .eq('user_id', userId)
            .in('transaction_type', ['expense', 'income'])
            .gte('transaction_date', since)
            .order('transaction_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(HISTORY_MAX_ROWS)
          if (error) throw error
          return (data as unknown as SuggestionRow[]) ?? []
        }),
      }
    }
    return historyLoaderRef.current.loader
  }, [userId])

  const loadSuggestionHistory = useCallback(async () => {
    const rows = await historyLoader().load()
    if (rows) reconcileHistory(rows, stateRef.current.transactions)
    return rows
  }, [historyLoader])

  // Every write path updates state.transactions for the rows it touches, so this
  // one effect keeps the cache current without hooking into any of them.
  useEffect(() => {
    const cur = historyLoaderRef.current
    if (cur?.uid === userId && cur.loader.rows) reconcileHistory(cur.loader.rows, state.transactions)
  }, [state.transactions, userId])

  const adjustCreditCardBalance = useCallback(async (cardId: string, actualBalance: number, newBilled?: number) => {
    const card = stateRef.current.credit_cards.find(c => c.id === cardId)
    if (!card) return

    const today = localIso(new Date())
    const totalDiff = actualBalance - card.current_balance
    const newTxns: Transaction[] = []

    // Billed adjustment — dated on the last statement's cutoff so it falls in the billed period. Not
    // lastBillDate: on a card that bills only through the day before, that date is already unbilled.
    let billedDiff = 0
    if (newBilled !== undefined) {
      const billing = getCreditCardBilling(card, stateRef.current.transactions)
      billedDiff = newBilled - billing.billedAmount
      if (Math.abs(billedDiff) > 0.01) {
        const { data, error } = await supabase.rpc('mp_execute_transaction', {
          p_user_id: userId, p_transaction_date: billing.lastCutoffDate,
          p_description: `${card.name} Billed Adjustment`,
          p_amount: Math.abs(billedDiff),
          p_transaction_type: 'cc_balance_adjustment',
          p_credit_card_id: cardId, p_cc_delta: billedDiff,
          p_from_account_id: null, p_to_account_id: null, p_from_delta: null, p_to_delta: null,
          p_notes: `Billed adjusted: ₹${(newBilled - billedDiff).toLocaleString('en-IN')} → ₹${newBilled.toLocaleString('en-IN')}`,
          p_category_id: null, p_borrowing_id: null, p_savings_id: null, p_is_credit: billedDiff > 0,
        })
        if (error) throw error
        newTxns.push({ ...(data as Transaction), category: undefined })
      }
    }

    // Unbilled adjustment — remaining total difference after billed portion, dated today
    const unbilledDiff = totalDiff - billedDiff
    if (Math.abs(unbilledDiff) > 0.01) {
      const { data, error } = await supabase.rpc('mp_execute_transaction', {
        p_user_id: userId, p_transaction_date: today,
        p_description: `${card.name} Balance Adjustment`,
        p_amount: Math.abs(unbilledDiff),
        p_transaction_type: 'cc_balance_adjustment',
        p_credit_card_id: cardId, p_cc_delta: unbilledDiff,
        p_from_account_id: null, p_to_account_id: null, p_from_delta: null, p_to_delta: null,
        p_notes: `Adjusted: ₹${card.current_balance.toLocaleString('en-IN')} → ₹${actualBalance.toLocaleString('en-IN')}`,
        p_category_id: null, p_borrowing_id: null, p_savings_id: null, p_is_credit: unbilledDiff > 0,
      })
      if (error) throw error
      newTxns.push({ ...(data as Transaction), category: undefined })
    }

    if (newTxns.length === 0) return

    setState(s => ({
      ...s,
      credit_cards: s.credit_cards.map(c => c.id === cardId ? { ...c, current_balance: actualBalance } : c),
      transactions: [...newTxns, ...s.transactions],
    }))
  }, [userId])

  const updateChallengeResult = useCallback(async (
    result: 'success' | 'miss',
    savedAmount: number,
    target: number,
    todayStr: string
  ) => {
    const s = stateRef.current.settings
    // Comeback is unlocked inline through the same evaluateEvent/unlockAchievement path
    // any event-triggered achievement uses, rather than a settings flag for something
    // else to poll later — its underlying fact is transient, only knowable right here.
    const upd = computeChallengeResultUpdate(
      {
        streak: s.challenge_streak ?? 0,
        total: s.challenge_total_days ?? 0,
        success: s.challenge_success_days ?? 0,
        cleanStreak: s.challenge_clean_streak ?? 0,
        monthLeaves: s.challenge_month_leaves ?? 0,
        lastDate: s.challenge_last_date ?? null,
      },
      result, savedAmount, target, todayStr,
    )

    await updateSettings({
      challenge_streak:       upd.newStreak,
      challenge_clean_streak: upd.newCleanStreak,
      challenge_pot:          (s.challenge_pot ?? 0) + upd.potDelta,
      challenge_leaves:       (s.challenge_leaves ?? 0) + upd.leafDelta,
      challenge_month_leaves: upd.monthLeaves,
      challenge_last_date:    todayStr,
      challenge_total_days:   upd.newTotalDays,
      challenge_success_days: upd.newSuccessDays,
    })

    if (upd.isComeback) {
      const alreadyUnlockedIds = new Set(stateRef.current.user_achievements.map(a => a.achievement_id))
      const newlyUnlocked = evaluateEvent({ type: 'challenge_comeback' }, alreadyUnlockedIds)
      for (const def of newlyUnlocked) {
        await unlockAchievement(def.id)
      }
    }
  }, [updateSettings, unlockAchievement])

  // Single wrapper for stamping reflection activity — owns the reflection_days_count
  // bookkeeping so it isn't duplicated at each of the ~3 call sites that used to set
  // last_reflection_date directly. Only increments on a genuinely new date, never on a
  // same-day re-open.
  const recordReflection = useCallback(async (todayStr: string) => {
    const s = stateRef.current.settings
    const alreadyToday = s.last_reflection_date === todayStr
    await updateSettings({
      last_reflection_date: todayStr,
      reflection_days_count: alreadyToday ? (s.reflection_days_count ?? 0) : (s.reflection_days_count ?? 0) + 1,
    })
  }, [updateSettings])

  const excludeChallengeTransaction = useCallback(async (txnId: string) => {
    const existing = stateRef.current.settings.challenge_excluded_txn_ids ?? []
    if (!existing.includes(txnId)) {
      await updateSettings({ challenge_excluded_txn_ids: [...existing, txnId] })
    }
  }, [updateSettings])

  const toggleChallengeExclusion = useCallback(async (txnId: string) => {
    const existing = stateRef.current.settings.challenge_excluded_txn_ids ?? []
    const isExcluded = existing.includes(txnId)
    await updateSettings({
      challenge_excluded_txn_ids: isExcluded
        ? existing.filter(id => id !== txnId)
        : [...existing, txnId],
    })
  }, [updateSettings])

  const loadMoreTransactions = useCallback(async () => {
    if (allTransactionsLoaded || loadingMore) return
    setLoadingMore(true)
    try {
      const current = stateRef.current.transactions
      const offset = current.length
      const { data } = await supabase
        .from('transactions')
        .select('*, category:categories(*)')
        .eq('user_id', userId)
        .order('transaction_date', { ascending: false })
        .order('created_at', { ascending: false })
        .range(offset, offset + TXN_PAGE_SIZE - 1)
      const newTxns = (data as Transaction[]) || []
      if (newTxns.length < TXN_PAGE_SIZE) setAllTransactionsLoaded(true)
      if (newTxns.length > 0) {
        const existingIds = new Set(current.map(t => t.id))
        const unique = newTxns.filter(t => !existingIds.has(t.id))
        if (unique.length > 0) setState(s => ({ ...s, transactions: [...s.transactions, ...unique] }))
      }
    } catch (err) {
      console.error('Failed to load more transactions:', err)
    } finally {
      setLoadingMore(false)
    }
  }, [userId, allTransactionsLoaded, loadingMore])

  // The AA sync promotion loop writes accounts/transactions via RPC, not
  // through addTransaction/addAccount, so those rows never reach AppState
  // through the normal optimistic-setState path (useSupabaseData has no
  // realtime subscription — see the Phase 1b plan). Re-fetches just the
  // account balances and the most recent page of transactions and merges
  // them in, keeping this hook the sole owner of AppState's shape.
  const refetchAccountsAndRecentTransactions = useCallback(async () => {
    const [{ data: accounts }, { data: transactions }] = await Promise.all([
      supabase.from('accounts').select('*').eq('is_active', true).eq('user_id', userId).order('name'),
      supabase.from('transactions')
        .select('*, category:categories(*)')
        .eq('user_id', userId)
        .order('transaction_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(TXN_PAGE_SIZE),
    ])

    const freshTxns = (transactions as Transaction[]) || []
    const freshIds = new Set(freshTxns.map(t => t.id))
    // Pending rows are re-derived from the queue below, never carried over.
    const olderTxns = stateRef.current.transactions.filter(t => !freshIds.has(t.id) && !t.pending_sync)

    const { remaining } = await reconcileStoredQueue(userId)
    setState(s => overlaySnapshot(s, {
      accounts: accounts as Account[] | null,
      transactions: [...freshTxns, ...olderTxns],
    }, remaining))
    setOfflineQueue(remaining)
  }, [userId, setOfflineQueue])

  // ── Offline queue: review & Save all ───────────────────────────────────────

  /** Replays the queue, in order, through the same executeTransaction path as a
   *  live save, with each item's ORIGINAL id — the idempotent RPC turns any
   *  repeat into a no-op. Never runs on its own: the user taps Save all. */
  const saveOfflineTransactions = useCallback(async (
    onProgress?: (done: number, total: number) => void,
  ): Promise<SaveOfflineResult> => {
    if (savingOfflineRef.current) return { saved: 0, failed: 0, networkStopped: false, skipped: true }
    savingOfflineRef.current = true
    try {
      await supabase.auth.getSession()   // refreshes an expired token before the first write
      // Anything the server already has (a save whose response was lost, or one
      // another tab finished) is simply done — reconcile before replaying.
      const { remaining: queue, alreadySaved } = await reconcileStoredQueue(userId)
      if (alreadySaved.length > 0) {
        // Their delta is already shown once and the server has them: just unflag.
        const done = new Set(alreadySaved)
        setState(s => ({ ...s, transactions: s.transactions.map(t => done.has(t.id) ? { ...t, pending_sync: false } : t) }))
      }
      let saved = alreadySaved.length
      let failed = 0
      let networkStopped = false
      onProgress?.(0, queue.length)

      for (const [i, q] of queue.entries()) {
        const res = await executeTransaction(supabase, userId, q.form, q.id, q.deltas)
        if (res.kind === 'saved' || (res.kind === 'failed' && res.saved)) {
          // Saved (inserted now, or found already there). Out of the queue at once.
          // Its delta is already in the displayed balance exactly once and the
          // server now holds it once — only the row loses its pending flag.
          updateQueue(userId, qs => qs.filter(x => x.id !== q.id))
          if (res.kind === 'saved') {
            const row: Transaction = { ...res.row, category: stateRef.current.categories.find(c => c.id === res.row.category_id) }
            setState(s => ({ ...s, transactions: s.transactions.map(t => t.id === q.id ? row : t) }))
          }
          saved++
        } else if (res.kind === 'network') {
          // No answer: it may have committed. Mark it and stop; the rest stay queued.
          updateQueue(userId, qs => qs.map(x => x.id === q.id ? { ...x, syncState: 'uncertain', error: undefined } : x))
          networkStopped = true
          break
        } else {
          // A real rejection (23503, 42501, PT409 …): keep it, explain it, move on.
          updateQueue(userId, qs => qs.map(x => x.id === q.id ? { ...x, error: toQueueError(res.error) } : x))
          failed++
        }
        onProgress?.(i + 1, queue.length)
        setOfflineQueue(readQueue(userId))
      }

      // Server is authoritative now; overlaySnapshot re-applies only what is still queued.
      if (!networkStopped && isOnline()) await refetchAccountsAndRecentTransactions()
      setOfflineQueue(readQueue(userId))
      return { saved, failed, networkStopped, skipped: false }
    } finally {
      savingOfflineRef.current = false
    }
  }, [userId, refetchAccountsAndRecentTransactions, setOfflineQueue])

  /** Removes one entry from the queue before it is saved. An 'uncertain' entry
   *  may already be on the server, so it is checked first — reversing a delta
   *  the server owns would make the balance wrong. */
  const discardOfflineTransaction = useCallback(async (
    id: string,
  ): Promise<{ ok: boolean; message?: string }> => {
    const q = readQueue(userId).find(x => x.id === id)
    if (!q) { setOfflineQueue(readQueue(userId)); return { ok: true } }

    if (q.syncState === 'uncertain') {
      const onServer = await lookupServerIds([id])
      if (onServer === null) {
        return { ok: false, message: "Can't remove this yet: it may already have been saved. Try again when you're online." }
      }
      if (onServer.has(id)) {
        updateQueue(userId, qs => qs.filter(x => x.id !== id))
        await refetchAccountsAndRecentTransactions()
        return { ok: true, message: "This transaction was already saved. Delete it from Transactions if you don't want it." }
      }
    }

    const { ok, queue } = updateQueue(userId, qs => qs.filter(x => x.id !== id))
    if (!ok) return { ok: false, message: "Couldn't update this device's storage. Try again." }
    // Local-only: reverse its overlay once.
    setState(s => s.transactions.some(t => t.id === id && t.pending_sync)
      ? { ...s, ...removeQueuedFromState({ accounts: s.accounts, credit_cards: s.credit_cards, transactions: s.transactions }, q) }
      : s)
    setOfflineQueue(queue)
    return { ok: true }
  }, [userId, refetchAccountsAndRecentTransactions, setOfflineQueue])

  return {
    state, setState, loading, usingSupabase, allTransactionsLoaded, loadingMore, loadMoreTransactions,
    refetchAccountsAndRecentTransactions,
    offlineQueue, saveOfflineTransactions, discardOfflineTransaction,
    addTransaction, deleteTransaction, updateTransaction, updateSettings, updateForecastSettings, updateBudgetStrategySettings,
    addSplitTransaction, updateSplitGroup, deleteSplitGroup, deleteSplitLeg,
    uploadReceipt, removeReceipt, getReceiptUrl,
    addAccount, deleteAccount, updateAccount, adjustBalance,
    addGroup, updateGroup, deleteGroup, toggleGroupVisibility,
    addCategory, updateCategory, deleteCategory, toggleCategoryVisibility, updateCategoryBucket,
    addCreditCard, updateCreditCard, deleteCreditCard, payCreditCardBill, transferCardToBank, adjustCreditCardBalance, fetchCardHistory, fetchEventLedger, searchTransactions, loadSuggestionHistory,
    addBorrowing, updateBorrowing, deleteBorrowing, recordBorrowingPayment, reversePayment,
    addCommitment, updateCommitment, deleteCommitment, markCommitmentPaid,
    addPlannedExpense, updatePlannedExpense, deletePlannedExpense,
    addEvent, updateEvent, deleteEvent, linkTransactionsToEvent,
    addMaster, updateMaster, deleteMaster, fetchMasterSpend,
    addGoal, updateGoal, deleteGoal, addGoalSavings,
    createChallenge, completeChallengeCells, undoChallengeCell, updateChallenge, fetchChallengeCells,
    addSavings, updateSavings, deleteSavings, recordContribution, updateSavingsValue, recordSavingsPayout, revertSavingsPayout,
    changeEmergencyFund, setEmergencyUse, fetchEmergencyLedger, fetchEmergencyUse, refreshEmergencyFund, fetchEssentialSpend, fetchRecentEmergencyUse,
    updateChallengeResult, excludeChallengeTransaction, toggleChallengeExclusion,
    unlockAchievement, recordReflection,
    addHabit, setHabitStatus, recordHabitCompletion, applyHabitCatchUp, fetchHabitCompletions, fetchHabitConsistency,
  }
}