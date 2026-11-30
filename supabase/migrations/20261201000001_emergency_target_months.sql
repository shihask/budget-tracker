-- Emergency Fund target (Commit 2 of the emergency-fund work).
--
-- How many months of essential spending the fund should cover. The target in
-- rupees is derived client-side (src/lib/emergency-fund.ts):
--   target = emergency_target_months × average monthly Needs spend
-- and is never stored, so it follows spending as it changes.
--
-- 3 is the achievable starting goal; 6 and 12 are the upgrades. The CHECK keeps
-- the column to the choices the UI offers.
--
-- Apply manually in the SQL editor (never `supabase db push`). Safe to re-run.

ALTER TABLE public.settings
  ADD COLUMN IF NOT EXISTS emergency_target_months integer NOT NULL DEFAULT 3;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'settings_emergency_target_months_check'
       AND conrelid = 'public.settings'::regclass
  ) THEN
    ALTER TABLE public.settings
      ADD CONSTRAINT settings_emergency_target_months_check
      CHECK (emergency_target_months IN (3, 6, 12));
  END IF;
END $$;
