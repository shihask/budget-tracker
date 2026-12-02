# Sign-in, guest mode, auth emails

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Sign-in — email or mobile; code to register, password to log in
One "Email or mobile number" box on both tabs. A 6-digit code proves ownership **once**, at sign-up;
after that the password signs in — checking email for a code on every login was too much friction.
Google stays separate.

| Tab / link | Flow |
|---|---|
| Sign Up | identifier → code (`shouldCreateUser: true`) → `CompleteProfilePage`: name + password → dashboard |
| Sign In | identifier + password → `signInWithPassword({ email \| phone })` |
| "Sign in with a code" | code (`shouldCreateUser: false`) → in. Fallback, and how an abandoned sign-up gets back to the name/password step |
| "Forgot password?" | code → `ResetPasswordPage` (new password) → dashboard |

The tabs exist because one box can't know whether an identifier is registered without an
"is this registered?" lookup, which would let anyone probe who uses MoneyPlant. Sign Up on an existing
account just signs in by code — harmless. Fallback codes never create accounts (a mistyped number
must not register).

| File | Purpose |
|---|---|
| `src/components/AuthPage.tsx` | `parseIdentifier`, tabs + code step (`CodePurpose`), `PasswordInput`, `CompleteProfilePage`, `ResetPasswordPage` |
| `supabase/functions/send-sms-otp/index.ts` | Supabase **Send SMS hook** → 2Factor.in (`verify_jwt = false`, Standard Webhooks signature) |

- `parseIdentifier`: `@` → email (lowercased); otherwise `9876543210`, `98765 43210`, `09876543210`,
  `+91 98765-43210` → `+919876543210`. **India-only** — international means a phone-number library,
  not more regexes. The hook also rejects non-+91.
- **Post-code screens are App-level**: `verifyOtp` sets the session and App swaps AuthPage out at
  once. App renders `CompleteProfilePage` while `user_metadata.full_name` is missing (`updateUser`
  → `USER_UPDATED` → listener re-sets the session), and `ResetPasswordPage` while `resettingByCode`.
  AuthPage raises `onPasswordResetPending(true)` **before** `verifyOtp` — the session lands while
  verifyOtp is still awaiting, so raising it after would flash the dashboard — and lowers it on failure.
- `ResetPasswordPage` also still serves legacy emailed reset links (App's recovery-hash handling);
  remove that path once old links have expired. No UI sends reset links any more.
- Hook failure contract: 200 **only** after 2Factor says `Status: "Success"`; anything else is a
  non-2xx `{ error }` so the app never advances to the code screen. 4 s provider timeout (hook limit
  5 s), no retries. **Never log the provider URL** — it carries the API key, phone and OTP, and
  Deno's network errors embed it; log only status, `err.name`, scrubbed text, last 4 digits.
- Secrets: `SEND_SMS_HOOK_SECRET` (`v1,whsec_…`), `TWOFACTOR_API_KEY`, optional `TWOFACTOR_TEMPLATE`
  (defaults to `MoneyPlantOTP`). Request: `GET /API/V1/{key}/SMS/+91XXXXXXXXXX/{otp}/{template}`.
  **Always send the template** — without an approved one 2Factor delivers the OTP as a voice call.
- Dashboard: Email OTP length **must be 6** (`OTP_LENGTH`). The 60 s resend timer is UX only —
  Auth rate limits are the real control. Turnstile (`captchaToken` in `signInWithOtp` and
  `signInWithPassword`) before phone sign-up goes public.
- The code step shows the identifier in full (unmasked, on purpose) so a typo is visible.
- **Profile** (pencil next to the name in the header menu → `ProfileSheet`): edit `full_name`, and
  `SignInMethodsSection` adds the *missing* email or mobile — `updateUser({ email | phone })` → code
  to the new address → `verifyOtp` type `email_change` / `phone_change`. Add-only: changing an
  existing email needs Supabase's two-inbox confirmation. Same password works with either.
  `parseIdentifier` & co. live in `src/lib/auth-identifier.ts`, shared with AuthPage. Taken
  addresses fail with "already used by another MoneyPlant account" — accounts are never merged.
- **TODO — identity linking**: Google `x@gmail.com` and phone `+91…` are separate accounts today;
  linking Google + email + phone (+ Apple) to one account is a future feature.

## Guest mode — try before signing up
"Try MoneyPlant Free" opens a Supabase **anonymous session**: a real user (own uid, same RLS) with
no email, phone or name. Saving the account links an email/mobile to the **same uid**, so no row
ever moves. Behind the build flag `VITE_GUEST_MODE=true` (`GUEST_MODE_ENABLED`); off, the CTA
opens sign-up and the page promises nothing about "no sign-up". With the flag on but Supabase's
anonymous sign-ins off, the button falls back to sign-up (`anonymous_provider_disabled`).

| From | Action | Then |
|---|---|---|
| Landing | `signInAnonymously()` | `GuestQuickStart` (one account) → Quick Add on an expense |
| Guest | `GuestSaveSheet`: `updateUser({email\|phone})` → code → `verifyOtp(email_change\|phone_change)` → `refreshSession()` | `CompleteProfilePage` (no name yet) → resumed onboarding |
| Guest | `GuestSaveSheet` → Continue with Google: `linkIdentity({ provider: 'google' })` → redirect back | App (on `mp_guest_google_link_<uid>`) counts `guest_saved`, copies Google's name → resumed onboarding, no `CompleteProfilePage` |
| Guest | Sign out | confirm first: leaving loses access to the entries |

| File | Purpose |
|---|---|
| `src/lib/guest.ts` | `isGuest(user)` — the **one** client test (never "no email" / "no name"); flag; localStorage keys |
| `src/components/GuestQuickStart.tsx` | A guest's whole onboarding: Cash / Bank / UPI wallet + optional balance |
| `src/components/GuestSaveSheet.tsx` | Save the account; refuses a taken address (never merged), offers "sign in instead" |
| `src/hooks/useAddSignInMethod.ts` | The one add-email/mobile flow, shared with Profile → Sign-in methods |
| `supabase/migrations/20261016000002_guest_mode.sql` | `mp_is_guest()`, restrictive policies, activity, purge + cron |

- **Saving with Google** needs **Manual Linking** on in Supabase (Auth → Sign In / Providers);
  off, `linkIdentity` fails `manual_linking_disabled` and the sheet says to use email/mobile. A
  Google account that already has a MoneyPlant account returns `identity_already_exists` in the
  redirect URL; auth-js keeps the guest session for that code, and App reopens the sheet with
  "sign in instead" (`googleTaken`). Hidden in in-app browsers, like AuthPage's Google button.
- **App gate:** `!isGuest(user) && !full_name && !hasGoogleIdentity(user)` → `CompleteProfilePage`. Guests skip it; a saved guest has
  no name, so lands on it — that reuses the name + password + `account_created` step unchanged.
- **Onboarding:** guests never see `OnboardingFlow`. `mp_guest_setup_pending_<uid>` (set by
  GuestQuickStart) makes it run after saving with `resumeAfterGuest` (no Splash, no Accounts), and
  stops the accounts-exist auto-dismiss from marking onboarding done meanwhile.
- **Server is the boundary, hiding is courtesy.** Guests are refused by `refuseGuest`
  (`_shared/guest.ts`, 403 `guest_not_allowed`) in `ai-categorize` (every mode), `send-invite-email`,
  `aa-connect`; and by restrictive INSERT policies on `import_batches`, `sync_connections`,
  `account_connections`, `projects`, `project_collaborators` and `storage.objects` in the three
  buckets. New paid / outward-facing feature ⇒ add it to one of those lists. Restrictive policies are
  `TO authenticated`, INSERT only, `NOT mp_is_guest()` — a no-op for registered users (claim missing
  or false reads as not-guest).
- **Purge:** `mp_purge_stale_guests` (pg_cron `purge-stale-guests`, 04:00 UTC) deletes guests idle
  30 days. Idle = `mp_guest_last_active_at`: auth activity (user row, sessions, refresh tokens) plus
  the newest timestamp in every guest-writable table that has one (settings, categories,
  commitments, borrowings … have none — the session refresh covers them). Candidates are locked
  `FOR UPDATE SKIP LOCKED` and re-checked before DELETE, so a guest being saved is skipped. CASCADE
  removes their rows; guests can't upload, so there are no files. A new guest-writable table with
  timestamps belongs in `mp_guest_last_active_at`.
- **Funnel:** `guest_started` → `guest_first_expense` → `guest_saved` → `guest_saved_return`
  (later local day, per device). `first_expense` stays registered-only; `account_created` counts
  both paths. `?internal=1` stops counting on that device. Admin totals exclude guests (`guestCount`).
- Tests: `supabase/tests/guest_mode.sql` (rolled back, non-prod only) and
  `scripts/test-guest-purge-race.mjs` (two connections, localhost only).

## Auth emails — branded templates
Sent by Supabase Auth through Brevo SMTP from `noreply@moneyplant.online` (domain DKIM-authenticated
in Brevo via Cloudflare DNS). The HTML lives in `supabase/templates/`, generated by
`node scripts/build-email-templates.mjs` from one shared layout — edit the script, never the
`.html`. Hosted Supabase doesn't read these files: each is pasted into Dashboard → Authentication
→ Emails, with the subject the script prints.
- Use only the variables Supabase documents for that template (`ConfirmationURL`, `Token`, `Email`,
  `NewEmail`). One the template doesn't provide fails the send, so the security notices use none.
- **Confirm signup** (new/unconfirmed user) and **Magic Link** (existing user) are the sign-in
  code emails: `{{ .Token }}` only, **no button or link** — a link would mix magic-link sign-in back
  into the OTP flow.
- Button is `#0A7A56`, not the app's `#16C98A` — white text on the bright green is too low-contrast.
