import { useState, useRef, useEffect } from 'react'
import { EMERGENCY_TARGET_MONTH_OPTIONS } from '@/lib/emergency-fund'
import { useTheme } from '@/lib/theme-context'
import { usageTone } from '@/lib/aiUsage'
import { ACCENT_OPTIONS } from '@/lib/tokens'
import type { IncomePattern, Layout } from '@/types'
import { requestAndSubscribe, unsubscribeFromPush, getPermissionState, isPushSupported } from '@/lib/notifications'
import { INCOME_PATTERN_OPTIONS } from '@/lib/income-pattern'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { selectOnFocus } from '@/lib/utils'
import { AmountOperatorRow } from './AmountOperatorRow'

interface SettingsPageProps {
  accent: string
  dark: boolean
  layout: Layout
  incomePattern: IncomePattern
  salaryDate: number | null
  monthlySalary: number | null
  weeklyIncome: number | null
  incomeDay: number | null
  averageDailyIncome: number | null
  workingDaysPerWeek: number | null
  businessMonthlyDrawings: number | null
  historicalDailyIncome: number | null
  trackCreditCards: boolean
  trackBorrowings: boolean
  trackSavings: boolean
  /** settings.emergency_target_months — 3 | 6 | 12. */
  emergencyTargetMonths: number
  onEmergencyTargetMonths: (months: number) => void
  trackProjects: boolean
  trackAaSync: boolean
  budgetStrategyEnabled: boolean
  challengeEnabled: boolean
  autopilotEnabled: boolean
  aiUsagePct: number
  aiUsageEnforcing: boolean
  aiRequestsResetAt: string | null
  notificationsEnabled: boolean
  notifyDailyReminder: boolean
  notifyBudgetAlert: boolean
  notifyCommitments: boolean
  notifyWeeklySummary: boolean
  notifyEveningRecap: boolean
  onAccent: (v: string) => void
  onDark: (v: boolean) => void
  onLayout: (v: Layout) => void
  onIncomePattern: (v: IncomePattern) => Promise<void>
  onSalaryDate: (v: number | null) => Promise<void>
  onMonthlySalary: (v: number | null) => Promise<void>
  onIncomeSettings: (patch: Record<string, unknown>) => Promise<void>
  onTrackCreditCards: (v: boolean) => Promise<void>
  onTrackBorrowings: (v: boolean) => Promise<void>
  onTrackSavings: (v: boolean) => Promise<void>
  onTrackProjects: (v: boolean) => Promise<void>
  onTrackAaSync: (v: boolean) => Promise<void>
  onOpenAaSync: () => void
  onBudgetStrategy: (v: boolean) => void
  onChallengeEnabled: (v: boolean) => Promise<void>
  onAutopilot: (v: boolean) => Promise<void>
  /** Guest mode: AI and shared projects need a saved account (the server refuses them too). */
  guest?: boolean
  onSaveGuest?: () => void
  onNotificationsEnabled: (v: boolean) => Promise<void>
  onNotifyDailyReminder: (v: boolean) => Promise<void>
  onNotifyBudgetAlert: (v: boolean) => Promise<void>
  onNotifyCommitments: (v: boolean) => Promise<void>
  onNotifyWeeklySummary: (v: boolean) => Promise<void>
  onNotifyEveningRecap: (v: boolean) => Promise<void>
  /** Savings Challenge reminders (global switch). Both absent → the row is hidden (VITE_SAVINGS_CHALLENGE off). */
  notifySavingsChallenge?: boolean
  onNotifySavingsChallenge?: (v: boolean) => Promise<void>
  onDashboardLayout: () => void
  onExportData: () => Promise<void>
  onClose: () => void
  onSwipeProgress?: (pct: number) => void
  tourHighlight?: boolean
}

export function SettingsPage({ accent, dark, layout, incomePattern, salaryDate, monthlySalary, weeklyIncome, incomeDay, averageDailyIncome, workingDaysPerWeek, businessMonthlyDrawings, historicalDailyIncome, trackCreditCards, trackBorrowings, trackSavings, emergencyTargetMonths, onEmergencyTargetMonths, trackProjects, trackAaSync, budgetStrategyEnabled, challengeEnabled, autopilotEnabled, aiUsagePct, aiUsageEnforcing, aiRequestsResetAt, notificationsEnabled, notifyDailyReminder, notifyBudgetAlert, notifyCommitments, notifyWeeklySummary, notifyEveningRecap, onAccent, onDark, onLayout, onIncomePattern, onSalaryDate, onMonthlySalary, onIncomeSettings, onTrackCreditCards, onTrackBorrowings, onTrackSavings, onTrackProjects, onTrackAaSync, onOpenAaSync, onBudgetStrategy, onChallengeEnabled, onAutopilot, onNotificationsEnabled, onNotifyDailyReminder, onNotifyBudgetAlert, onNotifyCommitments, onNotifyWeeklySummary, onNotifyEveningRecap, notifySavingsChallenge, onNotifySavingsChallenge, onDashboardLayout, onExportData, onClose, onSwipeProgress, tourHighlight, guest = false, onSaveGuest }: SettingsPageProps) {
  const c = useTheme()
  const [salaryInput, setSalaryInput] = useState(String(salaryDate || ''))
  const [salaryAmountInput, setSalaryAmountInput] = useState(monthlySalary != null ? String(monthlySalary) : '')
  const [weeklyIncomeInput, setWeeklyIncomeInput] = useState(weeklyIncome != null ? String(weeklyIncome) : '')
  const [incomeDayInput, setIncomeDayInput] = useState(incomeDay ?? 5)
  const [avgDailyInput, setAvgDailyInput] = useState(averageDailyIncome != null ? String(averageDailyIncome) : '')
  const [workingDaysInput, setWorkingDaysInput] = useState(workingDaysPerWeek ?? 6)
  const [businessDrawingsInput, setBusinessDrawingsInput] = useState(businessMonthlyDrawings != null ? String(businessMonthlyDrawings) : '')
  const salaryAmountRef = useRef<HTMLInputElement | null>(null)
  const weeklyIncomeRef = useRef<HTMLInputElement | null>(null)
  const avgDailyRef = useRef<HTMLInputElement | null>(null)
  const businessDrawingsRef = useRef<HTMLInputElement | null>(null)
  const [salaryAmountFocused, setSalaryAmountFocused] = useState(false)
  const [weeklyIncomeFocused, setWeeklyIncomeFocused] = useState(false)
  const [avgDailyFocused, setAvgDailyFocused] = useState(false)
  const [businessDrawingsFocused, setBusinessDrawingsFocused] = useState(false)
  const [savingSalary, setSavingSalary] = useState(false)
  const [savingIncomeSettings, setSavingIncomeSettings] = useState(false)
  const [notifLoading, setNotifLoading] = useState(false)
  const [notifError, setNotifError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const permState = getPermissionState()
  const pushSupported = isPushSupported()

  const handleEnableNotifications = async () => {
    setNotifLoading(true)
    setNotifError(null)
    const result = await requestAndSubscribe()
    if (result === 'subscribed') {
      await onNotificationsEnabled(true)
    } else if (result === 'denied') {
      setNotifError('Permission denied. Enable notifications in your browser settings.')
    } else if (result === 'unsupported') {
      setNotifError('Push notifications are not supported on this device/browser.')
    } else {
      setNotifError('Something went wrong. Please try again.')
    }
    setNotifLoading(false)
  }

  const handleDisableNotifications = async () => {
    setNotifLoading(true)
    await unsubscribeFromPush()
    await onNotificationsEnabled(false)
    setNotifLoading(false)
  }

  const handleExportData = async () => {
    setExporting(true)
    setExportError(null)
    try {
      await onExportData()
    } catch (_) {
      setExportError('Something went wrong. Please try again.')
    }
    setExporting(false)
  }

  const handleSalarySave = async () => {
    const v = parseInt(salaryInput)
    const val = (!salaryInput || isNaN(v)) ? null : Math.min(31, Math.max(1, v))
    const amt = evaluateAmountExpression(salaryAmountInput)
    const salaryAmt = (!salaryAmountInput || amt === null) ? null : Math.round(amt)
    setSavingSalary(true)
    try {
      await onSalaryDate(val)
      await onMonthlySalary(salaryAmt)
    } catch (_) {}
    setSavingSalary(false)
  }

  const rowStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '12px 0', borderBottom: `1px solid ${c.faint}`,
  }
  const labelStyle: React.CSSProperties = {
    font: '600 13px Plus Jakarta Sans', color: c.ink,
  }
  const sectionLabel: React.CSSProperties = {
    font: '700 11px Plus Jakarta Sans', color: c.muted,
    letterSpacing: '0.06em', textTransform: 'uppercase',
    padding: '14px 0 6px',
  }

  // ── Swipe-back gesture ───────────────────────────────────────────
  const [dragX, setDragX] = useState(0)
  const [closing, setClosing] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [entryPlayed, setEntryPlayed] = useState(false)
  const dragXRef = useRef(0)
  const gestureRef = useRef<{ startX: number; startY: number; lastX: number; lastT: number } | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const W = typeof window !== 'undefined' ? window.innerWidth : 400

  useEffect(() => {
    const t = setTimeout(() => setEntryPlayed(true), 360)
    return () => clearTimeout(t)
  }, [])

  // Lock whatever is behind this full-screen page (no ghost scrollbar / background scroll).
  useEffect(() => {
    const prevBody = document.body.style.overflow
    const prevHtml = document.documentElement.style.overflow
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevBody
      document.documentElement.style.overflow = prevHtml
    }
  }, [])

  // Cancel an in-flight close timer if this instance unmounts first (e.g. the tour closes it).
  useEffect(() => {
    return () => { if (closeTimerRef.current) clearTimeout(closeTimerRef.current) }
  }, [])

  const triggerClose = () => {
    // During the guided tour this page is driven by the tour, not the user —
    // the drawer's scrim carried the same guard.
    if (tourHighlight) return
    setClosing(true)
    onSwipeProgress?.(1)
    closeTimerRef.current = setTimeout(() => { onSwipeProgress?.(0); onClose() }, 290)
  }

  const onTouchStart = (e: React.TouchEvent) => {
    if (closing || tourHighlight) return
    const t = e.touches[0]
    if (t.clientX > 28) return
    gestureRef.current = { startX: t.clientX, startY: t.clientY, lastX: t.clientX, lastT: Date.now() }
  }
  const onTouchMove = (e: React.TouchEvent) => {
    if (!gestureRef.current) return
    const t = e.touches[0]
    const dx = t.clientX - gestureRef.current.startX
    const dy = Math.abs(t.clientY - gestureRef.current.startY)
    if (dy > Math.abs(dx) + 5 && Math.abs(dx) < 15) {
      gestureRef.current = null; setDragX(0); onSwipeProgress?.(0); return
    }
    gestureRef.current = { ...gestureRef.current, lastX: t.clientX, lastT: Date.now() }
    const x = Math.max(0, dx)
    dragXRef.current = x
    setDragX(x)
    onSwipeProgress?.(x / W)
  }
  const onTouchEnd = (e: React.TouchEvent) => {
    if (!gestureRef.current) return
    const t = e.changedTouches[0]
    const dx = t.clientX - gestureRef.current.startX
    const dt = Date.now() - gestureRef.current.lastT
    const vx = dt > 0 ? (t.clientX - gestureRef.current.lastX) / dt : 0
    gestureRef.current = null
    if (dx > W * 0.38 || (dx > 50 && vx > 0.5)) {
      triggerClose()
    } else {
      setSnapping(true); setDragX(0); dragXRef.current = 0; onSwipeProgress?.(0)
      setTimeout(() => setSnapping(false), 300)
    }
  }
  const onTouchCancel = () => {
    if (!gestureRef.current) return
    gestureRef.current = null
    setSnapping(true); setDragX(0); dragXRef.current = 0; onSwipeProgress?.(0)
    setTimeout(() => setSnapping(false), 300)
  }

  return (
    <div
      data-tour="settings"
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}
      style={{
        position: 'fixed', inset: 0, zIndex: tourHighlight ? 603 : 200, background: c.bg,
        display: 'flex', flexDirection: 'column',
        overscrollBehavior: 'contain',
        fontFamily: '"Plus Jakarta Sans", sans-serif',
        willChange: 'transform',
        ...(closing
          ? { transform: 'translateX(100%)', transition: 'transform 0.28s cubic-bezier(0.32,0.72,0,1)', animation: 'none' }
          : dragX > 0
          ? { transform: `translateX(${dragX}px)`, animation: 'none', boxShadow: '-8px 0 24px rgba(0,0,0,0.18)' }
          : snapping
          ? { transform: 'translateX(0)', transition: 'transform 0.28s cubic-bezier(0.32,0.72,0,1)', animation: 'none' }
          : entryPlayed
          ? {}
          : { animation: 'slideInFromRight 0.32s cubic-bezier(0.32,0.72,0,1)' }),
      }}
    >
      {/* Header */}
      <div style={{
        padding: `calc(16px + env(safe-area-inset-top, 0px)) 16px 14px`,
        borderBottom: `1px solid ${c.faint}`,
        display: 'flex', alignItems: 'center', gap: 12,
        background: c.bg, flexShrink: 0,
      }}>
        <button
          onClick={triggerClose}
          style={{
            width: 36, height: 36, borderRadius: 999, border: 'none',
            background: c.surface2, cursor: 'pointer', color: c.ink,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}
        >
          <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, flex: 1, minWidth: 0 }}>
          <div style={{ width: 28, height: 28, borderRadius: 8, background: c.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ font: '800 17px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em' }}>Settings</div>
            <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted }}>Customize your dashboard</div>
          </div>
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflowY: dragX > 0 ? 'hidden' : 'auto', overscrollBehavior: 'contain' }}>
        <div style={{ padding: `4px 16px calc(32px + env(safe-area-inset-bottom, 0px))`, maxWidth: 540, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>

      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: '#3B82F6', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="3" width="7" height="7" rx="1" />
            <rect x="3" y="14" width="7" height="7" rx="1" />
            <rect x="14" y="14" width="7" height="7" rx="1" />
          </svg>
        </span>
        Dashboard
      </div>
      <div style={{ ...rowStyle, cursor: 'pointer' }} onClick={onDashboardLayout}>
        <div>
          <div style={labelStyle}>Dashboard Layout</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Reorder & show/hide sections</div>
        </div>
        <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke={c.muted} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
          <path d="M9 6l6 6-6 6" />
        </svg>
      </div>
      <div style={rowStyle}>
        <span style={labelStyle}>Card layout</span>
        <div style={{ display: 'flex', gap: 6 }}>
          {(['grid', 'carousel', 'list'] as Layout[]).map(l => (
            <button
              key={l}
              onClick={() => onLayout(l)}
              style={{
                padding: '5px 10px', borderRadius: 8, border: 'none', cursor: 'pointer',
                font: '700 11px Plus Jakarta Sans',
                background: layout === l ? c.accent : c.surface2,
                color: layout === l ? '#fff' : c.muted,
              }}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: c.accent, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="7" width="20" height="14" rx="2" />
            <path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2" />
            <line x1="12" y1="12" x2="12" y2="16" />
            <line x1="10" y1="14" x2="14" y2="14" />
          </svg>
        </span>
        Budget
      </div>

      {/* Income Pattern selector */}
      <div style={{ paddingBottom: 8, borderBottom: `1px solid ${c.faint}` }}>
        <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8 }}>Income pattern</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {INCOME_PATTERN_OPTIONS.map(opt => {
            const sel = incomePattern === opt.value
            return (
              <button
                key={opt.value}
                onClick={() => onIncomePattern(opt.value)}
                style={{
                  padding: '6px 10px', borderRadius: 8, border: 'none', cursor: 'pointer',
                  font: '700 11px Plus Jakarta Sans',
                  background: sel ? c.accent : c.surface2,
                  color: sel ? '#fff' : c.muted,
                  transition: 'all 0.15s',
                }}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Pattern-specific fields */}
      <div style={{ paddingBottom: 4, borderBottom: `1px solid ${c.faint}` }}>
        {/* Monthly */}
        {incomePattern === 'monthly' && (<>
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 8 }}>Salary credit date</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
            <input
              type="number"
              value={salaryInput}
              onChange={e => setSalaryInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleSalarySave()}
              placeholder="e.g. 28"
              min="1" max="31"
              style={{
                flex: 1, background: c.surface2, border: `1.5px solid ${c.faint}`,
                borderRadius: 11, padding: '11px 12px',
                font: '800 16px Plus Jakarta Sans', color: c.ink,
                outline: 'none', boxSizing: 'border-box',
              }}
            />
            <span style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, whiteSpace: 'nowrap' }}>of month</span>
          </div>
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 10 }}>Monthly salary</div>
          <input
            ref={salaryAmountRef}
            type="text"
            inputMode="decimal"
            value={salaryAmountInput}
            onChange={e => setSalaryAmountInput(sanitizeAmountInput(e.target.value))}
            onFocus={e => { selectOnFocus(e.target); setSalaryAmountFocused(true) }}
            onBlur={e => {
              setSalaryAmountFocused(false)
              const r = evaluateAmountExpression(e.target.value)
              setSalaryAmountInput(r === null ? '' : String(Math.round(r)))
            }}
            onKeyDown={e => e.key === 'Enter' && handleSalarySave()}
            placeholder="e.g. 50000"
            style={{
              width: '100%', boxSizing: 'border-box', background: c.surface2, border: `1.5px solid ${c.faint}`,
              borderRadius: 11, padding: '11px 12px',
              font: '800 16px Plus Jakarta Sans', color: c.ink,
              outline: 'none', marginBottom: 8,
            }}
          />
          {salaryAmountFocused && <AmountOperatorRow inputRef={salaryAmountRef} onChange={setSalaryAmountInput} />}
          <button
            onClick={handleSalarySave}
            disabled={savingSalary}
            style={{
              width: '100%', background: c.accent, color: '#fff', border: 'none',
              borderRadius: 11, padding: '11px', marginBottom: 14,
              font: '700 13px Plus Jakarta Sans',
              cursor: savingSalary ? 'not-allowed' : 'pointer', opacity: savingSalary ? 0.6 : 1,
            }}
          >
            {savingSalary ? 'Saving...' : 'Save Salary Details'}
          </button>
        </>)}

        {/* Weekly */}
        {incomePattern === 'weekly' && (<>
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 8 }}>Average weekly income</div>
          <input
            ref={weeklyIncomeRef}
            type="text"
            inputMode="decimal"
            value={weeklyIncomeInput}
            onChange={e => setWeeklyIncomeInput(sanitizeAmountInput(e.target.value))}
            onFocus={e => { selectOnFocus(e.target); setWeeklyIncomeFocused(true) }}
            onBlur={e => {
              setWeeklyIncomeFocused(false)
              const r = evaluateAmountExpression(e.target.value)
              setWeeklyIncomeInput(r === null ? '' : String(Math.round(r)))
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter') return
              const r = evaluateAmountExpression(e.currentTarget.value)
              setWeeklyIncomeInput(r === null ? '' : String(Math.round(r)))
            }}
            placeholder="e.g. 12000"
            style={{
              width: '100%', boxSizing: 'border-box', background: c.surface2, border: `1.5px solid ${c.faint}`,
              borderRadius: 11, padding: '11px 12px',
              font: '800 16px Plus Jakarta Sans', color: c.ink,
              outline: 'none', marginBottom: 8,
            }}
          />
          {weeklyIncomeFocused && <AmountOperatorRow inputRef={weeklyIncomeRef} onChange={setWeeklyIncomeInput} />}
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 10 }}>Income day</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => {
              const sel = incomeDayInput === i
              return (
                <button key={i} onClick={() => setIncomeDayInput(i)} style={{
                  padding: '6px 10px', borderRadius: 8, border: 'none', cursor: 'pointer',
                  font: '700 11px Plus Jakarta Sans',
                  background: sel ? c.accent : c.surface2,
                  color: sel ? '#fff' : c.muted,
                }}>
                  {d}
                </button>
              )
            })}
          </div>
          <button
            onClick={async () => {
              setSavingIncomeSettings(true)
              const wi = evaluateAmountExpression(weeklyIncomeInput)
              await onIncomeSettings({ weekly_income: wi !== null && wi > 0 ? Math.round(wi) : null, income_day: incomeDayInput })
              setSavingIncomeSettings(false)
            }}
            disabled={savingIncomeSettings}
            style={{
              width: '100%', background: c.accent, color: '#fff', border: 'none',
              borderRadius: 11, padding: '11px', marginBottom: 14,
              font: '700 13px Plus Jakarta Sans',
              cursor: savingIncomeSettings ? 'not-allowed' : 'pointer', opacity: savingIncomeSettings ? 0.6 : 1,
            }}
          >
            {savingIncomeSettings ? 'Saving...' : 'Save Income Details'}
          </button>
        </>)}

        {/* Variable */}
        {incomePattern === 'variable' && (<>
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 8 }}>Average daily income</div>
          <input
            ref={avgDailyRef}
            type="text"
            inputMode="decimal"
            value={avgDailyInput}
            onChange={e => setAvgDailyInput(sanitizeAmountInput(e.target.value))}
            onFocus={e => { selectOnFocus(e.target); setAvgDailyFocused(true) }}
            onBlur={e => {
              setAvgDailyFocused(false)
              const r = evaluateAmountExpression(e.target.value)
              setAvgDailyInput(r === null ? '' : String(Math.round(r)))
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter') return
              const r = evaluateAmountExpression(e.currentTarget.value)
              setAvgDailyInput(r === null ? '' : String(Math.round(r)))
            }}
            placeholder="e.g. 900"
            style={{
              width: '100%', boxSizing: 'border-box', background: c.surface2, border: `1.5px solid ${c.faint}`,
              borderRadius: 11, padding: '11px 12px',
              font: '800 16px Plus Jakarta Sans', color: c.ink,
              outline: 'none', marginBottom: 8,
            }}
          />
          {avgDailyFocused && <AmountOperatorRow inputRef={avgDailyRef} onChange={setAvgDailyInput} />}
          {historicalDailyIncome != null && historicalDailyIncome !== averageDailyIncome && (
            <div style={{ background: c.accentSoft, borderRadius: 11, padding: '10px 12px', marginBottom: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div>
                <div style={{ font: '600 11px Plus Jakarta Sans', color: c.accent }}>Based on your history</div>
                <div style={{ font: '800 15px Plus Jakarta Sans', color: c.ink }}>₹{historicalDailyIncome.toLocaleString('en-IN')}/day</div>
              </div>
              <button
                onClick={() => setAvgDailyInput(String(historicalDailyIncome))}
                style={{ background: c.accent, color: '#fff', border: 'none', borderRadius: 8, padding: '6px 12px', font: '700 12px Plus Jakarta Sans', cursor: 'pointer', flexShrink: 0 }}
              >
                Use this
              </button>
            </div>
          )}
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 10 }}>Working days per week</div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
            {[5, 6, 7].map(d => {
              const sel = workingDaysInput === d
              return (
                <button key={d} onClick={() => setWorkingDaysInput(d)} style={{
                  flex: 1, padding: '8px', borderRadius: 8, border: 'none', cursor: 'pointer',
                  font: '700 13px Plus Jakarta Sans',
                  background: sel ? c.accent : c.surface2,
                  color: sel ? '#fff' : c.muted,
                }}>
                  {d}
                </button>
              )
            })}
          </div>
          <button
            onClick={async () => {
              setSavingIncomeSettings(true)
              const adi = evaluateAmountExpression(avgDailyInput)
              await onIncomeSettings({ average_daily_income: adi !== null && adi > 0 ? Math.round(adi) : null, working_days_per_week: workingDaysInput })
              setSavingIncomeSettings(false)
            }}
            disabled={savingIncomeSettings}
            style={{
              width: '100%', background: c.accent, color: '#fff', border: 'none',
              borderRadius: 11, padding: '11px', marginBottom: 14,
              font: '700 13px Plus Jakarta Sans',
              cursor: savingIncomeSettings ? 'not-allowed' : 'pointer', opacity: savingIncomeSettings ? 0.6 : 1,
            }}
          >
            {savingIncomeSettings ? 'Saving...' : 'Save Income Details'}
          </button>
        </>)}

        {/* Business */}
        {incomePattern === 'business' && (<>
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 8, marginTop: 8 }}>Average monthly take home</div>
          <input
            ref={businessDrawingsRef}
            type="text"
            inputMode="decimal"
            value={businessDrawingsInput}
            onChange={e => setBusinessDrawingsInput(sanitizeAmountInput(e.target.value))}
            onFocus={e => { selectOnFocus(e.target); setBusinessDrawingsFocused(true) }}
            onBlur={e => {
              setBusinessDrawingsFocused(false)
              const r = evaluateAmountExpression(e.target.value)
              setBusinessDrawingsInput(r === null ? '' : String(Math.round(r)))
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter') return
              const r = evaluateAmountExpression(e.currentTarget.value)
              setBusinessDrawingsInput(r === null ? '' : String(Math.round(r)))
            }}
            placeholder="e.g. 30000"
            style={{
              width: '100%', boxSizing: 'border-box', background: c.surface2, border: `1.5px solid ${c.faint}`,
              borderRadius: 11, padding: '11px 12px',
              font: '800 16px Plus Jakarta Sans', color: c.ink,
              outline: 'none', marginBottom: 8,
            }}
          />
          {businessDrawingsFocused && <AmountOperatorRow inputRef={businessDrawingsRef} onChange={setBusinessDrawingsInput} />}
          <button
            onClick={async () => {
              setSavingIncomeSettings(true)
              const bd = evaluateAmountExpression(businessDrawingsInput)
              await onIncomeSettings({ business_monthly_drawings: bd !== null && bd > 0 ? Math.round(bd) : null })
              setSavingIncomeSettings(false)
            }}
            disabled={savingIncomeSettings}
            style={{
              width: '100%', background: c.accent, color: '#fff', border: 'none',
              borderRadius: 11, padding: '11px', marginBottom: 14,
              font: '700 13px Plus Jakarta Sans',
              cursor: savingIncomeSettings ? 'not-allowed' : 'pointer', opacity: savingIncomeSettings ? 0.6 : 1,
            }}
          >
            {savingIncomeSettings ? 'Saving...' : 'Save Income Details'}
          </button>
        </>)}
      </div>

      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: '#8B5CF6', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <line x1="4" y1="6" x2="20" y2="6" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="18" x2="20" y2="18" />
            <circle cx="8" cy="6" r="2" fill="#fff" stroke="none" />
            <circle cx="16" cy="12" r="2" fill="#fff" stroke="none" />
            <circle cx="10" cy="18" r="2" fill="#fff" stroke="none" />
          </svg>
        </span>
        Features
      </div>
      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Credit card tracking</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Track billing cycles & due dates</div>
        </div>
        <button
          onClick={() => onTrackCreditCards(!trackCreditCards)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: trackCreditCards ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: trackCreditCards ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>

      <div style={rowStyle}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <div style={labelStyle}>Lend & Borrow tracker</div>
            <div style={{ position: 'relative', display: 'inline-flex' }} className="info-tooltip-wrap">
              <svg viewBox="0 0 20 20" width={14} height={14} fill="none" stroke={c.muted} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" style={{ cursor: 'default', flexShrink: 0 }}>
                <circle cx="10" cy="10" r="8" />
                <line x1="10" y1="9" x2="10" y2="14" />
                <circle cx="10" cy="6.5" r="0.8" fill={c.muted} stroke="none" />
              </svg>
              <span style={{
                position: 'absolute', left: '50%', bottom: '120%',
                transform: 'translateX(-50%)',
                background: c.ink, color: c.surface,
                font: '600 10px Plus Jakarta Sans',
                borderRadius: 7, padding: '5px 9px',
                whiteSpace: 'nowrap', pointerEvents: 'none',
                opacity: 0, transition: 'opacity 0.15s',
                zIndex: 999,
              }} className="info-tooltip">
                Track money you lent to others or borrowed from them
              </span>
            </div>
          </div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Track money lent & borrowed</div>
        </div>
        <button
          onClick={() => onTrackBorrowings(!trackBorrowings)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: trackBorrowings ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: trackBorrowings ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>

      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Savings & Investments</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Track SIPs, gold schemes, RDs & FDs</div>
        </div>
        <button
          onClick={() => onTrackSavings(!trackSavings)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: trackSavings ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: trackSavings ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>

      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Emergency fund target</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Months of essential spending to keep aside</div>
        </div>
        <div role="radiogroup" aria-label="Emergency fund target" style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          {EMERGENCY_TARGET_MONTH_OPTIONS.map(m => {
            const active = emergencyTargetMonths === m
            return (
              <button key={m} role="radio" aria-checked={active} onClick={() => !active && onEmergencyTargetMonths(m)} style={{
                border: 'none', borderRadius: 999, padding: '6px 10px', cursor: 'pointer',
                font: '700 12px Plus Jakarta Sans',
                background: active ? c.accent : c.surface2, color: active ? '#fff' : c.ink,
              }}>{m} mo</button>
            )
          })}
        </div>
      </div>

      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Bank Auto-Sync</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>
            {trackAaSync ? 'Connect a bank account via Account Aggregator (sandbox only)' : 'Coming soon — requires production bank data access, not yet available'}
          </div>
        </div>
        {/* Only ever toggleable off, never on, unless it's already on — this
            is sandbox-only and requires Setu production KYC/onboarding
            (a business/compliance process, not a code flag) before it can
            be offered generally. An already-enabled account (internal
            testing) keeps working normally. */}
        <button
          onClick={() => trackAaSync && onTrackAaSync(false)}
          disabled={!trackAaSync}
          title={trackAaSync ? undefined : 'Coming soon'}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: trackAaSync ? 'pointer' : 'not-allowed', background: trackAaSync ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0, opacity: trackAaSync ? 1 : 0.6 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: trackAaSync ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>
      {trackAaSync && (
        <button
          onClick={onOpenAaSync}
          style={{ width: '100%', textAlign: 'left', padding: '10px 0 4px', background: 'none', border: 'none', cursor: 'pointer', font: '700 13px Plus Jakarta Sans', color: c.accent }}
        >
          Manage connected banks →
        </button>
      )}

      {!guest && (
      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Group Expenses</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Split trip and shared costs with friends</div>
        </div>
        <button
          onClick={() => onTrackProjects(!trackProjects)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: trackProjects ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: trackProjects ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>
      )}

      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Budget Strategy</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Allocate income across Needs, Wants & Savings</div>
        </div>
        <button
          onClick={() => onBudgetStrategy(!budgetStrategyEnabled)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: budgetStrategyEnabled ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: budgetStrategyEnabled ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>

      <div style={rowStyle}>
        <div>
          <div style={labelStyle}>Daily Challenge Mode</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Get a daily spending target based on your available money</div>
        </div>
        <button
          onClick={() => onChallengeEnabled(!challengeEnabled)}
          style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: challengeEnabled ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
        >
          <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: challengeEnabled ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
        </button>
      </div>

      {/* Mint card — all-in-one */}
      {(() => {
        const now = new Date()
        const resetAt = aiRequestsResetAt ? new Date(aiRequestsResetAt) : null
        const isToday = resetAt != null &&
          resetAt.getFullYear() === now.getFullYear() &&
          resetAt.getMonth() === now.getMonth() &&
          resetAt.getDate() === now.getDate()
        // The percentage is computed server-side from tokens
        // (mp_ai_usage_today) and mirrored into settings. The client does no
        // quota arithmetic and is never told the budget.
        //
        // The isToday guard still matters: ai_usage_pct is a display cache, so
        // a user at 87% at 23:59 who opens Settings at 00:01 without making a
        // call would otherwise still read 87%. Stale means zero.
        const pct = isToday ? (aiUsagePct ?? 0) : 0
        const { tone, message } = usageTone(pct, aiUsageEnforcing)
        const barColor = tone === 'full' ? '#EF4444' : tone === 'warn' ? '#F59E0B' : c.accent
        return (
          <div style={{ background: `linear-gradient(145deg, ${c.surface} 55%, rgba(22,201,138,0.06))`, borderRadius: 18, padding: '14px 16px', marginBottom: 16, border: `1px solid rgba(22,201,138,0.18)`, position: 'relative', overflow: 'hidden' }}>
            {/* Watermark: Mint leaf — echo */}
            <svg viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg"
              style={{ position: 'absolute', right: -44, bottom: -48, width: 200, height: 200, pointerEvents: 'none', transform: 'rotate(18deg)' }}>
              <path d="M101 395.49C236.782 395.49 330.786 318.895 363.861 177.89C228.078 177.89 134.075 254.485 101 395.49Z" fill="rgba(22,201,138,0.06)"/>
            </svg>
            {/* Watermark: Mint leaf — primary */}
            <svg viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg"
              style={{ position: 'absolute', right: -14, bottom: -22, width: 155, height: 155, pointerEvents: 'none', transform: 'rotate(8deg)' }}>
              <path d="M101 395.49C236.782 395.49 330.786 318.895 363.861 177.89C228.078 177.89 134.075 254.485 101 395.49Z" fill="rgba(22,201,138,0.16)"/>
              <path opacity="0.7" d="M119.93 377.33C187.33 296.93 259.29 245.87 354.43 186.33" stroke="rgba(22,201,138,0.12)" strokeWidth="12.288" strokeLinecap="round"/>
              <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z" fill="rgba(22,201,138,0.12)"/>
            </svg>
            {/* Sparkles */}
            <svg viewBox="0 0 512 512" fill="rgba(22,201,138,0.28)" stroke="none" style={{ position: 'absolute', right: 100, top: 8, width: 44, height: 44, pointerEvents: 'none', transform: 'rotate(-12deg)' }}>
              <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z"/>
            </svg>
            <svg viewBox="0 0 512 512" fill="rgba(22,201,138,0.18)" stroke="none" style={{ position: 'absolute', right: 62, bottom: 8, width: 28, height: 28, pointerEvents: 'none', transform: 'rotate(25deg)' }}>
              <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z"/>
            </svg>
            <svg viewBox="0 0 512 512" fill="rgba(22,201,138,0.13)" stroke="none" style={{ position: 'absolute', right: 160, top: 10, width: 20, height: 20, pointerEvents: 'none', transform: 'rotate(45deg)' }}>
              <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z"/>
            </svg>
            <svg viewBox="0 0 512 512" fill="rgba(22,201,138,0.09)" stroke="none" style={{ position: 'absolute', right: 200, bottom: 10, width: 15, height: 15, pointerEvents: 'none', transform: 'rotate(-20deg)' }}>
              <path d="M384.93 117C387.208 136.875 389.692 144.535 411.43 150.125C389.692 155.715 387.208 163.375 384.93 183.25C382.653 163.375 380.169 155.715 358.43 150.125C380.169 144.535 382.653 136.875 384.93 117Z"/>
            </svg>
            {/* Header row */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 34, height: 34, borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}>
                  <img src="/mint-ai-logo.svg" width="34" height="34" alt="Mint AI" style={{ display: 'block' }} />
                </div>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ font: '700 14px Plus Jakarta Sans', color: c.ink }}>Mint AI</span>
                    <span style={{ font: '700 7px Plus Jakarta Sans', color: '#F97316', background: '#F9731622', borderRadius: 4, padding: '1px 4px', letterSpacing: '0.05em' }}>BETA</span>
                  </div>
                  <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>{guest ? 'Save your account to use Mint AI' : 'Enable all AI features (chat, insights, categorization)'}</div>
                </div>
              </div>
              {guest ? (
                <button
                  onClick={onSaveGuest}
                  style={{ flexShrink: 0, background: 'none', border: `1.5px solid ${c.accent}`, borderRadius: 999, padding: '5px 14px', font: '700 12px Plus Jakarta Sans', color: c.accent, cursor: 'pointer' }}
                >
                  Save account
                </button>
              ) : (
              <button
                onClick={() => onAutopilot(!autopilotEnabled)}
                style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: autopilotEnabled ? c.accent : c.faint, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
              >
                <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: autopilotEnabled ? 21 : 3, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
              </button>
              )}
            </div>

            {/* Divider */}
            <div style={{ height: 1, background: c.faint, marginBottom: 12 }} />

            {/* Usage — a percentage only. Never surface tokens, requests or
                the word "quota": the user does not need to understand the
                underlying economics to read this. */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <span style={{ font: '600 11px Plus Jakarta Sans', color: c.ink }}>
                <span style={{ font: '700 13px Plus Jakarta Sans' }}>{pct}%</span>
                <span style={{ color: c.muted }}> used today</span>
              </span>
              <span style={{ font: '600 10px Plus Jakarta Sans', color: c.muted }}>Resets tomorrow</span>
            </div>
            <div style={{ height: 5, borderRadius: 999, background: c.surface, overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${pct}%`, borderRadius: 999, background: barColor, transition: 'width 0.5s ease' }} />
            </div>
            {message && (
              <div style={{ font: '600 10px Plus Jakarta Sans', color: barColor, marginTop: 5 }}>
                {message}
              </div>
            )}
          </div>
        )
      })()}

      {/* ── Notifications ──────────────────────────────────────────────────── */}
      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: c.accent, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          </svg>
        </span>
        Notifications
      </div>

      {!pushSupported ? (
        <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, padding: '8px 0 12px' }}>
          Push notifications require installing MoneyPlant as an app (Add to Home Screen).
        </div>
      ) : permState === 'denied' ? (
        <div style={{ font: '600 11px Plus Jakarta Sans', color: '#EF4444', padding: '8px 0 12px' }}>
          Notifications blocked in browser settings. Open site permissions to re-enable.
        </div>
      ) : !notificationsEnabled ? (
        /* Onboarding card */
        <div style={{ background: `linear-gradient(135deg, rgba(22,201,138,0.08), rgba(22,201,138,0.04))`, border: `1px solid rgba(22,201,138,0.22)`, borderRadius: 16, padding: '14px 16px', marginBottom: 14 }}>
          <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink, marginBottom: 4 }}>Stay on track with Mint</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginBottom: 12, lineHeight: 1.5 }}>
            Get daily reminders, budget alerts &amp; weekly insights — so you never lose sight of your finances.
          </div>
          {notifError && (
            <div style={{ font: '600 11px Plus Jakarta Sans', color: '#EF4444', marginBottom: 8 }}>{notifError}</div>
          )}
          <button
            onClick={handleEnableNotifications}
            disabled={notifLoading}
            style={{
              width: '100%', background: c.accent, color: '#fff', border: 'none',
              borderRadius: 10, padding: '10px', cursor: notifLoading ? 'not-allowed' : 'pointer',
              font: '700 13px Plus Jakarta Sans', opacity: notifLoading ? 0.7 : 1,
            }}
          >
            {notifLoading ? 'Enabling…' : (
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}>
                <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                </svg>
                Enable Notifications
              </span>
            )}
          </button>
        </div>
      ) : (
        /* Enabled — show toggles */
        <>
          <div style={{ ...rowStyle }}>
            <div>
              <div style={labelStyle}>Notifications</div>
              <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>Receive push notifications</div>
            </div>
            <button
              onClick={handleDisableNotifications}
              disabled={notifLoading}
              style={{ width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', background: c.accent, position: 'relative', transition: 'background 0.2s', flexShrink: 0, opacity: notifLoading ? 0.6 : 1 }}
            >
              <span style={{ position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999, background: '#fff', left: 21, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
            </button>
          </div>

          <div style={{ paddingLeft: 12, borderLeft: `2px solid ${c.faint}` }}>
            {[
              { label: 'Evening recap', sub: 'Daily spending summary at 9 PM', val: notifyEveningRecap, fn: onNotifyEveningRecap },
              { label: 'Daily reminder', sub: 'If no expense recorded by 8 PM', val: notifyDailyReminder, fn: onNotifyDailyReminder },
              { label: 'Budget alerts', sub: 'When weekly spend exceeds 90%', val: notifyBudgetAlert, fn: onNotifyBudgetAlert },
              { label: 'Commitment dues', sub: 'Reminders for upcoming payments', val: notifyCommitments, fn: onNotifyCommitments },
              { label: 'Weekly summary', sub: 'Every Monday morning insight', val: notifyWeeklySummary, fn: onNotifyWeeklySummary },
              ...(onNotifySavingsChallenge ? [{ label: 'Savings challenge', sub: 'Reminders you set on each challenge', val: notifySavingsChallenge ?? true, fn: onNotifySavingsChallenge }] : []),
            ].map(({ label, sub, val, fn }) => (
              <div key={label} style={{ ...rowStyle, padding: '10px 0' }}>
                <div>
                  <div style={{ ...labelStyle, fontSize: 12 }}>{label}</div>
                  <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>{sub}</div>
                </div>
                <button
                  onClick={() => fn(!val)}
                  style={{ width: 40, height: 22, borderRadius: 999, border: 'none', cursor: 'pointer', background: val ? c.accent : c.surface2, position: 'relative', transition: 'background 0.2s', flexShrink: 0 }}
                >
                  <span style={{ position: 'absolute', top: 2, width: 18, height: 18, borderRadius: 999, background: '#fff', transition: 'left 0.2s', left: val ? 19 : 2, boxShadow: '0 1px 4px rgba(0,0,0,0.2)' }} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: '#F59E0B', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
          </svg>
        </span>
        Theme
      </div>
      <div style={rowStyle}>
        <span style={labelStyle}>Accent color</span>
        <div style={{ display: 'flex', gap: 8 }}>
          {ACCENT_OPTIONS.map(a => (
            <button
              key={a}
              onClick={() => onAccent(a)}
              style={{
                width: 24, height: 24, borderRadius: 999, border: 'none',
                background: a, cursor: 'pointer',
                outline: a === accent ? `2px solid ${c.ink}` : 'none',
                outlineOffset: 2,
              }}
            />
          ))}
        </div>
      </div>
      <div style={rowStyle}>
        <span style={labelStyle}>Dark mode</span>
        <button
          onClick={() => onDark(!dark)}
          style={{
            width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer',
            background: dark ? c.accent : c.surface2,
            position: 'relative', transition: 'background 0.2s',
          }}
        >
          <span style={{
            position: 'absolute', top: 3, width: 20, height: 20, borderRadius: 999,
            background: '#fff', transition: 'left 0.2s',
            left: dark ? 21 : 3,
            boxShadow: '0 1px 4px rgba(0,0,0,0.2)',
          }} />
        </button>
      </div>

      <div style={{ ...sectionLabel, display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ width: 18, height: 18, borderRadius: 5, background: '#6366F1', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="#fff" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <path d="M7 10l5 5 5-5" />
            <path d="M12 15V3" />
          </svg>
        </span>
        Data
      </div>
      <div style={{ ...rowStyle, cursor: exporting ? 'default' : 'pointer', opacity: exporting ? 0.6 : 1 }} onClick={exporting ? undefined : handleExportData}>
        <div>
          <div style={labelStyle}>Export my data</div>
          <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>
            {exporting ? 'Preparing your export…' : 'Download everything as a .zip (CSV + JSON)'}
          </div>
        </div>
        <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke={c.muted} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
          <path d="M9 6l6 6-6 6" />
        </svg>
      </div>
      {exportError && (
        <div style={{ font: '600 11px Plus Jakarta Sans', color: '#EF4444', padding: '4px 0 8px' }}>{exportError}</div>
      )}

        </div>
      </div>
    </div>
  )
}
