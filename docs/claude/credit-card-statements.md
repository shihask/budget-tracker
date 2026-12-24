# Credit card statements: statement date vs purchase cutoff

Some banks (Axis) generate the statement on the bill day but bill only up to the day before. A
purchase dated the 15th is unbilled on a statement dated the 15th. Per card,
`credit_cards.statement_includes_bill_day` (default `true`, the original behaviour) decides this.

## Three dates, never mixed up
| Concept | Where | Example (Axis: bill 15, due 4, flag off) |
|---|---|---|
| Statement date: the bank's printed date | `Statement.statementDate`, `billing.lastBillDate` / `nextBillDate` | 15 Dec |
| Purchase cutoff: the window's inclusive last day | `Statement.periodEnd`, `billing.lastCutoffDate`, `cutoffFor()` | 14 Dec |
| Due date: counted from the **statement** date | `dueDate`, `statementDueDate` | 4 Jan |

Windows are `(previous cutoff, this cutoff]`, so they're contiguous and every row lands in exactly one
statement. `cutoffFor` in `src/lib/credit-card-cycles.ts` is the one definition. `getCreditCardBilling`
imports it.

## Rules
- **Split billed from unbilled by `lastCutoffDate`**, never `lastBillDate`. That covers the
  billed-adjustment date in `adjustCreditCardBalance` and `unbilledAdvancePrincipal`. With the flag
  off, a row dated `lastBillDate` is already unbilled.
- **Date-only rows**: the whole calendar day goes one way. With the flag off, everything dated on the
  statement date belongs to the next statement: purchases, refunds, adjustments and payments. So a
  15 Dec payment can settle the 15 Dec statement. With the flag on, purchases that day are billed and
  a payment that day still settles only older statements.
- **Credit allocation**: a payment or refund settles only statements whose `periodEnd` is before its
  date.
- **Display**: period ranges show `periodStart – periodEnd`, while titles, chips and "Bills on" show
  `statementDate`. The tile's CYCLE box and "unbilled since" come from `openCycleStart()`.
- **Adjustments are listed apart from purchases.** On the details page, `cc_balance_adjustment` /
  `cc_opening_balance` rows get their own Adjustments section (`getStatementAdjustments`, signed by
  `adjustmentDelta`, the same rule `sumWindow` uses). They never enter the Purchases list or count.
  The footer's Adjustments figure may be larger than the listed rows: unabsorbed refund credit is in
  it and has no row.
- **`cycle_start_day` is derived** (`cycleStartDayFor`), written by the card form and onboarding, and
  read by no maths. The form has no Cycle Start input.
- **Flipping the flag recomputes history.** Past bill-day rows move to the next statement, and
  allocation re-runs. That includes older "Billed Adjustment" rows the Adjust sheet dated on a bill
  day. The form warns the user to re-check billed against the bank. No data is migrated.
- No Edge Function computes the billed/unbilled split (`push-morning-alerts` reads `due_day` only).
  If one ever does, it must use the same cutoff.

## Deploy
Apply `supabase/migrations/20261216000001_card_statement_cutoff.sql` by hand in the SQL editor
**before** deploying the client. Card insert/update sends the column. Never `supabase db push`.

Tests: `src/lib/__tests__/card-statement-cutoff.test.ts`.
