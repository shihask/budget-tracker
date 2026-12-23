# Settings fields

## How to add a new Settings field — checklist
1. **`src/types/index.ts`** — add field to `Settings` interface
2. **`src/hooks/useSupabaseData.ts`** — add field with default to `EMPTY_STATE.settings` (line ~13)
3. **`src/components/SettingsPage.tsx`** — add prop + toggle/control UI
4. **`src/App.tsx`** — pass `state.settings.<field> ?? <default>` and `onField={v => updateSettings({ <field>: v })}` to `SettingsPage`; pass to any other component that needs it (e.g. `QuickAddSheet`)
5. **Supabase SQL** — `ALTER TABLE settings ADD COLUMN IF NOT EXISTS <field> <type> DEFAULT <value>;`

## Settings fields (current)
| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `weekly_budget` | number | 5000 | |
| `emergency_fund` | number | 20000 | |
| `salary_date` | number\|null | null | Day of month |
| `track_credit_cards` | boolean | false | opt-in |
| `track_borrowings` | boolean | true | opt-out |
| `autopilot_enabled` | boolean | false | AI categorization, opt-in |
| `dashboard_sections` | json\|null | null | Section order/visibility |
| `track_savings` | boolean | false | Savings & Investments tracker, opt-in |
| `notify_savings_challenge` | boolean | true (DB default) | Savings Challenge push switch. **Not** in `DEFAULT_SETTINGS` (`docs/claude/savings-challenge.md`); row shown only with `VITE_SAVINGS_CHALLENGE` |
| `emergency_target_months` | number | 3 | Emergency Fund target: 3 / 6 / 12 months of essentials (`docs/claude/emergency-fund.md`) |
| `affordability_snapshot_date` | string\|null | null | Internal — written by `AffordabilityChecker`, not user-facing, no SettingsPage UI |
| `affordability_snapshot_daily_lifestyle` | number\|null | null | Internal — see above |
| `affordability_snapshot_bills_total` | number\|null | null | Internal — see above |

## Related
- `filterGroup` prop on `CategorySelect` — pass `'Income'` to show only income categories.
