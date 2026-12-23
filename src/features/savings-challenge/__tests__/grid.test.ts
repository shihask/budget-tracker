import { describe, it, expect } from 'vitest'
import { gridColumns, MIN_TOUCH_PX, CELL_GAP_PX } from '../lib/grid'

const cellWidth = (w: number, cols: number) => (w - (cols - 1) * CELL_GAP_PX) / cols

describe('gridColumns', () => {
  it('a 375px phone (343px grid) gets 5 columns, each ≥ 44px', () => {
    const cols = gridColumns(343, 40)
    expect(cols).toBe(5)
    expect(cellWidth(343, cols)).toBeGreaterThanOrEqual(MIN_TOUCH_PX)
  })
  it('a tablet / desktop column (≈680px) gets 10', () => {
    expect(gridColumns(680, 40)).toBe(10)
  })
  it('decides on the label too, not just 44px', () => {
    // 520px fits ten 46.6px cells — enough for 44px, not for a 60px label
    expect(gridColumns(520, 30)).toBe(10)
    expect(gridColumns(520, 60)).toBe(5)
  })
  it('falls to 4 for very long custom amounts', () => {
    expect(gridColumns(343, 62)).toBe(4)
  })
  it('unmeasured width paints the phone layout', () => {
    expect(gridColumns(0, 40)).toBe(5)
  })
  it('10 or 5 columns are only ever chosen when the cell meets 44px and the label', () => {
    for (let w = 200; w <= 900; w += 7) {
      const cols = gridColumns(w, 36)
      if (cols !== 4) expect(cellWidth(w, cols)).toBeGreaterThanOrEqual(Math.max(MIN_TOUCH_PX, 36 + 8))
    }
  })
})
