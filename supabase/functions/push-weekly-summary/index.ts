// Triggered by pg_cron every Monday at 9 AM.
// Sends a personalised weekly Mint summary to each subscribed user.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { requireServiceRole } from '../_shared/requireServiceRole.ts'
import { budgetSpent, periodStart, weekShareOfBudget } from '../_shared/budget-spend.ts'
import { loadBudgetInputs } from '../_shared/budget-inputs.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = requireServiceRole(req, corsHeaders)
  if (denied) return denied

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    // "Last week" = the user's budget week (weekly_start_day) that ended
    // yesterday. Runs at 03:30 UTC, so the UTC date is the IST date.
    const now = new Date()
    const today = now.toISOString().slice(0, 10)
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)
    const weekFrom = (s: any) => periodStart(yesterday, { budget_period: 'weekly', weekly_start_day: s?.weekly_start_day })

    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('user_id')

    if (!subs || subs.length === 0) {
      return new Response(JSON.stringify({ sent: 0 }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const allUserIds = subs.map((s: any) => s.user_id)

    const { data: settings } = await supabase
      .from('settings')
      .select('user_id, notifications_enabled, notify_weekly_summary, weekly_budget, budget_period, weekly_start_day, monthly_start_date, weekly_budget_scope')
      .in('user_id', allUserIds)

    const enabledSettings = (settings ?? []).filter((s: any) => s.notifications_enabled && s.notify_weekly_summary !== false)
    if (enabledSettings.length === 0) {
      return new Response(JSON.stringify({ sent: 0 }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const enabledUserIds = enabledSettings.map((s: any) => s.user_id)

    const froms = new Map(enabledSettings.map((s: any) => [s.user_id, weekFrom(s)]))
    const earliest = [...froms.values()].sort()[0]

    // Days tracked: any expense or commitment row in the user's week.
    const { data: txns } = await supabase
      .from('transactions')
      .select('user_id, transaction_date')
      .in('user_id', enabledUserIds)
      .in('transaction_type', ['expense', 'commitment'])
      .gte('transaction_date', earliest)
      .lte('transaction_date', yesterday)
    const daysByUser = new Map<string, Set<string>>()
    for (const t of txns ?? []) {
      if (t.transaction_date < (froms.get(t.user_id) ?? earliest)) continue
      if (!daysByUser.has(t.user_id)) daysByUser.set(t.user_id, new Set())
      daysByUser.get(t.user_id)!.add(t.transaction_date)
    }

    // Spent: every message pairs it with % of budget, so it counts exactly what
    // the app's budget card counts (../_shared/budget-spend.ts), over that week.
    const budgetInputs = await loadBudgetInputs(supabase, enabledUserIds, earliest)

    let totalSent = 0

    await Promise.allSettled(
      enabledSettings.map(async (s: any) => {
        const daysTracked = daysByUser.get(s.user_id)?.size ?? 0
        const totalSpent = Math.round(budgetSpent({
          ...budgetInputs.get(s.user_id)!, settings: s, today, from: froms.get(s.user_id), to: yesterday,
        }))
        // weekly_budget is the amount for budget_period: compare the week with its
        // weekly share (daily × 7, monthly × 7 / days in the month period).
        const budget = weekShareOfBudget(s.weekly_budget ?? 5000, s, yesterday)
        const pct = budget > 0 ? Math.round((totalSpent / budget) * 100) : 0
        const budgetName = (s.budget_period ?? 'weekly') === 'weekly' ? 'weekly budget' : 'budget for the week'

        let title = 'Mint Weekly Summary'
        let message: string

        if (daysTracked === 0) {
          message = "You didn't track any expenses last week. Start fresh this week!"
        } else if (daysTracked >= 5) {
          message = `You tracked expenses for ${daysTracked} days last week. Amazing streak — keep it going!`
        } else if (pct > 100) {
          message = `You spent ₹${totalSpent.toLocaleString('en-IN')} last week — ${pct - 100}% over budget. Let's aim lower this week.`
        } else if (pct > 80) {
          title = 'Mint Weekly Check-in'
          message = `You used ${pct}% of your ${budgetName} last week (₹${totalSpent.toLocaleString('en-IN')}). Finish strong this week.`
        } else {
          message = `Great week! You spent ₹${totalSpent.toLocaleString('en-IN')} — ${pct}% of your ${budgetName}. Tracked ${daysTracked} of 7 days.`
        }

        const { data } = await supabase.functions.invoke('push-send', {
          body: { user_id: s.user_id, title, message, url: '/?open=analytics-weeks', tag: 'weekly-summary' },
        })
        if (data?.sent) totalSent += data.sent
      })
    )

    return new Response(JSON.stringify({ sent: totalSent }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    console.error('push-weekly-summary error:', err)
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
