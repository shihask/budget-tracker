# Emergency Fund

Read before changing the reserve, its page, or anything that deletes / edits expenses in bulk.

## Model
The emergency fund is an **earmark**, not an account: `settings.emergency_fund` is the reserve,
carved out of the total balance. Every reader keeps using that one value through `d.emergencyFund`
/ `d.availableBalance` (Real Free Money, Spendable Balance, Mint CFO, Affordability, Daily Challenge,
Budget Strategy's available-funds base, the AI context). Nothing moves account money.

What the ledger adds is **who writes** the reserve and a history of every change.

| File | Purpose |
|---|---|
| `supabase/migrations/20261130000001_emergency_fund_ledger.sql` | Tables, guard, helpers, two RPCs, two restore triggers, backfill. **Apply by hand in the SQL editor** |
| `supabase/migrations/20261201000002_transaction_emergency_use.sql` | `transactions.emergency_use` mirror, its guard, set_use + restore trigger writing it, backfill |
| `supabase/tests/emergency_fund.sql` | Rolled-back verification of every rule below (needs both migrations). **Non-production DB only** |
| `src/lib/emergency-fund.ts` | Client mirrors: `emergencyUseBlock`, `clampedUse`, `emergencyUseOf`, `adjustPreview`, labels, error text |
| `src/hooks/useSupabaseData.ts` | `changeEmergencyFund`, `setEmergencyUse`, `fetchEmergencyLedger`, `fetchEmergencyUse`, `refreshEmergencyFund` |
| `src/components/EmergencyFundPage.tsx` | The page: reserve, Set aside / Take out / Set exact, history |
| `src/components/EmergencyUseField.tsx` | "Paid from emergency fund" switch (Quick Add + Transactions edit sheet) |

## Rules
- **Only the RPCs and triggers write the reserve.** `trg_settings_emergency_fund_guard` refuses any
  other change to `settings.emergency_fund` (transaction-local flag `mp.emergency_fund`, the same
  technique as `mp.card_pair`). Never `updateSettings({ emergency_fund })` — it now fails with PT422.
- **One helper moves money:** `mp_ef_apply` writes the ledger row first, then settings. Caller holds
  `mp_ef_lock` (the settings row `FOR UPDATE`), which also writes the lazy `opening` row (and a
  `Reconciled` adjust if the ledger ever disagreed with settings).
- **RPC order:** lock → idempotency check → validation → claim the request → move → stamp result.
  - `emergency_fund_requests` is keyed `(user_id, client_id)` and records **every** call that passed
    validation, including zero-delta ones, so a changed retry after a no-op is still PT409.
  - A refused call leaves no request row: the user can fix the input and retry with the same id.
  - Same id + same params → the stored result with `replayed: true`, nothing moves. The note is not
    part of the identity.
- **`mp_emergency_fund_change`**: `set_aside` / `take_out` take an amount > 0; `adjust` takes the
  **new reserve** and computes the delta under the lock (a stale client value can't produce a wrong
  delta). Take out more than the reserve → PT400.
- **`mp_emergency_fund_set_use(client_id, transaction_id, amount)`** is the single path for the
  toggle on add, edit and untoggle: `amount` = how much of the expense the fund covers in total
  (0 = none). Delta = current use − wanted, with wanted clamped to `reserve + current use`.
  Server-side: the caller's own row (else PT404, same for missing), `expense`, not a card-transfer
  fee, paid from an account (a card purchase is refused: it doesn't touch balances until the bill,
  so taking reserve would *raise* free money), `0 ≤ amount ≤ expense amount`, two decimals.
  Lock order: the transaction row, then settings — the same order an UPDATE + its trigger takes.
- **Triggers own deletes and cuts.** `trg_transactions_ef_restore_delete` (BEFORE DELETE) and
  `trg_transactions_ef_restore_update` (amount cut below the use, or no longer an expense) give the
  reserve back inside the same statement, so a failed delete leaves both untouched. On account
  deletion / guest purge (owner's `auth.users` row already gone) the delete trigger does nothing.
  Clients never call set_use before a delete; they `refreshEmergencyFund()` after one.
- **FKs:** `transaction_id` is `ON DELETE SET NULL` (repo rule) — the restore row is written before
  the link is nulled; its note keeps the expense description. `user_id` cascades from `auth.users`.
- **Invariants** (asserted after every operation in the SQL test):
  I1 `balance_after = previous balance_after + delta` (by `seq`), I2 `settings.emergency_fund =
  latest balance_after`, I3 per transaction `0 ≤ net use ≤ amount`, I4 `transactions.emergency_use =
  net use` for every row.
- **Client:** the switch is hidden offline, on split payments, on a household share, on a card
  expense and with a zero reserve. A failed follow-up after Quick Add keeps the sheet with Retry
  (same client id) / Keep without fund, and Save locked so the expense can't be saved twice. The
  edit sheet only calls set_use when the switch or the amount changed; Save again retries with the
  same key. Ledger reads are on demand (page, edit sheet), never on boot.
- Analytics are unchanged: an emergency expense is ordinary spending (amount never rewritten).

## Out of the weekly budget (`emergency_use`)
- `transactions.emergency_use` = how much of the expense the fund covers: a **database-maintained
  mirror** of its net use, so budget maths reads it off the row (like `event_id`) with no ledger read.
  CHECK `0 ≤ emergency_use ≤ amount` (0 always allowed).
- **Writers**, all under the flag `mp.emergency_fund`: `mp_emergency_fund_set_use` (= applied use) and
  `mp_ef_restore_use` (sets `NEW.emergency_use` when it restores). `trg_transactions_ef_guard_use`
  makes every other write a silent no-op (UPDATE keeps the old value, INSERT forces 0). It ignores
  rather than refuses because edit sheets / duplicates may resend whole rows. Its name sorts before
  `trg_transactions_ef_restore_update` on purpose: on a cut + client value, the guard resets first,
  then the restore lowers it.
- **`budgetSpend(t)`** (`src/lib/reimbursements.ts`) = `max(0, spendAmount(t) − emergency_use)`. Used
  by: weekly/cycle spent (`derive`), `weeklyTrend` / `weeklyBars`, Mint's weekly read
  (`cfo-snapshot` `weeklyOf`, `cfo-history` `lifestyleSpendSince`), every Daily Challenge spend read
  (`challenge.ts`, `useDailyChallenge`). Everything else (balances, cash flow, category analytics,
  Budget Strategy, Kakeibo, essentials for the target) keeps `spendAmount`.
- **Edge Functions:** every push that compares spend with `weekly_budget` counts it with
  `supabase/functions/_shared/budget-spend.ts`, a full port of the budget card's count (scope,
  ring-fenced events, reimbursements incl. split spread, emergency use, period start), held equal to
  `derive().weeklySpent` by `src/lib/__tests__/budget-alert-parity.test.ts`. **Change the app's budget
  rules → change budget-spend.ts.** Users: `push-budget-alert` (local date and the saved ids sent by the app after every expense
  save; `budgetAlertDecision` sends only when spend without those ids was under 90% and with them is at
  or over — the app skips the call only when its own loaded rows already show 90%+),
  `push-evening-recap` (budget remaining), `push-morning-alerts` (budget status), `push-weekly-summary`
  (the week that ended yesterday, by `weekly_start_day`, vs `weekShareOfBudget`: daily × 7, monthly ×
  7 / days in the month period), `push-financial-coach` (`budgetPace` over the real period; none for
  daily budgets). The batch four load rows with `_shared/budget-inputs.ts` (paged past 1,000).
  Their spending reports (today's spend, category spikes) keep full amounts, like the app.
- **Budget alert after Quick Add with the fund on:** `onSave(…, { emergencyFollowUp: true })` makes App
  hold the alert check (`createDeferredAlerts`, `src/lib/deferred-alerts.ts`) until `onEmergencyUse`
  succeeds, or Quick Add closes without it (then the full amount counts). Checking first would read
  `emergency_use = 0` and could alert on spend the fund covered.
- Client state: `setEmergencyUse` patches the row's `emergency_use` from `applied_use`;
  `refreshEmergencyFund(id?)` re-reads it for the edited row and every loaded row with a use.

## Target and coverage
- `target = emergency_target_months × monthly essentials`, `covers = reserve / monthly essentials`
  (one decimal, rounded down). The rupee target is **derived, never stored**.
- `settings.emergency_target_months`: 3 | 6 | 12, default 3, CHECK-constrained
  (`20261201000001_emergency_target_months.sql`). Set from the page's picker or Settings → Features.
- **Monthly essentials** (`computeMonthlyEssentials`): average Needs-bucket spend
  (`getCategoryBucket`) over the last `EMERGENCY_LOOKBACK_MONTHS` (3) **complete calendar months**,
  through `forSpendAnalytics` + `spendAmount` (reimbursements netted), skipping ring-fenced life
  events. Months starting before the user's first transaction are dropped (a half-tracked month
  would understate). Divides by the months actually used.
- The span exceeds the 200-row window: rows come from `fetchEssentialSpend(since)` (paged, plus
  the reimbursement rows that net them, plus the first transaction date).
- No complete month, or ₹0 of Needs in it → **estimate** from active recurring commitments
  (weekly × 52/12, yearly / 12). The UI must label it "Estimated…". Neither → no target.
- `useEmergencyTarget` (App) is the one source for the tile hint ("Covers 0.2 of 3 months") and
  the page: rows fetched once per session, everything else (reserve, months, categories, events,
  commitments) read live.

## Backing check and rebuild nudge
- **Backing** (`emergencyBacking`): `actualBalance < reserve` → "Only ₹X of your ₹Y reserve is backed
  by cash" on the page, "Only ₹X backed" as the tile hint (outranks coverage, `emergencyTileHint`), and
  an alert in Savings Suggestions. It replaced the old "thin" rule (balance < reserve × 1.2).
- **Rebuild** (`emergencyRebuild`): reserve below target → `ceil((target − reserve) / months)` a month,
  where months = `emergency_target_months` (no separate constant). Always on the page's Target card; a
  Savings Suggestion only when `recentEmergencyUse` finds a net use in the last `REBUILD_NUDGE_DAYS` (60)
  and the fund is backed (backing outranks it).
- Recent use = `use` rows in the window whose expense still exists (`fetchRecentEmergencyUse`; a deleted
  expense's rows have a nulled `transaction_id`), netted per expense, so an untoggle or cut-to-zero
  doesn't count. `useEmergencyTarget` re-reads it whenever the reserve moves.

## Limitations (V1)
- An expense queued offline can't use the fund until it syncs (the sheet says so).
- Clients cached before this release that still write `emergency_fund` directly get the guard's
  PT422 until they update.
- An emergency expense (e.g. a hospital bill) still counts in monthly essentials if its category is a Need.
- The rebuild nudge only shows while Savings Suggestions has room (it keeps the top 5).
