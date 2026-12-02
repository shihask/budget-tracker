# Household

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Household — shared finances for two users
A separate shared ledger (income, expenses, monthly budgets) for two MoneyPlant users. It never reads or
writes personal `transactions` / `accounts` / `categories` / `settings`, and is deliberately **not** built
on Shared Projects (no tokened invites, free-text members, live-only SQL functions). Behind the build flag
`VITE_HOUSEHOLD=true` (`HOUSEHOLD_ENABLED`); off, none of the feature's code is in the bundle and the
NavMenu row is hidden. **Turn it on only after the migration is applied** (`supabase/preflight/README.md`).

| File | Purpose |
|---|---|
| `supabase/migrations/20261027000001_household.sql` | Tables, RLS, grants, RPCs, triggers. **Not applied to prod yet** |
| `supabase/preflight/README.md` | Dependencies, apply order, account-deletion behaviour, **archive recovery runbook** |
| `supabase/preflight/household_preflight.sql` / `household_rollback.sql` | Read-only prod check / destructive rollback |
| `supabase/preflight/household_dryrun.sql` | Migration + suite in one transaction ending in ROLLBACK. **Generated** by `scripts/build-household-dryrun.mjs` — re-run it after editing either source |
| `supabase/tests/household.sql`, `scripts/test-household-accept-race.mjs` | Security suite (non-prod) / race tests (localhost) |
| `src/features/household/hooks/useHousehold.ts` | The feature's own queries (never `useSupabaseData`), RPC wrappers, optimistic edit check |
| `src/features/household/lib/budget.ts` | `summarize` / `budgetLine` — the one definition of a household total (calendar month, paise, expenses only) |
| `src/features/household/lib/invite.ts` | Link format, pending-token storage (mirrored by the inline script at the top of `index.html`) |
| `src/features/household/components/HouseholdPage.tsx` | The page: Overview / Transactions / Budgets / Members tabs, all sheets |

- **Months are calendar months**, never a member's salary cycle (two people's cycles rarely match).
  Budgets count expense rows only; income never reduces them; over budget reads "₹X over", never >100%.
- **Invite token privacy.** Links are `/#household_invite=<token>` — a fragment, so no server, Referer or
  preview crawler sees it. The first `<script>` in `index.html` moves it to sessionStorage
  (`mp_household_invite`, 24 h TTL) and strips the URL before analytics/Sentry/Supabase load. It's cleared on
  accept, invalid preview, dismiss and sign-out. Never log it — errors are reported by `code` only.
- App opens Household by itself when a pending token exists, once loading, onboarding and the guest
  quick start are out of the way. Guests get "Save your account to join"; the token waits for them.
- **Join notice.** After `mp_household_accept_invite`, the joiner's app invokes `household-member-joined`
  (fire-and-forget). The function finds the caller's own fresh membership (≤ 15 min), claims
  `household_members.join_notified_at` (`WHERE … IS NULL`, so once ever), then pushes (via `push-send`) and
  emails (Brevo) the household's other active members at their own confirmed address. Recipients never come from
  the request. The bell item ("Bilal joined Our Home") is client-derived by `useHouseholdBell` /
  `joinBellItems` — members who joined after me, within 14 days, not yet seen on this device.
- **Share with Household (Quick Add, v1.98).** An off-by-default switch, shown only with an active household
  (`useHouseholdBell().share`) for a plain expense/income — not transfer, reimbursement, split, offline, or the
  one-tap chip. `mp_execute_shared_transaction` (INVOKER) calls `mp_execute_transaction` then
  `mp_household_share_recorded_transaction` (DEFINER, all checks explicit) in ONE transaction: both rows or
  neither. Household + payer come from the caller's membership, never the client. Idempotent on the
  form-held id (`shareKey`); an unanswered shared save is **never queued offline** — the sheet stays open.
  `household_transaction_links` (owner-read-only, no client writes) ties the pair. Triggers on
  `transactions`: edit → copy follows (amount, date, note ≤ 120); type change / reimbursement link → unlink,
  copy kept; delete → copy deleted, **except account deletion**, recognised by the owner's `auth.users` row
  already being gone (not `pg_trigger_depth()`). Household-side edits/deletes never touch the personal row.
  Sync never fails a personal write: errors are caught and recorded in `household_sync_events` (ids, outcome,
  SQLSTATE only). Tests: `supabase/tests/household_share.sql`.
- **Share after the fact (Transactions list).** With an active household, each shareable row (`canShareRecorded`
  — Quick Add's rules read off the saved row) shows a person icon; shared rows show a two-person icon. Tapping
  the single icon opens `ShareTransactionSheet` (category prefilled by name) → `mp_household_share_recorded_transaction`
  directly — no migration, it was already granted and idempotent. Shared state comes from
  `useSharedTransactions` (own links, paged past max-rows, once per page open); no icons until it has loaded.
- The page renders inside `HouseholdBoundary`, whose fallback is a **closable** page (rendering nothing would
  leave App's scrim up with no way out).

- One access gate: `mp_is_active_household_member(household_id)` = an active member of an active household.
  Leave, removal, account deletion and archive all cut access there.
- `households` / `household_members` / `household_invites` change only through `mp_household_*` RPCs.
  Clients can't select `household_members.user_id` or `household_invites.token_hash` — always list columns,
  never `select('*')` on those two; your own member id comes from `mp_household_current()`.
- Cross-household references are impossible by composite FK (`household_id` is part of every key).
- Invite tokens: only sha256 stored; raw token returned once; single-use; 7 days; one pending per household.
- `household_members.user_id` is the only `auth.users` reference (`ON DELETE SET NULL`); every household FK
  is RESTRICT and nothing deletes members or households — account deletion can't cascade into shared history.
