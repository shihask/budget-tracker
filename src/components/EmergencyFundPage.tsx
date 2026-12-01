import { useCallback, useEffect, useRef, useState } from 'react'
import { useTheme } from '@/lib/theme-context'
import { fmt, round2, selectOnFocus, localIso } from '@/lib/utils'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { FEATURE_ICONS } from '@/lib/feature-icons'
import { adjustPreview, entryTitle, emergencyFundErrorText, coverageLabel, emergencyBacking, emergencyRebuild, EMERGENCY_TARGET_MONTH_OPTIONS, type EmergencyFundResult, type EmergencyTarget } from '@/lib/emergency-fund'
import { BottomSheet } from './BottomSheet'
import { AmountOperatorRow } from './AmountOperatorRow'
import { MoneyPlantWatermark } from './MoneyPlantWatermark'
import type { AppState, EmergencyFundEntry, Transaction } from '@/types'

type ActionKind = 'set_aside' | 'take_out' | 'adjust'

const ACTION_COPY: Record<ActionKind, { title: string; button: string; amountLabel: string; help: string }> = {
  set_aside: {
    title: 'Set aside', button: 'Set aside', amountLabel: 'Amount to set aside',
    help: 'Earmarks this much of your balance as emergency money. No money moves between accounts.',
  },
  take_out: {
    title: 'Take out', button: 'Take out', amountLabel: 'Amount to take out',
    help: 'Releases this much of the reserve back into spendable money. No money moves between accounts.',
  },
  adjust: {
    title: 'Set exact amount', button: 'Save', amountLabel: 'New reserve',
    help: 'Type the amount you want the fund to hold.',
  },
}

interface Props {
  open: boolean
  onClose: () => void
  state: AppState
  onChange: (input: { clientId: string; kind: ActionKind; amount: number; date: string; note?: string | null }) => Promise<EmergencyFundResult>
  fetchLedger: () => Promise<EmergencyFundEntry[]>
  /** Opens a loaded expense's edit sheet (a 'use' row's link). */
  onOpenExpense?: (t: Transaction) => void
  onSwipeProgress?: (pct: number) => void
  /** From useEmergencyTarget (shared with the dashboard tile); null while loading. */
  target: EmergencyTarget | null
  targetError?: boolean
  /** d.actualBalance — for the backing check. */
  actualBalance: number
  onReloadTarget?: () => void
  /** Saves settings.emergency_target_months. */
  onTargetMonths: (months: number) => void
}

const newId = () => crypto.randomUUID()

// Full-screen page, same shell as AchievementsPage (swipe-back from the left
// edge, sticky header, scroll-locked body).
export function EmergencyFundPage({ open, onClose, state, onChange, fetchLedger, onOpenExpense, onSwipeProgress, target, targetError, actualBalance, onReloadTarget, onTargetMonths }: Props) {
  const c = useTheme()
  const reserve = state.settings.emergency_fund ?? 0
  const Icon = FEATURE_ICONS.emergency_fund
  const backing = emergencyBacking(actualBalance, reserve)
  const rebuild = emergencyRebuild(target, reserve)

  // ── History ──────────────────────────────────────────────────────────────
  const [entries, setEntries] = useState<EmergencyFundEntry[] | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const loadHistory = useCallback(() => setReloadTick(t => t + 1), [])
  // Re-read whenever the reserve moves — a change here, or a use added, edited
  // or deleted elsewhere — and on Retry.
  useEffect(() => {
    if (!open) return
    let alive = true
    fetchLedger()
      .then(rows => { if (alive) { setEntries(rows); setHistoryError(null) } })
      .catch(() => { if (alive) setHistoryError('Couldn’t load the history. Check your connection.') })
    return () => { alive = false }
  }, [open, fetchLedger, reserve, reloadTick])

  // ── Action sheet ─────────────────────────────────────────────────────────
  const [action, setAction] = useState<ActionKind | null>(null)
  const [amountInput, setAmountInput] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [amountFocused, setAmountFocused] = useState(false)
  const amountRef = useRef<HTMLInputElement | null>(null)
  // One idempotency key per distinct request: kept across retries of the same
  // kind + amount (a lost answer can't move money twice), replaced when either
  // changes (or the server would rightly refuse it as a changed retry).
  const requestRef = useRef<{ key: string; id: string } | null>(null)

  const openAction = (kind: ActionKind) => {
    setAction(kind)
    setAmountInput(kind === 'adjust' ? String(round2(reserve)) : '')
    setNote('')
    setActionError(null)
    requestRef.current = null
  }

  const parsed = evaluateAmountExpression(amountInput)
  const amount = parsed === null ? null : round2(parsed)
  const amountValid = amount !== null && (action === 'adjust' ? amount >= 0 : amount > 0)
  const overTakeOut = action === 'take_out' && amount !== null && amount > reserve
  const preview = action === 'adjust' && amount !== null && amount >= 0 ? adjustPreview(reserve, amount) : null

  const submit = async () => {
    if (!action || !amountValid || amount === null || overTakeOut || saving) return
    const key = `${action}:${amount}`
    if (requestRef.current?.key !== key) requestRef.current = { key, id: newId() }
    setSaving(true); setActionError(null)
    try {
      await onChange({ clientId: requestRef.current.id, kind: action, amount, date: localIso(new Date()), note: note.trim() || null })
      setAction(null)
      requestRef.current = null
      void loadHistory()
    } catch (err) {
      setActionError(emergencyFundErrorText(err))
    }
    setSaving(false)
  }

  // ── Swipe-back shell (AchievementsPage) ──────────────────────────────────
  const [dragX, setDragX] = useState(0)
  const [closing, setClosing] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [entryPlayed, setEntryPlayed] = useState(false)
  const gestureRef = useRef<{ startX: number; startY: number; lastX: number; lastT: number } | null>(null)
  const W = typeof window !== 'undefined' ? window.innerWidth : 400

  useEffect(() => {
    const t = setTimeout(() => setEntryPlayed(true), 360)
    return () => clearTimeout(t)
  }, [])
  // No reset-on-close effect (AchievementsPage has one): App unmounts this page
  // when it closes, so every opening starts fresh.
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
  const onTouchStart = (e: React.TouchEvent) => {
    if (closing || action) return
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

  const sectionLabel: React.CSSProperties = {
    font: '700 12px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.06em', margin: '22px 20px 10px',
  }
  const actionBtn: React.CSSProperties = {
    flex: 1, background: c.surface2, color: c.ink, border: 'none', borderRadius: 14, padding: '12px 8px',
    font: '700 13px Plus Jakarta Sans', cursor: 'pointer',
  }
  const inputStyle: React.CSSProperties = {
    width: '100%', boxSizing: 'border-box', border: `1.5px solid ${c.faint}`, background: c.surface2,
    borderRadius: 13, padding: '12px 14px', font: '600 15px Plus Jakarta Sans', color: c.ink, outline: 'none',
  }
  const fmtDate = (s: string) => new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })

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
          <div style={{ flex: 1 }}>
            <div style={{ font: '800 20px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em' }}>Emergency Fund</div>
            <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>Set aside from your balance, not for daily spending</div>
          </div>
        </div>
      </div>

      {/* Reserve */}
      <div style={{ margin: '18px 20px 0', background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 20, padding: 18, boxShadow: c.cardShadow, position: 'relative' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ width: 36, height: 36, borderRadius: 11, background: c.surface2, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Icon size={18} color={c.warn} aria-hidden />
          </div>
          <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted }}>Reserve</div>
        </div>
        <div style={{ font: '800 30px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em', marginTop: 10 }}>{fmt(reserve)}</div>
        <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 4, lineHeight: 1.45 }}>
          Kept out of Spendable Balance and Real Free Money. It stays in your accounts; nothing moves.
        </div>
        {backing && (
          <div role="status" style={{ marginTop: 12, background: c.surface2, borderLeft: `3px solid ${c.bad}`, borderRadius: 10, padding: '10px 12px' }}>
            <div style={{ font: '700 12px Plus Jakarta Sans', color: c.bad }}>
              Only {fmt(backing.backed)} of your {fmt(backing.reserve)} reserve is backed by cash
            </div>
            <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 3, lineHeight: 1.45 }}>
              Your accounts hold less than the reserve. Top one up, or take out {fmt(backing.shortfall)} so the fund matches what you have.
            </div>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <button style={actionBtn} onClick={() => openAction('set_aside')}>Set aside</button>
          <button style={{ ...actionBtn, opacity: reserve > 0 ? 1 : 0.5 }} disabled={!(reserve > 0)} onClick={() => openAction('take_out')}>Take out</button>
          <button style={actionBtn} onClick={() => openAction('adjust')}>Set exact</button>
        </div>
        <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 12, lineHeight: 1.45 }}>
          Paid an emergency bill? Turn on “Paid from emergency fund” when you add the expense. The reserve goes down with it, so your free money isn’t hit twice.
        </div>
      </div>

      {/* Target */}
      <div style={sectionLabel}>Target</div>
      <div style={{ margin: '0 20px', background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 20, padding: 16, boxShadow: c.cardShadow }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted }}>Months to cover</div>
          <div role="radiogroup" aria-label="Months to cover" style={{ display: 'flex', gap: 6 }}>
            {EMERGENCY_TARGET_MONTH_OPTIONS.map(m => {
              const active = (target?.targetMonths ?? state.settings.emergency_target_months ?? 3) === m
              return (
                <button key={m} role="radio" aria-checked={active} onClick={() => !active && onTargetMonths(m)} style={{
                  border: 'none', borderRadius: 999, padding: '6px 12px', cursor: 'pointer',
                  font: '700 12px Plus Jakarta Sans',
                  background: active ? c.warn : c.surface2, color: active ? '#fff' : c.ink,
                }}>{m} mo</button>
              )
            })}
          </div>
        </div>

        {targetError && (
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 12 }}>
            Couldn’t work out a target. <button onClick={onReloadTarget} style={{ background: 'none', border: 'none', color: c.accent, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', padding: 0 }}>Retry</button>
          </div>
        )}
        {!targetError && !target && (
          <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 12 }}>Working out your target…</div>
        )}
        {target && target.target === null && (
          <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 12, lineHeight: 1.45 }}>
            Set a target once you’ve tracked a month of spending.
          </div>
        )}
        {target && target.target !== null && (() => {
          const estimated = target.essentials.source === 'commitments'
          const reached = (target.progress ?? 0) >= 1
          return (
            <>
              <div style={{ font: '800 22px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em', marginTop: 12 }}>
                {estimated ? 'Estimated target ' : 'Target '}{fmt(target.target)}
              </div>
              <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 4, lineHeight: 1.45 }}>
                {estimated
                  ? `Estimated from your active monthly commitments: ${fmt(target.essentials.monthly)}/month.`
                  : `Essentials from your spending: ${fmt(target.essentials.monthly)}/month (average of the last ${target.essentials.months === 1 ? 'month' : `${target.essentials.months} months`}).`}
              </div>
              <div style={{ height: 8, borderRadius: 99, background: c.faint, overflow: 'hidden', marginTop: 12 }}>
                <div style={{ height: '100%', borderRadius: 99, width: `${Math.round((target.progress ?? 0) * 100)}%`, background: reached ? c.good : c.warn }} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, font: '600 12px Plus Jakarta Sans', color: c.sub }}>
                <span>{coverageLabel(target)}</span>
                <span>{reached ? 'Target reached' : `${fmt(reserve)} of ${fmt(target.target)}`}</span>
              </div>
              {rebuild && (
                <div style={{ font: '600 12px Plus Jakarta Sans', color: c.ink, marginTop: 10, lineHeight: 1.45 }}>
                  Set aside {fmt(rebuild.monthly)} a month to reach it in {rebuild.months} months.
                </div>
              )}
              {estimated && (
                <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 8 }}>
                  Track a full month of spending for a target based on what you actually spend.
                </div>
              )}
            </>
          )
        })()}
      </div>

      {/* History */}
      <div style={sectionLabel}>History</div>
      <div style={{ padding: '0 20px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {historyError && (
          <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad }}>
            {historyError} <button onClick={() => void loadHistory()} style={{ background: 'none', border: 'none', color: c.accent, font: '700 12px Plus Jakarta Sans', cursor: 'pointer', padding: 0 }}>Retry</button>
          </div>
        )}
        {!historyError && entries === null && (
          <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted }}>Loading…</div>
        )}
        {entries?.length === 0 && (
          <div style={{ font: '500 13px Plus Jakarta Sans', color: c.muted, textAlign: 'center', padding: '24px 0' }}>
            No changes yet. Every top-up, withdrawal and emergency expense will show here.
          </div>
        )}
        {entries?.map(e => {
          const linked = e.transaction_id ? state.transactions.find(t => t.id === e.transaction_id) : undefined
          const clickable = !!linked && !!onOpenExpense
          const positive = e.delta > 0
          return (
            <div
              key={e.id}
              onClick={clickable ? () => onOpenExpense!(linked!) : undefined}
              style={{
                background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 14, padding: '11px 14px',
                display: 'flex', alignItems: 'center', gap: 10, cursor: clickable ? 'pointer' : 'default',
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink }}>{entryTitle(e)}</div>
                <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {fmtDate(e.entry_date)}{e.note && e.kind !== 'opening' ? ` · ${e.note}` : ''}
                </div>
              </div>
              <div style={{ textAlign: 'right', flexShrink: 0 }}>
                <div style={{ font: '700 13px Plus Jakarta Sans', color: positive ? c.good : c.ink }}>
                  {positive ? '+' : '−'}{fmt(Math.abs(e.delta))}
                </div>
                <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>{fmt(e.balance_after)}</div>
              </div>
            </div>
          )
        })}
      </div>

      <div style={{ height: 'calc(40px + env(safe-area-inset-bottom, 0px))' }} />

      <BottomSheet open={!!action} onClose={() => !saving && setAction(null)} zIndex={300}>
        {action && (
          <div>
            <div style={{ font: '800 18px Plus Jakarta Sans', color: c.ink, marginBottom: 4, letterSpacing: '-0.02em' }}>{ACTION_COPY[action].title}</div>
            <div style={{ font: '500 12px Plus Jakarta Sans', color: c.muted, marginBottom: 14, lineHeight: 1.45 }}>{ACTION_COPY[action].help}</div>

            <label style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, marginBottom: 6, display: 'block' }}>{ACTION_COPY[action].amountLabel}</label>
            <input
              ref={amountRef}
              inputMode="decimal"
              value={amountInput}
              onChange={e => { setAmountInput(sanitizeAmountInput(e.target.value)); setActionError(null) }}
              onFocus={e => { selectOnFocus(e.target); setAmountFocused(true) }}
              onBlur={() => {
                setAmountFocused(false)
                const r = evaluateAmountExpression(amountInput)
                if (r !== null) setAmountInput(String(round2(r)))
              }}
              onKeyDown={e => { if (e.key === 'Enter') void submit() }}
              placeholder="₹0"
              style={inputStyle}
              autoFocus
            />
            {amountFocused && <AmountOperatorRow inputRef={amountRef} onChange={setAmountInput} />}

            {preview && (
              <div style={{ marginTop: 12, background: c.surface2, borderRadius: 12, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {([['Current reserve', fmt(preview.current)], ['New reserve', fmt(preview.next)], ['Difference', `${preview.difference > 0 ? '+' : preview.difference < 0 ? '−' : ''}${fmt(Math.abs(preview.difference))}`]] as const).map(([l, v]) => (
                  <div key={l} style={{ display: 'flex', justifyContent: 'space-between', font: `${l === 'Difference' ? 700 : 600} 13px Plus Jakarta Sans`, color: l === 'Difference' ? c.ink : c.muted }}>
                    <span>{l}</span><span>{v}</span>
                  </div>
                ))}
              </div>
            )}
            {action === 'take_out' && (
              <div style={{ font: '600 12px Plus Jakarta Sans', color: overTakeOut ? c.bad : c.muted, marginTop: 8 }}>
                {overTakeOut ? `You can take out at most ${fmt(reserve)}.` : `Reserve now: ${fmt(reserve)}`}
              </div>
            )}

            <label style={{ font: '700 12px Plus Jakarta Sans', color: c.muted, margin: '14px 0 6px', display: 'block' }}>Note (optional)</label>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={120} placeholder={action === 'take_out' ? 'e.g. Moved to FD' : 'e.g. Bonus'} style={inputStyle} />

            {actionError && <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginTop: 10 }}>{actionError}</div>}

            <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
              <button onClick={() => setAction(null)} disabled={saving} style={{ flex: 1, background: c.surface2, color: c.muted, border: 'none', borderRadius: 14, padding: '14px', font: '700 14px Plus Jakarta Sans', cursor: 'pointer' }}>Cancel</button>
              <button
                onClick={() => void submit()}
                disabled={saving || !amountValid || overTakeOut || (preview !== null && preview.difference === 0)}
                style={{ flex: 2, background: c.warn, color: '#fff', border: 'none', borderRadius: 14, padding: '14px', font: '700 14px Plus Jakarta Sans', cursor: saving ? 'not-allowed' : 'pointer', opacity: (saving || !amountValid || overTakeOut || (preview !== null && preview.difference === 0)) ? 0.6 : 1 }}
              >
                {saving ? 'Saving…' : ACTION_COPY[action].button}
              </button>
            </div>
          </div>
        )}
      </BottomSheet>
    </div>
  )
}
