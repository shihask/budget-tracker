import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Sparkles, Info, Trophy } from 'lucide-react'
import { useTheme } from '@/lib/theme-context'
import { FEATURE_ICONS } from '@/lib/feature-icons'
import { fmt, localIso, selectOnFocus } from '@/lib/utils'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { BottomSheet } from '@/components/BottomSheet'
import { MoneyPlantWatermark } from '@/components/MoneyPlantWatermark'
import type { Goal, SavingsChallengeCell } from '@/types'
import {
  challengeStats, challengePace, projectedCompletion, requiredCellsPerWeek, milestones, milestoneCrossed,
  imbalanceInsight, smartPick, MAX_CELLS_PER_WEEK, DEFAULT_REMINDER_TIME, type SmartPick,
} from '../../../../supabase/functions/_shared/savings-challenge.ts'
import { challengeErrorText, type ChallengeCompleteResult, type ChallengeUndoResult, type ChallengePatch } from '../lib/rpc'
import { CellGrid } from './CellGrid'
import { cellLabel } from '../lib/grid'
import { ReminderFields, type ReminderValue } from './ReminderFields'

interface Props {
  open: boolean
  goal: Goal
  onClose: () => void
  onSwipeProgress?: (pct: number) => void
  fetchCells: (goalId: string) => Promise<SavingsChallengeCell[]>
  onComplete: (input: { clientId: string; goalId: string; cellIndices: number[]; savedOn: string; note?: string | null }) => Promise<ChallengeCompleteResult>
  onUndo: (input: { clientId: string; goalId: string; cellIndex: number }) => Promise<ChallengeUndoResult>
  onUpdate: (goalId: string, patch: ChallengePatch) => Promise<Goal>
  onDelete: (goalId: string) => Promise<void>
  notificationsEnabled: boolean
}

const fmtLong = (iso: string) => new Date(iso.slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
const fmtWhen = (ts: string) => new Date(ts).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
const paise = (n: number) => fmt(n / 100)

/**
 * One idempotency key per distinct action: a retry of a failed (or lost) call reuses
 * it, so the server answers the first attempt instead of acting twice. Cleared after
 * a success, so doing the same thing again later (complete → undo → complete) is new.
 */
function useRequestId() {
  const ref = useRef<{ key: string; id: string } | null>(null)
  const get = useCallback((key: string) => {
    if (ref.current?.key !== key) ref.current = { key, id: crypto.randomUUID() }
    return ref.current.id
  }, [])
  const done = useCallback(() => { ref.current = null }, [])
  return { get, done }
}

// Full-screen page, same shell as EmergencyFundPage / AchievementsPage (swipe-back
// from the left edge, sticky header, scroll-locked body).
export function SavingsChallengePage({ open, goal, onClose, onSwipeProgress, fetchCells, onComplete, onUndo, onUpdate, onDelete, notificationsEnabled }: Props) {
  const c = useTheme()
  const Icon = FEATURE_ICONS.savings_challenge
  const today = localIso(new Date())
  const requestId = useRequestId()

  // ── Cells ────────────────────────────────────────────────────────────────
  const [cells, setCells] = useState<SavingsChallengeCell[] | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  useEffect(() => {
    if (!open) return
    let alive = true
    fetchCells(goal.id)
      .then(rows => { if (alive) { setCells(rows); setLoadError(false) } })
      .catch(() => { if (alive) setLoadError(true) })
    return () => { alive = false }
  }, [open, goal.id, fetchCells, reloadTick])
  const reload = () => setReloadTick(t => t + 1)

  const [busy, setBusy] = useState<Set<number>>(new Set())
  const [celebrate, setCelebrate] = useState<number | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

  const stats = useMemo(() => (cells ? challengeStats(cells) : null), [cells])
  const cellCount = goal.challenge_cell_count ?? cells?.length ?? 0
  const perWeek = goal.cells_per_week ?? 2
  const startDate = goal.challenge_start_date ?? today
  const pace = stats ? challengePace({ startDate, today, cellsPerWeek: perWeek, completed: stats.completedCells, totalCells: cellCount }) : null
  const projection = stats ? projectedCompletion({ startDate, today, cellsPerWeek: perWeek, completed: stats.completedCells, totalCells: cellCount }) : null
  const needed = stats && goal.target_date ? requiredCellsPerWeek(cellCount - stats.completedCells, today > startDate ? today : startDate, goal.target_date) : null
  const showImbalance = cells ? imbalanceInsight(cells) : false
  const reached = stats ? milestones(cellCount).filter(m => stats.completedCells >= m) : []

  /** After any change: apply what the server answered, then re-read the cells so the grid can't drift. */
  const afterChange = (before: number, after: number) => {
    const m = milestoneCrossed(before, after, cellCount)
    if (m !== null) setCelebrate(m)
    reload()
  }

  const complete = async (indices: number[], savedOn: string, note: string | null): Promise<string | null> => {
    const key = `complete:${[...indices].sort((a, b) => a - b).join(',')}:${savedOn}`
    setBusy(b => new Set([...b, ...indices]))
    try {
      const r = await onComplete({ clientId: requestId.get(key), goalId: goal.id, cellIndices: indices, savedOn, note })
      requestId.done()
      afterChange(r.completed_before, r.completed_after)
      if (r.skipped.length > 0 && r.completed.length > 0) setBanner(`${r.skipped.length === 1 ? 'One cell was' : `${r.skipped.length} cells were`} already completed and ${r.skipped.length === 1 ? 'was' : 'were'} left as is.`)
      return null
    } catch (err) {
      return challengeErrorText(err)
    } finally {
      setBusy(b => { const n = new Set(b); indices.forEach(i => n.delete(i)); return n })
    }
  }

  const undo = async (cellIndex: number, completedAt: string): Promise<string | null> => {
    const key = `undo:${cellIndex}:${completedAt}`
    setBusy(b => new Set([...b, cellIndex]))
    try {
      await onUndo({ clientId: requestId.get(key), goalId: goal.id, cellIndex })
      requestId.done()
      reload()
      return null
    } catch (err) {
      return challengeErrorText(err)
    } finally {
      setBusy(b => { const n = new Set(b); n.delete(cellIndex); return n })
    }
  }

  // ── Cell sheet ───────────────────────────────────────────────────────────
  const [sheetCell, setSheetCell] = useState<SavingsChallengeCell | null>(null)
  const [savedOn, setSavedOn] = useState(today)
  const [note, setNote] = useState('')
  const [sheetError, setSheetError] = useState<string | null>(null)
  const [confirmUndo, setConfirmUndo] = useState(false)
  const sheetBusy = sheetCell ? busy.has(sheetCell.cell_index) : false
  const openCell = (cell: SavingsChallengeCell) => {
    setSheetCell(cell); setSavedOn(today); setNote(''); setSheetError(null); setConfirmUndo(false)
  }
  const confirmCell = async () => {
    if (!sheetCell || sheetBusy) return
    const err = await complete([sheetCell.cell_index], savedOn, note.trim() || null)
    if (err) setSheetError(err); else setSheetCell(null)
  }
  const undoCell = async () => {
    if (!sheetCell?.completed_at || sheetBusy) return
    const err = await undo(sheetCell.cell_index, sheetCell.completed_at)
    if (err) setSheetError(err); else setSheetCell(null)
  }

  // ── Smart Save ───────────────────────────────────────────────────────────
  const [smartOpen, setSmartOpen] = useState(false)
  const [budgetInput, setBudgetInput] = useState('')
  const [pick, setPick] = useState<SmartPick | null>(null)
  const [chosen, setChosen] = useState<Set<number>>(new Set())
  const [smartError, setSmartError] = useState<string | null>(null)
  const [smartSaving, setSmartSaving] = useState(false)
  const suggest = () => {
    if (!cells) return
    const r = evaluateAmountExpression(budgetInput)
    if (r === null || r <= 0) { setPick(null); return }
    const pending = cells.filter(x => !x.completed_at).map(x => ({ cell_index: x.cell_index, amount_paise: x.amount_paise }))
    const p = smartPick(pending, Math.round(r * 100), goal.challenge_start_paise ?? 0, goal.challenge_increment_paise ?? 0)
    setPick(p); setChosen(new Set(p.cells.map(x => x.cell_index))); setSmartError(null)
  }
  const chosenTotal = pick ? pick.cells.filter(x => chosen.has(x.cell_index)).reduce((s, x) => s + x.amount_paise, 0) : 0
  const saveChosen = async () => {
    if (chosen.size === 0 || smartSaving) return
    setSmartSaving(true)
    const err = await complete([...chosen], today, null)
    setSmartSaving(false)
    if (err) setSmartError(err)
    else { setSmartOpen(false); setPick(null); setBudgetInput('') }
  }

  // ── Settings ─────────────────────────────────────────────────────────────
  const goalReminder: ReminderValue = {
    enabled: goal.reminder_enabled ?? false, time: (goal.reminder_time ?? DEFAULT_REMINDER_TIME).slice(0, 5),
    days: goal.reminder_days ?? [0, 1, 2, 3, 4, 5, 6], weekly: goal.weekly_summary_enabled ?? false,
  }
  const [reminder, setReminder] = useState<ReminderValue>(goalReminder)
  const [paceDraft, setPaceDraft] = useState(perWeek)
  const [targetDraft, setTargetDraft] = useState(goal.target_date ?? '')
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [settingsMsg, setSettingsMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const settingsDirty = JSON.stringify(reminder) !== JSON.stringify(goalReminder) || paceDraft !== perWeek || targetDraft !== (goal.target_date ?? '')
  const saveSettings = async () => {
    if (!settingsDirty || settingsSaving || (reminder.enabled && reminder.days.length === 0)) return
    setSettingsSaving(true); setSettingsMsg(null)
    try {
      await onUpdate(goal.id, {
        reminder_enabled: reminder.enabled, reminder_time: reminder.time, reminder_days: reminder.days,
        weekly_summary_enabled: reminder.weekly, cells_per_week: paceDraft, target_date: targetDraft || null,
      })
      setSettingsMsg({ ok: true, text: 'Saved.' })
    } catch (err) {
      setSettingsMsg({ ok: false, text: challengeErrorText(err) })
    }
    setSettingsSaving(false)
  }

  const [lifecycle, setLifecycle] = useState<'archive' | 'delete' | null>(null)
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [lifecycleError, setLifecycleError] = useState<string | null>(null)
  const runLifecycle = async () => {
    if (!lifecycle || lifecycleBusy) return
    setLifecycleBusy(true); setLifecycleError(null)
    try {
      if (lifecycle === 'archive') await onUpdate(goal.id, { archived: true })
      else await onDelete(goal.id)
      onClose()
    } catch (err) {
      setLifecycleError(challengeErrorText(err))
      setLifecycleBusy(false)
    }
  }

  // ── Swipe-back shell (EmergencyFundPage) ─────────────────────────────────
  const [dragX, setDragX] = useState(0)
  const [closing, setClosing] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [entryPlayed, setEntryPlayed] = useState(false)
  const gestureRef = useRef<{ startX: number; startY: number; lastX: number; lastT: number } | null>(null)
  const W = typeof window !== 'undefined' ? window.innerWidth : 400
  useEffect(() => { const t = setTimeout(() => setEntryPlayed(true), 360); return () => clearTimeout(t) }, [])
  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    const prevHtml = document.documentElement.style.overflow
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev; document.documentElement.style.overflow = prevHtml }
  }, [open])
  const triggerClose = () => {
    setClosing(true); onSwipeProgress?.(1)
    setTimeout(() => { onSwipeProgress?.(0); onClose() }, 290)
  }
  const sheetOpen = !!sheetCell || smartOpen || !!lifecycle
  const onTouchStart = (e: React.TouchEvent) => {
    if (closing || sheetOpen) return
    const t = e.touches[0]
    if (t.clientX > 28) return
    gestureRef.current = { startX: t.clientX, startY: t.clientY, lastX: t.clientX, lastT: Date.now() }
  }
  const onTouchMove = (e: React.TouchEvent) => {
    if (!gestureRef.current) return
    const t = e.touches[0]
    const dx = t.clientX - gestureRef.current.startX
    const dy = Math.abs(t.clientY - gestureRef.current.startY)
    if (dy > Math.abs(dx) + 5 && Math.abs(dx) < 15) { gestureRef.current = null; setDragX(0); onSwipeProgress?.(0); return }
    gestureRef.current = { ...gestureRef.current, lastX: t.clientX, lastT: Date.now() }
    const x = Math.max(0, dx); setDragX(x); onSwipeProgress?.(x / W)
  }
  const onTouchEnd = (e: React.TouchEvent) => {
    if (!gestureRef.current) return
    const t = e.changedTouches[0]
    const dx = t.clientX - gestureRef.current.startX
    const dt = Date.now() - gestureRef.current.lastT
    const vx = dt > 0 ? (t.clientX - gestureRef.current.lastX) / dt : 0
    gestureRef.current = null
    if (dx > W * 0.38 || (dx > 50 && vx > 0.5)) triggerClose()
    else { setSnapping(true); setDragX(0); onSwipeProgress?.(0); setTimeout(() => setSnapping(false), 300) }
  }
  const onTouchCancel = () => {
    if (!gestureRef.current) return
    gestureRef.current = null
    setSnapping(true); setDragX(0); onSwipeProgress?.(0)
    setTimeout(() => setSnapping(false), 300)
  }

  if (!open) return null

  const card: React.CSSProperties = { margin: '0 20px', background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 20, padding: 16, boxShadow: c.cardShadow }
  const sectionLabel: React.CSSProperties = { font: '700 12px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.06em', margin: '22px 20px 10px' }
  const inputStyle: React.CSSProperties = { width: '100%', boxSizing: 'border-box', border: `1.5px solid ${c.faint}`, background: c.surface2, borderRadius: 13, padding: '12px 14px', font: '600 15px Plus Jakarta Sans', color: c.ink, outline: 'none' }
  const primaryBtn = (enabled: boolean): React.CSSProperties => ({ flex: 2, background: c.good, color: '#fff', border: 'none', borderRadius: 14, padding: 14, font: '700 14px Plus Jakarta Sans', cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : 0.55 })
  const secondaryBtn: React.CSSProperties = { flex: 1, background: c.surface2, color: c.muted, border: 'none', borderRadius: 14, padding: 14, font: '700 14px Plus Jakarta Sans', cursor: 'pointer' }
  const paceCopy = pace && {
    ahead: { label: 'Ahead of schedule', color: c.good, bg: c.goodSoft },
    on_track: { label: 'On track', color: c.good, bg: c.goodSoft },
    behind: { label: 'Behind schedule', color: c.warn, bg: c.warnSoft },
  }[pace.status]

  return (
    <div
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}
      style={{
        position: 'fixed', inset: 0, background: c.bg, zIndex: 200,
        overflowY: dragX > 0 ? 'hidden' : 'auto', overscrollBehavior: 'contain',
        fontFamily: 'Plus Jakarta Sans, sans-serif', willChange: 'transform',
        ...(closing
          ? { transform: 'translateX(100%)', transition: 'transform 0.28s cubic-bezier(0.32,0.72,0,1)', animation: 'none' }
          : dragX > 0
          ? { transform: `translateX(${dragX}px)`, animation: 'none', boxShadow: '-8px 0 24px rgba(0,0,0,0.18)' }
          : snapping
          ? { transform: 'translateX(0)', transition: 'transform 0.28s cubic-bezier(0.32,0.72,0,1)', animation: 'none' }
          : entryPlayed ? {}
          : { animation: 'slideInFromRight 0.32s cubic-bezier(0.32,0.72,0,1)' }),
      }}
    >
      <div style={{ position: 'fixed', top: 0, right: -30, width: 220, pointerEvents: 'none', zIndex: 0, opacity: 0.045, color: c.ink }}>
        <MoneyPlantWatermark />
      </div>

      <div style={{ position: 'sticky', top: 0, zIndex: 10, background: c.bg, borderBottom: `1px solid ${c.faint}` }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 'calc(12px + env(safe-area-inset-top, 0px)) 16px 12px' }}>
          <button onClick={triggerClose} aria-label="Back" style={{ width: 36, height: 36, borderRadius: 999, background: c.surface2, border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={c.ink} strokeWidth="2.5" strokeLinecap="round"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ font: '800 20px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{goal.name}</div>
            <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>Savings challenge · {cellCount} cells</div>
          </div>
          <div style={{ width: 36, height: 36, borderRadius: 11, background: c.goodSoft, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <Icon size={18} color={c.good} aria-hidden />
          </div>
        </div>
      </div>

      {loadError && (
        <div role="alert" style={{ ...card, marginTop: 18, font: '600 13px Plus Jakarta Sans', color: c.bad }}>
          Couldn’t load your cells. Check your connection.{' '}
          <button onClick={reload} style={{ background: 'none', border: 'none', color: c.accent, font: '700 13px Plus Jakarta Sans', cursor: 'pointer', padding: 0 }}>Retry</button>
        </div>
      )}
      {!loadError && !cells && (
        <div style={{ ...card, marginTop: 18 }} aria-busy="true">
          <div className="cc-skeleton" style={{ height: 30, width: '50%', borderRadius: 8, background: c.surface2 }} />
          <div className="cc-skeleton" style={{ height: 10, marginTop: 14, borderRadius: 99, background: c.surface2 }} />
        </div>
      )}

      {stats && cells && (
        <>
          {/* Summary */}
          <div style={{ ...card, marginTop: 18 }}>
            {stats.isComplete ? (
              <div style={{ textAlign: 'center', padding: '6px 0 4px' }}>
                <div style={{ width: 56, height: 56, borderRadius: 18, margin: '0 auto 10px', background: c.goodSoft, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Trophy size={28} color={c.good} aria-hidden />
                </div>
                <div style={{ font: '800 22px Plus Jakarta Sans', color: c.good, letterSpacing: '-0.02em' }}>Challenge complete</div>
                <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted, marginTop: 4 }}>
                  All {stats.totalCells} cells, {paise(stats.savedPaise)} set aside.
                </div>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12 }}>
                  <div>
                    <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Saved</div>
                    <div style={{ font: '800 28px Plus Jakarta Sans', color: c.good, letterSpacing: '-0.02em', marginTop: 2 }}>{paise(stats.savedPaise)}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted }}>Remaining</div>
                    <div style={{ font: '700 16px Plus Jakarta Sans', color: c.ink, marginTop: 2 }}>{paise(stats.remainingPaise)}</div>
                  </div>
                </div>
                <div
                  role="progressbar" aria-label="Money saved" aria-valuemin={0} aria-valuemax={100} aria-valuenow={stats.moneyPct}
                  style={{ height: 10, borderRadius: 999, background: c.surface2, overflow: 'hidden', margin: '12px 0 10px' }}
                >
                  <div style={{ height: '100%', width: `${stats.moneyPct}%`, background: c.good, borderRadius: 999, transition: 'width 0.5s' }} />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                  {([
                    ['Cells', `${stats.completedCells}/${stats.totalCells}`],
                    ['Of cells', `${stats.cellPct}%`],
                    ['Of money', `${stats.moneyPct}%`],
                  ] as const).map(([l, v]) => (
                    <div key={l} style={{ background: c.surface2, borderRadius: 12, padding: '8px 10px' }}>
                      <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{l}</div>
                      <div style={{ font: '800 15px Plus Jakarta Sans', color: c.ink, marginTop: 2 }}>{v}</div>
                    </div>
                  ))}
                </div>
                <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 8, lineHeight: 1.45 }}>
                  Cells grow in size, so the share of cells done and the share of money saved differ.
                </div>
              </>
            )}

            {reached.length > 0 && (
              <div aria-label="Milestones reached" style={{ display: 'flex', gap: 6, marginTop: 12, flexWrap: 'wrap' }}>
                {milestones(cellCount).map(m => {
                  const hit = stats.completedCells >= m
                  return (
                    <span key={m} style={{ font: '700 11px Plus Jakarta Sans', borderRadius: 999, padding: '4px 10px', background: hit ? c.goodSoft : c.surface2, color: hit ? c.good : c.muted, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {hit && <Check size={11} strokeWidth={3} aria-hidden />}{m} cells
                    </span>
                  )
                })}
              </div>
            )}
          </div>

          {celebrate !== null && (
            <div role="status" style={{ ...card, marginTop: 12, background: c.goodSoft, border: `1px solid ${c.good}40`, display: 'flex', alignItems: 'center', gap: 10 }}>
              <Trophy size={18} color={c.good} aria-hidden />
              <div style={{ flex: 1, font: '700 13px Plus Jakarta Sans', color: c.ink }}>
                {celebrate === cellCount ? 'Every cell done. Well saved.' : `${celebrate} cells done. Nice milestone.`}
              </div>
              <button onClick={() => setCelebrate(null)} aria-label="Dismiss" style={{ background: 'none', border: 'none', color: c.muted, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', minHeight: 32 }}>OK</button>
            </div>
          )}
          {banner && (
            <div role="status" style={{ ...card, marginTop: 12, font: '600 12px Plus Jakarta Sans', color: c.sub, display: 'flex', gap: 10, alignItems: 'center' }}>
              <span style={{ flex: 1 }}>{banner}</span>
              <button onClick={() => setBanner(null)} aria-label="Dismiss" style={{ background: 'none', border: 'none', color: c.muted, font: '700 12px Plus Jakarta Sans', cursor: 'pointer' }}>OK</button>
            </div>
          )}

          {/* Pace */}
          {!stats.isComplete && pace && paceCopy && (
            <>
              <div style={sectionLabel}>Pace</div>
              <div style={card}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span style={{ font: '700 12px Plus Jakarta Sans', color: paceCopy.color, background: paceCopy.bg, borderRadius: 999, padding: '5px 11px' }}>{paceCopy.label}</span>
                  <span style={{ font: '600 12px Plus Jakarta Sans', color: c.muted }}>Plan: {perWeek} cell{perWeek === 1 ? '' : 's'} a week</span>
                </div>
                <div style={{ font: '600 12px Plus Jakarta Sans', color: c.sub, marginTop: 10, lineHeight: 1.5 }}>
                  {startDate > today
                    ? `Starts ${fmtLong(startDate)}.`
                    : `${stats.completedCells} done; about ${Math.floor(pace.expected)} expected by now at your planned pace.`}
                </div>
                {projection && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10, font: '600 12px Plus Jakarta Sans', color: c.ink }}>
                    <span>Projected finish</span>
                    <span style={{ fontWeight: 800 }}>{fmtLong(projection.date)}</span>
                  </div>
                )}
                {projection && (
                  <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 3 }}>
                    {projection.basis === 'actual' ? `At your recent pace of about ${projection.cellsPerWeek} cells a week.` : 'At your planned pace, until you complete some cells.'}
                  </div>
                )}
                {goal.target_date && (
                  <div style={{ font: '600 12px Plus Jakarta Sans', color: needed !== null && needed > perWeek ? c.warn : c.sub, marginTop: 8 }}>
                    Target date {fmtLong(goal.target_date)}{needed !== null ? `: about ${needed} cells a week from here.` : ' has passed.'}
                  </div>
                )}
              </div>
            </>
          )}

          {showImbalance && (
            <div style={{ ...card, marginTop: 12, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
              <Info size={16} color={c.accent} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ font: '500 12px Plus Jakarta Sans', color: c.sub, lineHeight: 1.5 }}>
                You’ve completed most of your smaller cells, so the ones left are larger. Try mixing in a bigger one when you can.
              </div>
            </div>
          )}

          {/* Grid */}
          <div style={{ ...sectionLabel, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>Cells</span>
            {!stats.isComplete && (
              <button onClick={() => { setSmartOpen(true); setPick(null); setBudgetInput(''); setSmartError(null) }} style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, background: c.accentSoft, color: c.accent, border: 'none',
                borderRadius: 999, padding: '8px 12px', minHeight: 36, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', textTransform: 'none', letterSpacing: 0,
              }}>
                <Sparkles size={14} aria-hidden /> I have money to save
              </button>
            )}
          </div>
          <div style={{ padding: '0 20px' }}>
            <CellGrid cells={cells} busy={busy} onTap={openCell} />
            <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 10, lineHeight: 1.45 }}>
              Tap a cell when you’ve set that amount aside. It stays in your balance as an earmark for this goal; no money moves between accounts.
            </div>
          </div>

          {/* Settings */}
          <div style={sectionLabel}>Plan and reminders</div>
          <div style={card}>
            <div style={{ font: '600 12px Plus Jakarta Sans', color: c.sub, marginBottom: 8 }}>Cells per week</div>
            <div role="radiogroup" aria-label="Cells per week" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
              {[1, 2, 3, 4, 5, 7, 10, MAX_CELLS_PER_WEEK].map(n => (
                <button key={n} role="radio" aria-checked={paceDraft === n} onClick={() => setPaceDraft(n)} style={{
                  minWidth: 44, minHeight: 36, borderRadius: 999, border: 'none', cursor: 'pointer', font: '700 12px Plus Jakarta Sans',
                  background: paceDraft === n ? c.good : c.surface2, color: paceDraft === n ? '#fff' : c.ink,
                }}>{n}</button>
              ))}
            </div>
            <label htmlFor="sc-page-target" style={{ font: '600 12px Plus Jakarta Sans', color: c.sub, display: 'block', marginBottom: 6 }}>Target date (optional)</label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
              <input id="sc-page-target" type="date" value={targetDraft} min={startDate} onChange={e => setTargetDraft(e.target.value)} style={{ ...inputStyle, padding: '10px 12px', fontSize: 14 }} />
              {targetDraft && <button onClick={() => setTargetDraft('')} style={{ ...secondaryBtn, flex: 'none', padding: '0 14px', fontSize: 12 }}>Clear</button>}
            </div>
            <ReminderFields value={reminder} onChange={setReminder} notificationsEnabled={notificationsEnabled} />
            {settingsMsg && <div role="status" style={{ font: '600 12px Plus Jakarta Sans', color: settingsMsg.ok ? c.good : c.bad, marginTop: 10 }}>{settingsMsg.text}</div>}
            {settingsDirty && (
              <button onClick={() => void saveSettings()} disabled={settingsSaving} style={{ ...primaryBtn(!settingsSaving), width: '100%', marginTop: 12 }}>
                {settingsSaving ? 'Saving…' : 'Save changes'}
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 10, margin: '18px 20px 0' }}>
            <button onClick={() => { setLifecycle('archive'); setLifecycleError(null) }} style={{ ...secondaryBtn, color: c.ink }}>Archive</button>
            <button onClick={() => { setLifecycle('delete'); setLifecycleError(null) }} style={{ ...secondaryBtn, color: c.bad, background: 'none', border: `1px solid ${c.bad}30` }}>Delete</button>
          </div>
        </>
      )}

      <div style={{ height: 'calc(40px + env(safe-area-inset-bottom, 0px))' }} />

      {/* Cell sheet */}
      <BottomSheet open={!!sheetCell} onClose={() => !sheetBusy && setSheetCell(null)} zIndex={300} dismissible={!sheetBusy}>
        {sheetCell && (() => {
          const live = cells?.find(x => x.cell_index === sheetCell.cell_index) ?? sheetCell
          return live.completed_at ? (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 26, height: 26, borderRadius: 8, background: c.good, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Check size={15} color="#fff" strokeWidth={3} aria-hidden /></span>
                <div style={{ font: '800 18px Plus Jakarta Sans', color: c.ink }}>{cellLabel(live.amount_paise)} saved</div>
              </div>
              <div style={{ background: c.surface2, borderRadius: 12, padding: '10px 12px', marginTop: 14, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {([
                  ['Cell', `${live.cell_index + 1} of ${cellCount}`],
                  ['Saved on', live.saved_on ? fmtLong(live.saved_on) : '—'],
                  ['Completed', fmtWhen(live.completed_at)],
                  ...(live.note ? [['Note', live.note] as const] : []),
                ] as const).map(([l, v]) => (
                  <div key={l} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, font: '600 13px Plus Jakarta Sans' }}>
                    <span style={{ color: c.muted }}>{l}</span><span style={{ color: c.ink, textAlign: 'right' }}>{v}</span>
                  </div>
                ))}
              </div>
              <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 10, lineHeight: 1.45 }}>
                Undo returns the cell to pending and takes {cellLabel(live.amount_paise)} off this goal. The history keeps a record of both.
              </div>
              {sheetError && <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 10 }}>{sheetError}</div>}
              <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                <button onClick={() => setSheetCell(null)} disabled={sheetBusy} style={secondaryBtn}>Close</button>
                {!confirmUndo
                  ? <button onClick={() => setConfirmUndo(true)} style={{ ...primaryBtn(true), background: c.surface2, color: c.bad }}>Undo</button>
                  : <button onClick={() => void undoCell()} disabled={sheetBusy} style={{ ...primaryBtn(!sheetBusy), background: c.bad }}>{sheetBusy ? 'Undoing…' : 'Yes, undo'}</button>}
              </div>
            </div>
          ) : (
            <div>
              <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted }}>Cell {live.cell_index + 1} of {cellCount}</div>
              <div style={{ font: '800 30px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em', marginTop: 2 }}>{cellLabel(live.amount_paise)}</div>
              <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 4, lineHeight: 1.45 }}>
                Mark this cell when you’ve put the amount aside. It’s earmarked for this goal; nothing moves between accounts.
              </div>
              <label htmlFor="sc-saved-on" style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, margin: '14px 0 6px', display: 'block' }}>Saving date</label>
              <input id="sc-saved-on" type="date" value={savedOn} max={today} onChange={e => setSavedOn(e.target.value || today)} style={inputStyle} />
              <label htmlFor="sc-note" style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, margin: '14px 0 6px', display: 'block' }}>Note (optional)</label>
              <input id="sc-note" value={note} maxLength={200} onChange={e => setNote(e.target.value)} placeholder="e.g. Skipped a takeaway" style={inputStyle} />
              {sheetError && <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 10 }}>{sheetError}</div>}
              <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
                <button onClick={() => setSheetCell(null)} disabled={sheetBusy} style={secondaryBtn}>Cancel</button>
                <button onClick={() => void confirmCell()} disabled={sheetBusy || savedOn > today} style={primaryBtn(!sheetBusy && savedOn <= today)}>
                  {sheetBusy ? 'Saving…' : 'Mark as saved'}
                </button>
              </div>
            </div>
          )
        })()}
      </BottomSheet>

      {/* Smart Save */}
      <BottomSheet open={smartOpen} onClose={() => !smartSaving && setSmartOpen(false)} zIndex={300} maxHeight="88svh" dismissible={!smartSaving}>
        <div style={{ font: '800 18px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em' }}>I have money to save</div>
        <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 4, lineHeight: 1.45 }}>
          Enter what you can set aside now. You’ll get the pending cells that use as much of it as possible without going over. Nothing is marked until you confirm.
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <input
            inputMode="decimal" aria-label="Amount available to save" value={budgetInput} placeholder="₹0" autoFocus
            onChange={e => { setBudgetInput(sanitizeAmountInput(e.target.value)); setPick(null) }}
            onFocus={e => selectOnFocus(e.target)}
            onKeyDown={e => { if (e.key === 'Enter') suggest() }}
            style={inputStyle}
          />
          <button onClick={suggest} disabled={!budgetInput} style={{ ...primaryBtn(!!budgetInput), flex: 'none', padding: '0 18px' }}>Suggest</button>
        </div>
        {pick && pick.cells.length === 0 && (
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.sub, marginTop: 12 }}>
            That’s less than your smallest pending cell. Every bit still counts. Try again when you have a little more.
          </div>
        )}
        {pick && pick.cells.length > 0 && (
          <>
            {!pick.exact && (
              <div role="note" style={{ font: '600 11px Plus Jakarta Sans', color: c.warn, marginTop: 12 }}>
                Approximate suggestion: a slightly better combination may exist.
              </div>
            )}
            <div style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, margin: '14px 0 8px' }}>
              Suggested: {pick.cells.length} cell{pick.cells.length === 1 ? '' : 's'}, {paise(pick.totalPaise)}. Tap to leave one out.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {pick.cells.map(x => {
                const on = chosen.has(x.cell_index)
                return (
                  <button key={x.cell_index} aria-pressed={on} aria-label={`Cell ${x.cell_index + 1}, ${cellLabel(x.amount_paise)}, ${on ? 'included' : 'left out'}`}
                    onClick={() => setChosen(s => { const n = new Set(s); if (on) n.delete(x.cell_index); else n.add(x.cell_index); return n })}
                    style={{ minWidth: 60, minHeight: 44, borderRadius: 10, cursor: 'pointer', font: '700 12px Plus Jakarta Sans',
                      border: `1.5px solid ${on ? c.good : c.faint}`, background: on ? c.goodSoft : c.surface2, color: on ? c.good : c.muted,
                      textDecoration: on ? 'none' : 'line-through' }}>
                    {cellLabel(x.amount_paise)}
                  </button>
                )
              })}
            </div>
            {smartError && <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 10 }}>{smartError}</div>}
            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              <button onClick={() => setSmartOpen(false)} disabled={smartSaving} style={secondaryBtn}>Cancel</button>
              <button onClick={() => void saveChosen()} disabled={smartSaving || chosen.size === 0} style={primaryBtn(!smartSaving && chosen.size > 0)}>
                {smartSaving ? 'Saving…' : `Mark ${chosen.size} as saved · ${paise(chosenTotal)}`}
              </button>
            </div>
          </>
        )}
      </BottomSheet>

      {/* Archive / delete */}
      <BottomSheet open={!!lifecycle} onClose={() => !lifecycleBusy && setLifecycle(null)} zIndex={300} dismissible={!lifecycleBusy}>
        {lifecycle && (
          <div>
            <div style={{ font: '800 18px Plus Jakarta Sans', color: c.ink }}>{lifecycle === 'archive' ? 'Archive this challenge?' : 'Delete this challenge?'}</div>
            <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 6, lineHeight: 1.5 }}>
              {lifecycle === 'archive'
                ? 'It leaves your goals and its reminders stop. Its cells and history are kept.'
                : 'This removes the challenge, its cells and its history, the same as deleting any goal. This cannot be undone.'}
            </div>
            {lifecycleError && <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 10 }}>{lifecycleError}</div>}
            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              <button onClick={() => setLifecycle(null)} disabled={lifecycleBusy} style={secondaryBtn}>Cancel</button>
              <button onClick={() => void runLifecycle()} disabled={lifecycleBusy} style={{ ...primaryBtn(!lifecycleBusy), background: lifecycle === 'delete' ? c.bad : c.ink }}>
                {lifecycleBusy ? '…' : lifecycle === 'archive' ? 'Archive' : 'Delete'}
              </button>
            </div>
          </div>
        )}
      </BottomSheet>
    </div>
  )
}
