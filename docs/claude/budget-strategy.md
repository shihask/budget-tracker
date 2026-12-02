# Budget Strategy

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Budget Strategy system
Two independent budgeting systems coexist:
1. **Spending Budget** (existing) — Daily/Weekly/Monthly limit on tracked expense categories
2. **Budget Strategy** (new) — Allocate income across Needs/Wants/Savings per a financial framework

### Key files
| File | Purpose |
|------|---------|
| `src/components/BudgetStrategyCard.tsx` | Card shown on dashboard when strategy ≠ none; also exports `getStrategyPcts`, `getCategoryBucket` |
| `src/components/CategoryBucketMapper.tsx` | BottomSheet for mapping "Other" group categories to budget buckets |

### Bucket derivation (`getCategoryBucket`)
- Group type `essential` or `commitment` → **needs**
- Group type `savings` → **savings**
- Group type `discretionary`, name ≠ "Other" → **wants**
- Group name "Other" → uses `category.budget_bucket` from DB (user-defined)
- System groups (income, transfer, borrowing, adjustment) → null (excluded)

### What counts in Budget Strategy actuals
`computeStrategyData` reads **posted transactions only** — never `state.commitments`. Pinned by
`src/lib/__tests__/budget-strategy.test.ts`.

| Row | Bucket |
|---|---|
| Card purchase (`expense` with `credit_card_id`) | Its category's bucket, on the purchase date |
| `credit_card_payment` (card bill) | Excluded — the purchases already counted |
| `borrowing` (borrowed or lent) | Excluded — not income, not spending |
| `borrowing_repayment`, `is_credit = false` (you repay) | `category.budget_bucket ?? 'needs'` |
| `borrowing_repayment`, `is_credit = true` (repaid to you) | Excluded |
| `commitment` row (Mark Paid with an expense) | Its category's bucket. A commitment with no posted row adds nothing |
| `opening_balance`, `balance_adjustment`, `cc_*`, `transfer` | Excluded |

- EMI vs extra principal is **not distinguishable**: `Borrowing` has no EMI field and repayment
  rows carry no flag, so every repayment is Needs. A future `repayment_kind` would need a picker in
  BorrowingPage and must change `computeStrategyData` and Kakeibo's `classifyCycleRows` together
  (parity test).
- A row with no category is skipped before any rule runs, so an uncategorized repayment counts
  nowhere (in Kakeibo: "Needs review"). Real repayments always carry `Borrow Repayment`.

### Table: `budget_strategy_settings` (separate from `settings`)
| Column | Type | Default |
|--------|------|---------|
| `budget_strategy` | text | `'none'` |
| `custom_needs_pct` | integer | `50` |
| `custom_wants_pct` | integer | `30` |
| `custom_savings_pct` | integer | `20` |
| `budget_strategy_base` | text | `'income'` |

### SQL migrations needed
```sql
CREATE TABLE IF NOT EXISTS budget_strategy_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users NOT NULL UNIQUE,
  budget_strategy text DEFAULT 'none',
  custom_needs_pct integer DEFAULT 50,
  custom_wants_pct integer DEFAULT 30,
  custom_savings_pct integer DEFAULT 20,
  budget_strategy_base text DEFAULT 'income'
);
ALTER TABLE budget_strategy_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users manage own budget strategy" ON budget_strategy_settings FOR ALL USING (auth.uid() = user_id);
ALTER TABLE categories ADD COLUMN IF NOT EXISTS budget_bucket text DEFAULT NULL;
```
