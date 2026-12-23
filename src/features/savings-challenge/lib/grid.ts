import { fmt } from '@/lib/utils'

/** A cell's label: its amount, in the app's money format. */
export const cellLabel = (paise: number) => fmt(paise / 100)

/** Smallest comfortable touch target (Apple HIG 44pt / Material 48dp). */
export const MIN_TOUCH_PX = 44
export const CELL_GAP_PX = 6
/** Horizontal padding inside a cell, each side. */
export const CELL_PAD_PX = 4
const COLUMN_STEPS = [10, 5, 4] as const

/**
 * Columns for the cell grid, from the grid's measured width (not a viewport
 * breakpoint): the widest that keeps every cell at least MIN_TOUCH_PX wide AND wide
 * enough for its longest amount label. 10 → 5 → 4. Width 0 (not measured yet)
 * gives 5, the phone layout, so the first paint never overflows.
 */
export function gridColumns(containerPx: number, widestLabelPx: number): number {
  if (!(containerPx > 0)) return 5
  const need = Math.max(MIN_TOUCH_PX, Math.ceil(widestLabelPx) + 2 * CELL_PAD_PX)
  for (const cols of COLUMN_STEPS) {
    const cell = (containerPx - (cols - 1) * CELL_GAP_PX) / cols
    if (cell >= need) return cols
  }
  return COLUMN_STEPS[COLUMN_STEPS.length - 1]
}
