// Wraps a push Edge Function's handler so every call leaves a row in
// public.push_run_log: status, response body ({sent, users, reason, failed…}),
// thrown error, duration. net._http_response keeps cron results for only ~6 h,
// so without this an overnight `sent:0` is gone by morning (docs/claude/push.md).
//
//   Deno.serve(withRunLog('push-evening-recap', async (req) => { … }))
//
// Logging never changes or delays the outcome beyond one insert: a failed
// insert is only console-logged, and the handler's response (or throw) passes
// through untouched. OPTIONS preflights are not logged.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const MAX_BODY_CHARS = 4000

type Handler = (req: Request) => Response | Promise<Response>

export function withRunLog(fn: string, handler: Handler): Handler {
  return async (req: Request) => {
    if (req.method === 'OPTIONS') return handler(req)
    const started = Date.now()
    try {
      const res = await handler(req)
      let result: unknown = null
      try {
        const text = (await res.clone().text()).slice(0, MAX_BODY_CHARS)
        try { result = JSON.parse(text) } catch { result = { raw: text } }
      } catch { /* unreadable body: log the status alone */ }
      await insertRun({ fn, status: res.status, result, error: null, duration_ms: Date.now() - started })
      return res
    } catch (err) {
      await insertRun({ fn, status: null, result: null, error: String(err), duration_ms: Date.now() - started })
      throw err
    }
  }
}

async function insertRun(row: { fn: string; status: number | null; result: unknown; error: string | null; duration_ms: number }) {
  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const { error } = await supabase.from('push_run_log').insert(row)
    if (error) console.error('push_run_log insert failed:', error.message)
  } catch (err) {
    console.error('push_run_log insert failed:', err)
  }
}
