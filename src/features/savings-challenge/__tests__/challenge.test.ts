import { describe, it, expect } from 'vitest'
import {
  PRESET, challengeTargetPaise, cellAmounts, challengeStats, challengePace, projectedCompletion,
  planPreview, requiredCellsPerWeek, milestones, milestoneCrossed, imbalanceInsight, smartPick,
  challengeConfigError, addDays, daysBetween, type CellLike, type PickCell,
} from '../../../../supabase/functions/_shared/savings-challenge.ts'

const cells = (start: number, inc: number, n: number, done: (i: number) => boolean = () => false): CellLike[] =>
  cellAmounts(start, inc, n).map((amount_paise, cell_index) => ({ cell_index, amount_paise, completed_at: done(cell_index) ? '2026-12-01T10:00:00Z' : null }))

describe('target', () => {
  it('preset ₹20 + ₹20 × 100 cells = ₹1,01,000', () => {
    expect(challengeTargetPaise(PRESET.startPaise, PRESET.incrementPaise, PRESET.cellCount)).toBe(10_100_000)
    expect(cellAmounts(PRESET.startPaise, PRESET.incrementPaise, PRESET.cellCount).reduce((a, b) => a + b, 0)).toBe(10_100_000)
  })
  it('custom targets match the series sum', () => {
    for (const [s, i, n] of [[1000, 500, 52], [5000, 0, 30], [100, 100, 1], [2050, 1175, 199], [1, 1, 200]]) {
      const sum = cellAmounts(s, i, n).reduce((a, b) => a + b, 0)
      expect(challengeTargetPaise(s, i, n)).toBe(sum)
      expect(Number.isInteger(challengeTargetPaise(s, i, n))).toBe(true)
    }
    expect(challengeTargetPaise(5000, 0, 30)).toBe(150_000)
    expect(challengeTargetPaise(100, 100, 1)).toBe(100)
  })
  it('validates config like the RPC', () => {
    expect(challengeConfigError({ startPaise: 2000, incrementPaise: 2000, cellCount: 100, cellsPerWeek: 2 })).toBeNull()
    expect(challengeConfigError({ startPaise: 0, incrementPaise: 2000, cellCount: 100, cellsPerWeek: 2 })).not.toBeNull()
    expect(challengeConfigError({ startPaise: 2000, incrementPaise: -1, cellCount: 100, cellsPerWeek: 2 })).not.toBeNull()
    expect(challengeConfigError({ startPaise: 2000, incrementPaise: 0, cellCount: 201, cellsPerWeek: 2 })).not.toBeNull()
    expect(challengeConfigError({ startPaise: 2000, incrementPaise: 0, cellCount: 10, cellsPerWeek: 15 })).not.toBeNull()
  })
})

describe('stats: cell % vs money %', () => {
  it('37 smallest cells = 37% of cells but 13% of the money', () => {
    const s = challengeStats(cells(2000, 2000, 100, i => i < 37))
    expect(s.completedCells).toBe(37)
    expect(s.cellPct).toBe(37)
    expect(s.savedPaise).toBe(1_406_000)            // 20 × (1+…+37) = ₹14,060
    expect(s.remainingPaise).toBe(10_100_000 - 1_406_000)
    expect(s.moneyPct).toBe(13)
    expect(s.isComplete).toBe(false)
  })
  it('37 largest cells = 37% of cells but 60% of the money', () => {
    const s = challengeStats(cells(2000, 2000, 100, i => i >= 63))
    expect(s.cellPct).toBe(37)
    expect(s.moneyPct).toBe(60)
  })
  it('floors, so 100% only when every cell is done', () => {
    expect(challengeStats(cells(2000, 2000, 100, i => i !== 0)).moneyPct).toBe(99)
    expect(challengeStats(cells(2000, 2000, 100, i => i !== 0)).cellPct).toBe(99)
    const all = challengeStats(cells(2000, 2000, 100, () => true))
    expect([all.cellPct, all.moneyPct, all.isComplete, all.remainingPaise]).toEqual([100, 100, true, 0])
  })
  it('empty challenge is 0/0', () => {
    expect(challengeStats([])).toMatchObject({ cellPct: 0, moneyPct: 0, isComplete: false })
  })
})

describe('pace', () => {
  const base = { startDate: '2026-12-01', cellsPerWeek: 2, totalCells: 100 }
  it('on track at exactly the plan', () => {
    expect(challengePace({ ...base, today: '2026-12-15', completed: 4 }).status).toBe('on_track')
  })
  it('ahead by one cell', () => {
    expect(challengePace({ ...base, today: '2026-12-15', completed: 5 }).status).toBe('ahead')
  })
  it('one cell behind is still on track; two is behind', () => {
    expect(challengePace({ ...base, today: '2026-12-15', completed: 3 }).status).toBe('on_track')
    expect(challengePace({ ...base, today: '2026-12-15', completed: 2 }).status).toBe('behind')
  })
  it('a future start date is never behind', () => {
    expect(challengePace({ ...base, today: '2026-11-20', completed: 0 }).status).toBe('on_track')
  })
  it('expected never exceeds the cell count', () => {
    expect(challengePace({ ...base, today: '2030-01-01', completed: 100 }).expected).toBe(100)
  })
})

describe('projection (computed only, never a deadline)', () => {
  it('uses the planned pace before any completion', () => {
    const p = projectedCompletion({ startDate: '2026-12-01', today: '2026-12-01', cellsPerWeek: 2, completed: 0, totalCells: 100 })
    expect(p).toEqual({ date: addDays('2026-12-01', 350), basis: 'planned', cellsPerWeek: 2 })
  })
  it('uses the actual rate once cells are done', () => {
    // 6 cells in 2 weeks = 3/week → 94 left ≈ 31.33 weeks → 220 days
    const p = projectedCompletion({ startDate: '2026-12-01', today: '2026-12-15', cellsPerWeek: 2, completed: 6, totalCells: 100 })!
    expect(p.basis).toBe('actual')
    expect(p.cellsPerWeek).toBe(3)
    expect(p.date).toBe(addDays('2026-12-15', 220))
  })
  it('in the first week counts at least one week elapsed', () => {
    const p = projectedCompletion({ startDate: '2026-12-01', today: '2026-12-02', cellsPerWeek: 2, completed: 4, totalCells: 100 })!
    expect(p.cellsPerWeek).toBe(4)
  })
  it('null when complete', () => {
    expect(projectedCompletion({ startDate: '2026-12-01', today: '2026-12-15', cellsPerWeek: 2, completed: 100, totalCells: 100 })).toBeNull()
  })
  it('create preview: 100 cells at 2/week = 50 weeks, ₹2,020 a week on average', () => {
    const p = planPreview({ startPaise: 2000, incrementPaise: 2000, cellCount: 100, cellsPerWeek: 2, startDate: '2026-12-23' })
    expect(p.targetPaise).toBe(10_100_000)
    expect(p.weeks).toBe(50)
    expect(p.projectedDate).toBe(addDays('2026-12-23', 350))
    expect(p.avgWeeklyPaise).toBe(202_000)
    expect(p.requiredCellsPerWeek).toBeNull()
  })
  it('required pace for a deadline', () => {
    expect(requiredCellsPerWeek(100, '2026-12-01', addDays('2026-12-01', 70))).toBe(10)
    expect(requiredCellsPerWeek(10, '2026-12-01', '2026-12-01')).toBeNull()
  })
  it('date helpers', () => {
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1)
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
  })
})

describe('milestones', () => {
  it('quarters of 100 are 25/50/75/100', () => {
    expect(milestones(100)).toEqual([25, 50, 75, 100])
  })
  it('detects the crossing, including a batch that jumps two', () => {
    expect(milestoneCrossed(24, 25, 100)).toBe(25)
    expect(milestoneCrossed(25, 26, 100)).toBeNull()
    expect(milestoneCrossed(40, 80, 100)).toBe(75)
    expect(milestoneCrossed(99, 100, 100)).toBe(100)
    expect(milestoneCrossed(25, 24, 100)).toBeNull() // undo never celebrates
  })
  it('small challenges', () => {
    expect(milestones(1)).toEqual([1])
    expect(milestones(10)).toEqual([3, 5, 8, 10])
  })
})

describe('imbalance insight', () => {
  it('shows when the small cells were done first', () => {
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i < 37))).toBe(true)
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i < 25))).toBe(true)
  })
  it('stays quiet for a mixed or large-first pattern', () => {
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i % 3 === 0))).toBe(false)
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i >= 63))).toBe(false)
  })
  it('stays quiet early, near the end, and when cells are all equal', () => {
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i < 20))).toBe(false)
    expect(imbalanceInsight(cells(2000, 2000, 100, i => i < 97))).toBe(false)
    expect(imbalanceInsight(cells(5000, 0, 100, i => i < 50))).toBe(false)
  })
})

// ── Smart Save ──────────────────────────────────────────────────────────────

function bruteForce(items: PickCell[], budget: number): { total: number; count: number } {
  let best = { total: 0, count: 0 }
  for (let mask = 0; mask < 1 << items.length; mask++) {
    let t = 0, c = 0
    for (let i = 0; i < items.length; i++) if (mask & (1 << i)) { t += items[i].amount_paise; c++ }
    if (t <= budget && (t > best.total || (t === best.total && c < best.count))) best = { total: t, count: c }
  }
  return best
}

function rng(seed: number) {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
}

function checkPick(pick: ReturnType<typeof smartPick>, pending: PickCell[], budget: number) {
  const ids = pick.cells.map(c => c.cell_index)
  expect(new Set(ids).size).toBe(ids.length)                       // no duplicates
  const pendingIds = new Set(pending.map(c => c.cell_index))
  expect(ids.every(i => pendingIds.has(i))).toBe(true)              // pending only
  expect(pick.cells.reduce((s, c) => s + c.amount_paise, 0)).toBe(pick.totalPaise)
  expect(pick.totalPaise).toBeLessThanOrEqual(budget)               // never over budget
}

describe('smartPick', () => {
  it('matches brute force on random small sequence challenges', () => {
    const r = rng(7)
    for (let trial = 0; trial < 300; trial++) {
      const start = 100 * (1 + Math.floor(r() * 50))
      const inc = 100 * Math.floor(r() * 30)
      const n = 1 + Math.floor(r() * 30)
      const all = cellAmounts(start, inc, n).map((amount_paise, cell_index) => ({ cell_index, amount_paise }))
      const pending = all.filter(() => r() < 0.5).slice(0, 16)
      const budget = Math.floor(r() * (start * 8 + inc * n * 4))
      const pick = smartPick(pending, budget, start, inc)
      checkPick(pick, pending, budget)
      expect(pick.exact).toBe(true)
      const best = bruteForce(pending, budget)
      expect(pick.totalPaise).toBe(best.total)
      expect(pick.cells.length).toBe(best.count)
    }
  })

  it('the 100-cell preset is exact and fast', () => {
    const pending = cellAmounts(2000, 2000, 100).map((amount_paise, cell_index) => ({ cell_index, amount_paise })).filter(c => c.cell_index % 7 !== 3)
    const t0 = performance.now()
    const pick = smartPick(pending, 73_310, 2000, 2000) // ₹733.10
    const ms = performance.now() - t0
    checkPick(pick, pending, 73_310)
    expect(pick.exact).toBe(true)
    expect(pick.totalPaise).toBe(72_000)  // budget rounds down to a ₹20 multiple; ₹720 is reachable
    expect(ms).toBeLessThan(2000)
  })

  it('a full 200-cell challenge with a large budget stays exact', () => {
    const pending = cellAmounts(1000, 1000, 200).map((amount_paise, cell_index) => ({ cell_index, amount_paise }))
    const pick = smartPick(pending, 5_000_000, 1000, 1000)
    checkPick(pick, pending, 5_000_000)
    expect(pick.exact).toBe(true)
    expect(pick.totalPaise).toBe(5_000_000)
  })

  it('prefers fewer cells on a tie', () => {
    // cells ₹20, ₹40, ₹60 with ₹60: {60} beats {20, 40}
    const pending = cellAmounts(2000, 2000, 3).map((amount_paise, cell_index) => ({ cell_index, amount_paise }))
    expect(smartPick(pending, 6000, 2000, 2000).cells.map(c => c.cell_index)).toEqual([2])
  })

  it('increment 0: as many equal cells as fit', () => {
    const pending = cellAmounts(5000, 0, 30).map((amount_paise, cell_index) => ({ cell_index, amount_paise }))
    const pick = smartPick(pending, 17_999, 5000, 0)
    expect(pick).toMatchObject({ totalPaise: 15_000, exact: true })
    expect(pick.cells).toHaveLength(3)
  })

  it('budget below the smallest cell, empty input, duplicates', () => {
    const pending = cellAmounts(2000, 2000, 5).map((amount_paise, cell_index) => ({ cell_index, amount_paise }))
    expect(smartPick(pending, 1999, 2000, 2000)).toEqual({ cells: [], totalPaise: 0, exact: true })
    expect(smartPick([], 10_000, 2000, 2000).totalPaise).toBe(0)
    const dup = [...pending, pending[4]]
    const pick = smartPick(dup, 100_000, 2000, 2000)
    checkPick(pick, pending, 100_000)
    expect(pick.totalPaise).toBe(30_000)
  })

  it('rows that break the sequence use the exact generic DP when it fits', () => {
    const pending: PickCell[] = [{ cell_index: 0, amount_paise: 700 }, { cell_index: 1, amount_paise: 1100 }, { cell_index: 2, amount_paise: 1300 }]
    const pick = smartPick(pending, 2000, 2000, 2000)
    expect(pick).toMatchObject({ totalPaise: 2000, exact: true })
  })

  it('a huge non-sequence input is labelled approximate', () => {
    const r = rng(3)
    const pending: PickCell[] = Array.from({ length: 150 }, (_, i) => ({ cell_index: i, amount_paise: 1_000_003 + Math.floor(r() * 9_000_000) }))
    const budget = 400_000_000
    const pick = smartPick(pending, budget, 1, 1)
    checkPick(pick, pending, budget)
    expect(pick.exact).toBe(false)
    expect(pick.totalPaise).toBeGreaterThan(budget * 0.99)
  })
})
