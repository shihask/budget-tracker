import { useMemo, useRef, useState } from 'react'
import { useTheme } from '@/lib/theme-context'
import { FEATURE_ICONS } from '@/lib/feature-icons'
import { fmt, localIso, selectOnFocus } from '@/lib/utils'
import { evaluateAmountExpression, sanitizeAmountInput } from '@/lib/amountExpression'
import { BottomSheet, HelpText } from '@/components/BottomSheet'
import type { Goal } from '@/types'
import {
  PRESET, MAX_CELLS, MAX_CELLS_PER_WEEK, DEFAULT_REMINDER_TIME, challengeConfigError, planPreview,
} from '../../../../supabase/functions/_shared/savings-challenge.ts'
import { challengeErrorText, deviceTimeZone, type ChallengeCreateInput } from '../lib/rpc'
import { ReminderFields, type ReminderValue } from './ReminderFields'

// App mounts this only while it is open, so every opening starts from the preset.
interface Props {
  open: boolean
  onClose: () => void
  onCreate: (input: ChallengeCreateInput) => Promise<Goal>
  onCreated: (goal: Goal) => void
  notificationsEnabled: boolean
}

const fmtLong = (iso: string) => new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
const toPaise = (s: string) => {
  const r = evaluateAmountExpression(s)
  return r === null ? NaN : Math.round(r * 100)
}

export function ChallengeCreateSheet({ open, onClose, onCreate, onCreated, notificationsEnabled }: Props) {
  const c = useTheme()
  const Icon = FEATURE_ICONS.savings_challenge
  const [mode, setMode] = useState<'preset' | 'custom'>('preset')
  const [name, setName] = useState('100-Cell Savings Challenge')
  const [start, setStart] = useState(String(PRESET.startPaise / 100))
  const [inc, setInc] = useState(String(PRESET.incrementPaise / 100))
  const [cells, setCells] = useState(String(PRESET.cellCount))
  const [perWeek, setPerWeek] = useState(String(PRESET.cellsPerWeek))
  const [startDate, setStartDate] = useState(localIso(new Date()))
  const [targetDate, setTargetDate] = useState('')
  const [reminder, setReminder] = useState<ReminderValue>({ enabled: true, time: DEFAULT_REMINDER_TIME, days: [0, 1, 2, 3, 4, 5, 6], weekly: false })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef<{ key: string; id: string } | null>(null)

  const cfg = mode === 'preset'
    ? { startPaise: PRESET.startPaise, incrementPaise: PRESET.incrementPaise, cellCount: PRESET.cellCount, cellsPerWeek: Number(perWeek) }
    : { startPaise: toPaise(start), incrementPaise: toPaise(inc || '0'), cellCount: Number(cells), cellsPerWeek: Number(perWeek) }
  const cfgError = challengeConfigError(cfg)
  const dateError = targetDate && targetDate <= startDate ? 'The target date must be after the start date.' : null
  const preview = useMemo(
    () => (cfgError ? null : planPreview({ ...cfg, startDate, targetDate: targetDate || null })),
    [cfgError, cfg.startPaise, cfg.incrementPaise, cfg.cellCount, cfg.cellsPerWeek, startDate, targetDate], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const canSave = !saving && !cfgError && !dateError && name.trim().length > 0 && (!reminder.enabled || reminder.days.length > 0)

  const submit = async () => {
    if (!canSave) return
    const input: Omit<ChallengeCreateInput, 'clientId'> = {
      name: name.trim(), ...cfg, startDate, targetDate: targetDate || null,
      reminderEnabled: reminder.enabled, reminderTime: reminder.time, reminderDays: reminder.days,
      reminderTz: deviceTimeZone(), weeklySummary: reminder.weekly,
    }
    // One id per distinct form: a retry after a lost answer can't create two challenges.
    const key = JSON.stringify([input.name, cfg, startDate, input.targetDate])
    if (requestRef.current?.key !== key) requestRef.current = { key, id: crypto.randomUUID() }
    setSaving(true); setError(null)
    try {
      const goal = await onCreate({ ...input, clientId: requestRef.current.id })
      onCreated(goal)
    } catch (err) {
      setError(challengeErrorText(err))
    }
    setSaving(false)
  }

  const label: React.CSSProperties = { font: '600 11px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em', display: 'block', marginBottom: 5 }
  const inp: React.CSSProperties = { width: '100%', boxSizing: 'border-box', background: c.surface2, border: `1.5px solid ${c.faint}`, borderRadius: 11, padding: '10px 12px', font: '600 14px Plus Jakarta Sans', color: c.ink, outline: 'none' }
  const amountInput = (value: string, set: (v: string) => void, aria: string) => (
    <input
      type="text" inputMode="decimal" aria-label={aria} value={value}
      onChange={e => set(sanitizeAmountInput(e.target.value))}
      onFocus={e => selectOnFocus(e.target)}
      style={inp}
    />
  )

  return (
    <BottomSheet open={open} onClose={() => !saving && onClose()} maxHeight="92svh" zIndex={420} dismissible={!saving}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
        <div style={{ width: 32, height: 32, borderRadius: 9, background: c.good, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Icon size={17} color="#fff" aria-hidden />
        </div>
        <div style={{ font: '800 20px Plus Jakarta Sans', color: c.ink, letterSpacing: '-0.02em' }}>Savings Challenge</div>
      </div>
      <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, marginBottom: 18, lineHeight: 1.45 }}>
        Tick a cell each time you put that amount aside. The amounts grow, so do the big ones when you can.
      </div>

      <div role="radiogroup" aria-label="Challenge type" style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        {(['preset', 'custom'] as const).map(m => {
          const active = mode === m
          return (
            <button key={m} role="radio" aria-checked={active} onClick={() => setMode(m)} style={{
              flex: 1, padding: '10px 8px', borderRadius: 12, cursor: 'pointer', textAlign: 'left',
              border: `1.5px solid ${active ? c.good : c.faint}`, background: active ? c.goodSoft : c.surface2,
            }}>
              <div style={{ font: '700 13px Plus Jakarta Sans', color: active ? c.good : c.ink }}>{m === 'preset' ? '100 cells' : 'Custom'}</div>
              <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2 }}>
                {m === 'preset' ? `${fmt(20)}, ${fmt(40)} … ${fmt(2000)}` : 'Your own amounts'}
              </div>
            </button>
          )
        })}
      </div>

      <div style={{ marginBottom: 12 }}>
        <label style={label} htmlFor="sc-name">Name</label>
        <input id="sc-name" value={name} maxLength={80} onChange={e => setName(e.target.value)} style={inp} />
      </div>

      {mode === 'custom' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 12 }}>
          <div><span style={label}>First cell (₹)</span>{amountInput(start, setStart, 'First cell amount')}</div>
          <div><span style={label}>Increase (₹)</span>{amountInput(inc, setInc, 'Increase per cell')}</div>
          <div>
            <span style={label}>Cells</span>
            <input type="number" inputMode="numeric" min={1} max={MAX_CELLS} aria-label="Number of cells" value={cells} onChange={e => setCells(e.target.value.replace(/\D/g, '').slice(0, 3))} style={inp} />
          </div>
        </div>
      )}
      {mode === 'custom' && <HelpText>Each cell is the one before it plus the increase. An increase of 0 makes every cell the same.</HelpText>}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 12 }}>
        <div>
          <label style={label} htmlFor="sc-start">Start date</label>
          <input id="sc-start" type="date" value={startDate} onChange={e => setStartDate(e.target.value || localIso(new Date()))} style={inp} />
        </div>
        <div>
          <label style={label} htmlFor="sc-target">Target date <span style={{ textTransform: 'none' }}>(optional)</span></label>
          <input id="sc-target" type="date" value={targetDate} min={startDate} onChange={e => setTargetDate(e.target.value)} style={inp} />
        </div>
      </div>

      <div style={{ marginBottom: 14 }}>
        <span style={label}>Cells per week</span>
        <div role="radiogroup" aria-label="Cells per week" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {[1, 2, 3, 4, 5, 7, 10, MAX_CELLS_PER_WEEK].map(n => {
            const active = Number(perWeek) === n
            return (
              <button key={n} role="radio" aria-checked={active} onClick={() => setPerWeek(String(n))} style={{
                minWidth: 44, minHeight: 36, borderRadius: 999, border: 'none', cursor: 'pointer',
                font: '700 12px Plus Jakarta Sans', background: active ? c.good : c.surface2, color: active ? '#fff' : c.ink,
              }}>{n}</button>
            )
          })}
        </div>
      </div>

      {preview && (
        <div aria-live="polite" style={{ background: c.goodSoft, border: `1px solid ${c.good}40`, borderRadius: 14, padding: '12px 14px', marginBottom: 14, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 14px' }}>
          {([
            ['Total target', fmt(preview.targetPaise / 100)],
            ['Cells', String(cfg.cellCount)],
            ['Projected finish', fmtLong(preview.projectedDate)],
            ['Average a week', fmt(preview.avgWeeklyPaise / 100)],
          ] as const).map(([l, v]) => (
            <div key={l}>
              <div style={{ font: '600 10px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{l}</div>
              <div style={{ font: '800 15px Plus Jakarta Sans', color: c.ink, marginTop: 2 }}>{v}</div>
            </div>
          ))}
          {preview.requiredCellsPerWeek !== null && (
            <div style={{ gridColumn: '1 / -1', font: '600 12px Plus Jakarta Sans', color: preview.requiredCellsPerWeek > cfg.cellsPerWeek ? c.warn : c.sub }}>
              To finish by {fmtLong(targetDate)} you need about {preview.requiredCellsPerWeek} cells a week.
            </div>
          )}
          <div style={{ gridColumn: '1 / -1', font: '500 11px Plus Jakarta Sans', color: c.muted, lineHeight: 1.4 }}>
            The projected finish is an estimate at {cfg.cellsPerWeek} cells a week, not a deadline.
          </div>
        </div>
      )}
      {(cfgError || dateError) && (
        <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginBottom: 12 }}>{cfgError ?? dateError}</div>
      )}

      <ReminderFields value={reminder} onChange={setReminder} notificationsEnabled={notificationsEnabled} />

      <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, margin: '12px 0 14px', lineHeight: 1.45 }}>
        Completing a cell sets that amount aside for this goal inside your balance. No money moves between accounts and it isn’t counted as spending.
      </div>

      {error && <div role="alert" style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginBottom: 10 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10 }}>
        <button onClick={onClose} disabled={saving} style={{ flex: 1, background: c.surface2, color: c.muted, border: 'none', borderRadius: 14, padding: 13, font: '700 14px Plus Jakarta Sans', cursor: 'pointer' }}>Cancel</button>
        <button onClick={() => void submit()} disabled={!canSave} style={{ flex: 2, background: c.good, color: '#fff', border: 'none', borderRadius: 14, padding: 13, font: '700 14px Plus Jakarta Sans', cursor: canSave ? 'pointer' : 'not-allowed', opacity: canSave ? 1 : 0.5 }}>
          {saving ? 'Creating…' : 'Start challenge'}
        </button>
      </div>
    </BottomSheet>
  )
}
