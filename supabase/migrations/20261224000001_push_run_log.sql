-- push_run_log: one row per call of a push Edge Function (docs/claude/push.md).
--
-- Why: cron.job_run_details only says the HTTP request was queued, and
-- net._http_response (which holds each function's {sent:n}) is purged after
-- ~6 hours, so a push that silently sent nothing overnight left no trace by
-- morning. Written by _shared/push-run-log.ts under the service role (bypasses
-- RLS). No policies: clients never read or write it.
--
-- Apply by hand (never `supabase db push`). Safe to re-run.

CREATE TABLE IF NOT EXISTS public.push_run_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fn          text        NOT NULL,          -- function slug, e.g. 'push-evening-recap'
  status      integer,                       -- HTTP status returned; NULL if it threw
  result      jsonb,                         -- response body ({sent, users, reason, failed…})
  error       text,                          -- thrown error, if any
  duration_ms integer     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.push_run_log ENABLE ROW LEVEL SECURITY;  -- service role only: no policies

CREATE INDEX IF NOT EXISTS idx_push_run_log_fn_created ON public.push_run_log (fn, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_run_log_created ON public.push_run_log (created_at);

-- 30-day retention, next to ai-call-log-retention (03:00). Upserts by name.
select cron.schedule(
  'push-run-log-retention',
  '15 3 * * *',
  $$ DELETE FROM public.push_run_log WHERE created_at < now() - interval '30 days'; $$
);
