export type AccountType = 'bank' | 'cash' | 'credit_card' | 'wallet'
export type BudgetBucket = 'needs' | 'wants' | 'savings'
export type BudgetStrategyType = 'none' | 'balanced' | 'stable' | 'growth' | 'custom'
export type IncomePattern = 'monthly' | 'weekly' | 'variable' | 'business'
export type EstimateConfidence = 'high' | 'medium' | 'low' | 'none'
export type TransactionType = 'expense' | 'income' | 'transfer' | 'commitment' | 'borrowing' | 'borrowing_repayment' | 'savings_contribution' | 'savings_withdrawal' | 'opening_balance' | 'balance_adjustment' | 'credit_card_payment' | 'cc_opening_balance' | 'cc_balance_adjustment'

export const SYSTEM_TX_TYPES = new Set<TransactionType>(['opening_balance', 'balance_adjustment', 'credit_card_payment', 'cc_opening_balance', 'cc_balance_adjustment'])

export type GroupType =
  | 'income'
  | 'transfer'
  | 'savings'
  | 'borrowing'
  | 'adjustment'
  | 'discretionary'
  | 'essential'
  | 'commitment'

export interface Group {
  id: string
  name: string
  user_id?: string
  is_visible?: boolean
  is_system?: boolean
  is_editable?: boolean
  is_deletable?: boolean
  type?: GroupType
}

export interface Category {
  id: string
  name: string
  group_name: string
  user_id?: string
  is_visible?: boolean
  is_system?: boolean
  budget_bucket?: BudgetBucket | null
}

export interface Account {
  id: string
  name: string
  type: AccountType
  current_balance: number
  is_active: boolean
  created_at?: string
}

export interface Transaction {
  id: string
  transaction_date: string
  description: string
  amount: number
  transaction_type: TransactionType
  category_id: string | null
  from_account_id: string | null
  to_account_id: string | null
  notes: string | null
  created_at: string
  // Local clock time the user chose ('HH:MM' or 'HH:MM:SS'). null = when it was
  // recorded — read through txTime(), which falls back to created_at.
  transaction_time?: string | null
  borrowing_id?: string | null
  credit_card_id?: string | null
  // Direction for borrowing/borrowing_repayment: true = account credited, false = debited
  is_credit?: boolean | null
  // FK to savings record for savings_contribution/savings_withdrawal
  savings_id?: string | null
  // Receipt photo (expenses only) — storage path is `${userId}/receipts/${id}`, no extension
  receipt_path?: string | null
  receipt_uploaded_at?: string | null
  // Split payment: siblings funding one expense share a group id. Each leg is still an
  // ordinary single-account expense, so the group total is always derived (sum of legs),
  // never stored. null = an ordinary transaction.
  split_group_id?: string | null
  // Life event this expense belongs to (wedding, trip, house build). Orthogonal to
  // category — a wedding expense is still Food or Clothing. The event total is always
  // derived by summing tagged rows, never stored. null = not part of any event.
  event_id?: string | null
  // When the tag was applied — not created_at, because events are usually created
  // after the spending and the rows are linked retroactively. Stamped by trigger.
  event_linked_at?: string | null
  // The expense this incoming money repays. A reimbursement is an ordinary income
  // row — it still credits the account, so balances, cash flow and net worth are
  // untouched — but it never counts as income, and it subtracts from the linked
  // expense in analytics. The recovered total is always derived by summing linked
  // rows, never stored. null = ordinary income.
  //
  // There is deliberately no `reimbursed_at` sibling to event_linked_at: this row's
  // own transaction_date already IS the day the money came back.
  reimbursement_for?: string | null
  /** How much of this expense the emergency fund covers — a database-maintained
   *  mirror of its net use in the ledger (20261201000002). Read-only for the
   *  client: the server ignores writes. Kept out of the Spending Budget and
   *  Daily Challenge via budgetSpend(); everything else reads the full amount. */
  emergency_use?: number
  // On a processing-fee expense: the credit-card-to-bank transfer it was charged
  // with (src/lib/card-transfer.ts). Written only by mp_execute_card_to_bank; both
  // legs are locked and deleted together by mp_delete_card_to_bank. null = not a fee.
  fee_for?: string | null
  // Person or merchant this transaction involved (Rahul, Zomato). Orthogonal to
  // category — a Zomato expense is still Food. Unlike event_id this NEVER affects
  // budget analytics: spending at a merchant is ordinary spending, so there is no
  // ring-fencing predicate for it anywhere. It is a label plus a grouping key for
  // per-master totals. null = untagged, the overwhelmingly common case.
  //
  // May point at a SOFT-DELETED master (masters.deleted_at), which the app does not
  // load — every reader must tolerate the id resolving to nothing.
  master_id?: string | null
  // joined
  category?: Category
  from_account?: Account
  // Client-only display flag: true while this row is in the offline queue and not
  // yet saved to the server. DERIVED from the queue (src/lib/offline-queue.ts),
  // which is the only source of truth for sync state — never stored, never sent
  // to Supabase, never read to make a sync decision.
  pending_sync?: boolean
}

/** What a caller hands addTransaction — also what the offline queue stores. */
export type NewTransactionInput =
  Omit<Transaction, 'id' | 'created_at' | 'to_account_id' | 'notes'> & { to_account_id?: string | null }

/** One funding source in a split payment, as the UI holds it. `accountId` may be an
 *  account id or a credit card id — the same mixed dropdown the single-account field
 *  uses — and is resolved into the right column when the leg is saved. */
export interface SplitLegInput {
  id?: string | null   // the existing row this leg edits; null/absent = a new leg
  accountId: string
  amount: number
}

export interface CreditCard {
  id: string
  user_id?: string
  name: string
  last_four: string | null
  credit_limit: number
  /** Display mirror of the derived cycle start (`cycleStartDayFor`); never read by billing maths. */
  cycle_start_day: number
  bill_day: number
  /** false = the statement dated bill_day bills only through the day before (Axis). See
   *  docs/claude/credit-card-statements.md. Absent on a stale row → treated as true. */
  statement_includes_bill_day: boolean
  due_day: number
  current_balance: number
  is_active: boolean
}

export interface Borrowing {
  id: string
  person_name: string
  total_amount: number
  paid_amount: number
  remaining_amount: number
  notes: string | null
  direction: 'lent' | 'borrowed'
  repayment_date: string | null
}

export interface WeeklyBudgetScope {
  groups: string[]
  categoryIds: string[]
  transactionIds: string[]
}

// Emergency fund ledger (supabase/migrations/20261130000001_emergency_fund_ledger.sql).
// A 'use' with a negative delta takes reserve for an expense; a positive one gives it back.
export type EmergencyFundEntryKind = 'opening' | 'set_aside' | 'take_out' | 'use' | 'adjust'

export interface EmergencyFundEntry {
  id: string
  seq: number
  user_id?: string
  entry_date: string
  kind: EmergencyFundEntryKind
  delta: number
  balance_after: number
  /** The expense a 'use' belongs to; null once that expense is deleted (SET NULL). */
  transaction_id: string | null
  note: string | null
  created_at: string
}

export interface Settings {
  id: string
  weekly_budget: number
  /** The reserve. Read-only from the client: it changes only through the
   *  emergency-fund RPCs (useSupabaseData) — a direct write is refused by a trigger. */
  emergency_fund: number
  /** Months of essential spending the fund should cover: 3 | 6 | 12 (default 3).
   *  The rupee target is derived (src/lib/emergency-fund.ts), never stored. */
  emergency_target_months?: number
  salary_date: number | null
  track_credit_cards: boolean
  track_borrowings: boolean
  autopilot_enabled: boolean
  dashboard_sections?: DashboardSection[] | null
  weekly_budget_scope?: WeeklyBudgetScope | null
  ai_requests_used?: number
  ai_requests_reset_at?: string | null
  ai_tokens_used?: number
  // Display cache only — mp_ai_usage_today() is authoritative. Goes stale
  // across midnight by design; readers must apply the same isToday guard as
  // ai_requests_used.
  ai_usage_pct?: number
  ai_usage_enforcing?: boolean
  budget_period?: 'daily' | 'weekly' | 'monthly'
  weekly_start_day?: number     // 0=Sun 1=Mon … 6=Sat, default 1
  monthly_start_date?: number   // 1–31, default 1
  notifications_enabled?: boolean
  notify_daily_reminder?: boolean
  notify_budget_alert?: boolean
  notify_commitments?: boolean
  notify_weekly_summary?: boolean
  notify_evening_recap?: boolean
  // Savings Challenge reminders (global switch; per-challenge settings live on the goal).
  // Deliberately NOT in DEFAULT_SETTINGS: the column comes with
  // 20261223000001_savings_challenge.sql (DB default true), and the first-login insert
  // must not name a column that may not exist yet.
  notify_savings_challenge?: boolean
  track_savings?: boolean
  track_projects?: boolean
  track_aa_sync?: boolean
  budget_mode?: 'auto' | 'manual'
  hero_mode?: 'remaining' | 'budget'
  challenge_enabled?:           boolean
  challenge_difficulty?:        'easy' | 'medium' | 'hard'
  challenge_streak?:            number
  challenge_pot?:               number
  challenge_leaves?:            number
  challenge_month_leaves?:      number
  challenge_last_date?:         string | null
  challenge_excluded_txn_ids?:  string[] | null
  challenge_total_days?:        number
  challenge_success_days?:      number
  challenge_clean_streak?:      number
  reflection_days_count?:       number
  last_reflection_date?:        string | null
  monthly_salary?:              number | null
  income_pattern?:              IncomePattern
  weekly_income?:               number | null
  income_day?:                  number | null
  average_daily_income?:        number | null
  working_days_per_week?:       number | null
  business_monthly_drawings?:   number | null
  primary_income_category_id?:  string | null
  // Auto-mode "envelope" snapshot — frozen once per income cycle so the Auto
  // Budget ring/remaining figures don't recompute against a shrinking live
  // denominator. See src/lib/data.ts `derive()` and the snapshot-detect effect
  // in src/App.tsx.
  cycle_start_free_money?:      number | null
  cycle_snapshot_key?:          string | null
  // Affordability Checker "changed since yesterday" snapshot — frozen once
  // per day so the checker can explain what moved. See AffordabilityChecker.tsx.
  affordability_snapshot_date?:            string | null
  affordability_snapshot_daily_lifestyle?: number | null
  affordability_snapshot_bills_total?:     number | null
}

export type ForecastMode = 'planned' | 'lifestyle'

export interface ForecastSettings {
  id: string
  user_id?: string
  enabled: boolean
  days: number
  commitment_ids: string[] | null
  savings_ids: string[] | null
  salary_override: number | null
  forecast_mode: ForecastMode
}

export interface BudgetStrategySettings {
  id: string
  user_id?: string
  budget_strategy: BudgetStrategyType
  custom_needs_pct: number
  custom_wants_pct: number
  custom_savings_pct: number
  budget_strategy_base: 'income' | 'available_funds'
}

// Commitments are rows in a separate local table (or commitments are derived from transactions)
// The prototype uses a separate in-memory list; we model it the same way
export interface Commitment {
  id: string
  name: string
  amount: number
  remaining: number
  category_id: string | null
  is_recurring: boolean
  frequency: 'monthly' | 'weekly' | 'yearly' | null
  due_day: number | null
  from_account_id: string | null
  is_active: boolean
  last_paid_date: string | null
  paid_through: string | null         // latest due date paid (see recurring.ts); null = legacy calendar rule
  total_installments: number | null
  current_installment: number | null
  due_date: string | null
}

export type SavingsType = 'sip' | 'gold' | 'rd' | 'fd' | 'ppf_nps' | 'chit' | 'custom'
export type SavingsFrequency = 'monthly' | 'weekly' | 'yearly'

export interface Savings {
  id: string
  user_id?: string
  name: string
  type: SavingsType
  amount: number                      // contribution per period (or FD principal)
  is_recurring: boolean
  frequency: SavingsFrequency | null
  due_day: number | null              // day of month the scheme expects payment (deadline)
  total_installments: number | null   // total months / tenure (= member count for chits)
  current_installment: number         // contributions made so far
  total_target: number | null         // target corpus amount
  current_value: number               // market value / maturity value / chit prize amount
  maturity_date: string | null        // ISO date — for FD / RD
  interest_rate: number | null        // % p.a. — for FD / RD
  from_account_id: string | null
  category_id: string | null
  last_contribution_date: string | null
  paid_date: string | null              // actual date payment was made (set by recordContribution)
  paid_through: string | null           // latest due date paid (see recurring.ts); null = legacy calendar rule
  notes: string | null
  is_active: boolean
  is_prized: boolean                  // chit: have you received the prize pot yet?
  prize_month: number | null          // chit: which installment number the prize was received at
  investment_source?: 'existing' | 'new'
  created_at?: string
}

export type GoalType = 'purchase' | 'savings' | 'event' | 'savings_challenge'

export interface Goal {
  id: string
  user_id?: string
  name: string
  goal_type: GoalType
  goal_amount: number
  current_saved: number
  monthly_target: number
  /** The user's deadline. Always set for purchase / savings / event goals; null for a
   *  savings challenge without one (its projected date is computed, never stored). */
  target_date: string | null
  created_at: string
  is_active: boolean
  // ── Savings challenge only (null / defaults on every other goal) ──────────
  // Written only by the mp_challenge_* RPCs (docs/claude/savings-challenge.md).
  challenge_start_paise?: number | null
  challenge_increment_paise?: number | null
  challenge_cell_count?: number | null
  cells_per_week?: number | null
  challenge_start_date?: string | null
  reminder_enabled?: boolean
  reminder_time?: string
  reminder_days?: number[]
  reminder_tz?: string
  weekly_summary_enabled?: boolean
  archived_at?: string | null
}

/** One cell of a savings challenge. Money in integer paise. */
export interface SavingsChallengeCell {
  id: string
  goal_id: string
  cell_index: number
  amount_paise: number
  saved_on: string | null
  completed_at: string | null
  contribution_id: string | null
  note: string | null
}

export interface GoalContribution {
  id: string
  user_id?: string
  goal_id: string
  amount: number
  source: 'manual' | 'daily_challenge' | 'savings_challenge'
  note?: string | null
  created_at: string
}

// Untyped jsonb in the DB — only the TS side is checked, so `achievement.metadata.streak`
// is a caught typo instead of a silently-undefined read.
export interface AchievementMetadata {
  streak?: number
  leaves?: number
  amount?: number
  goalId?: string
}

export interface UserAchievement {
  id: string
  user_id?: string
  achievement_id: string
  unlocked_at: string
  metadata: AchievementMetadata
}

export type HabitFrequency = 'daily' | 'weekdays' | 'weekends' | 'specific_days' | 'weekly' | 'monthly'
export type HabitStatus = 'active' | 'on_hold' | 'archived'
export type HabitCompletionStatus = 'completed' | 'paused' | 'missed'

// Untyped jsonb in the DB, same reasoning as AchievementMetadata — only the TS side is
// checked. Nothing writes anything but {} in Phase 4; reserved for later sources.
export interface HabitCompletionMetadata {
  source?: 'manual' | 'notification' | 'mint' | 'automation'
  savedAmount?: number
  note?: string
}

export interface Habit {
  id: string
  user_id?: string
  title: string
  description: string | null
  category: string
  preset_key: string | null
  frequency: HabitFrequency
  days_of_week: number[]
  weekly_day: number | null
  monthly_day: number | null
  target_amount: number | null
  status: HabitStatus
  snoozed_until: string | null
  current_streak: number
  best_streak: number
  total_completions: number
  total_paused: number
  total_missed: number
  last_completed_date: string | null
  last_evaluated_date: string | null
  created_date: string
  created_at: string
}

// Not part of AppState — fetched on-demand, date-bounded, only when a habit's recent
// history is actually needed (see Grow Phase 4 plan: avoids the goal_contributions-style
// capped-array scale problem).
export interface HabitCompletion {
  id: string
  habit_id: string
  user_id?: string
  date: string
  status: HabitCompletionStatus
  metadata: HabitCompletionMetadata
  created_at: string
}

export type EventStatus = 'active' | 'completed' | 'archived'

/** Named `LifeEvent` rather than `Event` because the DOM `Event` global is already in
 *  scope across every component this feature touches. */
export interface LifeEvent {
  id: string
  user_id?: string
  name: string
  // Key into EVENT_ICONS (src/features/events/lib/eventIcons.tsx), not an emoji glyph.
  // Never null — the DB defaults it to 'ring'.
  icon: string
  target_amount: number | null
  start_date: string | null
  end_date: string | null
  // true = tagged spend is kept out of weekly pacing, the lifestyle forecast, streaks
  // and budget-strategy adherence. Never affects balances, cash flow or net worth.
  excluded_from_budget: boolean
  // Prefills for one-tap capture from the dashboard card.
  default_category_id: string | null
  default_account_id: string | null
  status: EventStatus
  created_at?: string
  updated_at?: string
}

/** Derive the union from the constant, never the other way round — every call site
 *  spells the value as MASTER_TYPES.PERSON, so a typo is a compile error rather
 *  than a filter that silently matches nothing. */
export const MASTER_TYPES = {
  PERSON: 'person',
  MERCHANT: 'merchant',
} as const

export type MasterType = typeof MASTER_TYPES[keyof typeof MASTER_TYPES]

/** A person or merchant in the Master Directory. In v1.60 this is a standalone
 *  directory — nothing references it. `transactions.master_id` lands next release. */
export interface Master {
  id: string
  user_id?: string
  name: string
  /** Generated by PostgreSQL (`trim(name)`). Never write this field — an insert or
   *  patch containing it errors. Required, not optional: `select('*')` always
   *  returns it, and `MasterForm` in useSupabaseData removes it from the write path. */
  display_name: string
  type: MasterType
  /** Reserved for a future release — no UI writes this in v1.60. */
  category_id: string | null
  /** People only; merchants leave this null. Stored exactly as typed. */
  phone: string | null
  /** Reserved — avatars render initials in v1.60. */
  photo_url: string | null
  notes: string | null
  created_at?: string
  updated_at?: string
  /** Soft delete. Rows held in AppState are always live, so this is never
   *  populated in memory — the load query filters on it. */
  deleted_at?: string | null
}

export interface PlannedExpense {
  id: string
  user_id?: string
  title: string
  amount: number
  planned_date: string
  category_id: string | null
  notes: string | null
  is_completed: boolean
  created_at?: string
}

export interface AppState {
  accounts: Account[]
  categories: Category[]
  groups: Group[]
  credit_cards: CreditCard[]
  settings: Settings
  forecast_settings: ForecastSettings
  budget_strategy_settings: BudgetStrategySettings
  commitments: Commitment[]
  borrowings: Borrowing[]
  transactions: Transaction[]
  goals: Goal[]
  goal_contributions: GoalContribution[]
  user_achievements: UserAchievement[]
  habits: Habit[]
  savings: Savings[]
  planned_expenses: PlannedExpense[]
  events: LifeEvent[]
  masters: Master[]
}

export type NotificationPriority = 'critical' | 'high' | 'medium' | 'info' | 'positive'
export type NotificationDomain = 'budget' | 'cash_health' | 'bills' | 'income' | 'goals' | 'savings' | 'challenge'
export type NotificationTone = 'critical' | 'warning' | 'info' | 'positive'   // semantic, not a color

// Structured navigation payload — the app has no URL router (App.tsx uses state-driven
// panel toggles), so this is "which screen to open, with which params," not a route string.
export interface NotificationTarget {
  screen: 'spending' | 'budget' | 'forecast' | 'bills' | 'goal' | 'savings' | 'challenge'
  params?: Record<string, string>
}

export interface NotificationAction {
  label: string
  target: NotificationTarget
}

// Notifications are derived state, not persisted application data — every one is
// recomputed from the current AppState/DerivedMetrics each call. See src/lib/notification-engine.ts.
export interface AppNotification {
  id: string
  domain: NotificationDomain
  priority: NotificationPriority
  tone: NotificationTone
  // Static slug identifying which generator/rule produced this notification — e.g.
  // 'budget_pace', 'cash_shortfall'. Mirrors MintSuggestion.detector so both sources
  // can be explained through the same UI (see src/lib/briefing.ts, detector-labels.ts).
  detector: string
  title: string
  message: string
  recommendation?: string
  reasons?: { label: string; amount: number }[]
  projectedAmount?: number
  remainingBudget?: number
  safeDailySpend?: number
  confidence?: EstimateConfidence
  progress?: { label: string; pct: number }[]
  actions?: NotificationAction[]
  createdAt: string
  dismissible: boolean
  meta?: {
    entityId?: string
    entityType?: 'goal' | 'bill' | 'savings' | 'account' | 'commitment' | 'credit_card'
    cycleKey?: string
  }
}

export interface CashHealthStatus {
  status: 'healthy' | 'shortfall'
  tone: 'positive' | 'critical'
  message: string
  description: string
}

export interface DerivedMetrics {
  actualBalance: number
  emergencyFund: number
  availableBalance: number
  remainingCommitments: number
  realFreeMoney: number
  obligationBreakdown?: import('@/lib/obligations').RemainingObligations
  cashFlowSummary?: import('@/lib/cashflow').CashFlowSummary
  // Period-based (manual mode + analytics)
  weeklyBudget: number
  weeklySpent: number
  weeklyRemaining: number
  weeklyPct: number
  // Financial-cycle-based (auto mode — income-driven)
  cycleStartFreeMoney: number   // frozen "envelope" for this cycle — stable all cycle long
  cycleTrackingReady: boolean   // false until a real snapshot exists for the current cycle
  cashHealth?: CashHealthStatus   // live realFreeMoney check, independent of Budget Progress
  cycleSpent: number
  cycleRemaining: number        // cycleStartFreeMoney - cycleSpent (stable, can go negative)
  safeDailySpend: number
  safeWeeklySpend: number
  cycleDaysLeft: number
  cycleWeeksLeft: number
  // Financial Cycle (computed once, shared across all consumers)
  financialCycle?: import('@/lib/financial-cycle').FinancialCycle
  isWaitingForIncome?: boolean
  expectedIncomeDate?: Date | null
  cycleSource?: import('@/lib/financial-cycle').CycleSource
  // Variable/business income metrics
  safeUntilDays?: number
  avgDailyIncome?: number
  avgDailySpending?: number
  incomeConfidence?: EstimateConfidence
  todayIncome?: number
  todaySpending?: number
  todaySaving?: number
  weekEarned?: number
  weekSpent?: number
  weekSaved?: number
}

export interface TrendPoint { label: string; date: string; value: number; transactions: Transaction[] }
export interface BarPoint   { label: string; value: number; transactions: Transaction[] }
export interface CatPoint   { name: string; value: number }

export interface TimelineDayPoint {
  day: number
  isoDate: string
  total: number
  isFuture: boolean
  transactions: Transaction[]
}

export interface TimelineLane {
  name: string
  group?: string
  total: number
  count: number
  days: Array<{ day: number; isoDate: string; amount: number }>
}

export interface MonthTimelineData {
  byDay: TimelineDayPoint[]
  byCategory: TimelineLane[]
  byGroup: TimelineLane[]
  daysInMonth: number
  todayDay: number
  monthLabel: string
  isCurrentMonth: boolean
  /** Net of anything reimbursed. The headline figure — what the month really cost. */
  totalSpent: number
  /** Before reimbursements. Equals totalSpent when nothing was recovered. */
  grossSpent: number
  recovered: number
  txnCount: number
}

export interface JourneyIncomeItem  { name: string; amount: number }
export interface JourneyWealthItem  { name: string; type: string; value: number }
export interface JourneyGoalItem    { name: string; target: number; current: number; pct: number; completed: boolean }
export interface JourneyMilestone   { emoji: string; text: string; section: 'seed' | 'roots' | 'stem' | 'branch' | 'flower' }
/** kind: 'movement' = money actually moved (a savings_contribution / commitment transaction);
 *  'earmark' = a goal contribution: set aside inside the balance, no account moved. */
export interface JourneyFlowItem    { name: string; amount: number; kind?: 'movement' | 'earmark' }
export interface JourneyHealthItem  { label: string; score: number; max: number }
export type JourneyEventType =
  | 'income' | 'savings' | 'commitment' | 'goal' | 'expense'
  | 'borrowed' | 'lent' | 'repayment_in' | 'repayment_out'
  // Money recovered against an earlier expense. Deliberately its own kind: it is
  // neither income nor negative spend, and netting is expense-dated, so without
  // this the month the money actually arrived has nothing to show for it.
  | 'recovered'
export interface JourneyReplayEvent {
  date: string; emoji: string; title: string; subtitle?: string; amount?: number
  eventType: JourneyEventType
}

export interface JourneyData {
  // Seed
  totalIncome: number
  incomeItems: JourneyIncomeItem[]
  // Roots
  commitmentsPaid: number
  savingsContributed: number
  goalsContributed: number
  rootsTotal: number
  rootsPct: number
  // Stem
  challengeEnabled: boolean
  successDays: number
  totalDays: number
  leavesEarned: number
  streak: number
  successRate: number
  // Branches
  wealthItems: JourneyWealthItem[]
  totalWealth: number
  // Flowers
  goalItems: JourneyGoalItem[]
  activeGoals: number
  completedGoals: number
  // Hero
  heroValue: number
  heroLabel: string
  // Milestones
  milestones: JourneyMilestone[]
  // Story
  storyLine: string
  // Health score
  healthScore: number
  healthLabel: string
  healthBreakdown: JourneyHealthItem[]
  // Replay
  replayEvents: JourneyReplayEvent[]
  // Lifestyle spending
  lifestyleSpending: number
  lifestyleCategories: JourneyFlowItem[]
  savedBreakdown: JourneyFlowItem[]
  spendingPct: number
  // Efficiency
  efficiencyPct: number
  // Borrowing activity this month
  borrowedTotal: number
  lentTotal: number
  repaidToOthersTotal: number
  repaymentsReceivedTotal: number
  hasBorrowingActivity: boolean
  // Balance bookends
  openingBalance: number
  closingBalance: number
  // Meta
  monthLabel: string
  isCurrentMonth: boolean
}

export type Layout = 'grid' | 'carousel' | 'list'

export type DashboardSectionId =
  | 'hero' | 'affordability' | 'daily_challenge' | 'metrics' | 'commitments' | 'goals'
  | 'accounts' | 'borrowing' | 'credit_cards' | 'analytics' | 'recent_txns' | 'savings' | 'cashflow'
  | 'projects' | 'wealth_summary' | 'budget_strategy' | 'events' | 'kakeibo'

export interface DashboardSection {
  id: string                    // built-ins use DashboardSectionId; custom sections use 'custom__<timestamp>'
  visible: boolean
  customName?: string
  customGroups?: string[]       // category group names
  customCategories?: string[]   // individual category IDs
}

export const DEFAULT_DASHBOARD_SECTIONS: DashboardSection[] = [
  { id: 'hero',            visible: true },
  { id: 'kakeibo',         visible: true },
  { id: 'wealth_summary',  visible: true },
  { id: 'budget_strategy', visible: true },
  { id: 'daily_challenge', visible: true },
  { id: 'affordability',   visible: true },
  { id: 'cashflow',        visible: true },
  { id: 'metrics',         visible: true },
  { id: 'commitments',   visible: true },
  { id: 'goals',         visible: true },
  { id: 'accounts',      visible: true },
  { id: 'savings',       visible: true },
  { id: 'borrowing',     visible: true },
  { id: 'credit_cards',  visible: true },
  { id: 'events',        visible: true },
  { id: 'projects',      visible: true },
  { id: 'analytics',     visible: true },
  { id: 'recent_txns',   visible: true },
]

/** One observed monthly financial cycle in Kakeibo (Monthly Money Reflection).
 *  Only the ritual is stored — goal, note, review status. Every money figure is
 *  derived from transactions. See src/features/kakeibo/lib/kakeibo.ts. */
export interface KakeiboReflection {
  id: string
  cycle_start: string                   // YYYY-MM-DD — the cycle engine's cycleStart
  cycle_end: string | null              // set when the next cycle is observed
  savings_goal: number | null
  goal_decided_at: string | null        // set with a null goal = goal skipped
  reflection_note: string | null
  review_status: 'completed' | 'skipped' | null
  reviewed_at: string | null
  lesson_acknowledged_at: string | null
  /** 'salary' = recorded-salary cycle (Monthly income); 'month' = calendar month
   *  (other income patterns). Absent on rows read before the column existed → salary. */
  cycle_kind?: 'salary' | 'month'
  /** Dashboard "Not now" — hides the reminder only; the review stays pending. */
  review_reminder_dismissed_at?: string | null
  created_at?: string
  updated_at?: string
}
