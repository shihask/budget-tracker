import { describe, it, expect } from 'vitest'
import {
  reminderDecision, buildReminderInputs, localParts, userZone,
  type ReminderChallenge, type ChallengeGoalRow, type ChallengeCellRow,
} from '../../../../supabase/functions/_shared/savings-challenge.ts'

// 2026-12-21 is a Monday. IST = UTC+5:30, so 20:00 IST = 14:30Z, 08:00 IST = 02:30Z.
const MON = '2026-12-21'
const TUE = '2026-12-22'
const ist = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return new Date(Date.parse(`${date}T00:00:00Z`) + ((h * 60 + m) - 330) * 60_000)
}

const ch = (over: Partial<ReminderChallenge> = {}): ReminderChallenge => ({
  id: 'A', name: 'Challenge A', created_at: '2026-12-01T00:00:00Z', is_active: true, archived_at: null,
  start_date: '2026-12-01', cell_count: 100, completed_cells: 6, cells_per_week: 2, target_paise: 10_100_000,
  smallest_pending_paise: 2000, reminder_enabled: true, reminder_time: '20:00', reminder_days: [0, 1, 2, 3, 4, 5, 6],
  reminder_tz: 'Asia/Kolkata', weekly_summary_enabled: false, recent_completions: [], ...over,
})

describe('local time', () => {
  it('Asia/Kolkata parts', () => {
    expect(localParts(ist(TUE, '20:00'), 'Asia/Kolkata')).toEqual({ date: TUE, minutes: 20 * 60, weekday: 2 })
    // 23:59 IST on Tue is still Tue even though UTC has crossed into… Tue 18:29Z
    expect(localParts(ist(TUE, '23:59'), 'Asia/Kolkata').date).toBe(TUE)
    // 00:10 IST Wed is Tue 18:40Z in UTC
    expect(localParts(ist('2026-12-23', '00:10'), 'Asia/Kolkata').date).toBe('2026-12-23')
  })
  it('falls back to Asia/Kolkata for an unknown zone', () => {
    expect(localParts(ist(TUE, '20:00'), 'Not/AZone')).toEqual({ date: TUE, minutes: 1200, weekday: 2 })
  })
  it('the zone is the oldest remindable challenge’s', () => {
    expect(userZone([ch({ id: 'B', created_at: '2026-12-10T00:00:00Z', reminder_tz: 'Europe/London' }), ch({ reminder_tz: 'Asia/Dubai' })])).toBe('Asia/Dubai')
  })
})

describe('slot, window and suppression', () => {
  it('sends at the reminder slot', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch()], sentToday: false })
    expect(d).toMatchObject({ send: true, localDate: TUE, kinds: ['daily'], daily: ['A'] })
  })
  it('not before the slot; within the 2-hour grace window; not after it', () => {
    expect(reminderDecision({ now: ist(TUE, '19:30'), challenges: [ch()], sentToday: false })).toMatchObject({ send: false, reason: 'before_slot' })
    expect(reminderDecision({ now: ist(TUE, '21:30'), challenges: [ch()], sentToday: false }).send).toBe(true)
    expect(reminderDecision({ now: ist(TUE, '22:00'), challenges: [ch()], sentToday: false })).toMatchObject({ send: false, reason: 'after_window' })
  })
  it('respects reminder days', () => {
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ reminder_days: [1, 3, 5] })], sentToday: false }))
      .toMatchObject({ send: false, reason: 'nothing_scheduled' })
  })
  it('a save today in challenge A silences challenge B too', () => {
    const d = reminderDecision({
      now: ist(TUE, '20:00'), sentToday: false,
      challenges: [ch({ recent_completions: [ist(TUE, '09:15').toISOString()] }), ch({ id: 'B', name: 'Challenge B' })],
    })
    expect(d).toMatchObject({ send: false, reason: 'saved_today' })
  })
  it('a save today in a challenge outside the reminder set (archived, no reminders) still silences', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), sentToday: false, challenges: [ch()], otherRecentCompletions: [ist(TUE, '07:00').toISOString()] })
    expect(d).toMatchObject({ send: false, reason: 'saved_today' })
  })
  it('a save yesterday does not silence today', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), sentToday: false, challenges: [ch({ recent_completions: [ist(MON, '23:50').toISOString()] })] })
    expect(d.send).toBe(true)
  })
  it('already sent today → nothing', () => {
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch()], sentToday: true })).toMatchObject({ send: false, reason: 'already_sent' })
  })
  it('archived and completed challenges never remind', () => {
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ archived_at: '2026-12-20T00:00:00Z' })], sentToday: false }).send).toBe(false)
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ is_active: false })], sentToday: false }).send).toBe(false)
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ completed_cells: 100 })], sentToday: false }).send).toBe(false)
  })
  it('reminders off → nothing (no weekly either)', () => {
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ reminder_enabled: false })], sentToday: false }).send).toBe(false)
  })
  it('works in a non-IST zone', () => {
    const london = ch({ reminder_tz: 'Europe/London', reminder_time: '18:30' })
    expect(reminderDecision({ now: new Date('2026-12-22T18:30:00Z'), challenges: [london], sentToday: false }).send).toBe(true)
    expect(reminderDecision({ now: new Date('2026-12-22T18:00:00Z'), challenges: [london], sentToday: false })).toMatchObject({ reason: 'before_slot' })
  })
})

describe('one push per user per day, consolidated', () => {
  const A = ch({ id: 'A', name: 'Bike', reminder_time: '08:00' })
  const B = ch({ id: 'B', name: 'Trip', reminder_time: '20:00', created_at: '2026-12-05T00:00:00Z' })

  it('A at 08:00 and B at 20:00 → one push at 08:00 naming both', () => {
    const d = reminderDecision({ now: ist(TUE, '08:00'), challenges: [A, B], sentToday: false })
    expect(d).toMatchObject({ send: true, daily: ['A', 'B'], title: 'Your savings challenges are waiting' })
    if (d.send) expect(d.body).toContain('Bike, Trip')
  })
  it('…and nothing at 20:00 (after the window, and the day is claimed)', () => {
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [A, B], sentToday: false })).toMatchObject({ send: false, reason: 'after_window' })
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [A, B], sentToday: true }).send).toBe(false)
  })
  it('on a day only B is scheduled, B’s own slot triggers', () => {
    const a = { ...A, reminder_days: [1, 3, 5] }
    expect(reminderDecision({ now: ist(TUE, '08:00'), challenges: [a, B], sentToday: false })).toMatchObject({ send: false, reason: 'before_slot' })
    expect(reminderDecision({ now: ist(TUE, '20:00'), challenges: [a, B], sentToday: false })).toMatchObject({ send: true, daily: ['B'] })
  })
  it('Monday: daily + weekly in ONE push, weekly first', () => {
    const w = ch({ weekly_summary_enabled: true, recent_completions: [ist('2026-12-16', '10:00').toISOString(), ist('2026-12-18', '10:00').toISOString(), ist('2026-12-20', '10:00').toISOString()] })
    const d = reminderDecision({ now: ist(MON, '20:00'), challenges: [w], sentToday: false })
    expect(d).toMatchObject({ send: true, kinds: ['weekly', 'daily'], title: 'Your weekly savings check-in' })
    if (d.send) {
      const [weekly, daily] = d.body.split('\n')
      expect(weekly).toBe("Your weekly savings target was 2 cells. You've completed 3. Great work!")
      expect(daily).toBeTruthy()
    }
  })
  it('the weekly window is the last 7 local days', () => {
    const w = ch({ weekly_summary_enabled: true, recent_completions: [ist('2026-12-14', '23:00').toISOString(), ist('2026-12-15', '00:30').toISOString()] })
    const d = reminderDecision({ now: ist(MON, '20:00'), challenges: [w], sentToday: false })
    if (d.send) expect(d.body).toContain("You've completed 1.")
  })
  it('Monday after a save: weekly only, still one push', () => {
    const w = ch({ weekly_summary_enabled: true, recent_completions: [ist(MON, '09:00').toISOString()] })
    const d = reminderDecision({ now: ist(MON, '20:00'), challenges: [w], sentToday: false })
    expect(d).toMatchObject({ send: true, kinds: ['weekly'], daily: [] })
  })
  it('weekly-only challenge uses its own time; a daily one at an earlier time carries it', () => {
    const daily = ch({ id: 'D', reminder_time: '09:00' })
    const weeklyOnly = ch({ id: 'W', reminder_enabled: false, weekly_summary_enabled: true, reminder_time: '19:00', created_at: '2026-12-02T00:00:00Z' })
    const d = reminderDecision({ now: ist(MON, '09:00'), challenges: [daily, weeklyOnly], sentToday: false })
    expect(d).toMatchObject({ send: true, daily: ['D'], weekly: ['W'], kinds: ['weekly', 'daily'] })
  })
  it('several weekly summaries become one line', () => {
    const d = reminderDecision({
      now: ist(MON, '20:00'), sentToday: false,
      challenges: [ch({ name: 'Bike', weekly_summary_enabled: true, reminder_enabled: false }), ch({ id: 'B', name: 'Trip', weekly_summary_enabled: true, reminder_enabled: false })],
    })
    expect(d).toMatchObject({ send: true, kinds: ['weekly'] })
    if (d.send) expect(d.body).toBe('This week: Bike 0/2 cells, Trip 0/2 cells.')
  })
})

describe('message variants (gentle, no balance claims)', () => {
  it('behind pace', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ completed_cells: 0 })], sentToday: false })
    expect(d).toMatchObject({ send: true, title: 'Your savings goal needs a little attention' })
    if (d.send) expect(d.body).toContain('whenever you\'re comfortably able')
  })
  it('progress', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch({ completed_cells: 37, start_date: '2026-09-01' })], sentToday: false })
    if (d.send) expect([d.title, d.body]).toEqual(['Keep your momentum', "You've completed 37 of 100 cells in Challenge A. Just 63 more to go!"])
  })
  it('no cells yet, on track: alternates normal / small-step by day', () => {
    const fresh = ch({ completed_cells: 0, start_date: '2026-12-21' })
    const tue = reminderDecision({ now: ist(TUE, '20:00'), challenges: [fresh], sentToday: false })
    const wed = reminderDecision({ now: ist('2026-12-23', '20:00'), challenges: [fresh], sentToday: false })
    const titles = [tue, wed].map(d => (d.send ? d.title : ''))
    expect(new Set(titles)).toEqual(new Set(['Your savings challenge is waiting', 'A small step counts']))
    const small = [tue, wed].find(d => d.send && d.title === 'A small step counts')
    if (small?.send) expect(small.body).toBe('Even a ₹20 saving brings you one step closer to your ₹1,01,000 goal.')
  })
  it('titles carry no emoji', () => {
    const d = reminderDecision({ now: ist(TUE, '20:00'), challenges: [ch()], sentToday: false })
    if (d.send) expect(/\p{Extended_Pictographic}/u.test(d.title + d.body)).toBe(false)
  })
})

describe('buildReminderInputs', () => {
  const goal = (over: Partial<ChallengeGoalRow> = {}): ChallengeGoalRow => ({
    id: 'A', user_id: 'u1', name: 'Bike', created_at: '2026-12-01T00:00:00Z', is_active: true, archived_at: null,
    challenge_start_date: '2026-12-01', challenge_cell_count: 3, cells_per_week: 2, challenge_start_paise: 2000,
    challenge_increment_paise: 2000, reminder_enabled: true, reminder_time: '20:00:00', reminder_days: [0, 1, 2, 3, 4, 5, 6],
    reminder_tz: 'Asia/Kolkata', weekly_summary_enabled: false, ...over,
  })
  const now = ist(TUE, '20:00')
  it('counts cells, smallest pending, recent completions; other challenges feed otherRecentCompletions', () => {
    const cells: ChallengeCellRow[] = [
      { goal_id: 'A', user_id: 'u1', amount_paise: 2000, completed_at: '2026-12-02T10:00:00Z' }, // old
      { goal_id: 'A', user_id: 'u1', amount_paise: 4000, completed_at: ist(MON, '10:00').toISOString() },
      { goal_id: 'A', user_id: 'u1', amount_paise: 6000, completed_at: null },
    ]
    const recent: ChallengeCellRow[] = [cells[1], { goal_id: 'ARCHIVED', user_id: 'u1', amount_paise: 999, completed_at: ist(TUE, '09:00').toISOString() }]
    const m = buildReminderInputs([goal()], cells, recent, now)
    const u = m.get('u1')!
    expect(u.challenges[0]).toMatchObject({ completed_cells: 2, smallest_pending_paise: 6000, target_paise: 12_000 })
    expect(u.challenges[0].recent_completions).toHaveLength(1)
    expect(u.otherRecentCompletions).toHaveLength(1)
    expect(reminderDecision({ now, ...u, sentToday: false })).toMatchObject({ send: false, reason: 'saved_today' })
  })
  it('groups several challenges under one user → one decision', () => {
    const m = buildReminderInputs([goal(), goal({ id: 'B', name: 'Trip' }), goal({ id: 'C', user_id: 'u2' })], [], [], now)
    expect([...m.keys()].sort()).toEqual(['u1', 'u2'])
    expect(m.get('u1')!.challenges).toHaveLength(2)
  })
})
