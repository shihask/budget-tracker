/**
 * Build-time switch for the Savings Challenge goal type. Off (the default), nothing
 * of the feature renders, no challenge request is made and the goal_contributions
 * load is exactly the pre-feature query. Turn on (VITE_SAVINGS_CHALLENGE=true in
 * Vercel) only after supabase/migrations/20261223000001_savings_challenge.sql is
 * applied — see docs/claude/savings-challenge.md.
 */
export const SAVINGS_CHALLENGE_ENABLED = import.meta.env.VITE_SAVINGS_CHALLENGE === 'true'
