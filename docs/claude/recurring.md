# Recurring payments (paid_through)

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Recurring payments — which due a payment is for (`paid_through`)
A payment date doesn't say which installment it pays: due 27th, paid 30 Sep is late for 27 Sep
*or* early for 27 Oct, and someone paid on the 29th pays next month's dues on payday. So Record
Contribution / Mark Paid ask "Paying for" (chips), and `savings.paid_through` /
`commitments.paid_through` store the latest due date paid. **Every due ≤ `paid_through` is paid;
nothing after is.** `NULL` = recorded before v1.79 → the old calendar-period rule on
`last_contribution_date` / `last_paid_date`. No backfill, by design.

All in `src/lib/recurring.ts` — don't re-derive "paid this month" anywhere else:
- `isDueCovered(item, lastPaid, due)` — the one rule. Used by the forecast (both loops) and reminders.
- `isPaidForCycle` — hides Record/Mark Paid. Monthly looks to the **salary cycle end**, weekly to the week end.
- `paidForChoices` — picker options + default: earliest unpaid due; with no known `paid_through`, a
  due before the cycle began is assumed paid from last cycle's money (payday → this cycle's due).
- Callers that don't ask (RemindersBar) pass `paidFor` undefined → the hook applies the same default.
- Edit sheets must **never** send `last_paid_date` / `last_contribution_date` / `paid_date` /
  `paid_through` — before v1.79 they sent `null` and silently un-paid the item.
- The two push Edge Functions carry their own copy of the rule (string compare on ISO dates).
- **Yearly commitments** (insurance, renewals) are due on `due_date`'s month/day every year
  (29 Feb → 28 Feb in other years); `due_day` stays **null** on them, so no monthly path
  (`allDueDates`, the push's `.eq('due_day')`, RemindersBar's "every month") can match them.
  `hasSchedule` / `itemDuesAround` in `recurring.ts` are the one schedule; obligations count a
  yearly bill only when its next unpaid renewal falls between cycle start and next income. A
  yearly row with no `due_date` has no schedule: not reminded, not forecast, not in
  obligations — the Bills list asks for the date. Savings have no `due_date`, so yearly savings
  are unchanged. Pinned by `src/lib/__tests__/yearly-commitments.test.ts`.
