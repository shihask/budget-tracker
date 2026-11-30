import { useState } from 'react'
import { useTheme } from '@/lib/theme-context'
import { localIso } from '@/lib/utils'
import { fmtDue, parseIsoDate } from '@/lib/recurring'
import { BottomSheet } from './BottomSheet'

// Which due date a payment is for — see paidForChoices / paid_through in recurring.ts.

interface PickerProps {
  options: Date[]
  value: string
  onChange: (iso: string) => void
  label?: string
  /** "late" tags past dues — right when paying, misleading when correcting a past payment. */
  showLate?: boolean
  /** The due already on record; tagged "current". */
  currentIso?: string
}

export function PaidForPicker({ options, value, onChange, label = 'Paying for', showLate = true, currentIso }: PickerProps) {
  const c = useTheme()
  const today = localIso(new Date())
  return (
    <div style={{ marginBottom: 16 }}>
      <label style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, textTransform: 'uppercase', letterSpacing: '0.04em', display: 'block', marginBottom: 6 }}>{label}</label>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {options.map(d => {
          const iso = localIso(d)
          const on = iso === value
          const late = showLate && iso < today
          const isCurrent = iso === currentIso
          return (
            <button
              key={iso}
              type="button"
              onClick={() => onChange(iso)}
              style={{
                flex: 1, minWidth: 84, borderRadius: 11, padding: '9px 10px', cursor: 'pointer',
                background: on ? c.accentSoft : c.surface2,
                border: `1.5px solid ${on ? c.accent : c.faint}`,
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1,
              }}
            >
              <span style={{ font: '700 13px Plus Jakarta Sans', color: on ? c.accent : c.ink }}>Due {fmtDue(d)}</span>
              {isCurrent
                ? <span style={{ font: '600 10px Plus Jakarta Sans', color: c.muted }}>current</span>
                : late && <span style={{ font: '600 10px Plus Jakarta Sans', color: c.warn }}>late</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

interface SheetProps {
  open: boolean
  name: string
  options: Date[]
  current: Date | null
  /** When the last payment was actually made — named so nobody mistakes this sheet for paying. */
  lastPaidDate: string | null
  /** The card action that records a new payment ("Record Contribution", "Mark Paid"). */
  recordLabel: string
  onClose: () => void
  onSave: (iso: string) => Promise<void>
}

// Corrects which due the latest payment was for, without recording another payment.
export function PaidForSheet({ open, name, options, current, lastPaidDate, recordLabel, onClose, onSave }: SheetProps) {
  const c = useTheme()
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reset to the current value each time the sheet opens (or for another item).
  const currentIso = current ? localIso(current) : ''
  const openKey = open ? `${name}|${currentIso}` : ''
  const [seenKey, setSeenKey] = useState('')
  if (openKey !== seenKey) {
    setSeenKey(openKey)
    if (open) { setValue(currentIso); setError(null) }
  }

  // Only a different date is a change; re-saving the current one used to close silently.
  const changed = !!value && value !== currentIso
  // Moving the date earlier un-pays the first due after it.
  const reopened = changed && value < currentIso ? options.find(d => localIso(d) > value) ?? null : null

  return (
    <BottomSheet open={open} onClose={onClose} showHelpButton={false} zIndex={300} maxHeight="85svh">
      <div style={{ font: '800 17px Plus Jakarta Sans', color: c.ink, marginBottom: 6 }}>Fix your last payment's date</div>
      <div style={{ font: '600 13px Plus Jakarta Sans', color: c.muted, lineHeight: 1.6, marginBottom: 16 }}>
        This doesn't record a new payment or move money. It only changes which due your
        last <strong style={{ color: c.ink }}>{name}</strong> payment
        {lastPaidDate && <> on <strong style={{ color: c.ink }}>{fmtDue(parseIsoDate(lastPaidDate))}</strong></>} counted for.
      </div>
      <PaidForPicker options={options} value={value} onChange={setValue} label="Last payment was for" showLate={false} currentIso={currentIso} />
      {changed && (
        <div style={{ font: '600 12px Plus Jakarta Sans', color: c.muted, lineHeight: 1.5, marginTop: -6, marginBottom: 14 }}>
          {reopened
            ? <>Due {fmtDue(reopened)} becomes unpaid again. Record it with <strong style={{ color: c.ink }}>{recordLabel}</strong>.</>
            : <>Dues up to {fmtDue(parseIsoDate(value))} will count as paid.</>}
        </div>
      )}
      {error && <div style={{ font: '600 12px Plus Jakarta Sans', color: c.bad, marginBottom: 12 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10 }}>
        <button onClick={onClose} style={{ flex: 1, background: c.surface2, color: c.muted, border: 'none', borderRadius: 12, padding: '13px', font: '700 14px Plus Jakarta Sans', cursor: 'pointer' }}>Cancel</button>
        <button
          disabled={!changed || saving}
          onClick={async () => {
            setSaving(true); setError(null)
            try { await onSave(value); onClose() }
            catch (e) { setError((e as { message?: string })?.message || 'Could not save. Try again.') }
            setSaving(false)
          }}
          style={{ flex: 2, background: c.accent, color: '#fff', border: 'none', borderRadius: 12, padding: '13px', font: '700 14px Plus Jakarta Sans', cursor: saving ? 'not-allowed' : 'pointer', opacity: !changed || saving ? 0.6 : 1 }}
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </BottomSheet>
  )
}
