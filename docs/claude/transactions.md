# Transactions search & statement email

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Transactions page search — beyond the loaded window
`state.transactions` is only the latest 200 rows (more on scroll). With any narrowing filter
(`narrowsTransactions`) and history not fully loaded, `useTransactionSearch` calls
`searchTransactions` (useSupabaseData), which asks the DB for a **superset** of matches (ILIKE on
description OR `master_id` / `category_id` whose name matches, account/category/group/event/date),
capped at `SEARCH_MAX_ROWS`. The page then runs
the same `filterAndSortTransactions` over loaded ∪ fetched (`mergeLoadedWins`, loaded row wins),
so `transactionFilters.ts` stays the one definition of a match — the SQL may be looser, never
stricter. The header says "searching all…" / "first 5,000 matches" / "latest N only" (failed);
load-more hides once the DB has answered. Export is separate — it fetches everything itself.

## Email a statement to yourself
Export Transactions sheet → **Email to me**. `buildTransactionsCsv` (`src/lib/exportTransactionsCsv.ts`)
builds the CSV for both download and email, so `filterAndSortTransactions` stays the one filter
definition. `emailTransactionsCsv` posts it to `send-statement-email`, which mails it via Brevo's
API from `noreply@moneyplant.online`.
- **The recipient is never taken from the request:** it is always the caller's own *confirmed*
  `user.email` (`no_email` otherwise — phone sign-ups add one in Profile). That is what keeps it from
  being an open relay; don't add a "send to" field without rethinking abuse.
- 10 sends/user/UTC day (`statement_email_sends`, service-role only, RLS on with no policies), 5 MB CSV cap.
- Secret `BREVO_API_KEY` — a Brevo **API** key, not the SMTP key Supabase Auth uses.

## Search text matches people, merchants, categories & groups too
The search box matches a row's `description` **or** its tagged master (person/merchant) by name
(`mastersMatchingSearch`) **or** its category by category or group name (`categoriesMatchingSearch`). `filterAndSortTransactions`
takes `masters` as its 5th argument — pass
`state.masters` wherever the user's search text applies (page, export sheet, CSV lookup), or the
master half silently drops. Server side, `searchTransactions` resolves the ids from
`stateRef.current` and sends one `or=(description.ilike."…",master_id.in.(…),category_id.in.(…))`
(`quotePostgrest` for the quoted value). Rows tagged with a soft-deleted master match by description only.
