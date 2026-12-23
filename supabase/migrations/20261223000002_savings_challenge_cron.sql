-- pg_cron schedule for push-savings-challenge (same pattern and 'srkey' Vault
-- secret as 20260709120000_notification_cron_jobs.sql).
--
-- Every 30 minutes: reminder times are offered in 30-minute steps and each user's
-- push goes out in the first run at/after their earliest reminder slot of the day
-- (see docs/claude/savings-challenge.md). The function sends at most one push per
-- user per local day, so a run that finds nothing due costs one query.
--
-- Apply ONLY after 20261223000001_savings_challenge.sql is applied and the
-- push-savings-challenge function is deployed. cron.schedule() upserts by job
-- name, so this is safe to re-run. To stop it: select cron.unschedule('push-savings-challenge');

select cron.schedule(
  'push-savings-challenge',
  '*/30 * * * *',
  'select net.http_post(
      url     := ''https://prkzgxympgupuwppytlf.supabase.co/functions/v1/push-savings-challenge'',
      headers := jsonb_build_object(''Content-Type'',''application/json'',''Authorization'',
                   (select decrypted_secret from vault.decrypted_secrets where name=''srkey'')),
      body    := ''{}''::jsonb
    );'
);
