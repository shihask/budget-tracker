# MoneyPlant — Claude Code Reference

## Stack
React + TypeScript + Vite · Supabase (Postgres + Edge Functions) · deployed on Vercel  
PWA, mobile-first, single-column layout (max ~720px on desktop)

## Key file map
| File | Purpose |
|------|---------|
| `src/types/index.ts` | All shared interfaces (`Settings`, `Category`, `AppState`, …) |
| `src/hooks/useSupabaseData.ts` | Single data hook — all Supabase reads/writes, `EMPTY_STATE`, `DEFAULT_SETTINGS` |
| `src/App.tsx` | Root component — all state wiring, opens/closes panels, passes props down |
| `src/components/SettingsPage.tsx` | Full-screen settings page (swipe-back, same shell as SavingsPage/BorrowingPage) |
| `src/components/QuickAdd.tsx` | FAB + sheet for adding transactions; auto-categorize logic lives here |
| `src/components/CategorySelect.tsx` | Category dropdown, supports `filterGroup` prop |
| `src/lib/gemini.ts` | Client-side AI helpers + `aiUsagePatch` usage mirroring |
| `src/lib/feature-icons.ts` | `FEATURE_ICONS` — the one lucide icon per feature (dashboard card badge + empty state, Navigation/Create menus, quick nav, page, onboarding). Never draw a feature icon inline |
| `supabase/functions/ai-categorize/index.ts` | Deno Edge Function — Groq proxy, usage counter |

## Rules that cut across features
- `state.transactions` is only the latest 200 rows. Any total over a longer span (event totals, past
  cycles, search) must fetch beyond it — see the feature doc before adding one.
- A transaction's `amount` is never rewritten for analytics. Spend analytics read `forSpendAnalytics` +
  `spendAmount(t)`; balances, cash flow and exports read raw rows (`docs/claude/reimbursements.md`).
- `updateTransaction` treats an **absent** `event_id` / `reimbursement_for` as "leave unchanged"; only an
  explicit `null` clears it. Edit sheets never send `last_paid_date` / `paid_through` & co.
- Tags/links written after `mp_execute_transaction` go in a follow-up update; that RPC owns balance deltas.
- Feature FKs to transactions are `ON DELETE SET NULL`, never CASCADE (real spending must survive).
- The push / AI Edge Functions re-implement some client maths (netting, recurring dues); change both sides.
- Guests are refused server-side for paid / outward-facing features (`docs/claude/auth.md`); new ones go on that list.
- No emoji in the UI; one lucide icon per feature via `FEATURE_ICONS`.

## Feature docs — read the one you touch before changing it
| Area | Doc |
|---|---|
| Settings fields (current list) + how to add one | `docs/claude/settings.md` |
| Budget Strategy (Needs/Wants/Savings, buckets, actuals) | `docs/claude/budget-strategy.md` |
| Affordability Checker, Cash Flow Forecast, lifestyle spend | `docs/claude/forecast.md` |
| Life Events, event tagging, "Mint noticed a life event" suggestions | `docs/claude/life-events.md` |
| Expense reimbursements (netting, split anchors, card refunds) | `docs/claude/reimbursements.md` |
| Credit card → bank transfer (cash advance + fee) | `docs/claude/card-to-bank.md` |
| Card statements: statement date vs purchase cutoff, billed/unbilled split | `docs/claude/credit-card-statements.md` |
| Recurring payments, `paid_through`, yearly commitments | `docs/claude/recurring.md` |
| Mint CFO answers, Mint find | `docs/claude/mint.md` |
| Transactions search beyond the window, statement email | `docs/claude/transactions.md` |
| QuickAdd auto-categorize, AI Edge Function, AI usage metering | `docs/claude/ai.md` |
| Smart Quick Add suggestions, description autocomplete, merchant prediction, hand-picked-field protection, receipt scan | `docs/claude/quick-add-suggestions.md` |
| Statement import storage protection | `docs/claude/statement-import.md` |
| Offline entry queue, Save all | `docs/claude/offline.md` |
| Push notifications (`?open=` screens) | `docs/claude/push.md` |
| Sign-in, guest mode, auth emails | `docs/claude/auth.md` |
| Sign-up funnel, in-app browsers, boot shell, SEO | `docs/claude/growth.md` |
| Kakeibo reflection + workspace | `docs/claude/kakeibo.md` |
| Household (shared finances) | `docs/claude/household.md` |
| Emergency Fund ledger, "Paid from emergency fund" | `docs/claude/emergency-fund.md` |
| Savings Challenge goal type (cells, Smart Save, reminders; flag `VITE_SAVINGS_CHALLENGE`) | `docs/claude/savings-challenge.md` |

New feature with non-obvious rules → write its own `docs/claude/<feature>.md` and add a row here; keep this file short.

## Git conventions
- Commit directly to `main` — no feature branches
- Never `git push` unless the user explicitly says so in that message

## React patterns used
- `stateRef` / `catsRef` — `useRef` mirroring state so callbacks/effects read current value without stale closures
- All data mutations go through `useSupabaseData` callbacks (`addCategory`, `updateSettings`, …)
- Income group dedup runs on load (React StrictMode fires load twice)
