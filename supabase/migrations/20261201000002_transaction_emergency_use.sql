-- Emergency-funded spend out of the weekly budget.
--
-- transactions.emergency_use = how much of this expense the emergency fund
-- covers (its net use in emergency_fund_entries). A database-maintained mirror,
-- so the client's budget maths (and the push-budget-alert Edge Function) can
-- read it off the row like event_id, with no ledger read on boot.
--
-- Writers (all under the transaction-local flag mp.emergency_fund, the same one
-- the settings guard trusts):
--   * mp_emergency_fund_set_use — sets it to the applied use;
--   * mp_ef_restore_use (BEFORE UPDATE trigger) — lowers it on NEW when an
--     expense is cut below its use or stops being an expense (sets NEW directly);
--   * the backfill below (runs before the guard exists).
-- Everyone else: trg_transactions_ef_guard_use silently keeps the stored value
-- (UPDATE) or forces 0 (INSERT). Silent, not refused: edit sheets / duplicates
-- may resend a whole row, and that must not fail the save.
--
-- New invariant I4: transactions.emergency_use = mp_ef_use_of(user, id).
-- Requires 20261130000001_emergency_fund_ledger.sql. Apply by hand in the SQL
-- editor (never supabase db push). Safe to run twice.

-- ── 1. Column ───────────────────────────────────────────────────────────────
ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS emergency_use numeric(14,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transactions_emergency_use_range') THEN
    -- "= 0 OR" so rows with a zero/negative amount (adjustments) stay valid.
    ALTER TABLE public.transactions ADD CONSTRAINT transactions_emergency_use_range
      CHECK (emergency_use >= 0 AND (emergency_use = 0 OR emergency_use <= amount));
  END IF;
END $$;

-- ── 2. Backfill from the ledger (before the guard, so no flag is needed) ────
UPDATE public.transactions t
   SET emergency_use = greatest(u.used, 0)
  FROM (
    SELECT e.user_id, e.transaction_id, -sum(e.delta) AS used
      FROM public.emergency_fund_entries e
     WHERE e.transaction_id IS NOT NULL
     GROUP BY e.user_id, e.transaction_id
  ) u
 WHERE t.id = u.transaction_id AND t.user_id = u.user_id
   AND t.emergency_use IS DISTINCT FROM greatest(u.used, 0);

-- ── 3. Guard: only the trusted writers change it ────────────────────────────
CREATE OR REPLACE FUNCTION public.mp_ef_guard_use()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  IF coalesce(current_setting('mp.emergency_fund', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.emergency_use := 0;
  ELSE
    NEW.emergency_use := OLD.emergency_use;
  END IF;
  RETURN NEW;
END;
$fn$;

-- Name sorts before trg_transactions_ef_restore_update, so on an UPDATE that
-- touches both amount and emergency_use the guard resets the client value first
-- and the restore trigger then lowers it.
DROP TRIGGER IF EXISTS trg_transactions_ef_guard_use ON public.transactions;
CREATE TRIGGER trg_transactions_ef_guard_use
  BEFORE INSERT OR UPDATE OF emergency_use ON public.transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.mp_ef_guard_use();

-- ── 4. set_use: also writes the mirror (only change: the block marked NEW) ──
CREATE OR REPLACE FUNCTION public.mp_emergency_fund_set_use(
  p_client_id      uuid,
  p_transaction_id uuid,
  p_amount         numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid      uuid := auth.uid();
  v_tx       public.transactions;
  v_found    boolean;
  v_params   jsonb;
  v_reserve  numeric;
  v_current  numeric;
  v_wanted   numeric;
  v_delta    numeric;
  v_entry    public.emergency_fund_entries;
  v_result   jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL OR p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'Missing request or expense id' USING ERRCODE = 'PT400';
  END IF;
  IF p_amount IS NULL OR p_amount < 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Enter an amount of zero or more, with at most two decimal places' USING ERRCODE = 'PT400';
  END IF;

  -- Never another user's row: the filter is explicit, not left to RLS (this is
  -- SECURITY DEFINER, RLS does not apply).
  SELECT * INTO v_tx FROM public.transactions t
   WHERE t.id = p_transaction_id AND t.user_id = v_uid
     FOR UPDATE;
  v_found := FOUND;

  v_params := jsonb_build_object('transaction_id', p_transaction_id, 'amount', p_amount);
  v_reserve := public.mp_ef_lock(v_uid);

  -- A retry is answered even if the expense has since been deleted.
  PERFORM 1 FROM public.emergency_fund_requests r WHERE r.user_id = v_uid AND r.client_id = p_client_id;
  IF FOUND THEN
    RETURN public.mp_ef_claim(v_uid, p_client_id, 'set_use', v_params);
  END IF;

  IF NOT v_found THEN
    -- Same answer for "deleted" and "someone else's", so existence isn't revealed.
    RAISE EXCEPTION 'That expense no longer exists' USING ERRCODE = 'PT404';
  END IF;
  IF v_tx.transaction_type::text <> 'expense' THEN
    RAISE EXCEPTION 'Only an expense can be paid from the emergency fund' USING ERRCODE = 'PT400';
  END IF;
  IF v_tx.fee_for IS NOT NULL THEN
    RAISE EXCEPTION 'A card transfer fee cannot be paid from the emergency fund' USING ERRCODE = 'PT400';
  END IF;
  -- The reserve is carved from account balances. A card purchase doesn't touch
  -- them until the bill is paid, so taking reserve for it now would RAISE free
  -- money for the whole billing cycle.
  IF v_tx.credit_card_id IS NOT NULL OR v_tx.from_account_id IS NULL THEN
    RAISE EXCEPTION 'Only an expense paid from a bank, cash or wallet account can be paid from the emergency fund'
      USING ERRCODE = 'PT400';
  END IF;
  IF p_amount > v_tx.amount THEN
    RAISE EXCEPTION 'The emergency fund can cover at most the expense amount (₹%)', to_char(v_tx.amount, 'FM999,999,999,990.00')
      USING ERRCODE = 'PT400';
  END IF;

  PERFORM public.mp_ef_claim(v_uid, p_client_id, 'set_use', v_params);

  v_current := public.mp_ef_use_of(v_uid, p_transaction_id);
  v_wanted  := least(p_amount, v_reserve + v_current);
  v_delta   := v_current - v_wanted;

  v_entry := public.mp_ef_apply(v_uid, 'use', v_delta, v_tx.transaction_date, p_transaction_id,
                                nullif(btrim(v_tx.description), ''));

  -- NEW: mirror the expense's net use on its row (I4). Under the same flag the
  -- guard trusts; it is transaction-local, and reset straight after.
  PERFORM set_config('mp.emergency_fund', 'on', true);
  UPDATE public.transactions SET emergency_use = v_wanted
   WHERE id = p_transaction_id AND user_id = v_uid AND emergency_use IS DISTINCT FROM v_wanted;
  PERFORM set_config('mp.emergency_fund', 'off', true);

  v_result := jsonb_build_object(
    'reserve',        v_reserve + v_delta,
    'changed',        v_delta <> 0,
    'requested_use',  p_amount,
    'applied_use',    v_wanted,
    'entry',          CASE WHEN v_entry.id IS NULL THEN NULL ELSE to_jsonb(v_entry) END
  );
  UPDATE public.emergency_fund_requests
     SET entry_id = v_entry.id, result = v_result
   WHERE user_id = v_uid AND client_id = p_client_id;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$fn$;

-- ── 5. Restore trigger: also lowers the mirror (blocks marked NEW) ──────────
CREATE OR REPLACE FUNCTION public.mp_ef_restore_use()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_use     numeric;
  v_allowed numeric;
  v_note    text;
BEGIN
  v_use := public.mp_ef_use_of(OLD.user_id, OLD.id);
  IF v_use <= 0 THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    -- Account deletion / guest purge: by the time the auth.users cascade reaches
    -- transactions the owner's row is gone — writing a ledger row for them would
    -- fail the whole deletion on the entries FK.
    IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id) THEN
      RETURN OLD;
    END IF;
    v_allowed := 0;
    v_note := 'Expense deleted: ' || coalesce(nullif(btrim(OLD.description), ''), 'expense');
  ELSE
    v_allowed := CASE WHEN NEW.transaction_type::text = 'expense' THEN NEW.amount ELSE 0 END;
    IF v_use <= v_allowed THEN
      RETURN NEW;
    END IF;
    v_note := CASE WHEN NEW.transaction_type::text = 'expense'
                THEN 'Expense reduced: ' ELSE 'No longer an expense: ' END
              || coalesce(nullif(btrim(NEW.description), ''), 'expense');
  END IF;

  -- Settings already gone (same deletion cascade, other order): nothing to restore into.
  IF NOT EXISTS (SELECT 1 FROM public.settings s WHERE s.user_id = OLD.user_id) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    -- NEW: still keep the row within its CHECK (emergency_use <= amount).
    NEW.emergency_use := least(NEW.emergency_use, v_allowed);
    RETURN NEW;
  END IF;

  PERFORM public.mp_ef_lock(OLD.user_id);
  PERFORM public.mp_ef_apply(OLD.user_id, 'use', v_use - v_allowed, current_date, OLD.id, v_note);

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  -- NEW: the row's mirror follows the restore in the same statement (I4). A
  -- BEFORE trigger sets NEW directly; the guard ran first (trigger name order).
  NEW.emergency_use := v_allowed;
  RETURN NEW;
END;
$fn$;

-- Trigger definitions are unchanged (same names, events and WHEN clauses).
