import type { Goal, GoalContribution } from '@/types'
import { challengePace, projectedCompletion } from '../../../../supabase/functions/_shared/savings-challenge.ts'

/**
 * Whether a Mint question is about the Savings Challenge goal type, not the daily spending
 * challenge (`settings.challenge_enabled`). This is checked before the generic `challenge` →
 * budget rule, so the goals module, which holds the challenge, reaches the model.
 */
export function mentionsSavingsChallenge(text: string): boolean {
  return /\b(savings? challenge|\d+[\s-]?cells?|cells?)\b/i.test(text)
}

/**
 * The extra facts Mint gets for one challenge goal. The RPC writes one goal_contributions row per
 * completed cell, so counting the goal's live `savings_challenge` rows gives the number of
 * completed cells. That count is exact while the goal stays inside the contribution window
 * (`CONTRIBUTION_WINDOW` rows of challenge history).
 */
export function challengeMintFacts(goal: Goal, contributions: GoalContribution[], today: string): string {
  const total = goal.challenge_cell_count ?? 0
  const perWeek = goal.cells_per_week ?? 0
  const done = contributions.filter(c => c.goal_id === goal.id && c.source === 'savings_challenge').length
  const parts = [`cells:${done}/${total}`]
  if (perWeek > 0) parts.push(`plan:${perWeek}-cells/week`)
  if (goal.challenge_start_date && perWeek > 0 && total > 0) {
    const input = { startDate: goal.challenge_start_date, today, cellsPerWeek: perWeek, completed: done, totalCells: total }
    parts.push(`pace:${challengePace(input).status}`)
    const proj = projectedCompletion(input)
    if (proj) parts.push(`projected-finish:${proj.date}`)
  }
  parts.push('[cell-savings challenge: the user taps cells on the challenge screen to mark money set aside; this is an earmark, not a transaction or account movement, so never tell them to log cells as expenses]')
  return parts.join(' · ')
}
