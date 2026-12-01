import { describe, it, expect } from 'vitest'
import { createDeferredAlerts } from '@/lib/deferred-alerts'

/** The budget-alert check after a Quick Add save marked "Paid from emergency
 *  fund" waits for the fund step, then runs exactly once. */

describe('createDeferredAlerts', () => {
  it('fund applied: take(id) returns the held check once; closing afterwards runs nothing more', () => {
    const d = createDeferredAlerts<string>()
    d.hold('tx1', 'check tx1')
    expect(d.take('tx1')).toEqual(['check tx1'])   // after set_use succeeded
    expect(d.take()).toEqual([])                   // Quick Add then closes
  })

  it('fund failed, then Keep without fund: nothing on failure, the check on close', () => {
    const d = createDeferredAlerts<string>()
    d.hold('tx1', 'check tx1')
    // set_use rejected → App takes nothing; the sheet shows Retry / Keep.
    expect(d.size).toBe(1)
    expect(d.take()).toEqual(['check tx1'])        // Keep without fund closes the sheet
    expect(d.size).toBe(0)
  })

  it('fund failed, Retry succeeds: runs once, with the fund applied', () => {
    const d = createDeferredAlerts<string>()
    d.hold('tx1', 'check tx1')
    expect(d.take('tx1')).toEqual(['check tx1'])   // the retry's success
    expect(d.take('tx1')).toEqual([])
    expect(d.take()).toEqual([])
  })

  it('take(id) leaves other saves held', () => {
    const d = createDeferredAlerts<string>()
    d.hold('a', 'A')
    d.hold('b', 'B')
    expect(d.take('a')).toEqual(['A'])
    expect(d.take('nope')).toEqual([])
    expect(d.take()).toEqual(['B'])
  })
})
