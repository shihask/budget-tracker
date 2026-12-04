import { useTheme } from '@/lib/theme-context'
import type { Suggestion } from '@/lib/quick-suggest'

interface Props {
  items: Suggestion[]
  activeIndex: number
  /** One muted detail line per row, built by the sheet from what passed the thresholds. */
  detail: (s: Suggestion) => string
  onPick: (s: Suggestion) => void
  onHover: (i: number) => void
}

/** Description autocomplete for Quick Add (docs/claude/quick-add-suggestions.md).
 *  An overlay under the input, so typing never shifts the form. Rows act on
 *  mousedown with preventDefault: a click would land after the input's blur has
 *  already closed the list. */
export function DescriptionSuggestions({ items, activeIndex, detail, onPick, onHover }: Props) {
  const c = useTheme()
  if (items.length === 0) return null
  return (
    <div
      role="listbox"
      aria-label="Matching past entries"
      style={{
        position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: 30,
        background: c.surface, border: `1px solid ${c.faint}`, borderRadius: 12,
        boxShadow: '0 8px 24px rgba(0,0,0,0.18)', overflow: 'hidden',
      }}
    >
      {items.map((s, i) => {
        const active = i === activeIndex
        const sub = detail(s)
        return (
          <div
            key={s.key}
            role="option"
            aria-selected={active}
            onMouseDown={e => { e.preventDefault(); onPick(s) }}
            onMouseEnter={() => onHover(i)}
            style={{
              padding: '9px 12px', cursor: 'pointer',
              background: active ? c.accentSoft : 'transparent',
              borderTop: i === 0 ? 'none' : `1px solid ${c.faint}`,
            }}
          >
            <div style={{ font: '700 13px Plus Jakarta Sans', color: active ? c.accent : c.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {s.label}
            </div>
            {sub && (
              <div style={{ font: '600 11px Plus Jakarta Sans', color: c.muted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {sub}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
