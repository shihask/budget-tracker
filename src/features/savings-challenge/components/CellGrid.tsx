import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { useTheme } from '@/lib/theme-context'
import type { SavingsChallengeCell } from '@/types'
import { gridColumns, cellLabel, CELL_GAP_PX, CELL_PAD_PX, MIN_TOUCH_PX } from '../lib/grid'

const CELL_FONT = '700 12px Plus Jakarta Sans'

/** Widest amount label at the cell font: canvas measureText, with a char-count fallback. */
function measureWidest(labels: string[]): number {
  try {
    const ctx = document.createElement('canvas').getContext('2d')
    if (ctx) {
      ctx.font = CELL_FONT
      return Math.max(0, ...labels.map(l => ctx.measureText(l).width))
    }
  } catch { /* fall through */ }
  return Math.max(0, ...labels.map(l => l.length * 7.4))
}

interface Props {
  cells: SavingsChallengeCell[]
  /** Cell indexes with a request in flight: disabled and dimmed. */
  busy: Set<number>
  /** Smart Save preview: outlined. */
  highlighted?: Set<number>
  onTap: (cell: SavingsChallengeCell) => void
}

export function CellGrid({ cells, busy, highlighted, onTap }: Props) {
  const c = useTheme()
  const ref = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const widest = useMemo(() => measureWidest(cells.map(x => cellLabel(x.amount_paise))), [cells])

  useLayoutEffect(() => {
    if (ref.current) setWidth(ref.current.clientWidth)
  }, [])
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => setWidth(entries[0].contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const cols = gridColumns(width, widest)

  return (
    <div
      ref={ref}
      role="list"
      aria-label={`Savings cells, ${cols} per row`}
      style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: CELL_GAP_PX }}
    >
      {cells.map(cell => {
        const done = !!cell.completed_at
        const isBusy = busy.has(cell.cell_index)
        const isPicked = highlighted?.has(cell.cell_index) ?? false
        const label = cellLabel(cell.amount_paise)
        return (
          <div role="listitem" key={cell.cell_index}>
            <button
              onClick={() => !isBusy && onTap(cell)}
              disabled={isBusy}
              aria-busy={isBusy || undefined}
              aria-label={`Cell ${cell.cell_index + 1}, ${label}, ${isBusy ? 'saving' : done ? 'completed' : 'pending'}`}
              style={{
                width: '100%', minHeight: MIN_TOUCH_PX, padding: `6px ${CELL_PAD_PX}px`, boxSizing: 'border-box',
                borderRadius: 10, cursor: isBusy ? 'progress' : 'pointer',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1,
                background: done ? c.good : c.surface2,
                border: `1.5px solid ${isPicked ? c.accent : done ? c.good : c.faint}`,
                boxShadow: isPicked ? `0 0 0 2px ${c.accentSoft}` : 'none',
                color: done ? '#fff' : c.ink,
                opacity: isBusy ? 0.55 : 1,
                animation: isBusy ? 'ccSkeletonPulse 1.1s ease-in-out infinite' : undefined,
                transition: 'background 0.2s, border-color 0.2s',
              }}
            >
              {done && <Check size={12} strokeWidth={3} aria-hidden />}
              <span style={{ font: CELL_FONT, whiteSpace: 'nowrap', lineHeight: 1.1 }}>{label}</span>
            </button>
          </div>
        )
      })}
    </div>
  )
}
