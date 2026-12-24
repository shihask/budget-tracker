# Push notifications

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Subscriptions self-repair on app start
`notifications_enabled` is one flag per user, but subscriptions are per device and can vanish
silently: iOS drops them (Home Screen app re-added, data cleared), and `push-send` deletes a row
when the push service answers 404/410. Every push then reports `sent:0` while Settings still says
on. So once per app start, while `notifications_enabled` is on, `repairPushSubscription()`
(`src/lib/notifications.ts`, called from `App.tsx`) runs:

- permission not `granted` on this device → nothing (it needs a prompt, and another device may be
  the subscribed one, so the shared flag is never flipped from here)
- no browser subscription → `pushManager.subscribe` again (no prompt) and save it via `push-subscribe`
- browser subscription whose `endpoint` isn't in `push_subscriptions` (own rows readable under
  RLS) → save it again

Known limit: an endpoint the push service killed while the browser still holds it is re-saved,
not replaced, and push-send deletes it again on the next send.

## Run log — `push_run_log`
Every push function's handler is wrapped in `withRunLog('<slug>', …)` (`_shared/push-run-log.ts`):
one row per call with `status`, the response body as `result`, any thrown `error`, `duration_ms`.
push-send's body names the `user_id`, `tag`, and any non-stale `failed` sends (push-service status
+ message), so a cron run and the per-user sends it made both land there. Kept 30 days
(`push-run-log-retention` cron). A new push function must be wrapped too; push-subscribe is not
(it saves a subscription, it doesn't send).

Diagnosing "not working": `cron.job_run_details` only says a job's HTTP request was queued;
`net._http_response` holds the `{sent:n}` for just ~6 h. Read `push_run_log` instead:
`select fn, status, result, error, created_at from push_run_log order by created_at desc limit 50;`
`select count(*) from push_subscriptions` shows whether anyone can receive at all.

## Push notifications — tap opens the relevant screen
Each `push-*` Edge Function sends `url: '/?open=<screen>'`; the keys live in `src/lib/open-screen.ts`
(`OPEN_SCREENS`) and must stay in sync with the functions. App closed → the service worker opens
that URL; app already running → `sw.ts` posts `OPEN_SCREEN_MESSAGE` to it and focuses it (no reload).
App reads either into `pendingScreen`, waits for `!loading`, then opens the screen and strips `?open=`.

| Push | `open=` |
|---|---|
| daily-reminder | `quick-add` |
| evening-recap | `reflection` (today) |
| commitment-reminder | `commitments` |
| morning-alerts | one alert → `credit-cards` / `commitments` / `analytics-trend` / `analytics-category`; several → `notifications` |
| budget-alert | `analytics-trend` |
| financial-coach | pace → `analytics-trend`, spike → `analytics-category`, progress → `analytics-weeks` |
| weekly-summary | `analytics-weeks` |
| household-member-joined | `household` (ignored while `VITE_HOUSEHOLD` is off) |
| savings-challenge | `savings-challenge`: one active challenge → its page, several → dashboard (ignored while `VITE_SAVINGS_CHALLENGE` is off). Rules: `docs/claude/savings-challenge.md` |

An unknown key (an older/newer push) is ignored — the dashboard shows. `AnalyticsPage` is keyed on
`analyticsKey`, bumped per push tap, so the tab applies even when Analytics is already open.
