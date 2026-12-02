# Kakeibo

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Kakeibo — Monthly Money Reflection (v1) + Analysis Workspace (v2)
A **ritual, not a budgeting formula**:
- set a savings goal on payday;
- review the finished cycle;
- write one thing to do differently;
- see it again next payday.

v2 adds an on-demand workspace in Analytics → Kakeibo: pick a cycle → Generate → the four questions with the **four pillars** (Survival / Optional / Culture / Unexpected).

There is no new `BudgetStrategyType`, no Culture *bucket* (pillars are a separate layer), and no push. The dashboard card is the in-app reminder; its Review button opens the workspace on that cycle (`initialTab` + `initialCycleStart`).

Kakeibo is fully isolated:
- its own table (`kakeibo_reflections`);
- its own queries (`useKakeibo`, not `useSupabaseData`);
- its own `Sentry.ErrorBoundary` (`KakeiboBoundary`).

On any failure it renders nothing, and Dashboard and Analytics are unaffected.

| File | Purpose |
|---|---|
| `src/features/kakeibo/lib/kakeibo.ts` | Pure: `isEligible`, `planCycleSync`, `dashboardActions`, `nextReviewState`, `computeCycleSummary`, `kakeiboInsight` |
| `src/features/kakeibo/hooks/useKakeibo.ts` | Records, sync (plan → RPC → re-read, at most 2 tries), column-scoped mutations |
| `src/features/kakeibo/hooks/useCycleLedger.ts` | A past cycle's rows from the DB (out of the 200-row window), merged with `mergeLoadedWins` |
| `supabase/migrations/20261013000002_kakeibo.sql` | Table, RLS (no DELETE policy), `mp_kakeibo_apply_sync` |
| `supabase/migrations/20261014000002_kakeibo_cycle_kind.sql` | `cycle_kind`, month CHECK, per-kind uniqueness, salary RPCs scoped to salary, `mp_kakeibo_ensure_month`. Checks in `supabase/tests/kakeibo_cycle_kind.sql` (includes a rollback rehearsal) |
| `supabase/tests/kakeibo_sync.sql` | Manual RLS / isolation / atomicity checks. **Non-production DB only**; runs in a transaction that rolls back |

- **Two cycle strategies (v1.94, `kakeiboStrategy`), stored per row as `cycle_kind`:**

  | Income pattern | Strategy | Cycle |
  |---|---|---|
  | Monthly | `salary` | The engine's recorded-salary cycle, only when `cycle.source === 'transaction'`; no salary yet → off |
  | Weekly, Variable/Daily, Business | `month` | Local calendar month, 1st to last day (`monthCycle`); never inferred from income rows |

  - Month rows are created by `mp_kakeibo_ensure_month` (idempotent; the server computes the end; a CHECK enforces whole months). Uniqueness is `(user_id, cycle_kind, cycle_start)`.
  - The salary RPCs (`mp_kakeibo_apply_sync`, `mp_kakeibo_record_past_cycle`) only ever see `cycle_kind = 'salary'`.
  - Month reminder windows always start on the 1st (no late-recording adjustment). A review prompt needs last month's row, so Kakeibo never asks a brand-new user to review a month it didn't see. The workspace still offers the last 6 calendar months.
  - **Changing income pattern never re-dates or re-labels a row.** Only rows of the active kind drive sync and reminders. Other-kind rows that hold a goal, note or review stay in the selector as history ("· salary cycle" / "· calendar month"). An open salary row left by a switch stays open and untouched.
  - Selector options are keyed `${kind}:${start}`, because a salary cycle and a month can both start on the 1st.
- **The client is the only cycle authority.**
  - `planCycleSync` is the one definition of the rules. A start that moves ≤ 15 days (the monthly cluster window) is the same cycle **re-keyed**, and its predecessor's `cycle_end` moves with it in the same plan.
  - The SQL holds no rules. `mp_kakeibo_apply_sync` (security invoker, per-user advisory lock) applies the plan's guarded writes. If any expectation fails it returns `'stale'` with nothing written, and it raises (full rollback) if closed cycles would overlap.
- Records starting after the current cycle (a deleted salary) are **hidden, never deleted**; re-adding the salary brings them back with the goal and note intact.
- Cycles longer than `MAX_REVIEW_CYCLE_DAYS` (unobserved paydays) are never offered for review.
- **Status never returns to null.** All changes go through `nextReviewState`: editing a reflection keeps it completed, keeps the first `reviewed_at`, and can't re-arm the reminder. Mutations write only the changed columns.
- **Metrics:**
  - `computeCycleSummary` mirrors `computeStrategyData`'s spending-type rule. It doesn't call it because that function has no end bound. A **parity test** pins Needs/Wants to it, so change both together.
  - Savings = contributions + savings-bucket spend − withdrawals.
  - There is no closing balance (no historical source) and no budget comparison (the periods differ).
- **Future push** reads `cycle_end` / `review_status`, so the server needs no cycle math. It can only follow a rollover the client has already saved.
- **Dashboard reminder windows** (`dashboardActions`):
  - Day 1 is payday: the goal row shows on days 1–7 and the review row on days 1–10.
  - If the salary was recorded late, day 1 is the day the app first saw the new cycle (the current row's `created_at`). Kakeibo's very first row always counts from the cycle start.
- **Two different "skips":**
  - Dashboard **"Not now"** sets `review_reminder_dismissed_at`. It hides the reminder only; the review stays pending in Analytics.
  - The workspace's **"Skip this review"** sets `review_status = 'skipped'`.
  - The goal's "Skip for now" stores `goal_decided_at` with a null `savings_goal`: no goal is created.
- The lesson row needs a non-blank `reflection_note`. Empty notes are saved as null.
- **Notification bell (v1.95, `bellItems`).** A Kakeibo slot in `NotificationsSheet` (`kakeiboSlot` / `kakeiboCount`, the same pattern as the Life Event suggestion) adds to the badge.
  - **Review item:** has **no day limit and ignores "Not now"**. It leaves only when the review is completed or skipped.
  - **Goal item:** follows the dashboard's 7-day window.
  - Ids are `kakeibo:<type>:<kind>:<cycle_start>`, so an item can't appear twice.
  - Tapping opens Analytics → Kakeibo on that cycle, or with the goal sheet open.
  - Nothing is added to `notification-engine.ts`, and there is no push. Push waits for completion data, which can be read from `review_status` / `reviewed_at` on `kakeibo_reflections`.
- `planCycleSync` re-closes the predecessor **only when adjacent**: it is open, it ends inside the new cycle, or it was adjacent to the re-keyed row. A past cycle recorded later from history must never be stretched.

### v2 — the four pillars
| File | Purpose |
|---|---|
| `src/features/kakeibo/lib/pillars.ts` | `resolvePillar`, `computePillarTotals`, `categoriesNeedingAi`, `validatePillarSuggestions`, `buildInsightFacts`, `insightNumbersAreGrounded` |
| `src/features/kakeibo/lib/cycles.ts` | `buildCycleOptions` — the cycle selector |
| `src/features/kakeibo/hooks/useKakeiboPillars.ts`, `useIncomeHistory.ts` | Pillar tables; income rows for the engine's backward walk |
| `src/features/kakeibo/components/KakeiboWorkspace.tsx`, `PillarReview.tsx` | Workspace and report; per-category / per-expense pickers |
| `supabase/migrations/20261013000003_kakeibo_pillars.sql` | `kakeibo_category_pillars`, `kakeibo_txn_pillars`, `mp_kakeibo_save_ai_pillars`, `mp_kakeibo_record_past_cycle` |
| `supabase/tests/kakeibo_pillars.sql` | Rolled-back RLS / ownership / AI-precedence / cascade checks |

- **Pillars never touch** transactions, categories, `budget_bucket` or Budget Strategy. Their only storage is the two pillar tables.
- **Precedence**, first match wins:
  1. transaction override (user);
  2. category pillar (`source = 'user'`);
  3. category pillar (`source = 'ai'`);
  4. seed: Needs → Survival, Wants → Optional;
  5. **Needs review**, never guessed.
- **AI can't overwrite the user.** The `ON CONFLICT … WHERE source = 'ai'` upsert in `mp_kakeibo_save_ai_pillars` enforces it. Ownership of the referenced category or transaction is enforced in RLS `WITH CHECK`, not only via `user_id`.
- **Reconciliation:** `eligibleSpendRows` / `classifyCycleRows` are the one spending-row definition. `computeCycleSummary` folds them, and its output is pinned byte-for-byte by `summary-snapshot.test.ts`. The pillars read the same rows, so pillars + Needs review === `spent` exactly (randomised test).
- **AI only with Autopilot on** (`kakeibo-classify`, `kakeibo-insight` in `ai-categorize`):
  - It classifies **categories**, and only ones with no stored pillar, so a category is sent about once, ever.
  - The insight gets precomputed facts only, and is dropped if `insightNumbersAreGrounded` finds any number that isn't a fact.
  - At most one insight request per Generate; it's cached per facts fingerprint (`mp_kakeibo_insight_<uid>`).
  - With Autopilot off, or if AI fails, the deterministic `kakeiboInsight` line still shows.
- **Cycle selector:**
  - Records win. Older cycles come from the engine (`getPreviousFinancialCycle`, read-only) over the fetched income history.
  - An engine cycle is offered only if it is salary-anchored, 16–46 days long, doesn't overlap a record or another offered cycle, and has **no other salary within 15 days before its anchor**. A split or late salary is excluded, never guessed.
  - Notes on older cycles go through `mp_kakeibo_record_past_cycle`, which returns `'conflict'` on any overlap.
