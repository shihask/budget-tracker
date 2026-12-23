# Savings Challenge

Read before changing the challenge goal type, its page, its push, or anything that
reads `goal_contributions` / `goals.target_date`.

Behind `VITE_SAVINGS_CHALLENGE` (`src/features/savings-challenge/lib/flag.ts`). Off: nothing
renders, no challenge request is made, and the `goal_contributions` load is exactly the
pre-feature query. Turn on only after the migration is applied.

## Model
A challenge is a goal (`goal_type = 'savings_challenge'`) plus one row per cell in
`savings_challenge_cells` (cell i = `start + increment × i`, integer **paise**). Preset:
₹20 + ₹20 × 100 cells = ₹1,01,000, 2 cells a week.

Completing a cell is an **earmark**, like every goal contribution: a `goal_contributions`
row (`source = 'savings_challenge'`, rupees = paise / 100) and a higher `goals.current_saved`.
No transaction, no account delta, never an expense. Balances, cash flow, analytics and
exports are untouched.

| File | Purpose |
|---|---|
| `supabase/migrations/20261223000001_savings_challenge.sql` | Columns, tables, guards, RPCs. **Apply by hand** |
| `supabase/migrations/20261223000002_savings_challenge_cron.sql` | pg_cron every 30 min → `push-savings-challenge`. Apply after the function is deployed |
| `supabase/tests/savings_challenge.sql` | Rolled-back verification. **Non-production DB only** |
| `supabase/functions/_shared/savings-challenge.ts` | All maths, shared by client and push: target, stats, pace, projection, milestones, imbalance, Smart Save, `reminderDecision` |
| `supabase/functions/push-savings-challenge/index.ts` | The push: reads rows, claims the day, calls `push-send` |
| `src/features/savings-challenge/` | Flag, RPC types, contribution windows, grid layout, create sheet, page, grid, reminder fields, tests |

## Rules
- **Invariant:** `current_saved × 100 = Σ completed cell paise = Σ live challenge contributions × 100`.
  `mp_sc_resync` recomputes `current_saved` from the cells after every change. It never increments it.
- **Only the RPCs write a challenge.** These are `mp_challenge_create`, `mp_challenge_complete_cells`,
  `mp_challenge_undo_cell` and `mp_challenge_update`.
  - The guard triggers on `goals` (INSERT / UPDATE of a challenge) and on
    `goal_contributions` (challenge rows) refuse anything else with PT422.
  - They use a transaction-local flag, `mp.savings_challenge`.
  - A cascaded DELETE is allowed: the goal or the owner is already gone.
  - Free-form "add to goal" flows (Daily Challenge win, Daily Reflection / Grow) skip challenges via
    `acceptsFreeformContribution` (`src/lib/goals.ts`), and `addGoalSavings` refuses them.
- **Idempotency** follows `emergency_fund_requests`: `(user_id, client_id)`. The same id with the same params
  returns the stored result with `replayed: true`; the same id with different params is PT409. The note is not part of the identity.
  - The client keeps one id per action across retries and drops it after a success, so
    complete → undo → complete is three requests.
- **Duplicates:** every RPC takes a per-user advisory lock plus the goal row lock.
  Completion is `UPDATE … WHERE completed_at IS NULL`, so an already-completed cell is
  skipped (a no-op, listed in `skipped`), whatever the request id.
- **Undo:** writes an audit row to `savings_challenge_cell_events`, clears the cell, **deletes** the contribution
  and resyncs. `goal_contributions` stays "positive rows only" for every existing reader. The
  audit log keeps both the complete and the undo.
- **Archive** = `is_active = false` + `archived_at`. Like any inactive goal it leaves `state.goals`.
  Its reminders stop and writes are refused (PT400). **Delete** is the existing hard delete:
  cells and audit rows cascade.
- **`target_date`** is the user's deadline or NULL. A projected date is **never** stored.
  `goals.target_date` became nullable. Readers guard null: `lib/goals.ts` treats it as "no
  deadline", and AIChatSheet prints "no deadline". `notification-engine` skips challenges.
- **Two contribution windows** (flag on): the latest 200 non-challenge rows, which is exactly the old
  window, plus the latest 200 challenge rows. `mergeContributionWindows` merges them into
  `state.goal_contributions`. Challenge cells can't push other goals' history out, and the
  monthly saved breakdown, journey replay, Grow and achievements still see challenge activity.
- **Reports keep earmark vs movement apart.** `JourneyFlowItem.kind` is `movement` for
  savings_contribution / commitment transactions and `earmark` for goal contributions. The two never merge.
  The journey shows "Set aside" on earmark rows.
- **Settings:** `settings.notify_savings_challenge` (DB default true) is deliberately not in
  `DEFAULT_SETTINGS`: the first-login insert must not name a column that may not exist yet.

## Smart Save ("I have ₹X")
`smartPick` maximises the total of pending cells ≤ budget, breaking ties by fewer cells. It is exact for every valid
challenge:
- Cell amounts are an arithmetic sequence, so k cells with index-sum S cost `k·start + inc·S`.
- A bitset DP over (k, S ≤ n²/2) with a first-reach parent table does it in milliseconds at 200 cells.

Rows that break the sequence (corrupt data) use an exact gcd-unit subset-sum when it fits. Otherwise they
use greedy plus swaps, return `exact: false`, and the sheet says "Approximate suggestion". It never completes
cells: the user confirms, cells can be left out one by one, and the batch RPC does the write.

## Push (`push-savings-challenge`, every 30 min)
`reminderDecision` decides everything; the function only reads and sends.
- **One push per user per local day.** It is claimed with `INSERT … ON CONFLICT (user_id, local_date) DO NOTHING`
  before sending. A failed send is not retried.
- **Zone:** the `reminder_tz` (from the device, default Asia/Kolkata) of the user's oldest active challenge.
- **Scheduled today:**
  - Daily: challenges with `reminder_enabled` whose `reminder_days` (0 = Sun) include today.
  - Weekly: on Monday, challenges with `weekly_summary_enabled`.
- **Trigger:** the earliest `reminder_time` among those, within a 2-hour grace window. The push names
  **every** challenge scheduled today, whatever its own time. A later slot never sends a second push.
- **Daily suppression is per user.** A cell completed today in **any** challenge (archived and
  reminder-less ones included) drops the daily part for all of them. Weekly still goes.
- **Daily + weekly** are one push: the weekly line first, then the nudge.
- **Never:** archived or completed challenges, `notifications_enabled` off, `notify_savings_challenge`
  off, no push subscription. Balances are never read: the copy is gentle and never implies the
  user can afford it. No emoji. No quiet hours (the push system has none).
- Opens `/?open=savings-challenge`: one active challenge opens its page; with several, the dashboard opens.
- The existing `push-daily-reminder` / `push-weekly-summary` are unchanged and separate.

## Not built / limits
- No real account movement (earmark only) and no source account.
- No unarchive UI.
- Reminder times are in 30-minute steps.
- A challenge with a later time is reminded at the earlier one on days it shares.
- A save after the push doesn't retract it.
- Grid columns come from the measured width: 10, else 5, else 4, each cell ≥ 44px and wide enough for its label.
- Concurrency beyond the lock is shown by hand only (two SQL sessions, see the test header).
