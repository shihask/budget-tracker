import type { GoalContribution } from '@/types'

/** Each window is the latest N rows of its own kind (see useSupabaseData's load). */
export const CONTRIBUTION_WINDOW = 200

/**
 * state.goal_contributions with the feature on: the latest 200 non-challenge rows
 * (exactly the window existing goals had before this feature) plus the latest 200
 * savings-challenge rows, newest first. Separate windows mean challenge cells can't
 * push other goals' history out, and every report that reads goal_contributions
 * (monthly saved breakdown, journey replay, Grow, achievements) still sees challenge
 * activity. Deduped by id (an RPC replay can hand back rows already in the list).
 */
export function mergeContributionWindows(base: GoalContribution[], challenge: GoalContribution[]): GoalContribution[] {
  const seen = new Set<string>()
  return [...base, ...challenge]
    .filter(c => (seen.has(c.id) ? false : (seen.add(c.id), true)))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
}

/** Adds contribution rows (newest first), ignoring ids already present. */
export function addContributions(list: GoalContribution[], rows: GoalContribution[]): GoalContribution[] {
  return mergeContributionWindows(rows, list)
}
