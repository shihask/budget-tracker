import { useTheme } from '@/lib/theme-context'
import { REMINDER_STEP_MINUTES } from '../../../../supabase/functions/_shared/savings-challenge.ts'

export interface ReminderValue {
  enabled: boolean
  /** 'HH:MM', on a 30-minute step (the push runs every 30 minutes). */
  time: string
  /** 0 = Sunday … 6 = Saturday. */
  days: number[]
  weekly: boolean
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const TIMES = Array.from({ length: (24 * 60) / REMINDER_STEP_MINUTES }, (_, i) => {
  const m = i * REMINDER_STEP_MINUTES
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
})
const timeLabel = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return new Date(2000, 0, 1, h, m).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase()
}

function Switch({ on, onToggle, label }: { on: boolean; onToggle: () => void; label: string }) {
  const c = useTheme()
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={onToggle} style={{
      width: 44, height: 26, borderRadius: 999, border: 'none', cursor: 'pointer', position: 'relative', flexShrink: 0,
      background: on ? c.good : c.surface2, transition: 'background 0.2s',
    }}>
      <span style={{ position: 'absolute', top: 3, left: on ? 21 : 3, width: 20, height: 20, borderRadius: 999, background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,0.2)', transition: 'left 0.2s' }} />
    </button>
  )
}

export function ReminderFields({ value, onChange, notificationsEnabled, disabled = false }: {
  value: ReminderValue
  onChange: (v: ReminderValue) => void
  notificationsEnabled: boolean
  disabled?: boolean
}) {
  const c = useTheme()
  const set = (patch: Partial<ReminderValue>) => !disabled && onChange({ ...value, ...patch })
  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0' }
  return (
    <div style={{ background: c.surface2, borderRadius: 14, padding: '6px 14px 10px', opacity: disabled ? 0.6 : 1 }}>
      <div style={row}>
        <div>
          <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink }}>Daily reminder</div>
          <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>Only if you haven’t completed a cell that day</div>
        </div>
        <Switch on={value.enabled} onToggle={() => set({ enabled: !value.enabled })} label="Daily reminder" />
      </div>
      {value.enabled && (
        <>
          <div style={row}>
            <label htmlFor="sc-time" style={{ font: '600 12px Plus Jakarta Sans', color: c.sub }}>Time</label>
            <select id="sc-time" value={value.time} disabled={disabled} onChange={e => set({ time: e.target.value })} style={{
              background: c.surface, color: c.ink, border: `1.5px solid ${c.faint}`, borderRadius: 10, padding: '8px 10px', font: '600 13px Plus Jakarta Sans', minHeight: 40,
            }}>
              {TIMES.map(t => <option key={t} value={t}>{timeLabel(t)}</option>)}
            </select>
          </div>
          <div role="group" aria-label="Reminder days" style={{ display: 'flex', gap: 4, justifyContent: 'space-between', padding: '4px 0 6px' }}>
            {DAY_LABELS.map((d, i) => {
              const on = value.days.includes(i)
              return (
                <button key={d} aria-pressed={on} aria-label={d} disabled={disabled}
                  onClick={() => set({ days: on ? value.days.filter(x => x !== i) : [...value.days, i].sort() })}
                  style={{ flex: 1, minHeight: 40, borderRadius: 10, border: 'none', cursor: 'pointer', font: '700 11px Plus Jakarta Sans', background: on ? c.good : c.surface, color: on ? '#fff' : c.muted }}>
                  {d.slice(0, 2)}
                </button>
              )
            })}
          </div>
          {value.days.length === 0 && <div style={{ font: '600 11px Plus Jakarta Sans', color: c.bad }}>Pick at least one day, or turn the reminder off.</div>}
        </>
      )}
      <div style={row}>
        <div>
          <div style={{ font: '700 13px Plus Jakarta Sans', color: c.ink }}>Weekly progress</div>
          <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>Mondays, cells this week against your pace</div>
        </div>
        <Switch on={value.weekly} onToggle={() => set({ weekly: !value.weekly })} label="Weekly progress summary" />
      </div>
      <div style={{ font: '500 11px Plus Jakarta Sans', color: c.muted, lineHeight: 1.45, marginTop: 2 }}>
        {notificationsEnabled
          ? 'You get at most one savings reminder a day. Several challenges share one message, sent at your earliest reminder time.'
          : 'Turn on notifications in Settings to receive these.'}
      </div>
    </div>
  )
}
