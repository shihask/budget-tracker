import { describe, it, expect } from 'vitest'
import {
  emergencyBacking, emergencyRebuild, recentEmergencyUse, recentUseSince, emergencyTileHint, emergencyTarget,
  REBUILD_NUDGE_DAYS,
} from '@/lib/emergency-fund'

const fmt = (n: number) => `₹${n}`
const spending = (monthly: number) => ({ source: 'spending' as const, monthly, months: 3 })
const today = new Date(2026, 11, 1) // 1 Dec 2026

describe('emergencyBacking', () => {
  it('null when fully backed, at the edge, or no reserve', () => {
    expect(emergencyBacking(25839.29, 4131)).toBeNull()
    expect(emergencyBacking(4131, 4131)).toBeNull()
    expect(emergencyBacking(-500, 0)).toBeNull()
  })
  it('partly backed', () => {
    expect(emergencyBacking(2000, 4131)).toEqual({ reserve: 4131, backed: 2000, shortfall: 2131 })
  })
  it('negative balance backs nothing', () => {
    expect(emergencyBacking(-1500, 4131)).toEqual({ reserve: 4131, backed: 0, shortfall: 4131 })
  })
  it('paise-exact', () => {
    expect(emergencyBacking(100.1, 100.3)?.shortfall).toBe(0.2)
  })
})

describe('emergencyRebuild', () => {
  it('gap over the target months, rounded up to a rupee', () => {
    const t = emergencyTarget(4131, spending(18000), 3) // target 54,000
    expect(emergencyRebuild(t, 4131)).toEqual({ gap: 49869, monthly: 16623, months: 3 })
  })
  it('12-month target rebuilds over 12 months', () => {
    const t = emergencyTarget(0, spending(10000), 12) // 120,000
    expect(emergencyRebuild(t, 0)).toEqual({ gap: 120000, monthly: 10000, months: 12 })
  })
  it('null once reached, without a target, or while loading', () => {
    expect(emergencyRebuild(emergencyTarget(60000, spending(18000), 3), 60000)).toBeNull()
    expect(emergencyRebuild(emergencyTarget(0, { source: 'none', monthly: 0, months: 0 }, 3), 0)).toBeNull()
    expect(emergencyRebuild(null, 0)).toBeNull()
  })
})

describe('recentEmergencyUse', () => {
  const since = recentUseSince(today)
  it('window starts REBUILD_NUDGE_DAYS back', () => {
    expect(REBUILD_NUDGE_DAYS).toBe(60)
    expect(since).toBe('2026-10-02')
  })
  it('sums net uses and reports the latest', () => {
    const r = recentEmergencyUse([
      { transaction_id: 'a', delta: -3000, entry_date: '2026-11-10' },
      { transaction_id: 'b', delta: -500, entry_date: '2026-11-20' },
    ], today)
    expect(r).toEqual({ total: 3500, lastDate: '2026-11-20' })
  })
  it('an edit cut nets down; an untoggle nets out', () => {
    const r = recentEmergencyUse([
      { transaction_id: 'a', delta: -3000, entry_date: '2026-11-10' },
      { transaction_id: 'a', delta: 1000, entry_date: '2026-11-11' },
      { transaction_id: 'b', delta: -500, entry_date: '2026-11-20' },
      { transaction_id: 'b', delta: 500, entry_date: '2026-11-21' },
    ], today)
    expect(r).toEqual({ total: 2000, lastDate: '2026-11-10' })
  })
  it('ignores rows outside the window and unlinked rows; null when nothing remains', () => {
    expect(recentEmergencyUse([
      { transaction_id: 'a', delta: -3000, entry_date: '2026-09-30' },
      { transaction_id: 'a', delta: 1000, entry_date: '2026-11-11' },
      { transaction_id: null, delta: -800, entry_date: '2026-11-15' },
    ], today)).toBeNull()
    expect(recentEmergencyUse([], today)).toBeNull()
  })
})

describe('emergencyTileHint', () => {
  const t = emergencyTarget(4131, spending(18000), 3)
  it('backing outranks coverage', () => {
    expect(emergencyTileHint(t, emergencyBacking(2000, 4131), fmt)).toBe('Only ₹2000 backed')
  })
  it('coverage when backed; null without a target', () => {
    expect(emergencyTileHint(t, null, fmt)).toBe('Covers 0.2 of 3 months')
    expect(emergencyTileHint(null, null, fmt)).toBeNull()
  })
})
