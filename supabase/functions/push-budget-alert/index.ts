// Called from the frontend after an expense is saved. Verifies the user's JWT,
// then decides here — over every row of the period, not the app's 200-row
// window — whether that save pushed budget spend across 90%.
// The check counts exactly what the app's budget card counts (scope, ring-fenced
// life events, reimbursements, emergency use) — see ../_shared/budget-spend.ts.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { budgetAlertDecision, periodStart, type SpendRow } from '../_shared/budget-spend.ts'
// @ts-ignore
import webpush from 'npm:web-push'
import { withRunLog } from '../_shared/push-run-log.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

webpush.setVapidDetails(
  'mailto:hello@moneyplant.online',
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!,
)

Deno.serve(withRunLog('push-budget-alert', async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return new Response('Unauthorized', { status: 401, headers: corsHeaders })

    const { data: { user }, error: authErr } = await supabase.auth.getUser(
      authHeader.replace('Bearer ', '')
    )
    if (authErr || !user) return new Response('Unauthorized', { status: 401, headers: corsHeaders })

    // Check user prefs
    const { data: settings } = await supabase
      .from('settings')
      .select('notify_budget_alert, notifications_enabled, weekly_budget, budget_period, weekly_start_day, monthly_start_date, weekly_budget_scope')
      .eq('user_id', user.id)
      .single()

    if (!settings?.notifications_enabled || settings?.notify_budget_alert === false) {
      return new Response(JSON.stringify({ skipped: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Authoritative spend check, for the user's local date. The app sends it
    // (the server runs in UTC, the user doesn't); anything else falls back to
    // the UTC date. Accepted only within a day of it.
    const body = await req.json().catch(() => ({}))
    const utcToday = new Date().toISOString().slice(0, 10)
    const dayMs = 86_400_000
    const today = typeof body?.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today)
      && Math.abs(Date.parse(body.today) - Date.parse(utcToday)) <= dayMs
      ? body.today : utcToday
    const period = settings.budget_period ?? 'weekly'
    const start = periodStart(today, settings)

    const cols = 'id, amount, transaction_type, transaction_date, category_id, event_id, split_group_id, reimbursement_for, emergency_use, created_at'
    const [periodRes, recoveriesRes, catsRes, eventsRes] = await Promise.all([
      supabase.from('transactions').select(cols)
        .eq('user_id', user.id).eq('transaction_type', 'expense').gte('transaction_date', start),
      // Every reimbursement: one can arrive months after the expense it nets.
      supabase.from('transactions').select(cols)
        .eq('user_id', user.id).not('reimbursement_for', 'is', null),
      supabase.from('categories').select('id, group_name').eq('user_id', user.id),
      supabase.from('events').select('id').eq('user_id', user.id).eq('excluded_from_budget', true),
    ])
    for (const r of [periodRes, recoveriesRes, catsRes, eventsRes]) if (r.error) throw r.error
    const rows: SpendRow[] = [...(periodRes.data ?? []), ...(recoveriesRes.data ?? [])] as SpendRow[]

    // A reimbursed split group is netted across all its legs; fetch any leg
    // that sits outside the period (normally none — legs share a date).
    const have = new Set(rows.map(r => r.id))
    const reimbursedGroups = [...new Set(rows
      .filter(r => r.reimbursement_for)
      .map(r => rows.find(x => x.id === r.reimbursement_for)?.split_group_id)
      .filter((g): g is string => !!g))]
    if (reimbursedGroups.length > 0) {
      const { data: legs, error } = await supabase.from('transactions').select(cols)
        .eq('user_id', user.id).in('split_group_id', reimbursedGroups)
      if (error) throw error
      for (const l of (legs ?? []) as SpendRow[]) if (!have.has(l.id)) { rows.push(l); have.add(l.id) }
    }

    // The ids just saved: alert only if spend WITHOUT them was under the line,
    // so a save that didn't cross it (already over, or out of scope) is silent.
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const savedIds = new Set<string>(Array.isArray(body?.transaction_ids)
      ? body.transaction_ids.filter((x: unknown) => typeof x === 'string' && UUID.test(x)).slice(0, 50)
      : [])
    const budget = settings.weekly_budget ?? 5000
    const decision = budgetAlertDecision({
      rows,
      categoryGroups: new Map((catsRes.data ?? []).map((c: any) => [c.id, c.group_name ?? ''])),
      ringFencedEventIds: new Set((eventsRes.data ?? []).map((e: any) => e.id)),
      settings,
      today,
      budget,
      savedIds,
    })
    const { pct, spent } = decision
    if (!decision.send) {
      return new Response(JSON.stringify({ skipped: true, pct, beforePct: decision.beforePct }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Get subscription and send
    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('subscription')
      .eq('user_id', user.id)

    if (!subs || subs.length === 0) {
      return new Response(JSON.stringify({ skipped: true, reason: 'no_sub' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    const isOver = pct >= 100
    const payload = JSON.stringify({
      title: isOver ? 'Budget Exceeded' : 'Budget Alert',
      body: isOver
        ? `You've exceeded your ${period} budget. Spent ₹${Math.round(spent).toLocaleString('en-IN')} of ₹${budget.toLocaleString('en-IN')}.`
        : `You've used ${Math.round(pct)}% of your ${period} budget. ₹${Math.round(budget - spent).toLocaleString('en-IN')} remaining.`,
      url: '/?open=analytics-trend',
      tag: 'budget-alert',
    })

    let sent = 0
    const stale: string[] = []
    await Promise.allSettled(
      subs.map(async (row: any) => {
        try {
          await webpush.sendNotification(row.subscription, payload)
          sent++
        } catch (err: any) {
          if (err?.statusCode === 410 || err?.statusCode === 404) stale.push(row.subscription.endpoint)
        }
      })
    )
    if (stale.length > 0) {
      await supabase.from('push_subscriptions').delete().in('endpoint', stale)
    }

    return new Response(JSON.stringify({ sent, pct: Math.round(pct) }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    console.error('push-budget-alert error:', err)
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
}))
