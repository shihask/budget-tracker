import type { GoalContribution } from '@/types'

export interface ChallengeCreateInput {
  clientId: string
  name: string
  startPaise: number
  incrementPaise: number
  cellCount: number
  cellsPerWeek: number
  startDate: string
  /** The user's own deadline, or null. Never a projected date. */
  targetDate: string | null
  reminderEnabled: boolean
  reminderTime: string
  reminderDays: number[]
  reminderTz: string
  weeklySummary: boolean
}

export interface ChallengeCompleteResult {
  goal_id: string
  completed: { cell_index: number; amount_paise: number; contribution_id: string }[]
  skipped: number[]
  contributions: GoalContribution[]
  completed_before: number
  completed_after: number
  cell_count: number
  saved_paise: number
  current_saved: number
  replayed: boolean
}

export interface ChallengeUndoResult {
  goal_id: string
  cell_index: number
  undone: boolean
  removed_contribution_id: string | null
  completed_after: number
  saved_paise: number
  current_saved: number
  replayed: boolean
}

export interface ChallengePatch {
  name?: string
  cells_per_week?: number
  target_date?: string | null
  reminder_enabled?: boolean
  reminder_time?: string
  reminder_days?: number[]
  reminder_tz?: string
  weekly_summary_enabled?: boolean
  archived?: boolean
}

/** Plain-language text for an RPC error (the server's own message for PT4xx). */
export function challengeErrorText(err: unknown): string {
  const e = err as { code?: string; message?: string } | null
  if (e?.code && /^PT4\d\d$/.test(e.code) && e.message) return e.message.endsWith('.') ? e.message : e.message + '.'
  if (e?.message && /fetch|network|Failed to fetch/i.test(e.message)) return 'Couldn’t reach the server. Check your connection and try again.'
  return 'Something went wrong. Please try again.'
}

/** The browser's zone for reminders, Asia/Kolkata when it can't be read. */
export function deviceTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata' } catch { return 'Asia/Kolkata' }
}
