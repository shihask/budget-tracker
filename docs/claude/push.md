# Push notifications

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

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

An unknown key (an older/newer push) is ignored — the dashboard shows. `AnalyticsPage` is keyed on
`analyticsKey`, bumped per push tap, so the tab applies even when Analytics is already open.
