// Triggered by pg_cron every 30 minutes (20261223000002_savings_challenge_cron.sql).
// Savings Challenge reminders: at most ONE push per user per local day, sent at the
// user's earliest reminder slot scheduled that day and naming every challenge
// scheduled that day, with Monday's weekly summaries folded in. A cell completed
// today in any challenge silences the daily part. All decisions live in
// _shared/savings-challenge.ts (reminderDecision) so they are unit-tested; this file
// only reads rows, claims the day in savings_challenge_push_log, and calls push-send.
// It never reads balances and never writes cells or contributions.
// See docs/claude/savings-challenge.md.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { requireServiceRole } from '../_shared/requireServiceRole.ts'
import {
  buildReminderInputs, reminderDecision, RECENT_LOOKBACK_DAYS,
  type ChallengeGoalRow, type ChallengeCellRow,
} from '../_shared/savings-challenge.ts'
import { withRunLog } from '../_shared/push-run-log.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

const PAGE = 1000

// deno-lint-ignore no-explicit-any
async function fetchAll<T>(build: (from: number, to: number) => any): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1)
    if (error) throw error
    out.push(...((data ?? []) as T[]))
    if (!data || data.length < PAGE) return out
  }
}

const chunk = <T,>(xs: T[], n = 200): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

Deno.serve(withRunLog('push-savings-challenge', async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = requireServiceRole(req, corsHeaders)
  if (denied) return denied

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const now = new Date()

    // 1. Challenges that could remind: active, not archived, reminders or weekly summary on.
    const goals = await fetchAll<ChallengeGoalRow>((from, to) => supabase
      .from('goals')
      .select('id, user_id, name, created_at, is_active, archived_at, challenge_start_date, challenge_cell_count, cells_per_week, challenge_start_paise, challenge_increment_paise, reminder_enabled, reminder_time, reminder_days, reminder_tz, weekly_summary_enabled')
      .eq('goal_type', 'savings_challenge')
      .eq('is_active', true)
      .is('archived_at', null)
      .or('reminder_enabled.eq.true,weekly_summary_enabled.eq.true')
      .order('id')
      .range(from, to))
    if (goals.length === 0) return json({ sent: 0, reason: 'no_challenges' })

    // 2. Users who allow it and have a device to receive it.
    const candidateIds = [...new Set(goals.map(g => g.user_id))]
    const allowed = new Set<string>()
    const subscribed = new Set<string>()
    for (const ids of chunk(candidateIds)) {
      const { data: settings, error: sErr } = await supabase
        .from('settings').select('user_id, notifications_enabled, notify_savings_challenge').in('user_id', ids)
      if (sErr) throw sErr
      // deno-lint-ignore no-explicit-any
      for (const s of (settings ?? []) as any[]) {
        if (s.notifications_enabled && s.notify_savings_challenge !== false) allowed.add(s.user_id)
      }
      const { data: subs, error: pErr } = await supabase.from('push_subscriptions').select('user_id').in('user_id', ids)
      if (pErr) throw pErr
      // deno-lint-ignore no-explicit-any
      for (const s of (subs ?? []) as any[]) subscribed.add(s.user_id)
    }
    const userIds = candidateIds.filter(id => allowed.has(id) && subscribed.has(id))
    if (userIds.length === 0) return json({ sent: 0, reason: 'no_recipients' })
    const userSet = new Set(userIds)
    const liveGoals = goals.filter(g => userSet.has(g.user_id))

    // 3. Their cells: all cells of these goals, plus recent completions in ANY challenge.
    const goalCells: ChallengeCellRow[] = []
    for (const ids of chunk(liveGoals.map(g => g.id))) {
      goalCells.push(...await fetchAll<ChallengeCellRow>((from, to) => supabase
        .from('savings_challenge_cells').select('goal_id, user_id, amount_paise, completed_at')
        .in('goal_id', ids).order('id').range(from, to)))
    }
    const sinceIso = new Date(now.getTime() - RECENT_LOOKBACK_DAYS * 86_400_000).toISOString()
    const recentCells: ChallengeCellRow[] = []
    for (const ids of chunk(userIds)) {
      recentCells.push(...await fetchAll<ChallengeCellRow>((from, to) => supabase
        .from('savings_challenge_cells').select('goal_id, user_id, amount_paise, completed_at')
        .in('user_id', ids).gte('completed_at', sinceIso).order('id').range(from, to)))
    }

    // 4. Decide per user, claim the day, send.
    const inputs = buildReminderInputs(liveGoals, goalCells, recentCells, now)
    const skipped: Record<string, number> = {}
    let sent = 0, notified = 0
    for (const [userId, input] of inputs) {
      const decision = reminderDecision({ now, challenges: input.challenges, otherRecentCompletions: input.otherRecentCompletions, sentToday: false })
      if (!decision.send) { skipped[decision.reason] = (skipped[decision.reason] ?? 0) + 1; continue }

      // The (user_id, local_date) key is the one-push-a-day guarantee: only the run that
      // inserts the row sends. A failed send is not retried (no risk of a double push).
      const { data: claimed, error: cErr } = await supabase
        .from('savings_challenge_push_log')
        .upsert({ user_id: userId, local_date: decision.localDate, kinds: decision.kinds }, { onConflict: 'user_id,local_date', ignoreDuplicates: true })
        .select('user_id')
      if (cErr) { console.error('push log claim failed', userId, cErr.message); continue }
      if (!claimed || claimed.length === 0) { skipped.already_sent = (skipped.already_sent ?? 0) + 1; continue }

      const { data, error } = await supabase.functions.invoke('push-send', {
        body: { user_id: userId, title: decision.title, message: decision.body, url: '/?open=savings-challenge', tag: 'savings-challenge' },
      })
      if (error) { console.error('push-send failed', userId, error.message); continue }
      notified++
      sent += data?.sent ?? 0
    }

    return json({ sent, notified, skipped })
  } catch (err) {
    console.error('push-savings-challenge error:', err)
    return json({ error: String(err) }, 500)
  }
}))
