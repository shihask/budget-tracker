# Funnel, in-app browsers, boot shell, SEO

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Sign-up funnel — anonymous step counts
`trackStep(step)` (`src/lib/funnel.ts`) inserts one row into `funnel_events` per step per page
load: `landing_view → signup_opened / signin_opened / google_clicked → signup_code_sent
(or code_send_failed) → signup_code_verified → account_created → first_expense`, plus `signin_success`.
- `source` is the link's `utm_campaign`, read at load and kept in **sessionStorage**
  (`mp_funnel_source`) so it survives Google sign-in's redirect in the same tab. Instagram links
  use `ig_bio` / `ig_story_<topic>` (see marketing/instagram/content-plan.md).
- `first_expense` = a new account's first saved **expense** (not any row: onboarding writes
  `opening_balance` rows by itself). `createActivationWatcher` fires only after a load has been
  seen to finish with 0 expenses; App also limits it to accounts < `FIRST_EXPENSE_WINDOW_DAYS`
  old and a per-device flag `mp_first_expense_tracked_<uid>`, so a failed-then-retried load or an
  old account can't fake activation. The step's CHECK lives in `20261009000001_funnel_first_expense.sql`.
Each row holds only the step, `utm_campaign` (read once at load), platform and in-app browser —
**never** a user id, email, phone or IP. That's the privacy line (no Pixel, no tracking cookies);
don't add identifying columns. Insert-only RLS for anon/authenticated; read via the `funnel_daily`
view in the SQL editor. PROD only, fire-and-forget. Google sign-ups skip `account_created` (they
never see the name/password step).
Vercel Analytics is mounted at the root in `main.tsx` — inside `AppContent` it only ever counted
signed-in users, which hid every ad visitor until v1.86.2.

## In-app browsers (Instagram & co.)
Links from social posts open in the app's own WebView, where Google blocks OAuth
(`403 disallowed_useragent`) and nothing can be installed. `src/lib/browser-env.ts`
(`inAppBrowserName`, plus the shared `isStandalone` / `getDevice`) detects it by **named UA
tokens only** — never Android's generic `; wv)`, since a false positive hides Google sign-in
from someone who could use it. When detected:
- AuthPage: the Google button is replaced inline by `OpenInBrowserNotice` (email sign-up still
  works). **No banner on arrival** — v1.84.0 had one and ad visitors met "leave" before the product
- PWAPrompt: banner says "Open", its sheet shows `OpenInBrowserActions` instead of install steps
- OnboardingFlow: skips the install step (PWAPrompt covers it)

Android escapes with an `intent://…#Intent;scheme=https;end` link (no `package=`, so the
user's default browser); iOS has no programmatic escape, so it gets the ⋯ → Open in external
browser step and a copy-link fallback.

## Boot shell — first paint before the bundle
The bundle is one ~700 KB (gz) file; on a budget phone over 4G it took 3–6 s before #root painted
anything, and ad traffic left during that blank screen (62 Meta clicks, ~9 counted visits).
`index.html` now paints `#mp-boot` straight from the HTML: a static copy of the landing hero for a
first-time visitor, else the same plain spinner App shows while the session loads.
- The choice is made by an inline script **before first paint**: hero only on `/`, not standalone,
  no `sb-*-auth-token` in localStorage, no auth hash. Any doubt → spinner. A signed-in user must
  never see a flash of "Create account".
- It overlays #root rather than living in it (React would swap it for the spinner first, giving
  hero → spinner → hero). App removes it via `dismissBootShell()` once session resolves (or a reset
  link is open); `SentryFallback` removes it too, so it can never hide an error.
- It has no working buttons — nothing can act on a tap before the app is up — just "Loading…",
  which offers a reload after 15 s.
- **Keep it in sync with the real hero** (`LandingScreen` in AuthPage + `.mp-hero*` in index.css):
  same copy, same layout, headline at normal weight (the CSS reset's, not 800). A mismatch shows
  as a jump at handoff.

## SEO and link previews
Everything is in `index.html`'s `<head>` plus three static files in `public/` (Vercel serves real
files before the SPA rewrite — before v1.90 both `/robots.txt` and `/sitemap.xml` returned the app HTML).
- One indexable URL: `<link rel="canonical" href="https://moneyplant.online/">`, so `?utm_campaign=…`
  links and SPA paths don't count as separate pages. `sitemap.xml` lists only `/`.
- `robots.txt` disallows `/project/` — shared-project pages are public by link only.
- Link previews (WhatsApp, Instagram DMs): `og:image` / `twitter:image` must be **absolute** URLs to
  `public/og-image.png` (1200×630, source `marketing/web/og-image.html`, render with
  `node marketing/web/render-og.mjs`). Keep it under ~600 KB or WhatsApp drops it.
- Title targets how people search ("expense tracker", "budget app", "India"); keep it ≤ 60 chars and
  the description ≤ 155. The boot shell's hero (above) is the crawlable text Google sees first.
