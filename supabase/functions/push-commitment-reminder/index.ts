// Runs daily at 9 AM via pg_cron.
// Finds active recurring commitments due in exactly 2 days (by due_day),
// skips ones already paid this month, then sends a push per user.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { requireServiceRole } from '../_shared/requireServiceRole.ts'
import { withRunLog } from '../_shared/push-run-log.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(withRunLog('push-commitment-reminder', async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const denied = requireServiceRole(req, corsHeaders)
  if (denied) return denied

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const now = new Date()
    const target = new Date(now)
    target.setDate(target.getDate() + 2)
    const targetDay = target.getDate()
    const currentMonth = now.getMonth()
    const currentYear = now.getFullYear()

    // Get all active recurring commitments due on the target day: monthly by due_day, and
    // yearly by due_date's month/day (29 Feb falls on 28 Feb in other years — the same rule
    // as src/lib/recurring.ts). Yearly rows keep due_day null, so the first query can't
    // match them every month.
    const { data: monthly, error } = await supabase
      .from('commitments')
      .select('id, name, amount, due_day, last_paid_date, paid_through, user_id')
      .eq('is_active', true)
      .eq('is_recurring', true)
      .eq('due_day', targetDay)
    if (error) throw error
    const { data: yearlyRows, error: yearlyErr } = await supabase
      .from('commitments')
      .select('id, name, amount, due_date, last_paid_date, paid_through, user_id')
      .eq('is_active', true)
      .eq('is_recurring', true)
      .eq('frequency', 'yearly')
      .not('due_date', 'is', null)
    if (yearlyErr) throw yearlyErr
    const lastDayOfTargetMonth = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
    const yearly = (yearlyRows ?? []).filter((cm: any) => {
      const [, m, d] = String(cm.due_date).split('-').map(Number)
      return m - 1 === target.getMonth() && Math.min(d, lastDayOfTargetMonth) === targetDay
    }).map((cm: any) => ({ ...cm, yearly: true }))
    const commitments = [...(monthly ?? []), ...yearly]

    if (commitments.length === 0) {
      return new Response(JSON.stringify({ sent: 0, reason: 'no_due_commitments' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Filter out commitments already paid for the target due date. paid_through
    // (the latest due date paid — see src/lib/recurring.ts) covers a payment made
    // ahead on payday; rows without it keep the calendar-period rule (month, or the
    // due's calendar year for yearly).
    const targetIso = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`
    const unpaid = commitments.filter((cm: any) => {
      if (cm.paid_through) return targetIso > cm.paid_through
      if (!cm.last_paid_date) return true
      const paid = new Date(cm.last_paid_date)
      if (cm.yearly) return paid.getFullYear() !== target.getFullYear()
      return !(paid.getMonth() === currentMonth && paid.getFullYear() === currentYear)
    })

    if (unpaid.length === 0) {
      return new Response(JSON.stringify({ sent: 0, reason: 'all_paid_this_month' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Group commitments by user
    const byUser: Record<string, { name: string; amount: number }[]> = {}
    for (const cm of unpaid) {
      if (!byUser[cm.user_id]) byUser[cm.user_id] = []
      byUser[cm.user_id].push({ name: cm.name, amount: cm.amount })
    }

    const userIds = Object.keys(byUser)

    // Check which users have notify_commitments enabled
    const { data: settings } = await supabase
      .from('settings')
      .select('user_id, notify_commitments, notifications_enabled')
      .in('user_id', userIds)

    const enabledUsers = new Set(
      (settings ?? [])
        .filter((s: any) => s.notifications_enabled && s.notify_commitments !== false)
        .map((s: any) => s.user_id)
    )

    let totalSent = 0

    await Promise.allSettled(
      userIds
        .filter(uid => enabledUsers.has(uid))
        .map(async (uid) => {
          const items = byUser[uid]
          const title = items.length === 1
            ? 'Payment Due Soon'
            : `${items.length} Payments Due Soon`
          const message = items.length === 1
            ? `${items[0].name} — ₹${items[0].amount.toLocaleString('en-IN')} is due in 2 days.`
            : items.map(i => `${i.name} ₹${i.amount.toLocaleString('en-IN')}`).join(', ') + ' — due in 2 days.'

          const { data } = await supabase.functions.invoke('push-send', {
            body: { user_id: uid, title, message, url: '/?open=commitments', tag: 'commitment-reminder' },
          })
          if (data?.sent) totalSent += data.sent
        })
    )

    return new Response(JSON.stringify({ sent: totalSent, commitments: unpaid.length }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err) {
    console.error('push-commitment-reminder error:', err)
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
}))
