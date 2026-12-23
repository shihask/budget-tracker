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

Diagnosing "not working": `cron.job_run_details` says whether jobs ran; `net._http_response`
(kept ~6 h) holds each function's `{sent:n}`; `select count(*) from push_subscriptions` shows
whether anyone can receive at all.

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
