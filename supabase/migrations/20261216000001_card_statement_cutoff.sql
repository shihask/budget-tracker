-- Credit card statement cutoff.
--
-- Some banks (Axis) generate the statement on the bill day but bill only up to
-- the day before: a purchase dated on the 15th is unbilled on a statement dated
-- the 15th. When this is false, the card's purchase cutoff is bill_day − 1 while
-- the statement and due dates stay the bank's. The windows are computed
-- client-side (src/lib/credit-card-cycles.ts, cutoffFor) — see
-- docs/claude/credit-card-statements.md.
--
-- true = the previous behaviour, so every existing card is unchanged.
--
-- Apply manually in the SQL editor BEFORE deploying the client (never
-- `supabase db push`). Safe to re-run.

ALTER TABLE public.credit_cards
  ADD COLUMN IF NOT EXISTS statement_includes_bill_day boolean NOT NULL DEFAULT true;
