import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react'

import { version as APP_VERSION } from '../package.json'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabase'
import { ThemeContext } from '@/lib/theme-context'
import { makeColors } from '@/lib/tokens'
import { useSupabaseData } from '@/hooks/useSupabaseData'
import { derive } from '@/lib/data'
import { fmt, iso, TODAY, addDays, localIso, round2, TimeoutError, selectOnFocus } from '@/lib/utils'
import type { PickedReceipt } from '@/lib/imageCompress'
import type { Transaction, LifeEvent } from '@/types'
import type { TransactionFilterState } from '@/lib/transactionFilters'
import { estimateHistoricalDailyIncome } from '@/lib/variable-income'
import { getIncomePattern } from '@/lib/income-pattern'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { exportAllData } from '@/lib/exportData'
import type { Layout, DashboardSectionId } from '@/types'
import { DEFAULT_DASHBOARD_SECTIONS } from '@/types'

import { Header } from '@/components/Header'
import { HeroWeekly } from '@/components/HeroWeekly'
import { SectionTitle } from '@/components/SectionTitle'
import { MetricCards } from '@/components/MetricCards'
import { Analytics } from '@/components/Analytics'
import { AccountsSection } from '@/components/AccountsSection'
import { AccountPage } from '@/components/AccountPage'
import { AccountsPage } from '@/components/AccountsPage'
import { CommitmentsSection } from '@/components/CommitmentsSection'
import { CommitmentsPage } from '@/components/CommitmentsPage'
import { BorrowingSection } from '@/components/BorrowingSection'
import { BorrowingPage } from '@/components/BorrowingPage'
import { SavingsSection } from '@/components/SavingsSection'
import { SavingsPage } from '@/components/SavingsPage'
import { EmergencyFundPage } from '@/components/EmergencyFundPage'
import { SAVINGS_CHALLENGE_ENABLED } from '@/features/savings-challenge/lib/flag'
import { SavingsChallengePage } from '@/features/savings-challenge/components/SavingsChallengePage'
import { ChallengeCreateSheet } from '@/features/savings-challenge/components/ChallengeCreateSheet'
import { acceptsFreeformContribution } from '@/lib/goals'
import { useEmergencyTarget } from '@/hooks/useEmergencyTarget'
import { emergencyBacking, emergencyTileHint } from '@/lib/emergency-fund'
import { createDeferredAlerts } from '@/lib/deferred-alerts'
import { CustomGroupSection, RecentTxns } from '@/components/Sections'
import { FAB, QuickAddSheet } from '@/components/QuickAdd'
import { SettingsPage } from '@/components/SettingsPage'
import { TransactionsPage } from '@/components/TransactionsPage'
import { ImportStatementSheet } from '@/features/statement-import/components/ImportStatementSheet'
import { Glyph } from '@/components/Glyph'
import { AmountOperatorRow } from '@/components/AmountOperatorRow'
import { PWAPrompt } from '@/components/PWAPrompt'
import { AuthPage, CompleteProfilePage, ResetPasswordPage } from '@/components/AuthPage'
import { CategoriesPage } from '@/components/CategoriesPage'
import { ProfileSheet } from '@/components/ProfileSheet'
import { MastersPage } from '@/features/masters/components/MastersPage'
import { CreditCardsSection } from '@/components/CreditCardsSection'
import { CreditCardsPage } from '@/components/CreditCardsPage'
import { AffordabilityChecker } from '@/components/AffordabilityChecker'
import { GoalsSection } from '@/components/GoalsSection'
import { RemindersBar, buildReminders } from '@/components/RemindersBar'
import { SavingsSuggestions } from '@/components/SavingsSuggestions'
import { BottomSheet } from '@/components/BottomSheet'
import { DashboardLayoutPage } from '@/components/DashboardLayoutPage'
import { AIAssistFAB } from '@/components/AIAssistFAB'
import { DashboardQuickNav } from '@/components/DashboardQuickNav'
import { AIChatSheet } from '@/components/AIChatSheet'
import { AnalyticsPage, type Tab as AnalyticsTab } from '@/components/AnalyticsPage'
import { parseOpenScreen, clearOpenScreenParam, OPEN_SCREEN_MESSAGE, type OpenScreen } from '@/lib/open-screen'
import { repairPushSubscription } from '@/lib/notifications'
import { CashFlowForecastCard } from '@/components/CashFlowForecastCard'
import { CashFlowForecastPage } from '@/components/CashFlowForecastPage'
import { CashFlowForecastSetup } from '@/components/CashFlowForecastSetup'
import { OnboardingFlow } from '@/components/OnboardingFlow'
import { AutoUpdater } from '@/components/AutoUpdater'
import { InsightCard } from '@/components/InsightCard'
import { getAppNotifications, getSnoozeMap, snoozeNotification, isSnoozed, type SnoozeDuration } from '@/lib/notification-engine'
import type { NotificationTarget } from '@/types'
import { WealthSummaryCard } from '@/components/WealthSummaryCard'
import { DashboardChallengeCard } from '@/components/DashboardChallengeCard'
import { GrowPage } from '@/components/GrowPage'
import { useDailyChallenge } from '@/hooks/useDailyChallenge'
import { AchievementsPage } from '@/components/AchievementsPage'
import { AchievementUnlockToast } from '@/components/AchievementUnlockToast'
import { useAchievements } from '@/hooks/useAchievements'
import { HabitsPage } from '@/components/HabitsPage'
import { useHabitEvaluation } from '@/hooks/useHabitEvaluation'
import { useGrowInsights } from '@/hooks/useGrowInsights'
import { PlantPage } from '@/components/PlantPage'
import { AdminPage } from '@/components/AdminPage'
import { checkIsAdmin } from '@/lib/adminApi'
import { BudgetStrategyCard } from '@/components/BudgetStrategyCard'
import { CategoryBucketMapper } from '@/components/CategoryBucketMapper'
import { BudgetStrategySheet } from '@/components/BudgetStrategySheet'
import { ConnectBankSheet } from '@/features/aa-sync/components/ConnectBankSheet'
import { AccountLinkReviewSheet } from '@/features/aa-sync/components/AccountLinkReviewSheet'
import { DedupReviewSheet } from '@/features/aa-sync/components/DedupReviewSheet'
import { AaReviewBanner } from '@/features/aa-sync/components/AaReviewBanner'
import { useAaReviewCount } from '@/features/aa-sync/hooks/useAaReviewCount'
import { useAaLinkedAccounts } from '@/features/aa-sync/hooks/useAaLinkedAccounts'
import { useSyncPromotion } from '@/features/aa-sync/hooks/useSyncPromotion'
import { DailyReflectionSheet } from '@/components/DailyReflectionSheet'
import { PostIncomeSheet } from '@/components/PostIncomeSheet'
import { SalaryPromptSheet } from '@/components/SalaryPromptSheet'
import { pendingSalaryPayday, isSalaryPromptSnoozed, snoozeSalaryPrompt } from '@/lib/salary-prompt'
import { GuidedTour } from '@/components/GuidedTour'
import { ProjectsDashboardCard } from '@/features/shared-projects/components/ProjectsDashboardCard'
import { EventsCard } from '@/features/events/components/EventsCard'
import { EventFormSheet } from '@/features/events/components/EventFormSheet'
import { LinkExpensesSheet } from '@/features/events/components/LinkExpensesSheet'
import { EventSuggestionToast } from '@/features/events/components/EventSuggestionToast'
import { EventSuggestionSheet } from '@/features/events/components/EventSuggestionSheet'
import { useEventSuggestion } from '@/features/events/hooks/useEventSuggestion'
import { useEventLedger } from '@/features/events/hooks/useEventLedger'
import { useKakeibo } from '@/features/kakeibo/hooks/useKakeibo'
import { KakeiboDashboardCard } from '@/features/kakeibo/components/KakeiboDashboardCard'
import { KakeiboTab } from '@/features/kakeibo/components/KakeiboTab'
import { KakeiboBoundary } from '@/features/kakeibo/components/ui'
import { KakeiboBellItems } from '@/features/kakeibo/components/KakeiboBellItems'
import { isFirstReview } from '@/features/kakeibo/lib/kakeibo'
import { computeStrategyData } from '@/lib/budget-strategy'
import type { EventSuggestion } from '@/lib/event-suggestions'
import type { EventFormValues } from '@/features/events/components/EventFormSheet'
import { UndoSnackbar } from '@/components/UndoSnackbar'
import { OfflineReviewBanner } from '@/components/OfflineReviewBanner'
import { OfflineReviewSheet } from '@/components/OfflineReviewSheet'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { aiUsagePatch } from '@/lib/gemini'
import { EventsListPage } from '@/features/events/components/EventsListPage'
import { CreateMenuSheet } from '@/components/CreateMenuSheet'
import { ProjectsListPage } from '@/features/shared-projects/components/ProjectsListPage'
import { PublicProjectPage } from '@/features/shared-projects/components/PublicProjectPage'
import { useProjectsSummary } from '@/features/shared-projects/hooks/useProjectsSummary'
import { NotificationsSheet } from '@/features/shared-projects/components/NotificationsSheet'
import { dismissBootShell } from '@/lib/boot-shell'
import { createActivationWatcher, trackStep } from '@/lib/funnel'
import { isGuest, guestSetupPendingKey, guestSavedOnKey, guestSavedReturnKey, guestSavePromptedKey, guestGoogleLinkKey, hasGoogleIdentity, googleIdentityName, isLaterDay } from '@/lib/guest'
import { GuestQuickStart } from '@/components/GuestQuickStart'
import { GuestSaveSheet } from '@/components/GuestSaveSheet'
import { GuestMintSheet } from '@/components/GuestMintSheet'
import { HOUSEHOLD_ENABLED } from '@/features/household/lib/flag'
import { readPendingInvite, clearPendingInvite } from '@/features/household/lib/invite'
import { HouseholdPage } from '@/features/household/components/HouseholdPage'
import { HouseholdBoundary } from '@/features/household/components/ui'
import { HouseholdBellItems } from '@/features/household/components/HouseholdBellItems'
import { useHouseholdBell } from '@/features/household/hooks/useHouseholdBell'
import { useAppDialog } from '@/components/AppDialog'

// ── Root: only handles auth state ────────────────────────────────────────────
export default function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  // Check URL hash immediately — Supabase puts #type=recovery on reset links
  const [isResetting, setIsResetting] = useState(() => {
    const hash = window.location.hash
    return hash.includes('type=recovery') || hash.includes('type=signup')
      ? hash.includes('type=recovery')
      : false
  })
  // Raised by AuthPage before a "Forgot password?" code is verified (see onPasswordResetPending).
  const [resettingByCode, setResettingByCode] = useState(false)

  useEffect(() => {
    // If recovery token in URL, don't call getSession yet — wait for onAuthStateChange
    const hash = window.location.hash
    const hasRecoveryToken = hash.includes('type=recovery')

    if (!hasRecoveryToken) {
      supabase.auth.getSession().then(({ data: { session } }) => setSession(session))
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'PASSWORD_RECOVERY') {
        setIsResetting(true)
        setSession(s)
        window.history.replaceState(null, '', window.location.pathname)
      } else {
        if (!isResetting) setSession(s)
      }
    })
    return () => subscription.unsubscribe()
  }, [])

  // A stored session can outlive its user: deleted from the dashboard, a purged guest, or
  // signed out everywhere. Its JWT still verifies until it expires (~1 h), so every write
  // fails on the users FK. Ask the server once per user, and sign out locally only when it
  // says the user or session is gone — never on a network error (offline open must work).
  const sessionUserId = session?.user.id
  useEffect(() => {
    if (!sessionUserId) return
    void supabase.auth.getUser().then(({ error }) => {
      if (error?.code === 'user_not_found' || error?.code === 'session_not_found') {
        void supabase.auth.signOut({ scope: 'local' })
      }
    })
  }, [sessionUserId])

  // index.html's boot shell covers the page until the first real screen is up.
  const firstScreenReady = session !== undefined || isResetting
  useEffect(() => { if (firstScreenReady) dismissBootShell() }, [firstScreenReady])

  if (session === undefined && !isResetting) return (
    <div style={{ minHeight: '100svh', background: '#EDE7DD', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: 36, height: 36, borderRadius: 999, border: '3px solid #10B981', borderTopColor: 'transparent', animation: 'spin 0.7s linear infinite' }} />
      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
    </div>
  )

  // Public project view — works for both logged-in and anonymous visitors
  const path = window.location.pathname
  if (path.startsWith('/project/')) {
    const code = path.replace('/project/', '').replace(/\/$/, '')
    if (code) return (
      <ThemeContext.Provider value={makeColors('#10B981', false)}>
        <PublicProjectPage shareCode={code} />
      </ThemeContext.Provider>
    )
  }

  if (isResetting) return <ResetPasswordPage onDone={async () => {
    setIsResetting(false)
    const { data: { session } } = await supabase.auth.getSession()
    setSession(session)
  }} />

  if (!session) return <AuthPage onPasswordResetPending={setResettingByCode} />

  // "Forgot password?" code just verified: set the new password before the dashboard.
  if (resettingByCode) return <ResetPasswordPage onDone={() => setResettingByCode(false)} />

  // A new email/phone account has no name or password yet (Google and older accounts have a name).
  // A guest has neither until they save; a saved guest has no name, so lands here next.
  // A guest saved with Google has Google's name, not a password, so skips it too (AppContent copies the name over).
  if (!isGuest(session.user) && !session.user.user_metadata?.full_name && !hasGoogleIdentity(session.user)) {
    return <CompleteProfilePage username={session.user.email || (session.user.phone ? `+${session.user.phone}` : '')} />
  }

  return <AppContent session={session} />
}

/** Delay before a Life Event suggestion toast slides in on a clear dashboard. */
const SUGGESTION_TOAST_DELAY_MS = 1200
/** Mint's thinking leaf stays in the toast at least this long, so a fast AI answer reads as analysis, not a flicker. */
const SUGGESTION_MIN_LEAF_MS = 800
/** BottomSheet unmounts 340 ms after closing; wait that out before emptying one. */
const SHEET_CLOSE_MS = 350
// first_expense counts only for accounts this young: activation, not an old account's first entry
const FIRST_EXPENSE_WINDOW_DAYS = 7
// A beat after the dashboard settles, so the salary question doesn't read as load noise.
const SALARY_PROMPT_DELAY_MS = 800

// ── AppContent: all hooks live here, no early returns before them ─────────────
function AppContent({ session }: { session: Session }) {
  const user = session.user
  const guest = isGuest(user)
  const userName  = guest ? 'Guest' : user.user_metadata?.full_name || user.email?.split('@')[0] || 'User'
  // Phone-OTP accounts have no email; show the number wherever the email would go.
  const userEmail = guest ? 'Not saved yet' : user.email || (user.phone ? `+${user.phone}` : '')

  const [accent, setAccent] = useState('#10B981')
  const [dark, setDark] = useState(() => {
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches } catch (_) { return false }
  })
  // Once the user manually picks a theme, stop following the phone's OS-level changes for the session.
  const themeOverriddenRef = useRef(false)
  const setDarkManual: typeof setDark = v => { themeOverriddenRef.current = true; setDark(v) }
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => { if (!themeOverriddenRef.current) setDark(e.matches) }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  useEffect(() => {
    document.body.style.background = dark ? '#0C0A07' : '#EDE7DD'
  }, [dark])
  const [layout, setLayout] = useState<Layout>('grid')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetDefaultType, setSheetDefaultType] = useState<'expense' | 'income' | 'transfer' | undefined>()
  const [sheetDefaultCategoryId, setSheetDefaultCategoryId] = useState<string | null | undefined>()
  const [sheetDefaultAccountId, setSheetDefaultAccountId] = useState<string | null | undefined>()
  // The reverse entry point: opened from the expense you are already looking at,
  // prefilled with what it still owes.
  const [sheetReimbursement, setSheetReimbursement] = useState<{ targetId: string; remaining: number } | undefined>()
  const [postIncomeAmount, setPostIncomeAmount] = useState<number | null>(null)
  // The payday the "Has your salary come in?" sheet is open for; null = closed.
  const [salaryPromptFor, setSalaryPromptFor] = useState<Date | null>(null)
  const [chatOpen, setChatOpen] = useState(false)
  const [pendingChatMessage, setPendingChatMessage] = useState<string | null>(null)
  const [aiProcessing, setAiProcessing] = useState(false)
  // Guests get GuestQuickStart instead; the rest of onboarding resumes once they save.
  const [showOnboardingFlow, setShowOnboardingFlow] = useState(() => {
    try { return !guest && localStorage.getItem('mp_onboarded_' + user.id) === null } catch (_) { return false }
  })
  const [guestSetupPending, setGuestSetupPending] = useState(() => {
    try { return localStorage.getItem(guestSetupPendingKey(user.id)) !== null } catch { return false }
  })
  const [showDashboardWelcome, setShowDashboardWelcome] = useState(false)
  const [txnsOpen, setTxnsOpen] = useState(false)
  const [commitmentsOpen, setCommitmentsOpen] = useState(false)
  const [commitmentsAddOnOpen, setCommitmentsAddOnOpen] = useState(false)
  const [borrowingOpen, setBorrowingOpen] = useState(false)
  const [borrowingAddOnOpen, setBorrowingAddOnOpen] = useState(false)
  const [savingsOpen, setSavingsOpen] = useState(false)
  const [savingsAddOnOpen, setSavingsAddOnOpen] = useState(false)
  const [catsOpen, setCatsOpen] = useState(false)
  const [mastersOpen, setMastersOpen] = useState(false)
  const [creditCardsOpen, setCreditCardsOpen] = useState(false)
  const [accountsListOpen, setAccountsListOpen] = useState(false)
  const [accountPageId, setAccountPageId] = useState<string | null>(null)
  const accountsOpen = accountsListOpen || accountPageId !== null
  const closeAccountPage = useCallback(() => setAccountPageId(null), [])
  const openQuickAddForAccount = (type: 'income' | 'transfer', accountId: string | null) => {
    setSheetDefaultType(type); setSheetDefaultAccountId(accountId ?? undefined); setSheetOpen(true)
  }
  const [budgetEditOpen, setBudgetEditOpen] = useState(false)
  const [layoutOpen, setLayoutOpen] = useState(false)
  const [metricsInfoOpen, setMetricsInfoOpen] = useState(false)
  const [analyticsOpen, setAnalyticsOpen] = useState(false)
  // Set by the Kakeibo dashboard card's Review: Analytics opens on the Kakeibo tab, on that cycle.
  const [kakeiboReviewCycle, setKakeiboReviewCycle] = useState<string | null>(null)
  // Set by the bell's "Set goal": Analytics opens on the Kakeibo tab with the goal sheet open.
  const [kakeiboOpenGoal, setKakeiboOpenGoal] = useState(false)
  // Set by the Daily Reflection sheet's "See where it went": Analytics opens on Trend with that day selected.
  const [analyticsTrendDate, setAnalyticsTrendDate] = useState<string | null>(null)
  // Set by a push-notification tap (openScreen): Analytics opens on that tab.
  const [analyticsTab, setAnalyticsTab] = useState<AnalyticsTab | null>(null)
  const [analyticsKey, setAnalyticsKey] = useState(0)
  const [cashflowOpen, setCashflowOpen] = useState(false)
  const [cashflowSetupOpen, setCashflowSetupOpen] = useState(false)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [projectsAddOnOpen, setProjectsAddOnOpen] = useState(false)
  // ── Life Events ──
  const [eventFormOpen, setEventFormOpen] = useState(false)
  const [eventEditing, setEventEditing] = useState<LifeEvent | null>(null)
  const [eventsListOpen, setEventsListOpen] = useState(false)
  const [householdOpen, setHouseholdOpen] = useState(false)
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const [eventsAddOnOpen, setEventsAddOnOpen] = useState(false)
  const [eventDetailId, setEventDetailId] = useState<string | null>(null)
  const [linkExpensesForId, setLinkExpensesForId] = useState<string | null>(null)
  // Mint's event suggestion: what the form starts with, which rows to tick once
  // the event exists, and which rows the Link sheet is currently ticking.
  const [eventPrefill, setEventPrefill] = useState<Partial<EventFormValues> | null>(null)
  const [pendingLinkIds, setPendingLinkIds] = useState<string[] | null>(null)
  const [linkPreselect, setLinkPreselect] = useState<string[] | null>(null)
  const [suggestionUndoOpen, setSuggestionUndoOpen] = useState(false)
  // Review sheet between the toast/bell and the event form. AI starts when the
  // toast appears, so Review usually opens on a cached answer.
  const [suggestionReviewOpen, setSuggestionReviewOpen] = useState(false)
  // Keeps the toast's leaf up for SUGGESTION_MIN_LEAF_MS even when AI answers faster.
  const [toastLeafHold, setToastLeafHold] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [seenSharedIds, setSeenSharedIds] = useState<Set<string>>(() => {
    try { const ids = JSON.parse(localStorage.getItem('mp_seen_shared_' + session.user.id) || '[]'); return new Set(ids) } catch { return new Set() }
  })
  const [snoozeMap, setSnoozeMap] = useState<Record<string, number>>(() => getSnoozeMap(session.user.id))
  const [smartInputTipSeen, setSmartInputTipSeen] = useState(
    () => { try { return localStorage.getItem('mp_smart_input_tip_seen_' + session.user.id) === '1' } catch { return false } }
  )
  const dismissSmartInputTip = () => {
    try { localStorage.setItem('mp_smart_input_tip_seen_' + session.user.id, '1') } catch {}
    setSmartInputTipSeen(true)
  }
  // Shown once to ANYONE who hasn't seen it, not only new signups. Gating this on
  // account age would repeat the Life Events mistake: a feature explained only in
  // a carousel that existing users never see is a feature they never find.
  const [reimbursementTipSeen, setReimbursementTipSeen] = useState(
    () => { try { return localStorage.getItem('mp_reimbursement_tip_seen_' + session.user.id) === '1' } catch { return false } }
  )
  const dismissReimbursementTip = () => {
    try { localStorage.setItem('mp_reimbursement_tip_seen_' + session.user.id, '1') } catch {}
    setReimbursementTipSeen(true)
  }
  const [chatReceiptTipSeen, setChatReceiptTipSeen] = useState(
    () => { try { return localStorage.getItem('mp_chat_receipt_tip_seen_' + session.user.id) === '1' } catch { return false } }
  )
  const dismissChatReceiptTip = () => {
    try { localStorage.setItem('mp_chat_receipt_tip_seen_' + session.user.id, '1') } catch {}
    setChatReceiptTipSeen(true)
  }
  const snoozeNotif = (id: string, duration: SnoozeDuration) => {
    setSnoozeMap(snoozeNotification(session.user.id, id, duration))
  }
  // The Emergency Fund page. The reserve changes only through its ledger RPCs
  // (docs/claude/emergency-fund.md) — never updateSettings.
  const [emergencyFundOpen, setEmergencyFundOpen] = useState(false)
  // Savings Challenge (VITE_SAVINGS_CHALLENGE): create sheet + the open challenge's page.
  const [challengeCreateOpen, setChallengeCreateOpen] = useState(false)
  const [challengePageId, setChallengePageId] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const [excludePromptTxnId, setExcludePromptTxnId] = useState<string | null>(null)
  const [receiptRetry, setReceiptRetry] = useState<{ transaction: Transaction; receipt: PickedReceipt; message: string } | null>(null)
  const [retryingReceipt, setRetryingReceipt] = useState(false)
  const [plantSheetOpen, setPlantSheetOpen] = useState(false)
  const [growOpen, setGrowOpen] = useState(false)
  const [achievementsOpen, setAchievementsOpen] = useState(false)
  const [habitsOpen, setHabitsOpen] = useState(false)
  const [reflectionOpen, setReflectionOpen] = useState(false)
  const [reflectionMode, setReflectionMode] = useState<'today' | 'yesterday'>('today')
  const [dashEditTx, setDashEditTx] = useState<import('@/types').Transaction | null>(null)
  // Mint's "View all": open Transactions already filtered to what it found.
  const [txnsInitialFilters, setTxnsInitialFilters] = useState<Partial<TransactionFilterState> | null>(null)
  const [swipePct, setSwipePct] = useState(0)
  const [strategyMapperOpen, setStrategyMapperOpen] = useState(false)
  const [budgetStrategySheetOpen, setBudgetStrategySheetOpen] = useState(false)
  // Auto-open when landing back from the AA consent redirect
  // (?success=true&id=...) so ConnectBankSheet's own reconciliation effect
  // actually gets a chance to run — otherwise the params sit in the URL
  // unread since nothing else on this page reacts to them.
  const [aaSyncOpen, setAaSyncOpen] = useState(() => window.location.pathname === '/aa/redirect')
  const [accountLinkReviewOpen, setAccountLinkReviewOpen] = useState(false)
  const [dedupReviewOpen, setDedupReviewOpen] = useState(false)
  // Offline entry: review-first. Reconnecting never opens this or uploads anything.
  const online = useOnlineStatus()
  const [offlineReviewOpen, setOfflineReviewOpen] = useState(false)
  const [importStatementOpen, setImportStatementOpen] = useState(false)
  const [tourOpen, setTourOpen] = useState(false)
  const [tourTarget, setTourTarget] = useState<string | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [adminOpen, setAdminOpen] = useState(false)
  // Server is the source of truth for admin access (user_roles table) — this
  // never reads/compares email client-side, it just relays what admin-api says.
  useEffect(() => {
    let cancelled = false
    checkIsAdmin().then(v => { if (!cancelled) setIsAdmin(v) })
    return () => { cancelled = true }
  }, [session.user.id])

  const { state, loading, usingSupabase, allTransactionsLoaded, loadingMore, loadMoreTransactions, refetchAccountsAndRecentTransactions, offlineQueue, saveOfflineTransactions, discardOfflineTransaction, addTransaction, deleteTransaction, updateTransaction, addSplitTransaction, updateSplitGroup, deleteSplitGroup, deleteSplitLeg, uploadReceipt, removeReceipt, getReceiptUrl, updateSettings, updateForecastSettings, updateBudgetStrategySettings, addAccount, deleteAccount, updateAccount, adjustBalance, addGroup, updateGroup, deleteGroup, toggleGroupVisibility, addCategory, updateCategory, deleteCategory, toggleCategoryVisibility, updateCategoryBucket, addCreditCard, updateCreditCard, deleteCreditCard, payCreditCardBill, transferCardToBank, adjustCreditCardBalance, fetchCardHistory, fetchEventLedger, searchTransactions, loadSuggestionHistory, addBorrowing, updateBorrowing, deleteBorrowing, recordBorrowingPayment, reversePayment, addCommitment, updateCommitment, deleteCommitment, markCommitmentPaid, addGoal, updateGoal, deleteGoal, addGoalSavings, createChallenge, completeChallengeCells, undoChallengeCell, updateChallenge, fetchChallengeCells, addSavings, updateSavings, deleteSavings, recordContribution, updateSavingsValue, recordSavingsPayout, revertSavingsPayout, addPlannedExpense, updatePlannedExpense, deletePlannedExpense, addEvent, updateEvent, deleteEvent, linkTransactionsToEvent, addMaster, updateMaster, deleteMaster, fetchMasterSpend, updateChallengeResult, excludeChallengeTransaction, toggleChallengeExclusion, unlockAchievement, recordReflection, addHabit, setHabitStatus, recordHabitCompletion, applyHabitCatchUp, fetchHabitCompletions, fetchHabitConsistency, changeEmergencyFund, setEmergencyUse, fetchEmergencyLedger, fetchEmergencyUse, fetchEssentialSpend, fetchRecentEmergencyUse } = useSupabaseData(session.user.id)
  // Emergency fund target + coverage: one source for the tile and the page.
  const emergencyTarget = useEmergencyTarget(state, fetchEssentialSpend, fetchRecentEmergencyUse, !loading)

  // Stages pending sync_events for review — every transaction event lands
  // in needs_review (DedupReviewSheet decides insert/merge/ignore from
  // there, never this hook automatically). onPromoted only fires when this
  // hook auto-creates an Account (balance/profile events resolving a new
  // bank account), so state.accounts catches up; DedupReviewSheet's own
  // confirm actions handle their own refetch separately.
  const { drain: drainSyncPromotion } = useSyncPromotion({
    userId: session.user.id,
    enabled: state.settings.track_aa_sync ?? false,
    accounts: state.accounts,
    categories: state.categories,
    onPromoted: () => { refetchAccountsAndRecentTransactions(); refetchAaLinkedAccounts() },
  })
  const { count: aaReviewCount, refetch: refetchAaReviewCount } = useAaReviewCount(session.user.id)
  const { linkedAccountIds, refetch: refetchAaLinkedAccounts } = useAaLinkedAccounts(session.user.id)

  const projectsSummary = useProjectsSummary(session.user.id)
  const unseenSharedCount = projectsSummary.sharedProjects.filter(p => !seenSharedIds.has(p.id)).length
  const markNotificationsRead = () => {
    const allIds = projectsSummary.sharedProjects.map(p => p.id)
    const next = new Set([...seenSharedIds, ...allIds])
    setSeenSharedIds(next)
    try { localStorage.setItem('mp_seen_shared_' + session.user.id, JSON.stringify([...next])) } catch {}
  }

  const [prefillGoal, setPrefillGoal] = useState<{ name: string; goal_amount: number; current_saved: number; monthly_target: number; target_date: string } | null>(null)
  const [challengeWin, setChallengeWin] = useState<{ amount: number } | null>(null)
  const [challengeWinInput, setChallengeWinInput] = useState('')
  const challengeWinRef = useRef<HTMLInputElement | null>(null)
  const [challengeWinFocused, setChallengeWinFocused] = useState(false)

  useEffect(() => {
    // A guest's account comes from GuestQuickStart, not onboarding: the rest of
    // onboarding still has to run after they save, so don't mark it done.
    if (guest || guestSetupPending) return
    if (!loading && state.accounts.length > 0) {
      setShowOnboardingFlow(false)
      try { localStorage.setItem('mp_onboarded_' + session.user.id, '1') } catch (_) {}
    }
  }, [loading, state.accounts.length, guest, guestSetupPending])

  // Anonymous funnel step: a new account's first saved expense (see createActivationWatcher).
  // Only accounts younger than FIRST_EXPENSE_WINDOW_DAYS, once per device, so an old
  // account or a failed-then-retried load can't count as activation.
  const expenseCount = useMemo(
    () => state.transactions.filter(t => t.transaction_type === 'expense').length,
    [state.transactions],
  )
  const activationWatcher = useRef<ReturnType<typeof createActivationWatcher> | null>(null)
  activationWatcher.current ??= createActivationWatcher()
  const isNewAccount = useMemo(() => {
    const created = Date.parse(session.user.created_at)
    return Number.isFinite(created) && Date.now() - created < FIRST_EXPENSE_WINDOW_DAYS * 86_400_000
  }, [session.user.created_at])
  useEffect(() => {
    if (!isNewAccount || !activationWatcher.current?.observe(loading, expenseCount)) return
    const flag = 'mp_first_expense_tracked_' + session.user.id
    try { if (localStorage.getItem(flag)) return; localStorage.setItem(flag, '1') } catch { /* still count once this load */ }
    trackStep(guest ? 'guest_first_expense' : 'first_expense')
  }, [isNewAccount, loading, expenseCount, session.user.id, guest])

  // A guest's entries are reachable only through this session: signing out
  // loses them, so ask first. Registered users sign out as before.
  const { confirm: confirmDialog, dialogNode } = useAppDialog()
  const handleSignOut = useCallback(async () => {
    if (guest) {
      const entries = state.transactions.filter(t => t.transaction_type !== 'opening_balance').length
      const what = entries === 1 ? '1 entry' : `${entries} entries`
      const ok = await confirmDialog(
        `Leave guest mode? Your ${what} can only be reached from this guest session. Once you leave, you lose access to them, and they are deleted after 30 days.`,
        { confirmLabel: 'Leave', cancelLabel: 'Stay', danger: true },
      )
      if (!ok) return
    }
    if (HOUSEHOLD_ENABLED) clearPendingInvite()   // a pending invite belongs to whoever opened the link
    await supabase.auth.signOut()
  }, [guest, state.transactions, confirmDialog])

  // ── Saving a guest account (GuestSaveSheet) ──
  const [guestSaveOpen, setGuestSaveOpen] = useState(false)
  const [guestSavePromptOpen, setGuestSavePromptOpen] = useState(false)
  const [guestMintOpen, setGuestMintOpen] = useState(false)
  const [guestGoogleTaken, setGuestGoogleTaken] = useState(false)

  // Back from Google after GuestSaveSheet's "Continue with Google" (linkIdentity).
  useEffect(() => {
    const key = guestGoogleLinkKey(user.id)
    try { if (!localStorage.getItem(key)) return; localStorage.removeItem(key) } catch { return }
    if (guest) {
      // Still a guest: the link failed. The session survives it; the reason is in the URL.
      const params = new URLSearchParams(window.location.hash.slice(1) + '&' + window.location.search.slice(1))
      if (params.get('error_code') === 'identity_already_exists') setGuestGoogleTaken(true)
      if (params.has('error')) window.history.replaceState(null, '', window.location.pathname)
      setGuestSaveOpen(true)
      return
    }
    trackStep('guest_saved')
    try { localStorage.setItem(guestSavedOnKey(user.id), localIso(new Date())) } catch { /* only the return-visit step is lost */ }
    const name = googleIdentityName(user)
    if (!user.user_metadata?.full_name && name) void supabase.auth.updateUser({ data: { full_name: name } })
  }, [guest, user])

  // Right after a guest's first expense: explain what's at stake, once per device.
  useEffect(() => {
    if (!guest || loading || expenseCount === 0 || sheetOpen) return
    const key = guestSavePromptedKey(user.id)
    try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1') } catch { /* show it this once anyway */ }
    setGuestSavePromptOpen(true)
  }, [guest, loading, expenseCount, sheetOpen, user.id])

  // A saved guest coming back on a later day: the last step of the guest funnel.
  useEffect(() => {
    if (guest) return
    try {
      if (localStorage.getItem(guestSavedReturnKey(user.id))) return
      if (!isLaterDay(localStorage.getItem(guestSavedOnKey(user.id)), localIso(new Date()))) return
      localStorage.setItem(guestSavedReturnKey(user.id), '1')
    } catch { return }
    trackStep('guest_saved_return')
  }, [guest, user.id])

  // The address already has an account: leaving is the only way to it (never merged).
  const leaveGuestToSignIn = useCallback(async () => {
    const ok = await confirmDialog(
      'Sign in to that account? Your guest entries will not move to it. You lose access to them here, and they are deleted after 30 days.',
      { confirmLabel: 'Sign in instead', cancelLabel: 'Stay', danger: true },
    )
    if (!ok) return
    setGuestSaveOpen(false)
    await supabase.auth.signOut()
  }, [confirmDialog])

  const c = useMemo(() => makeColors(accent, dark), [accent, dark])
  const d = useMemo(() => derive(state), [state])
  // Event totals must see tagged rows older than the 200-row window.
  const eventLedger = useEventLedger(state.transactions, state.events, fetchEventLedger)

  // Auto Budget: freeze/refresh the "Cycle Start Free Money" snapshot whenever a
  // new financial cycle begins, so the hero card's % used stays stable within a
  // cycle (see src/lib/data.ts `derive()` for the read side of this contract).
  const snapshotInFlight = useRef(false)
  useEffect(() => {
    if (loading) return
    if ((state.settings.budget_mode ?? 'manual') !== 'auto') return
    const pattern = getIncomePattern(state.settings)
    if (pattern !== 'monthly' && pattern !== 'weekly') return
    if (!d.financialCycle || snapshotInFlight.current) return

    const currentCycleKey = localIso(d.financialCycle.cycleStart)
    if (state.settings.cycle_snapshot_key === currentCycleKey) return

    // The very first time this account ever sees this feature, the current cycle
    // may already be partway spent (no historical data to reconstruct an accurate
    // opening balance from). Rather than freeze a misleading envelope from
    // mid-cycle live data, just mark the cycle as "seen" and leave the value
    // unset — derive() surfaces this as cycleTrackingReady=false so the hero
    // card shows an "initializing" state instead of a ring. The NEXT genuine
    // cycle rollover (a real income transaction) captures a real snapshot, same
    // as normal, since cycleSpent will genuinely be ~0 at that point.
    const isVeryFirstEver = state.settings.cycle_snapshot_key == null
    snapshotInFlight.current = true
    updateSettings(
      isVeryFirstEver
        ? { cycle_snapshot_key: currentCycleKey }
        : { cycle_start_free_money: d.cycleStartFreeMoney, cycle_snapshot_key: currentCycleKey }
    ).catch(err => console.error('Failed to persist cycle snapshot:', err))
      .finally(() => { snapshotInFlight.current = false })
  }, [loading, state, d, updateSettings])

  const historicalIncome = useMemo(() => estimateHistoricalDailyIncome(state)?.avgDailyIncome ?? null, [state])

  // Merge saved sections with defaults so newly added sections always appear
  const dashboardSections = useMemo(() => {
    const saved = state.settings.dashboard_sections
    if (!saved) return DEFAULT_DASHBOARD_SECTIONS
    const savedIds = new Set(saved.map(s => s.id))
    const missing = DEFAULT_DASHBOARD_SECTIONS.filter(s => !savedIds.has(s.id))
    if (missing.length === 0) return saved
    // Insert each new section at its intended position (after its preceding
    // default section that the user already has) instead of dumping at the end.
    const merged = [...saved]
    for (const def of missing) {
      const defIdx = DEFAULT_DASHBOARD_SECTIONS.findIndex(s => s.id === def.id)
      let insertAt = merged.length
      for (let i = defIdx - 1; i >= 0; i--) {
        const idx = merged.findIndex(m => m.id === DEFAULT_DASHBOARD_SECTIONS[i].id)
        if (idx >= 0) { insertAt = idx + 1; break }
      }
      merged.splice(insertAt, 0, def)
    }
    return merged
  }, [state.settings.dashboard_sections])

  // Single source of truth for Daily Challenge — called once here, passed down as
  // props to both the compact dashboard card and the Grow page (see useDailyChallenge.ts
  // for why this must not be called independently from each of those components).
  const challenge = useDailyChallenge(
    state, d, session.user.id, updateChallengeResult, updateSettings,
    (amount) => { setChallengeWin({ amount }); setChallengeWinInput(String(Math.round(amount))) }
  )
  const safeDailyLimit = challenge.calc?.safeDailyLimit ?? 0

  const { newlyUnlocked: newlyUnlockedAchievements, dismiss: dismissAchievementToast } = useAchievements(state, unlockAchievement)

  // Lazy catch-up pass for habits — called once here, same "call once" lesson as
  // useDailyChallenge/useAchievements above.
  useHabitEvaluation(state.habits, applyHabitCatchUp, fetchHabitCompletions)

  const eventSuggestion = useEventSuggestion({
    state,
    userId: session.user.id,
    autopilotEnabled: state.settings.autopilot_enabled ?? false,
    allTransactionsLoaded,
    onAiUsed: (n, pct, enf) => updateSettings(aiUsagePatch(n, pct, enf)),
  })

  // Kakeibo — isolated: own table, own queries, renders nothing on any failure.
  const kakeibo = useKakeibo({ userId: session.user.id, state, cycle: d.financialCycle, loading, usingSupabase })
  const householdBell = useHouseholdBell({ enabled: HOUSEHOLD_ENABLED && !guest, userId: session.user.id })
  const kakeiboSuggestedGoal = useMemo(
    () => (kakeibo.status === 'ready' ? computeStrategyData(state, d)?.targets.savings ?? null : null),
    [kakeibo.status, state, d],
  )

  // Never links anything itself — both paths end in LinkExpensesSheet with the
  // detected rows ticked, and the user confirms.
  const acceptEventSuggestion = (s: EventSuggestion) => {
    if (s.existingEventId) {
      setEventDetailId(s.existingEventId)
      setEventsListOpen(true)
      setLinkPreselect(s.txIds)
      setLinkExpensesForId(s.existingEventId)
      return
    }
    setEventEditing(null)
    setEventPrefill({
      // A nameless burst (AI unavailable) leaves the name for the user to type.
      name: s.generic ? '' : s.name,
      icon: s.icon,
      start_date: s.startDate,
      // Left open while the spending may still be going on, so the Link sheet's
      // date window doesn't stop at yesterday's last expense.
      end_date: s.endDate < iso(addDays(TODAY, -1)) ? s.endDate : null,
      default_category_id: s.defaultCategoryId ?? null,
      default_account_id: s.defaultAccountId ?? null,
    })
    setPendingLinkIds(s.txIds)
    setEventFormOpen(true)
  }
  // Opens Review instantly — never waits on AI. The toast normally started AI
  // already; from the bell (no toast this time) it starts here, and the sheet
  // shows the local result with Mint's leaf in its header until AI answers.
  const openSuggestionReview = () => {
    setSuggestionReviewOpen(true)
    if (eventSuggestion.needsAnalysis) void eventSuggestion.analyze()
  }
  // Stable, because UndoSnackbar's auto-close timer restarts whenever onClose changes.
  const closeSuggestionUndo = useCallback(() => setSuggestionUndoOpen(false), [])

  const todayStr = iso(TODAY)
  const yesterdayStr = iso(new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate() - 1))
  const hourNow = TODAY.getHours()
  const isMorning = hourNow < 12
  const isEveningOrNight = hourNow >= 20
  // Evening/night: reflect on today, once today has some spend to look back on.
  const showReflectionBanner = !loading && isEveningOrNight &&
    state.settings.last_reflection_date !== todayStr &&
    state.transactions.some(t => t.transaction_date === todayStr && t.transaction_type === 'expense')
  // Morning: a lighter, notification-only recap of yesterday.
  const yesterdayRecapAlertId = `reflection-yesterday-${todayStr}`
  const showYesterdayRecap = !loading && isMorning &&
    !isSnoozed(yesterdayRecapAlertId, snoozeMap) &&
    state.transactions.some(t => t.transaction_date === yesterdayStr && t.transaction_type === 'expense')
  const reflectionAlertId = `reflection-${todayStr}`

  // Notifications on but this device's subscription lost (iOS drops them; push-send
  // deletes dead rows) → re-subscribe quietly once per app start. See push.md.
  const pushRepairRanRef = useRef(false)
  useEffect(() => {
    if (loading || !state.settings.notifications_enabled || pushRepairRanRef.current) return
    pushRepairRanRef.current = true
    void repairPushSubscription()
  }, [loading, state.settings.notifications_enabled])

  // Push-notification taps: `?open=<screen>` on a cold start, or a service-worker
  // message when the app is already running. Held until data has loaded.
  const [pendingScreen, setPendingScreen] = useState<OpenScreen | null>(() => parseOpenScreen(window.location.href))
  useEffect(() => {
    clearOpenScreenParam()
    const sw = navigator.serviceWorker
    if (!sw) return
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === OPEN_SCREEN_MESSAGE) setPendingScreen(parseOpenScreen(e.data.url))
    }
    sw.addEventListener('message', onMessage)
    return () => sw.removeEventListener('message', onMessage)
  }, [])
  useEffect(() => {
    if (loading || !pendingScreen) return
    setPendingScreen(null)
    const openAnalytics = (tab: AnalyticsTab) => {
      setAnalyticsTab(tab)
      setAnalyticsKey(k => k + 1)   // remount if already open, so the tab applies
      setAnalyticsOpen(true)
    }
    switch (pendingScreen) {
      case 'quick-add':
        setSheetDefaultType('expense'); setSheetDefaultCategoryId(undefined); setSheetOpen(true); break
      case 'reflection':
        setReflectionMode('today'); setReflectionOpen(true); recordReflection(todayStr); break
      case 'commitments': setCommitmentsOpen(true); break
      case 'credit-cards': setCreditCardsOpen(true); break
      case 'notifications': setNotificationsOpen(true); break
      case 'household': if (HOUSEHOLD_ENABLED && !guest) setHouseholdOpen(true); break
      case 'savings-challenge': {
        // One active challenge → its page; several → the dashboard, where the Goals card lists them.
        if (!SAVINGS_CHALLENGE_ENABLED) break
        const live = state.goals.filter(g => g.goal_type === 'savings_challenge' && g.is_active)
        if (live.length === 1) setChallengePageId(live[0].id)
        break
      }
      case 'analytics-trend': openAnalytics('trend'); break
      case 'analytics-weeks': openAnalytics('weeks'); break
      case 'analytics-category': openAnalytics('category'); break
    }
  }, [loading, pendingScreen]) // eslint-disable-line react-hooks/exhaustive-deps

  // A household invite link was opened (index.html moved its token to sessionStorage):
  // open Household once the app has loaded and onboarding / guest quick start is out of the way.
  const guestQuickStartShowing = guest && state.accounts.length === 0
  useEffect(() => {
    if (!HOUSEHOLD_ENABLED || loading || showOnboardingFlow || guestQuickStartShowing) return
    if (readPendingInvite()) setHouseholdOpen(true)
  }, [loading, showOnboardingFlow, guestQuickStartShowing])

  const alertReminders = buildReminders(state)
  const notifications = useMemo(
    () => getAppNotifications(state, d, alertReminders, snoozeMap),
    [state, d, alertReminders, snoozeMap],
  )

  // Single orchestration layer for Grow's Today's Briefing / Explain Everything /
  // Financial Health Score — called once here (same "call once" reasoning as
  // useDailyChallenge/useAchievements above) and passed down as one prop, so GrowPage
  // stays presentational. `open: growOpen` gates the AI-costing Coach fetch and the
  // habit-consistency network call, not the pure Briefing/Health Score computation.
  const growInsights = useGrowInsights({
    open: growOpen, state, d, challenge, notifications,
    userId: session.user.id, userName, onUpdateSettings: updateSettings, fetchHabitConsistency,
  })

  // The suggestion joins the count only once its toast has landed in the bell,
  // so the badge ticks up at the moment the toast visibly arrives there.
  const suggestionInBell = !!eventSuggestion.suggestion && !eventSuggestion.shouldToast
  const notificationCount = projectsSummary.pendingInvites.length + unseenSharedCount
    + notifications.filter(n => n.priority !== 'positive').length
    + (showReflectionBanner && !isSnoozed(reflectionAlertId, snoozeMap) ? 1 : 0)
    + (showYesterdayRecap ? 1 : 0)
    + (suggestionInBell ? 1 : 0)
    + kakeibo.bell.length
    + householdBell.items.length

  // The toast only starts on a clear dashboard — never over a sheet or page
  // the user is in the middle of. Once started it plays out even if one opens.
  const overlayOpen = sheetOpen || chatOpen || txnsOpen || settingsOpen || eventFormOpen || eventsListOpen ||
    !!linkExpensesForId || notificationsOpen || createMenuOpen || commitmentsOpen || borrowingOpen || savingsOpen ||
    creditCardsOpen || accountsOpen || catsOpen || mastersOpen || analyticsOpen || cashflowOpen || projectsOpen || householdOpen || growOpen ||
    achievementsOpen || habitsOpen || reflectionOpen || aaSyncOpen || importStatementOpen || tourOpen || adminOpen ||
    layoutOpen || budgetEditOpen || emergencyFundOpen || suggestionReviewOpen || !!challengeWin || !!salaryPromptFor

  // Payday and the days after it: ask whether the salary has come in, on a clear
  // dashboard, until one is recorded. "Not yet received" hides it until tomorrow.
  const pendingPayday = useMemo(() => (loading ? null : pendingSalaryPayday(state)), [loading, state])
  const pendingPaydayKey = pendingPayday ? iso(pendingPayday) : null
  useEffect(() => {
    if (!pendingPaydayKey || overlayOpen || showOnboardingFlow || guestQuickStartShowing || pendingScreen) return
    if (isSalaryPromptSnoozed(session.user.id)) return
    const t = window.setTimeout(() => setSalaryPromptFor(pendingPayday), SALARY_PROMPT_DELAY_MS)
    return () => window.clearTimeout(t)
  }, [pendingPaydayKey, overlayOpen, showOnboardingFlow, guestQuickStartShowing, pendingScreen]) // eslint-disable-line react-hooks/exhaustive-deps
  const dismissSalaryPrompt = () => {
    snoozeSalaryPrompt(session.user.id)
    setSalaryPromptFor(null)
  }
  // toastId stays the same when the AI answer arrives and renames the suggestion,
  // so the toast updates in place instead of restarting.
  const toastKey = eventSuggestion.shouldToast ? eventSuggestion.toastId : null
  const [toastStartedFor, setToastStartedFor] = useState<string | null>(null)
  const { needsAnalysis: suggestionNeedsAnalysis, analyze: analyzeSuggestion } = eventSuggestion
  useEffect(() => {
    if (!toastKey || overlayOpen || toastStartedFor === toastKey) return
    // A beat after the dashboard settles, so it reads as news rather than load noise.
    const t = window.setTimeout(() => {
      setToastStartedFor(toastKey)
      // AI starts with the toast, so Review opens on an answer instead of a wait.
      if (!suggestionNeedsAnalysis) return
      setToastLeafHold(true)
      window.setTimeout(() => setToastLeafHold(false), SUGGESTION_MIN_LEAF_MS)
      void analyzeSuggestion()
    }, SUGGESTION_TOAST_DELAY_MS)
    return () => window.clearTimeout(t)
  }, [toastKey, overlayOpen, toastStartedFor, suggestionNeedsAnalysis, analyzeSuggestion])
  const showSuggestionToast = toastKey !== null && toastStartedFor === toastKey

  const clearAllAlerts = () => {
    for (const n of notifications) {
      if (n.dismissible) snoozeNotification(session.user.id, n.id, 'permanent')
    }
    if (showReflectionBanner) snoozeNotification(session.user.id, reflectionAlertId, 'permanent')
    if (showYesterdayRecap) snoozeNotification(session.user.id, yesterdayRecapAlertId, 'permanent')
    setSnoozeMap(getSnoozeMap(session.user.id))
  }

  const onNavigateNotification = (target: NotificationTarget) => {
    setNotificationsOpen(false)
    switch (target.screen) {
      case 'bills': setCommitmentsOpen(true); break
      case 'savings': setSavingsOpen(true); break
      case 'forecast': setCashflowOpen(true); break
      case 'budget': setBudgetEditOpen(true); break
      case 'spending': setTxnsOpen(true); break
      // 'goal' / 'challenge' live inline on the dashboard — just close the sheet
      // so the user can scroll to them; no dedicated page exists for either.
    }
  }

  const receiptFailureMessage = (err: unknown) =>
    err instanceof TimeoutError
      ? 'Receipt upload timed out. Check your connection.'
      : "Couldn't attach receipt."

  const handleRetryReceiptUpload = async () => {
    if (!receiptRetry) return
    setRetryingReceipt(true)
    try {
      await uploadReceipt(receiptRetry.transaction.id, receiptRetry.receipt)
      setReceiptRetry(null)
    } catch (err) { setReceiptRetry(r => r && { ...r, message: receiptFailureMessage(err) }) }
    setRetryingReceipt(false)
  }

  // Budget alert after a save. The server decides whether the save crossed 90%:
  // it counts every row of the period, while state.transactions is only the
  // latest 200 and can miss older rows of a long (e.g. monthly) period. It
  // compares spend with and without the saved ids. The one call skipped is when
  // the loaded rows already show 90%+ before the save: a short window only ever
  // undercounts, so the real figure was over 90% too and nothing can be crossed.
  const checkBudgetAlert = (prevPct: number, saved: (Transaction | null | undefined)[]) => {
    if (!state.settings.notifications_enabled || state.settings.notify_budget_alert === false) return
    if (prevPct >= 90) return
    // Only expenses count toward the budget; a queued (offline) row isn't on the server yet.
    const ids = saved.filter((t): t is Transaction => !!t && !t.pending_sync && t.transaction_type === 'expense').map(t => t.id)
    if (ids.length === 0) return
    supabase.functions.invoke('push-budget-alert', { body: { today: localIso(new Date()), transaction_ids: ids } }).catch(() => {})
  }

  // Saves that Quick Add will mark "Paid from emergency fund" right after: their
  // budget-alert check waits for the fund step (see createDeferredAlerts).
  const deferredAlertsRef = useRef(createDeferredAlerts<{ prevPct: number; tx: Transaction }>())
  const releaseDeferredAlert = (txId?: string) => {
    for (const a of deferredAlertsRef.current.take(txId)) checkBudgetAlert(a.prevPct, [a.tx])
  }
  const handleQuickAddEmergencyUse = async (input: Parameters<typeof setEmergencyUse>[0]) => {
    const result = await setEmergencyUse(input)
    // Applied: emergency_use is on the row now. A failure keeps the check
    // waiting — Retry may still succeed; closing the sheet releases it.
    releaseDeferredAlert(input.transactionId)
    return result
  }

  const handleSave = async (
    form: Parameters<typeof addTransaction>[0],
    share?: Parameters<typeof addTransaction>[1],
    opts?: { emergencyFollowUp?: boolean },
  ) => {
    const prevPct = d.weeklyPct
    const newTx = await addTransaction(form, share)
    setFlash(form.description)
    setTimeout(() => setFlash(null), 2200)

    // Challenge: flag large expenses for optional exclusion
    if (
      newTx &&
      // A queued (offline) row isn't on the server yet, and the exclusion prompt
      // writes to it — skip it; Save all handles pending rows.
      !newTx.pending_sync &&
      form.transaction_type === 'expense' &&
      (state.settings.challenge_enabled ?? false) &&
      safeDailyLimit > 0 &&
      form.amount > safeDailyLimit * 2
    ) {
      setExcludePromptTxnId(newTx.id)
      setTimeout(() => setExcludePromptTxnId(null), 5000)
    }

    // Post-income allocation suggestion for variable/business users
    const incPattern = getIncomePattern(state.settings)
    if (
      newTx &&
      form.transaction_type === 'income' &&
      // Being paid back isn't income to allocate — it's a correction to an expense.
      !form.reimbursement_for &&
      (incPattern === 'variable' || incPattern === 'business') &&
      state.budget_strategy_settings.budget_strategy !== 'none' &&
      form.amount > 0
    ) {
      setPostIncomeAmount(form.amount)
    }

    if (opts?.emergencyFollowUp && newTx && !newTx.pending_sync) deferredAlertsRef.current.hold(newTx.id, { prevPct, tx: newTx })
    else checkBudgetAlert(prevPct, [newTx])

    return newTx
  }

  const handleSaveSplit = async (
    form: Parameters<typeof addSplitTransaction>[0],
    legs: Parameters<typeof addSplitTransaction>[1],
  ) => {
    const prevPct = d.weeklyPct
    const rows = await addSplitTransaction(form, legs)
    setFlash(form.description)
    setTimeout(() => setFlash(null), 2200)

    // No challenge-exclusion prompt here: it targets a single transaction id, and
    // excluding one leg would quietly exclude only part of the expense.

    checkBudgetAlert(prevPct, rows)

    return rows
  }

  const [windowW, setWindowW] = useState(typeof window !== 'undefined' ? window.innerWidth : 402)
  useEffect(() => {
    const measure = () => setWindowW(window.innerWidth)
    // iOS (esp. installed/standalone PWA) can report stale window.innerWidth
    // right after an orientation change — re-measure a few times as it settles.
    const handler = () => {
      measure()
      requestAnimationFrame(measure)
      setTimeout(measure, 100)
      setTimeout(measure, 300)
      setTimeout(measure, 600)
    }
    window.addEventListener('resize', handler)
    window.addEventListener('orientationchange', handler)
    return () => {
      window.removeEventListener('resize', handler)
      window.removeEventListener('orientationchange', handler)
    }
  }, [])
  const W = windowW >= 768 ? Math.min(windowW * 0.6, 720) : 402

  return (
    <ThemeContext.Provider value={c}>
      <AutoUpdater busy={overlayOpen || showOnboardingFlow || guestQuickStartShowing} />
      {showSuggestionToast && eventSuggestion.suggestion && (
        <EventSuggestionToast
          key={toastKey!}
          suggestion={eventSuggestion.suggestion}
          onReview={openSuggestionReview}
          analyzing={eventSuggestion.analyzing || toastLeafHold}
          onDone={eventSuggestion.markToastSeen}
        />
      )}
      <UndoSnackbar
        open={suggestionUndoOpen}
        message="Suggestion dismissed"
        onUndo={eventSuggestion.undoDismiss}
        onClose={closeSuggestionUndo}
      />
      <div style={{
        minHeight: '100svh', width: '100%',
        background: dark ? '#0C0A07' : '#EDE7DD',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
        fontFamily: 'Plus Jakarta Sans, sans-serif',
      }}>
        <div style={{ width: '100%', maxWidth: W, position: 'relative' }}>
          {/* Fixed Header — hidden when transactions page is open */}
          <div data-dashboard-header style={{
            position: 'fixed', top: 0, left: '50%', transform: 'translateX(-50%)',
            width: '100%', maxWidth: W, zIndex: 350,
            background: dark ? 'rgba(12,10,7,0.85)' : 'rgba(237,231,221,0.85)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            padding: `env(safe-area-inset-top, 0px) 16px 0`,
            borderBottom: `1px solid ${c.faint}`,
            display: (txnsOpen || borrowingOpen || analyticsOpen || plantSheetOpen || growOpen || achievementsOpen || emergencyFundOpen || habitsOpen || savingsOpen || commitmentsOpen || cashflowOpen || projectsOpen || householdOpen || eventsListOpen || catsOpen || mastersOpen || creditCardsOpen || accountsOpen || adminOpen) ? 'none' : 'block',
          }}>
            <PWAPrompt guest={guest} onSaveGuest={() => setGuestSaveOpen(true)} />
            <Header dark={dark} onToggleTheme={() => setDarkManual(v => !v)} userName={userName} userEmail={userEmail} synced={usingSupabase} onSignOut={handleSignOut} onEditProfile={() => guest ? setGuestSaveOpen(true) : setProfileOpen(true)} onSettings={() => setSettingsOpen(v => !v)} onMasters={() => setMastersOpen(true)} onCategories={() => setCatsOpen(true)} notificationCount={notificationCount} onNotifications={() => { markNotificationsRead(); setNotificationsOpen(true) }} onTour={() => setTourOpen(true)} onAdmin={isAdmin ? () => setAdminOpen(true) : undefined}
              onTransactions={() => setTxnsOpen(true)}
              onAnalytics={() => setAnalyticsOpen(true)}
              onCashflow={() => setCashflowOpen(true)}
              onCommitments={() => { setCommitmentsAddOnOpen(false); setCommitmentsOpen(true) }}
              onEmergencyFund={() => setEmergencyFundOpen(true)}
              onSavings={() => { setSavingsAddOnOpen(false); setSavingsOpen(true) }}
              onBorrowing={() => { setBorrowingAddOnOpen(false); setBorrowingOpen(true) }}
              onCreditCards={() => setCreditCardsOpen(true)}
              onProjects={() => { setProjectsAddOnOpen(false); setProjectsOpen(true) }}
              onEvents={() => { setEventsAddOnOpen(false); setEventDetailId(null); setEventsListOpen(true) }}
              onCreate={() => setCreateMenuOpen(true)}
              onGrow={() => setGrowOpen(true)}
              onPlant={() => setPlantSheetOpen(true)}
              onHousehold={HOUSEHOLD_ENABLED ? () => setHouseholdOpen(true) : undefined}
              trackSavings={state.settings.track_savings ?? false}
              hasEvents={state.events.length > 0}
              trackBorrowings={state.settings.track_borrowings ?? true}
              trackCreditCards={state.settings.track_credit_cards ?? false}
              trackProjects={state.settings.track_projects ?? false}
            />
          </div>

          <div style={{
            background: c.bg, minHeight: '100svh',
            padding: `4px 16px calc(88px + env(safe-area-inset-bottom, 0px))`,
          }}>
            {/* Spacer to offset fixed header height */}
            <div style={{ height: 'calc(72px + env(safe-area-inset-top, 0px))' }} />

            {guest && !loading && (
              <button
                onClick={() => setGuestSaveOpen(true)}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                  background: c.surface, border: `1.5px solid ${c.faint}`, borderRadius: 14,
                  padding: '10px 14px', marginBottom: 12, cursor: 'pointer', textAlign: 'left',
                }}
              >
                <span style={{ font: '600 12px Plus Jakarta Sans', color: c.sub, lineHeight: 1.4 }}>
                  You're in guest mode. Save your account to keep your entries and unlock Mint AI.
                </span>
                <span style={{ flexShrink: 0, font: '700 12px Plus Jakarta Sans', color: c.accent }}>Save</span>
              </button>
            )}

            {loading && (
              <div style={{ position: 'fixed', top: 0, left: 0, right: 0, height: 3, background: `linear-gradient(90deg, ${c.accent}, ${c.heroB})`, zIndex: 999 }} />
            )}


            <div data-dash-sections style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              {showReflectionBanner && (
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 12,
                  background: c.surface,
                  border: `1px solid #16C98A33`,
                  borderLeft: '3px solid #16C98A',
                  borderRadius: 14, padding: '11px 14px',
                  cursor: 'pointer',
                }}
                  onClick={() => { setReflectionMode('today'); setReflectionOpen(true); recordReflection(todayStr) }}
                >
                  <div style={{ width: 32, height: 32, borderRadius: 9, background: '#16C98A18', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#16C98A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                    </svg>
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink }}>Today's Reflection</div>
                    <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>See how today went and grow tomorrow</div>
                  </div>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={c.muted} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 18 15 12 9 6"/>
                  </svg>
                  <button
                    onClick={e => { e.stopPropagation(); recordReflection(todayStr) }}
                    style={{ width: 26, height: 26, borderRadius: 999, background: c.surface2, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}
                    aria-label="Dismiss"
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke={c.muted} strokeWidth="2.5" strokeLinecap="round">
                      <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                    </svg>
                  </button>
                </div>
              )}
              <OfflineReviewBanner online={online} count={offlineQueue.length} onOpen={() => setOfflineReviewOpen(true)} />
              <InsightCard notification={notifications[0] ?? null} onDismiss={id => snoozeNotif(id, 'permanent')} />
              <AaReviewBanner count={aaReviewCount} onOpen={() => setDedupReviewOpen(true)} />
              {dashboardSections
                .filter(s => s.visible)
                .map(s => {
                  let el: React.ReactNode = null
                  if (s.id.startsWith('custom__')) {
                    el = <CustomGroupSection section={s} state={state} onEdit={t => { setDashEditTx(t); setTxnsOpen(true) }} />
                    return el ? <div key={s.id} data-tour={s.id} data-dash-section={s.id} data-dash-label={s.customName || 'Custom'} style={{ display: 'flex', flexDirection: 'column', gap: 18, scrollMarginTop: 80 }}>{el}</div> : null
                  }
                  // A guest skipped income setup (it resumes once they save), so cards that
                  // only ask for a salary date stay hidden until then: the budget hero,
                  // the daily challenge and the cash-flow forecast.
                  if (guest && (s.id === 'daily_challenge' || s.id === 'cashflow')) return null
                  switch (s.id as DashboardSectionId) {
                    case 'hero':
                      el = <>{!guest && <HeroWeekly d={d} settings={state.settings} categories={state.categories} groups={state.groups} transactions={state.transactions} onUpdateSettings={updateSettings} editOpen={budgetEditOpen} onEditClose={() => setBudgetEditOpen(false)} onEditOpen={() => setBudgetEditOpen(true)} onRecordIncome={() => { setSheetDefaultType('income'); setSheetDefaultCategoryId(state.settings.primary_income_category_id || null); setSheetOpen(true) }} />}<RemindersBar state={state} reminders={alertReminders} onMarkPaid={(cm, recordExpense, accountId) => markCommitmentPaid(cm, recordExpense, accountId)} isSnoozed={id => isSnoozed(id, snoozeMap)} onDismiss={id => snoozeNotif(id, 'permanent')} /></>
                      break
                    case 'kakeibo':
                      // Only when something is asked — an empty section wrapper would add a gap.
                      el = kakeibo.status === 'ready' && (kakeibo.actions.review || kakeibo.actions.goal || kakeibo.actions.lesson) ? (
                        <KakeiboBoundary>
                          <KakeiboDashboardCard
                            kakeibo={kakeibo} suggestedGoal={kakeiboSuggestedGoal}
                            onOpenReview={start => { setKakeiboReviewCycle(start); setAnalyticsOpen(true) }}
                          />
                        </KakeiboBoundary>
                      ) : null
                      break
                    case 'wealth_summary':
                      el = <WealthSummaryCard state={state} onGoToSavings={() => { setSavingsAddOnOpen(false); setSavingsOpen(true) }} onGoToBorrowing={() => { setBorrowingAddOnOpen(false); setBorrowingOpen(true) }} />
                      break
                    case 'budget_strategy':
                      el = state.budget_strategy_settings.budget_strategy !== 'none' ? <BudgetStrategyCard state={state} d={d} onOpenSettings={() => setBudgetStrategySheetOpen(true)} /> : null
                      break
                    case 'affordability':
                      el = <><AffordabilityChecker state={state} d={d} settings={state.settings} transactions={state.transactions} onUpdateSettings={updateSettings} onSaveGoal={data => setPrefillGoal(data)} onAddPlannedExpense={addPlannedExpense} /><SavingsSuggestions state={state} d={d} autopilotEnabled={state.settings.autopilot_enabled ?? false} emergencyTarget={emergencyTarget.target} emergencyRecentUse={emergencyTarget.recentUse} /></>
                      break
                    case 'daily_challenge':
                      el = <DashboardChallengeCard calc={challenge.calc} enabled={challenge.enabled} streak={challenge.streak} remaining={challenge.remaining} progressPct={challenge.progressPct} onUpdateSettings={updateSettings} onOpenGrow={() => setGrowOpen(true)} />
                      break
                    case 'metrics':
                      el = <div>
                        <SectionTitle action="Customize" onAction={() => setLayoutOpen(true)} onInfo={() => setMetricsInfoOpen(true)}>Your money</SectionTitle>
                        <MetricCards d={d} layout={layout} incomePattern={getIncomePattern(state.settings)} onEditBudget={() => setBudgetEditOpen(true)} onEditEmergencyFund={() => setEmergencyFundOpen(true)} emergencyHint={emergencyTileHint(emergencyTarget.target, emergencyBacking(d.actualBalance, d.emergencyFund), fmt)} commitmentItems={state.commitments.filter(c => c.is_active !== false && c.remaining > 0).map(c => ({ name: c.name, remaining: c.remaining }))} accountItems={state.accounts.filter(a => a.is_active).map(a => ({ name: a.name, balance: a.current_balance }))} obligationBreakdown={d.obligationBreakdown} infoOpen={metricsInfoOpen} onInfoClose={() => setMetricsInfoOpen(false)} />
                      </div>
                      break
                    case 'analytics':
                      el = <Analytics state={state} onSeeAll={() => setAnalyticsOpen(true)} />
                      break
                    case 'cashflow':
                      el = <CashFlowForecastCard state={state} d={d} onOpen={() => setCashflowOpen(true)} onSetup={() => setCashflowSetupOpen(true)} onRecordIncome={() => { setSheetDefaultType('income'); setSheetDefaultCategoryId(state.settings.primary_income_category_id || null); setSheetOpen(true) }} />
                      break
                    case 'accounts':
                      el = <AccountsSection state={state} onAddAccount={addAccount} onOpenAccount={setAccountPageId} onViewAll={() => setAccountsListOpen(true)} linkedAccountIds={linkedAccountIds} onOpenBankSync={() => setAaSyncOpen(true)} />
                      break
                    case 'commitments':
                      el = <CommitmentsSection state={state} onSeeAll={() => { setCommitmentsAddOnOpen(false); setCommitmentsOpen(true) }} onAdd={() => { setCommitmentsAddOnOpen(true); setCommitmentsOpen(true) }} />
                      break
                    case 'savings':
                      el = (state.settings.track_savings ?? false) ? <SavingsSection state={state} onSeeAll={() => { setSavingsAddOnOpen(false); setSavingsOpen(true) }} onAdd={() => { setSavingsAddOnOpen(true); setSavingsOpen(true) }} /> : null
                      break
                    case 'borrowing':
                      el = (state.settings.track_borrowings ?? true) ? <BorrowingSection state={state} onSeeAll={() => { setBorrowingAddOnOpen(false); setBorrowingOpen(true) }} onAdd={() => { setBorrowingAddOnOpen(true); setBorrowingOpen(true) }} /> : null
                      break
                    case 'credit_cards':
                      el = (state.settings.track_credit_cards ?? false) ? <CreditCardsSection state={state} onPayBill={payCreditCardBill} onTransferToBank={transferCardToBank} onViewDetails={() => setCreditCardsOpen(true)} /> : null
                      break
                    case 'events':
                      el = state.events.some(e => e.status === 'active') ? <EventsCard
                        state={state}
                        onAdd={() => { setEventEditing(null); setEventFormOpen(true) }}
                        onSeeAll={() => { setEventDetailId(null); setEventsListOpen(true) }}
                        onOpenEvent={e => { setEventDetailId(e.id); setEventsListOpen(true) }}
                        onAddCategory={addCategory}
                        onSave={handleSave}
                        eventLedger={eventLedger}
                      /> : null
                      break
                    case 'projects':
                      el = (state.settings.track_projects ?? false) ? <ProjectsDashboardCard projects={projectsSummary.activeProjects} sharedProjects={projectsSummary.sharedProjects} onSeeAll={() => { setProjectsAddOnOpen(false); setProjectsOpen(true) }} onAdd={() => { setProjectsAddOnOpen(true); setProjectsOpen(true) }} /> : null
                      break
                    case 'goals':
                      el = <GoalsSection
                        goals={state.goals}
                        contributions={state.goal_contributions}
                        d={d}
                        transactions={state.transactions}
                        settings={state.settings}
                        autopilotEnabled={state.settings.autopilot_enabled ?? false}
                        onAddGoal={addGoal}
                        onUpdateGoal={updateGoal}
                        onDeleteGoal={deleteGoal}
                        onAddSavings={addGoalSavings}
                        onUpdateSettings={updateSettings}
                        prefillGoal={prefillGoal}
                        onPrefillConsumed={() => setPrefillGoal(null)}
                        onStartChallenge={SAVINGS_CHALLENGE_ENABLED ? () => setChallengeCreateOpen(true) : undefined}
                        onOpenChallenge={SAVINGS_CHALLENGE_ENABLED ? g => setChallengePageId(g.id) : undefined}
                      />
                      break
                    case 'recent_txns':
                      el = <RecentTxns state={state} onSeeAll={() => setTxnsOpen(true)} onEdit={t => { setDashEditTx(t); setTxnsOpen(true) }} onDelete={deleteTransaction} onDeleteSplitGroup={deleteSplitGroup} />
                      break
                  }
                  return el ? <div key={s.id} data-tour={s.id} data-dash-section={s.id} style={{ display: 'flex', flexDirection: 'column', gap: 18, scrollMarginTop: 80 }}>{el}</div> : null
                })
              }
              <div style={{ textAlign: 'center', font: '600 11px Plus Jakarta Sans', color: c.muted, paddingTop: 4 }}>
                <span style={{ color: c.ink }}>Money</span><span style={{ color: '#16C98A' }}>Plant</span>{' · v'}{APP_VERSION}{' · '}{usingSupabase ? 'synced with Supabase' : 'local session data'}
              </div>
            </div>
          </div>

          <DashboardQuickNav
            hidden={loading || overlayOpen || showOnboardingFlow || guestQuickStartShowing}
            containerWidth={W}
            windowWidth={windowW}
          />

          {/* FAB */}
          {!chatOpen && (
            <div style={{ position: 'fixed', bottom: 0, width: '100%', maxWidth: W, pointerEvents: 'none', zIndex: tourTarget === 'fab' ? 602 : 50 }}>
              <div style={{ position: 'relative', height: 'calc(100px + env(safe-area-inset-bottom, 0px))' }}>
                <div style={{ pointerEvents: 'auto' }}>
                  <FAB onClick={() => setSheetOpen(true)} />
                </div>
              </div>
            </div>
          )}

          {/* Toast */}
          <div style={{
            position: 'fixed',
            bottom: `calc(${flash ? 100 : 70}px + env(safe-area-inset-bottom, 0px))`,
            left: '50%', transform: 'translateX(-50%)',
            width: `calc(min(100%, ${W}px) - 32px)`,
            opacity: flash ? 1 : 0,
            transition: 'all 0.35s cubic-bezier(0.32,0.72,0,1)',
            pointerEvents: 'none', zIndex: 80,
          }}>
            {flash && (
              <div style={{ background: c.ink, color: c.bg, borderRadius: 14, padding: '12px 16px', font: '700 13px Plus Jakarta Sans', display: 'flex', alignItems: 'center', gap: 10, boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
                <span style={{ width: 22, height: 22, borderRadius: 999, background: c.accent, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Glyph name="check" color="#fff" size={13} />
                </span>
                Added "{flash}"
              </div>
            )}
          </div>

          {/* Challenge Exclusion Toast */}
          <div style={{
            position: 'fixed',
            bottom: `calc(${excludePromptTxnId ? 112 : 80}px + env(safe-area-inset-bottom, 0px))`,
            left: '50%', transform: 'translateX(-50%)',
            width: `calc(min(100%, ${W}px) - 32px)`,
            opacity: excludePromptTxnId ? 1 : 0,
            transition: 'all 0.35s cubic-bezier(0.32,0.72,0,1)',
            pointerEvents: excludePromptTxnId ? 'auto' : 'none', zIndex: 85,
          }}>
            {excludePromptTxnId && (
              <div style={{ background: c.ink, color: c.bg, borderRadius: 14, padding: '12px 16px', font: '600 13px Plus Jakarta Sans', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
                <span>Large expense — exclude from today's challenge?</span>
                <button
                  onClick={() => { excludeChallengeTransaction(excludePromptTxnId); setExcludePromptTxnId(null) }}
                  style={{ background: c.accent, color: '#fff', border: 'none', borderRadius: 8, padding: '5px 12px', font: '700 12px Plus Jakarta Sans', cursor: 'pointer', flexShrink: 0 }}
                >
                  Exclude
                </button>
              </div>
            )}
          </div>

          {/* Receipt Upload Retry Toast */}
          <div style={{
            position: 'fixed',
            bottom: `calc(${receiptRetry ? 192 : 160}px + env(safe-area-inset-bottom, 0px))`,
            left: '50%', transform: 'translateX(-50%)',
            width: `calc(min(100%, ${W}px) - 32px)`,
            opacity: receiptRetry ? 1 : 0,
            transition: 'all 0.35s cubic-bezier(0.32,0.72,0,1)',
            pointerEvents: receiptRetry ? 'auto' : 'none', zIndex: 86,
          }}>
            {receiptRetry && (
              <div style={{ background: c.ink, color: c.bg, borderRadius: 14, padding: '12px 16px', font: '600 13px Plus Jakarta Sans', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
                <span>{receiptRetry.message}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <button
                    onClick={handleRetryReceiptUpload}
                    disabled={retryingReceipt}
                    style={{ background: c.accent, color: '#fff', border: 'none', borderRadius: 8, padding: '5px 12px', font: '700 12px Plus Jakarta Sans', cursor: retryingReceipt ? 'not-allowed' : 'pointer', opacity: retryingReceipt ? 0.7 : 1 }}
                  >
                    {retryingReceipt ? 'Retrying…' : 'Retry'}
                  </button>
                  <button
                    onClick={() => setReceiptRetry(null)}
                    aria-label="Dismiss"
                    style={{ background: 'none', border: 'none', color: c.bg, cursor: 'pointer', padding: 4, opacity: 0.7 }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Post-income allocation suggestion */}
          <PostIncomeSheet
            open={postIncomeAmount != null}
            onClose={() => setPostIncomeAmount(null)}
            amount={postIncomeAmount ?? 0}
            budgetStrategySettings={state.budget_strategy_settings}
          />

          <SalaryPromptSheet
            payday={salaryPromptFor}
            state={state}
            onSave={async form => { await handleSave(form); setSalaryPromptFor(null) }}
            onNotYet={dismissSalaryPrompt}
            onAddCategory={addCategory}
          />

          {/* Quick Add Sheet */}
          <div style={{ position: 'fixed', inset: 0, maxWidth: W, margin: '0 auto', pointerEvents: sheetOpen ? 'auto' : 'none', zIndex: 150 }}>
            <QuickAddSheet loadSuggestionHistory={loadSuggestionHistory} household={householdBell.share} offline={!online} onEmergencyUse={handleQuickAddEmergencyUse} onAddMaster={addMaster} open={sheetOpen} onClose={() => { releaseDeferredAlert(); setSheetOpen(false); setSheetDefaultType(undefined); setSheetDefaultCategoryId(undefined); setSheetDefaultAccountId(undefined); setSheetReimbursement(undefined) }} onSave={handleSave} onSaveSplit={handleSaveSplit} state={state} onAddCategory={addCategory} autopilotEnabled={state.settings.autopilot_enabled ?? false} trackBorrowings={state.settings.track_borrowings ?? true} onUpdateSettings={updateSettings} onBusyChange={setAiProcessing} defaultTxType={sheetDefaultType} defaultCategoryId={sheetDefaultCategoryId} defaultAccountId={sheetDefaultAccountId} defaultReimbursement={sheetReimbursement} onUploadReceipt={guest ? undefined : uploadReceipt} onReceiptFailed={(tx, receipt, err) => setReceiptRetry({ transaction: tx, receipt, message: receiptFailureMessage(err) })} showSmartInputTip={!smartInputTipSeen} onDismissSmartInputTip={dismissSmartInputTip} showReimbursementTip={!reimbursementTipSeen} onDismissReimbursementTip={dismissReimbursementTip} />
          </div>

          <CreateMenuSheet
            open={createMenuOpen}
            onClose={() => setCreateMenuOpen(false)}
            onExpense={() => { setSheetDefaultType('expense'); setSheetOpen(true) }}
            onIncome={() => { setSheetDefaultType('income'); setSheetOpen(true) }}
            onTransfer={() => { setSheetDefaultType('transfer'); setSheetOpen(true) }}
            onLifeEvent={() => { setEventEditing(null); setEventFormOpen(true) }}
            // Goals and Credit Cards have no full-screen page — their add sheet is
            // local to the dashboard section, and prefillGoal is its open-add path.
            onGoal={() => setPrefillGoal({ name: '', goal_amount: 0, current_saved: 0, monthly_target: 0, target_date: '' })}
            onCommitment={() => { setCommitmentsAddOnOpen(true); setCommitmentsOpen(true) }}
            onSavings={() => { setSavingsAddOnOpen(true); setSavingsOpen(true) }}
            onProject={() => { setProjectsAddOnOpen(true); setProjectsOpen(true) }}
            trackSavings={state.settings.track_savings ?? false}
            trackProjects={state.settings.track_projects ?? false}
          />
          {/* Life Events — the list page owns the detail page beneath it, so the
              back stack reads Dashboard → List → Detail however you entered. */}
          <EventFormSheet
            open={eventFormOpen}
            onClose={() => { setEventFormOpen(false); setEventEditing(null); setEventPrefill(null); setPendingLinkIds(null) }}
            state={state}
            onAddCategory={addCategory}
            editEvent={eventEditing}
            prefill={eventPrefill}
            onSave={async form => {
              if (eventEditing) { await updateEvent(eventEditing.id, form); return }
              const created = await addEvent(form)
              // Straight into the backfill step — the event is almost always
              // created after the spending has already happened. From a Mint
              // suggestion, the detected rows arrive ticked.
              if (created) { setEventsListOpen(true); setLinkPreselect(pendingLinkIds); setLinkExpensesForId(created.id) }
            }}
          />
          <EventSuggestionSheet
            open={suggestionReviewOpen}
            onClose={() => setSuggestionReviewOpen(false)}
            state={state}
            suggestion={eventSuggestion.suggestion}
            analyzing={eventSuggestion.analyzing}
            onCreate={s => { setSuggestionReviewOpen(false); acceptEventSuggestion(s) }}
            onDismiss={() => {
              setSuggestionReviewOpen(false)
              // After the sheet has slid away — dismissing first would empty it
              // mid-close and flash "Looks like everyday spending".
              window.setTimeout(() => { eventSuggestion.dismiss(); setSuggestionUndoOpen(true) }, SHEET_CLOSE_MS)
            }}
          />
          <LinkExpensesSheet
            open={!!linkExpensesForId}
            onClose={() => { setLinkExpensesForId(null); setLinkPreselect(null) }}
            state={state}
            event={state.events.find(e => e.id === linkExpensesForId) ?? null}
            onLink={linkTransactionsToEvent}
            preselectedIds={linkPreselect}
          />

          {/* AI Assist FAB + Chat */}
          {(state.settings.autopilot_enabled ?? false) && (<>
            {!sheetOpen && !chatOpen && <AIAssistFAB onOpen={() => setChatOpen(true)} containerWidth={W} windowWidth={windowW} busy={aiProcessing} tourHighlight={tourTarget === 'ai-fab'} />}
            <AIChatSheet open={chatOpen} onClose={() => setChatOpen(false)} state={state} d={d} eventLedger={eventLedger} userId={user.id} onSave={handleSave} onUpdate={updateTransaction} onDelete={deleteTransaction} onUpdateSettings={updateSettings} onBusyChange={setAiProcessing} onAddCategory={addCategory} onUploadReceipt={guest ? undefined : uploadReceipt} onReceiptFailed={(tx, receipt, err) => setReceiptRetry({ transaction: tx, receipt, message: receiptFailureMessage(err) })} onEditTransaction={t => { setChatOpen(false); setDashEditTx(t); setTxnsOpen(true) }} allTransactionsLoaded={allTransactionsLoaded} onSearchTransactions={searchTransactions} onViewAllTransactions={f => { setChatOpen(false); setTxnsInitialFilters(f); setTxnsOpen(true) }} onAddBorrowing={addBorrowing} showReceiptTip={!chatReceiptTipSeen} onDismissReceiptTip={dismissChatReceiptTip} initialMessage={pendingChatMessage} onInitialMessageConsumed={() => setPendingChatMessage(null)} />
          </>)}
          {/* Guests can't use AI (the server refuses them), so the button explains that instead of opening chat. */}
          {guest && !loading && state.accounts.length > 0 && !sheetOpen && (
            <AIAssistFAB onOpen={() => setGuestMintOpen(true)} containerWidth={W} windowWidth={windowW} />
          )}

          {guest && !loading && state.accounts.length === 0 && (
            <GuestQuickStart
              onAddAccount={addAccount}
              onDone={() => {
                try { localStorage.setItem(guestSetupPendingKey(user.id), '1') } catch { /* storage blocked: resume just won't run on this device */ }
                setGuestSetupPending(true)
                setSheetDefaultType('expense'); setSheetDefaultCategoryId(undefined); setSheetOpen(true)
              }}
            />
          )}

          {showOnboardingFlow && !guest && (
            <OnboardingFlow
              onAddAccount={addAccount}
              onUpdateSettings={updateSettings}
              onAddCreditCard={addCreditCard}
              resumeAfterGuest={guestSetupPending}
              onComplete={() => {
                setShowOnboardingFlow(false)
                if (guestSetupPending) {
                  try { localStorage.removeItem(guestSetupPendingKey(session.user.id)) } catch { /* storage blocked: the state flag below still ends it */ }
                  setGuestSetupPending(false)
                }
                const tourDone = localStorage.getItem('mp_tour_completed_' + session.user.id)
                if (!tourDone) {
                  setTimeout(() => setTourOpen(true), 600)
                } else {
                  setShowDashboardWelcome(true)
                }
              }}
              userId={session.user.id}
            />
          )}

          {showDashboardWelcome && (
            <div style={{
              position: 'fixed', bottom: 0, left: '50%', transform: 'translateX(-50%)',
              width: '100%', maxWidth: W, zIndex: 400,
              padding: '0 16px calc(16px + env(safe-area-inset-bottom, 0px))',
              animation: 'slideUp 0.4s cubic-bezier(0.32,0.72,0,1) both',
            }}>
              <div style={{
                background: '#1C1410',
                borderRadius: 18,
                padding: '18px 20px',
                display: 'flex', alignItems: 'flex-start', gap: 14,
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ font: '700 14px Plus Jakarta Sans', color: '#EDE7DD', marginBottom: 4 }}>
                    You're all set
                  </div>
                  <div style={{ font: '400 12.5px Plus Jakarta Sans', color: '#8A8178', lineHeight: 1.55 }}>
                    Add expenses as you spend. Ask Mint for insights anytime.
                  </div>
                </div>
                <button
                  onClick={() => setShowDashboardWelcome(false)}
                  style={{
                    background: 'none', border: 'none', color: '#8A8178',
                    font: '600 18px Plus Jakarta Sans', cursor: 'pointer',
                    padding: '0 2px', lineHeight: 1, marginTop: -2,
                  }}
                >
                  ×
                </button>
              </div>
            </div>
          )}

          <GuidedTour
            open={tourOpen}
            onClose={() => { setTourOpen(false); setSettingsOpen(false); setTourTarget(null) }}
            userId={session.user.id}
            onOpenSettings={() => setSettingsOpen(true)}
            onCloseSettings={() => setSettingsOpen(false)}
            onActiveTarget={setTourTarget}
          />

          {/* Dim overlay: sits between main content and overlay pages, fades with swipe progress */}
          <div style={{
            position: 'fixed', inset: 0, zIndex: 99,
            background: `rgba(0,0,0,${(txnsOpen || settingsOpen || borrowingOpen || plantSheetOpen || growOpen || achievementsOpen || emergencyFundOpen || habitsOpen || commitmentsOpen || cashflowOpen || projectsOpen || householdOpen || eventsListOpen || savingsOpen || catsOpen || mastersOpen || creditCardsOpen || accountsOpen || adminOpen) ? 0.4 * (1 - swipePct) : 0})`,
            pointerEvents: (txnsOpen || settingsOpen || borrowingOpen || plantSheetOpen || growOpen || achievementsOpen || emergencyFundOpen || habitsOpen || commitmentsOpen || cashflowOpen || projectsOpen || householdOpen || eventsListOpen || savingsOpen || catsOpen || mastersOpen || creditCardsOpen || accountsOpen || adminOpen) ? 'auto' : 'none',
            transition: (swipePct > 0 && swipePct < 1) ? 'none' : 'background 0.28s cubic-bezier(0.32,0.72,0,1)',
          }} />

          {/* List → detail → Transactions, all zIndex 100: DOM order is the stack. */}
          {accountsListOpen && (
            <AccountsPage
              state={state}
              onClose={() => setAccountsListOpen(false)}
              onSwipeProgress={setSwipePct}
              onAddAccount={addAccount}
              onUpdateAccount={updateAccount}
              onDeleteAccount={deleteAccount}
              onAdjustBalance={adjustBalance}
              onAddTransaction={() => setSheetOpen(true)}
              onQuickAdd={openQuickAddForAccount}
              onOpenAccount={setAccountPageId}
              linkedAccountIds={linkedAccountIds}
              onOpenBankSync={() => setAaSyncOpen(true)}
            />
          )}
          {accountPageId && (
            <AccountPage
              state={state}
              accountId={accountPageId}
              onClose={closeAccountPage}
              onSwipeProgress={accountsListOpen ? undefined : setSwipePct}
              onUpdateAccount={updateAccount}
              onAdjustBalance={adjustBalance}
              onQuickAdd={openQuickAddForAccount}
              onAddTransaction={() => setSheetOpen(true)}
              onViewTransactions={accountId => { setTxnsInitialFilters({ account: accountId }); setTxnsOpen(true) }}
              onEditTransaction={t => { setDashEditTx(t); setTxnsOpen(true) }}
            />
          )}

          {txnsOpen && (
            <TransactionsPage state={state} onDelete={deleteTransaction} onUpdate={updateTransaction} onClose={() => { setTxnsOpen(false); setDashEditTx(null); setTxnsInitialFilters(null) }} dark={dark} onToggleTheme={() => setDarkManual(v => !v)} userName={userName} userEmail={userEmail} synced={usingSupabase} onSignOut={handleSignOut} onSettings={() => setSettingsOpen(true)} onCategories={() => setCatsOpen(true)} onAddCategory={addCategory} onAddMaster={addMaster} onAddEvent={addEvent} onReversePayment={reversePayment} onDeleteSavings={deleteSavings} initialEditTx={dashEditTx} initialFilters={txnsInitialFilters} onSwipeProgress={setSwipePct} onAdd={() => setSheetOpen(true)} onToggleChallengeExclusion={toggleChallengeExclusion} allTransactionsLoaded={allTransactionsLoaded} loadingMore={loadingMore} onLoadMore={loadMoreTransactions} onSearchTransactions={searchTransactions} onUploadReceipt={guest ? undefined : uploadReceipt} onRemoveReceipt={removeReceipt} getReceiptUrl={getReceiptUrl} userId={session.user.id} onUpdateSplitGroup={updateSplitGroup} onDeleteSplitGroup={deleteSplitGroup} onDeleteSplitLeg={deleteSplitLeg} onRecordReimbursement={(expense, remaining) => { setSheetDefaultType('income'); setSheetReimbursement({ targetId: expense.id, remaining }); setSheetOpen(true) }} household={householdBell.share} onEmergencyUse={online ? setEmergencyUse : undefined} fetchEmergencyUse={fetchEmergencyUse} />
          )}

          {commitmentsOpen && (
            <CommitmentsPage state={state} d={d} onMarkPaid={(cm, recordExpense, accountId, paidFor) => markCommitmentPaid(cm, recordExpense, accountId, paidFor)} onAdd={addCommitment} onUpdate={updateCommitment} onDelete={deleteCommitment} onAddCategory={addCategory} onPayCCBill={payCreditCardBill} onClose={() => { setCommitmentsOpen(false); setCommitmentsAddOnOpen(false) }} initialAddOpen={commitmentsAddOnOpen} />
          )}

          {creditCardsOpen && (
            <CreditCardsPage state={state} onClose={() => setCreditCardsOpen(false)} onSwipeProgress={setSwipePct} onAdd={addCreditCard} onUpdate={updateCreditCard} onDelete={deleteCreditCard} onPayBill={payCreditCardBill} onAdjustBalance={adjustCreditCardBalance} onTransferToBank={transferCardToBank} fetchCardHistory={fetchCardHistory} />
          )}

          {borrowingOpen && (
            <BorrowingPage state={state} onAdd={addBorrowing} onUpdate={updateBorrowing} onDelete={deleteBorrowing} onPayment={recordBorrowingPayment} onAddCategory={addCategory} onClose={() => setBorrowingOpen(false)} initialAddOpen={borrowingAddOnOpen} onSwipeProgress={setSwipePct} />
          )}

          {projectsOpen && (
            <ProjectsListPage
              userId={session.user.id}
              userName={userName}
              onClose={() => { setProjectsOpen(false); setProjectsAddOnOpen(false) }}
              onSwipeProgress={setSwipePct}
              initialAddOpen={projectsAddOnOpen}
            />
          )}

          {HOUSEHOLD_ENABLED && householdOpen && (
            <HouseholdBoundary onClose={() => { setSwipePct(0); setHouseholdOpen(false) }}>
              <HouseholdPage
                userName={userName}
                guest={guest}
                onClose={() => { setHouseholdOpen(false); void householdBell.reload() }}
                onSwipeProgress={setSwipePct}
                onSaveGuest={() => { setHouseholdOpen(false); setGuestSaveOpen(true) }}
              />
            </HouseholdBoundary>
          )}

          {eventsListOpen && (
            <EventsListPage
              state={state}
              onClose={() => { setEventsListOpen(false); setEventsAddOnOpen(false); setEventDetailId(null) }}
              onSwipeProgress={setSwipePct}
              initialAddOpen={eventsAddOnOpen}
              initialEventId={eventDetailId}
              onAddEvent={() => { setEventEditing(null); setEventFormOpen(true) }}
              onEditEvent={ev => { setEventEditing(ev); setEventFormOpen(true) }}
              onLinkMore={id => setLinkExpensesForId(id)}
              onEditTransaction={t => { setEventsListOpen(false); setEventDetailId(null); setDashEditTx(t); setTxnsOpen(true) }}
              onUpdateEvent={updateEvent}
              onDeleteEvent={deleteEvent}
              onSave={handleSave}
              onAddCategory={addCategory}
              eventLedger={eventLedger}
            />
          )}

          {savingsOpen && (
            <SavingsPage
              state={state}
              onClose={() => { setSavingsOpen(false); setSavingsAddOnOpen(false) }}
              onAdd={addSavings}
              onUpdate={updateSavings}
              onDelete={deleteSavings}
              onRecordContribution={recordContribution}
              onUpdateValue={updateSavingsValue}
              onRecordPayout={recordSavingsPayout}
              onRevertPayout={revertSavingsPayout}
              onAddCategory={addCategory}
              startAdd={savingsAddOnOpen}
            />
          )}

          {catsOpen && (
            <CategoriesPage
              state={state}
              onClose={() => setCatsOpen(false)}
              onAddGroup={addGroup}
              onUpdateGroup={updateGroup}
              onDeleteGroup={deleteGroup}
              onToggleGroupVisibility={toggleGroupVisibility}
              onAddCategory={addCategory}
              onUpdateCategory={updateCategory}
              onDeleteCategory={deleteCategory}
              onToggleCategoryVisibility={toggleCategoryVisibility}
            />
          )}

          {mastersOpen && (
            <MastersPage
              state={state}
              onClose={() => setMastersOpen(false)}
              onSwipeProgress={setSwipePct}
              onAddMaster={async form => { await addMaster(form) }}
              onUpdateMaster={updateMaster}
              onDeleteMaster={deleteMaster}
              onFetchSpend={fetchMasterSpend}
            />
          )}

          {analyticsOpen && (
            <AnalyticsPage key={analyticsKey}
              state={state} d={d} userId={session.user.id} allTransactionsLoaded={allTransactionsLoaded} onClose={() => { setAnalyticsOpen(false); setKakeiboReviewCycle(null); setKakeiboOpenGoal(false); setAnalyticsTrendDate(null); setAnalyticsTab(null) }} onUpdateSettings={updateSettings}
              initialTrendDate={analyticsTrendDate ?? undefined}
              initialTab={(kakeiboReviewCycle || kakeiboOpenGoal) && kakeibo.available ? 'kakeibo' : analyticsTab ?? undefined}
              kakeiboTab={kakeibo.available ? (
                <KakeiboBoundary>
                  <KakeiboTab
                    kakeibo={kakeibo} state={state} userId={session.user.id} allTransactionsLoaded={allTransactionsLoaded}
                    suggestedGoal={kakeiboSuggestedGoal}
                    autopilotEnabled={state.settings.autopilot_enabled ?? false}
                    onAiUsed={(n, pct, enf) => updateSettings(aiUsagePatch(n, pct, enf))}
                    initialCycleStart={kakeiboReviewCycle}
                    initialGoalOpen={kakeiboOpenGoal}
                  />
                </KakeiboBoundary>
              ) : undefined}
            />
          )}

          {cashflowOpen && (
            <CashFlowForecastPage state={state} d={d} onClose={() => setCashflowOpen(false)} onSetup={() => setCashflowSetupOpen(true)} onSwipeProgress={setSwipePct} onAddPlannedExpense={addPlannedExpense} onUpdatePlannedExpense={updatePlannedExpense} onDeletePlannedExpense={deletePlannedExpense} onAddCategory={addCategory} onUpdateForecastSettings={updateForecastSettings} onRecordIncome={() => { setSheetDefaultType('income'); setSheetDefaultCategoryId(state.settings.primary_income_category_id || null); setSheetOpen(true) }} />
          )}

          {cashflowSetupOpen && <CashFlowForecastSetup open onClose={() => setCashflowSetupOpen(false)} state={state} onUpdateSettings={updateSettings} onUpdateForecastSettings={updateForecastSettings} />}

          <DailyReflectionSheet
            open={reflectionOpen}
            onClose={() => setReflectionOpen(false)}
            state={state}
            d={d}
            mode={reflectionMode}
            onGoalContribution={async (goalId, amount) => { await addGoalSavings(goalId, amount, 'daily_challenge') }}
            onSeeDetails={date => { setReflectionOpen(false); setAnalyticsTrendDate(date); setAnalyticsOpen(true) }}
          />

          {layoutOpen && (
            <DashboardLayoutPage
              sections={dashboardSections}
              settings={state.settings}
              categories={state.categories}
              budgetStrategy={state.budget_strategy_settings.budget_strategy}
              onUpdate={async (sections) => { await updateSettings({ dashboard_sections: sections }) }}
              onClose={() => setLayoutOpen(false)}
            />
          )}
        </div>

        <NotificationsSheet
          open={notificationsOpen}
          onClose={() => setNotificationsOpen(false)}
          pendingInvites={projectsSummary.pendingInvites}
          sharedProjects={projectsSummary.sharedProjects}
          onAccept={projectsSummary.acceptInvite}
          onDecline={projectsSummary.declineInvite}
          onViewProject={() => { setNotificationsOpen(false); setProjectsOpen(true) }}
          showReflection={showReflectionBanner}
          onReflection={() => { setReflectionMode('today'); setReflectionOpen(true); recordReflection(todayStr) }}
          showYesterdayRecap={showYesterdayRecap}
          onYesterdayRecap={() => { setReflectionMode('yesterday'); setReflectionOpen(true); snoozeNotif(yesterdayRecapAlertId, 'permanent') }}
          onDismissBanner={id => snoozeNotif(id, 'permanent')}
          reflectionAlertId={reflectionAlertId}
          yesterdayRecapAlertId={yesterdayRecapAlertId}
          notifications={notifications}
          onSnoozeNotification={snoozeNotif}
          onNavigate={onNavigateNotification}
          onClearAll={clearAllAlerts}
          eventSuggestion={suggestionInBell ? eventSuggestion.suggestion : null}
          onEventSuggestion={openSuggestionReview}
          onDismissEventSuggestion={() => { eventSuggestion.dismiss(); setSuggestionUndoOpen(true) }}
          householdCount={householdBell.items.length}
          householdSlot={
            <HouseholdBellItems
              items={householdBell.items}
              householdName={householdBell.householdName}
              onOpen={() => {
                householdBell.dismiss(householdBell.items.map(i => i.memberId))
                setNotificationsOpen(false)
                setHouseholdOpen(true)
              }}
              onDismiss={id => householdBell.dismiss([id])}
            />
          }
          kakeiboCount={kakeibo.bell.length}
          kakeiboSlot={
            <KakeiboBoundary>
              <KakeiboBellItems
                items={kakeibo.bell}
                firstReview={isFirstReview(kakeibo.records)}
                onOpen={item => {
                  setNotificationsOpen(false)
                  if (item.type === 'review') setKakeiboReviewCycle(item.record.cycle_start)
                  else setKakeiboOpenGoal(true)
                  setAnalyticsOpen(true)
                }}
              />
            </KakeiboBoundary>
          }
        />

        {settingsOpen && (
          <SettingsPage
            accent={accent} dark={dark} layout={layout}
            incomePattern={state.settings.income_pattern ?? 'monthly'}
            salaryDate={state.settings.salary_date}
            monthlySalary={state.settings.monthly_salary ?? null}
            weeklyIncome={state.settings.weekly_income ?? null}
            incomeDay={state.settings.income_day ?? null}
            averageDailyIncome={state.settings.average_daily_income ?? null}
            workingDaysPerWeek={state.settings.working_days_per_week ?? null}
            businessMonthlyDrawings={state.settings.business_monthly_drawings ?? null}
            historicalDailyIncome={historicalIncome}
            trackCreditCards={state.settings.track_credit_cards ?? false}
            trackBorrowings={state.settings.track_borrowings ?? true}
            trackSavings={state.settings.track_savings ?? false}
            emergencyTargetMonths={state.settings.emergency_target_months ?? 3}
            onEmergencyTargetMonths={v => updateSettings({ emergency_target_months: v })}
            trackProjects={state.settings.track_projects ?? false}

            trackAaSync={state.settings.track_aa_sync ?? false}
            budgetStrategyEnabled={state.budget_strategy_settings.budget_strategy !== 'none'}
            challengeEnabled={state.settings.challenge_enabled ?? false}
            autopilotEnabled={state.settings.autopilot_enabled ?? false}
            aiUsagePct={state.settings.ai_usage_pct ?? 0}
            // Whether the token budget currently blocks. Mirrored from the
            // server's `enforcing` flag on the last AI response — the client
            // must not infer it, and while measuring, reaching 100% must not
            // claim Mint has stopped.
            aiUsageEnforcing={state.settings.ai_usage_enforcing ?? false}
            aiRequestsResetAt={state.settings.ai_requests_reset_at ?? null}
            notificationsEnabled={state.settings.notifications_enabled ?? false}
            notifyDailyReminder={state.settings.notify_daily_reminder ?? true}
            notifyBudgetAlert={state.settings.notify_budget_alert ?? true}
            notifyCommitments={state.settings.notify_commitments ?? true}
            notifyWeeklySummary={state.settings.notify_weekly_summary ?? true}
            notifyEveningRecap={state.settings.notify_evening_recap ?? true}
            onAccent={setAccent} onDark={setDarkManual} onLayout={setLayout}
            onIncomePattern={v => updateSettings({ income_pattern: v })}
            onSalaryDate={v => updateSettings({ salary_date: v })}
            onMonthlySalary={v => updateSettings({ monthly_salary: v })}
            onIncomeSettings={patch => updateSettings(patch as Partial<typeof state.settings>)}
            onTrackCreditCards={v => updateSettings({ track_credit_cards: v })}
            onTrackBorrowings={v => updateSettings({ track_borrowings: v })}
            onTrackSavings={v => updateSettings({ track_savings: v })}
            onTrackProjects={v => updateSettings({ track_projects: v })}
            onTrackAaSync={v => updateSettings({ track_aa_sync: v })}
            onOpenAaSync={() => setAaSyncOpen(true)}
            onBudgetStrategy={v => { updateBudgetStrategySettings({ budget_strategy: v ? 'balanced' : 'none' }); if (v) setBudgetStrategySheetOpen(true) }}
            onChallengeEnabled={v => updateSettings({ challenge_enabled: v })}
            onAutopilot={v => updateSettings({ autopilot_enabled: v })}
            guest={guest}
            onSaveGuest={() => setGuestSaveOpen(true)}
            onNotificationsEnabled={v => updateSettings({ notifications_enabled: v })}
            onNotifyDailyReminder={v => updateSettings({ notify_daily_reminder: v })}
            onNotifyBudgetAlert={v => updateSettings({ notify_budget_alert: v })}
            onNotifyCommitments={v => updateSettings({ notify_commitments: v })}
            onNotifyWeeklySummary={v => updateSettings({ notify_weekly_summary: v })}
            onNotifyEveningRecap={v => updateSettings({ notify_evening_recap: v })}
            notifySavingsChallenge={SAVINGS_CHALLENGE_ENABLED ? (state.settings.notify_savings_challenge ?? true) : undefined}
            onNotifySavingsChallenge={SAVINGS_CHALLENGE_ENABLED ? v => updateSettings({ notify_savings_challenge: v }) : undefined}
            onDashboardLayout={() => setLayoutOpen(true)}
            onExportData={() => exportAllData(session.user.id, session.user.email ?? undefined)}
            onClose={() => setSettingsOpen(false)}
            onSwipeProgress={setSwipePct}
            tourHighlight={tourOpen}
          />
        )}

        <ConnectBankSheet
          open={aaSyncOpen}
          onClose={() => setAaSyncOpen(false)}
          userId={session.user.id}
          onOpenAccountLinkReview={() => setAccountLinkReviewOpen(true)}
          onOpenDedupReview={() => setDedupReviewOpen(true)}
        />

        <AccountLinkReviewSheet
          open={accountLinkReviewOpen}
          onClose={() => setAccountLinkReviewOpen(false)}
          accounts={state.accounts}
          onLinked={() => { drainSyncPromotion(); refetchAaLinkedAccounts() }}
        />

        <DedupReviewSheet
          open={dedupReviewOpen}
          onClose={() => { setDedupReviewOpen(false); refetchAaReviewCount() }}
          userId={session.user.id}
          categories={state.categories}
          onResolved={refetchAccountsAndRecentTransactions}
        />

        <OfflineReviewSheet
          open={offlineReviewOpen}
          onClose={() => setOfflineReviewOpen(false)}
          queue={offlineQueue}
          state={state}
          online={online}
          onSaveAll={saveOfflineTransactions}
          onDiscard={discardOfflineTransaction}
        />

        <ImportStatementSheet
          open={importStatementOpen}
          onClose={() => setImportStatementOpen(false)}
          userId={session.user.id}
          state={state}
          onAddCategory={addCategory}
          onUpdateTransaction={updateTransaction}
          onResolved={refetchAccountsAndRecentTransactions}
          onUpdateSettings={updateSettings}
        />

        <BudgetStrategySheet
          open={budgetStrategySheetOpen}
          onClose={() => setBudgetStrategySheetOpen(false)}
          budgetStrategy={state.budget_strategy_settings.budget_strategy}
          customNeedsPct={state.budget_strategy_settings.custom_needs_pct}
          customWantsPct={state.budget_strategy_settings.custom_wants_pct}
          customSavingsPct={state.budget_strategy_settings.custom_savings_pct}
          budgetStrategyBase={state.budget_strategy_settings.budget_strategy_base}
          onBudgetStrategyBase={v => updateBudgetStrategySettings({ budget_strategy_base: v })}
          onBudgetStrategy={async (strategy, customPcts) => {
            const patch: Partial<typeof state.budget_strategy_settings> = { budget_strategy: strategy }
            if (customPcts) {
              patch.custom_needs_pct = customPcts.needs
              patch.custom_wants_pct = customPcts.wants
              patch.custom_savings_pct = customPcts.savings
            }
            await updateBudgetStrategySettings(patch)
          }}
          onMapCategories={() => { setBudgetStrategySheetOpen(false); setStrategyMapperOpen(true) }}
        />

        <CategoryBucketMapper
          open={strategyMapperOpen}
          onClose={() => setStrategyMapperOpen(false)}
          categories={state.categories}
          groups={state.groups}
          onUpdateBucket={updateCategoryBucket}
        />

        {profileOpen && <ProfileSheet open={profileOpen} user={session.user} onClose={() => setProfileOpen(false)} />}
        {plantSheetOpen && <PlantPage open={plantSheetOpen} onClose={() => setPlantSheetOpen(false)} state={state} d={d} dark={dark} onToggleTheme={() => setDarkManual(v => !v)} userName={userName} userEmail={userEmail} synced={usingSupabase} onSignOut={handleSignOut} onSwipeProgress={setSwipePct} />}

        {adminOpen && <AdminPage open={adminOpen} onClose={() => setAdminOpen(false)} onSwipeProgress={setSwipePct} />}

        {growOpen && <GrowPage open={growOpen} onClose={() => setGrowOpen(false)} state={state} d={d} challenge={challenge} insights={growInsights} onUpdateSettings={updateSettings} onOpenSalaryDateEdit={() => setBudgetEditOpen(true)} onOpenPlant={() => setPlantSheetOpen(true)} onOpenAchievements={() => setAchievementsOpen(true)} onOpenHabits={() => setHabitsOpen(true)} onGoalContribution={async (goalId, amount) => { await addGoalSavings(goalId, amount, 'daily_challenge') }} onRecordReflection={recordReflection} onRecordHabitCompletion={recordHabitCompletion} onOpenChat={msg => { setPendingChatMessage(msg); setChatOpen(true) }} dark={dark} onToggleTheme={() => setDarkManual(v => !v)} userName={userName} userEmail={userEmail} synced={usingSupabase} onSignOut={handleSignOut} onSwipeProgress={setSwipePct} />}

        {emergencyFundOpen && (
          <EmergencyFundPage
            open={emergencyFundOpen}
            onClose={() => setEmergencyFundOpen(false)}
            state={state}
            onChange={changeEmergencyFund}
            fetchLedger={fetchEmergencyLedger}
            onOpenExpense={t => { setEmergencyFundOpen(false); setDashEditTx(t); setTxnsOpen(true) }}
            onSwipeProgress={setSwipePct}
            target={emergencyTarget.target}
            actualBalance={d.actualBalance}
            targetError={emergencyTarget.error}
            onReloadTarget={emergencyTarget.reload}
            onTargetMonths={m => updateSettings({ emergency_target_months: m })}
          />
        )}
        {SAVINGS_CHALLENGE_ENABLED && challengeCreateOpen && (
          <ChallengeCreateSheet
            open={challengeCreateOpen}
            onClose={() => setChallengeCreateOpen(false)}
            onCreate={createChallenge}
            onCreated={g => { setChallengeCreateOpen(false); setChallengePageId(g.id) }}
            notificationsEnabled={state.settings.notifications_enabled ?? false}
          />
        )}
        {SAVINGS_CHALLENGE_ENABLED && challengePageId && (() => {
          // Read from state.goals each render, so current_saved and settings stay live;
          // an archived or deleted challenge leaves state.goals and the page closes.
          const challengePageGoal = state.goals.find(g => g.id === challengePageId)
          return challengePageGoal ? (
          <SavingsChallengePage
            key={challengePageGoal.id}
            open
            goal={challengePageGoal}
            onClose={() => setChallengePageId(null)}
            onSwipeProgress={setSwipePct}
            fetchCells={fetchChallengeCells}
            onComplete={completeChallengeCells}
            onUndo={undoChallengeCell}
            onUpdate={updateChallenge}
            onDelete={deleteGoal}
            notificationsEnabled={state.settings.notifications_enabled ?? false}
          />
          ) : null
        })()}
        {achievementsOpen && <AchievementsPage open={achievementsOpen} onClose={() => setAchievementsOpen(false)} state={state} onSwipeProgress={setSwipePct} />}

        {habitsOpen && <HabitsPage open={habitsOpen} onClose={() => setHabitsOpen(false)} state={state} onAddHabit={async (form) => { await addHabit(form) }} onSetHabitStatus={setHabitStatus} onSwipeProgress={setSwipePct} />}

        {newlyUnlockedAchievements.length > 0 && (
          <AchievementUnlockToast
            achievement={newlyUnlockedAchievements[0]}
            onDismiss={() => dismissAchievementToast(newlyUnlockedAchievements[0].id)}
          />
        )}

        {/* Daily Challenge → Goal Contribution modal */}
        <BottomSheet open={!!challengeWin} onClose={() => setChallengeWin(null)} zIndex={500}>
          {challengeWin && (() => {
            const activeGoals = state.goals.filter(g => g.is_active && g.current_saved < g.goal_amount && acceptsFreeformContribution(g))
            const inputAmt = evaluateAmountExpression(challengeWinInput)
            const validAmt = inputAmt !== null && inputAmt > 0 ? Math.round(inputAmt) : Math.round(challengeWin.amount)
            return (
              <>
                <div style={{ textAlign: 'center', marginBottom: 18 }}>
                  <div style={{ font: '800 20px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em', marginBottom: 6 }}>
                    Great job today!
                  </div>
                  <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted, lineHeight: 1.5 }}>
                    You stayed{' '}
                    <span style={{ color: c.good, fontWeight: 700 }}>{fmt(Math.round(challengeWin.amount))}</span>{' '}
                    below today's target.
                  </div>
                </div>

                {/* Editable amount */}
                <div style={{ marginBottom: 16 }}>
                  <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 8 }}>Amount to contribute</div>
                  <div style={{ position: 'relative' }}>
                    <span style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', font: '700 14px Plus Jakarta Sans', color: c.muted, pointerEvents: 'none' }}>₹</span>
                    <input
                      ref={challengeWinRef}
                      type="text" inputMode="decimal"
                      value={challengeWinInput}
                      onChange={e => setChallengeWinInput(sanitizeAmountInput(e.target.value))}
                      onFocus={e => { selectOnFocus(e.target); setChallengeWinFocused(true) }}
                      onBlur={e => {
                        setChallengeWinFocused(false)
                        const r = evaluateAmountExpression(e.target.value)
                        setChallengeWinInput(r === null ? '' : String(Math.round(r)))
                      }}
                      onKeyDown={e => {
                        if (e.key !== 'Enter') return
                        const r = evaluateAmountExpression(e.currentTarget.value)
                        setChallengeWinInput(r === null ? '' : String(Math.round(r)))
                      }}
                      style={{
                        width: '100%', boxSizing: 'border-box',
                        background: c.surface2, border: `1.5px solid ${c.faint}`,
                        borderRadius: 11, padding: '11px 12px 11px 28px',
                        font: '700 16px Plus Jakarta Sans', color: c.ink, outline: 'none',
                      }}
                    />
                  </div>
                  {challengeWinFocused && <AmountOperatorRow inputRef={challengeWinRef} onChange={setChallengeWinInput} />}
                </div>

                {activeGoals.length > 0 ? (
                  <>
                    <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 10 }}>
                      Add to a goal
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
                      {activeGoals.slice(0, 4).map(goal => {
                        const cfg = { purchase: '#EF4444', savings: '#10B981', event: '#F59E0B', savings_challenge: '#10B981' }[goal.goal_type]
                        return (
                          <button
                            key={goal.id}
                            onClick={async () => {
                              await addGoalSavings(goal.id, validAmt, 'daily_challenge')
                              setChallengeWin(null)
                            }}
                            style={{
                              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                              background: cfg + '10', border: `1.5px solid ${cfg}30`,
                              borderRadius: 14, padding: '12px 16px',
                              font: '700 14px Plus Jakarta Sans', color: c.ink,
                              cursor: 'pointer', textAlign: 'left',
                            }}
                          >
                            <span>{goal.name}</span>
                            <span style={{ font: '700 13px Plus Jakarta Sans', color: cfg }}>
                              +{fmt(validAmt)}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </>
                ) : (
                  <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted, marginBottom: 14, lineHeight: 1.5, textAlign: 'center' }}>
                    Create your first goal to turn good habits into progress.
                  </div>
                )}
                <button
                  onClick={() => setChallengeWin(null)}
                  style={{ width: '100%', background: c.surface2, color: c.muted, border: 'none', borderRadius: 14, padding: '12px', font: '700 13px Plus Jakarta Sans', cursor: 'pointer' }}
                >
                  Not Now
                </button>
              </>
            )
          })()}
        </BottomSheet>

        {guest && (<>
          <BottomSheet open={guestSavePromptOpen} onClose={() => setGuestSavePromptOpen(false)} showHelpButton={false} zIndex={205}>
            <div style={{ padding: '0 4px 16px' }}>
              <div style={{ font: '800 18px Plus Jakarta Sans', color: c.ink, marginBottom: 6 }}>First expense saved</div>
              <div style={{ font: '600 13px Plus Jakarta Sans', color: c.sub, lineHeight: 1.55, marginBottom: 16 }}>
                If this browser loses your guest session, you may lose access to your entries. Save your account to keep access across sessions and devices.
              </div>
              <button
                onClick={() => { setGuestSavePromptOpen(false); setGuestSaveOpen(true) }}
                style={{ width: '100%', border: 'none', borderRadius: 12, padding: 13, background: c.accent, color: '#fff', font: '700 14px Plus Jakarta Sans', cursor: 'pointer' }}
              >
                Save now
              </button>
              <button
                onClick={() => setGuestSavePromptOpen(false)}
                style={{ display: 'block', margin: '12px auto 0', background: 'none', border: 'none', color: c.muted, font: '600 13px Plus Jakarta Sans', cursor: 'pointer' }}
              >
                Later
              </button>
            </div>
          </BottomSheet>
          <GuestMintSheet open={guestMintOpen} onClose={() => setGuestMintOpen(false)} onSave={() => { setGuestMintOpen(false); setGuestSaveOpen(true) }} />
          <GuestSaveSheet open={guestSaveOpen} userId={user.id} googleTaken={guestGoogleTaken} onClose={() => { setGuestSaveOpen(false); setGuestGoogleTaken(false) }} onSignInInstead={leaveGuestToSignIn} />
        </>)}
        {dialogNode}
      </div>
    </ThemeContext.Provider>
  )
}
