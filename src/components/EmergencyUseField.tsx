import { useTheme } from '@/lib/theme-context'
import { fmt } from '@/lib/utils'
import { FEATURE_ICONS } from '@/lib/feature-icons'
import { clampedUse } from '@/lib/emergency-fund'

/** "Paid from emergency fund" switch: Quick Add (new expense) and the
 *  transaction edit sheet. The reserve goes down with the expense, so Real Free
 *  Money isn't hit twice. Says up front when the reserve can't cover it all, the
 *  same clamp the server applies. */
export function EmergencyUseField({ on, onToggle, reserve, amount, currentUse = 0, disabled }: {
  on: boolean
  onToggle: (on: boolean) => void
  /** settings.emergency_fund now. */
  reserve: number
  /** The expense amount (what the toggle asks the fund to cover). */
  amount: number
  /** Edit sheet: what this expense already takes from the fund. */
  currentUse?: number
  disabled?: boolean
}) {
  const c = useTheme()
  const Icon = FEATURE_ICONS.emergency_fund
  const available = reserve + currentUse
  const covered = amount > 0 ? clampedUse(amount, reserve, currentUse) : 0
  const partial = on && amount > 0 && covered < amount

  return (
    <div style={{ background: on ? c.warnSoft : c.surface2, borderRadius: 14, padding: '12px 14px', transition: 'background 0.2s' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: disabled ? 'default' : 'pointer' }}>
        <span aria-hidden style={{ width: 30, height: 30, borderRadius: 9, background: on ? c.warn : c.surface, color: on ? '#fff' : c.muted, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <Icon size={15} />
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', font: '700 13px Plus Jakarta Sans', color: c.ink }}>Paid from emergency fund</span>
          <span style={{ display: 'block', font: '500 12px Plus Jakarta Sans', color: c.muted, marginTop: 1 }}>
            {on && amount > 0
              ? `${fmt(covered)} comes out of your ${fmt(available)} reserve.`
              : `Lowers your ${fmt(available)} reserve too, so free money isn’t hit twice.`}
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={disabled}
          onChange={e => onToggle(e.target.checked)}
          aria-label="Paid from emergency fund"
          style={{ width: 20, height: 20, accentColor: c.warn, cursor: disabled ? 'default' : 'pointer', flexShrink: 0 }}
        />
      </label>
      {partial && (
        <div style={{ font: '600 12px Plus Jakarta Sans', color: c.warn, marginTop: 8, lineHeight: 1.45 }}>
          The reserve covers {fmt(covered)} of {fmt(amount)}. The other {fmt(Math.round((amount - covered) * 100) / 100)} comes out of your free money.
        </div>
      )}
    </div>
  )
}
