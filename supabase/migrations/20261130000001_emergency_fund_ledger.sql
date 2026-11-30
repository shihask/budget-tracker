-- Emergency Fund ledger
--
-- The emergency fund stays an EARMARK: settings.emergency_fund is the reserve,
-- carved out of the user's total balance, and every existing reader (Real Free
-- Money, Spendable Balance, Mint CFO, Affordability, Daily Challenge, Budget
-- Strategy, the AI context) keeps reading that one value. Nothing here moves
-- account money.
--
-- What changes is WHO WRITES it. From this migration on, settings.emergency_fund
-- changes only through:
--   mp_emergency_fund_change   set aside / take out / set exact amount
--   mp_emergency_fund_set_use  "paid from emergency fund" on an expense
--   two triggers on transactions that give a use back when its expense is
--   deleted, shrinks or stops being an expense
-- and each of those writes a ledger row in the same transaction, through the one
-- helper mp_ef_apply. A guard trigger on settings refuses every other write.
--
-- Invariants (asserted by supabase/tests/emergency_fund.sql):
--   I1  every entry: balance_after = previous entry's balance_after + delta (seq order)
--   I2  settings.emergency_fund = the latest entry's balance_after
--   I3  per transaction: 0 <= net use <= transaction.amount
--
-- Apply manually in the SQL editor (never `supabase db push`). Verify with
-- supabase/tests/emergency_fund.sql on a non-production database first.

BEGIN;

-- ── 1. Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.emergency_fund_entries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Total order for I1. created_at is now() — identical for every row written in
  -- one transaction (an opening row and the change that follows it).
  seq            bigserial NOT NULL UNIQUE,
  user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  entry_date     date NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('opening', 'set_aside', 'take_out', 'use', 'adjust')),
  delta          numeric(14,2) NOT NULL,
  balance_after  numeric(14,2) NOT NULL CHECK (balance_after >= 0),
  -- SET NULL, never CASCADE (repo rule). The delete trigger below gives the use
  -- back BEFORE the row goes, so a nulled link never strands reserve.
  transaction_id uuid NULL REFERENCES public.transactions(id) ON DELETE SET NULL,
  note           text NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ef_entries_user_seq ON public.emergency_fund_entries(user_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_ef_entries_transaction ON public.emergency_fund_entries(transaction_id)
  WHERE transaction_id IS NOT NULL;

-- One row per RPC call that got past validation — INCLUDING calls that moved
-- nothing — so a changed retry is caught even after a no-op. Scoped per user:
-- the primary key is (user_id, client_id), so one user's id can never collide
-- with, or return, another user's stored result.
CREATE TABLE IF NOT EXISTS public.emergency_fund_requests (
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL,
  rpc        text NOT NULL CHECK (rpc IN ('change', 'set_use')),
  params     jsonb NOT NULL,
  entry_id   uuid NULL REFERENCES public.emergency_fund_entries(id) ON DELETE SET NULL,
  result     jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);

-- Owner read only. Every write goes through the SECURITY DEFINER functions
-- below, so there are deliberately no INSERT / UPDATE / DELETE policies: a
-- direct REST write is refused by RLS.
ALTER TABLE public.emergency_fund_entries  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_fund_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_read ON public.emergency_fund_entries;
CREATE POLICY owner_read ON public.emergency_fund_entries
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS owner_read ON public.emergency_fund_requests;
CREATE POLICY owner_read ON public.emergency_fund_requests
  FOR SELECT TO authenticated USING (auth.uid() = user_id);


-- ── 2. Guard: settings.emergency_fund changes only through this file ───────
-- Same transaction-local flag technique as mp.card_pair (20261102000001):
-- mp_ef_apply raises it around its own UPDATE and lowers it straight after. A
-- REST request cannot set it.
CREATE OR REPLACE FUNCTION public.mp_guard_emergency_fund()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  IF coalesce(current_setting('mp.emergency_fund', true), '') <> 'on' THEN
    RAISE EXCEPTION 'The emergency fund changes from its own page, so its history stays complete.'
      USING ERRCODE = 'PT422';
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_settings_emergency_fund_guard ON public.settings;
CREATE TRIGGER trg_settings_emergency_fund_guard
  BEFORE UPDATE OF emergency_fund ON public.settings
  FOR EACH ROW
  WHEN (OLD.emergency_fund IS DISTINCT FROM NEW.emergency_fund)
  EXECUTE FUNCTION public.mp_guard_emergency_fund();


-- ── 3. Internal helpers (no grants: callable only from the functions below) ─

-- Locks the user's settings row (serialising every emergency-fund write for that
-- user) and returns the reserve. Before any first change it writes the opening
-- row, so I1/I2 hold from the first entry; if the latest entry ever disagrees
-- with settings (impossible past the guard, but cheap to keep honest) it writes
-- an 'adjust' row that reconciles them instead of building on a wrong base.
CREATE OR REPLACE FUNCTION public.mp_ef_lock(p_user_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_reserve numeric;
  v_last    numeric;
BEGIN
  SELECT s.emergency_fund INTO v_reserve
    FROM public.settings s WHERE s.user_id = p_user_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settings not found' USING ERRCODE = 'PT404';
  END IF;
  v_reserve := coalesce(v_reserve, 0);

  SELECT e.balance_after INTO v_last
    FROM public.emergency_fund_entries e
   WHERE e.user_id = p_user_id
   ORDER BY e.seq DESC LIMIT 1;

  IF NOT FOUND THEN
    IF v_reserve <> 0 THEN
      INSERT INTO public.emergency_fund_entries (user_id, entry_date, kind, delta, balance_after, note)
      VALUES (p_user_id, current_date, 'opening', v_reserve, v_reserve, 'Starting amount');
    END IF;
  ELSIF v_last <> v_reserve THEN
    INSERT INTO public.emergency_fund_entries (user_id, entry_date, kind, delta, balance_after, note)
    VALUES (p_user_id, current_date, 'adjust', v_reserve - v_last, v_reserve, 'Reconciled');
  END IF;

  RETURN v_reserve;
END;
$fn$;

-- The ONLY place a reserve moves. Caller must already hold mp_ef_lock. Ledger row
-- first, then settings — so the balance can never move without its row.
-- A zero delta writes nothing and returns NULL.
CREATE OR REPLACE FUNCTION public.mp_ef_apply(
  p_user_id        uuid,
  p_kind           text,
  p_delta          numeric,
  p_entry_date     date,
  p_transaction_id uuid,
  p_note           text
)
RETURNS public.emergency_fund_entries
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_old   numeric;
  v_new   numeric;
  v_entry public.emergency_fund_entries;
BEGIN
  IF p_delta = 0 THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(s.emergency_fund, 0) INTO v_old FROM public.settings s WHERE s.user_id = p_user_id;
  v_new := v_old + p_delta;
  IF v_new < 0 THEN
    RAISE EXCEPTION 'The emergency fund cannot go below zero' USING ERRCODE = 'PT400';
  END IF;

  INSERT INTO public.emergency_fund_entries (user_id, entry_date, kind, delta, balance_after, transaction_id, note)
  VALUES (p_user_id, coalesce(p_entry_date, current_date), p_kind, p_delta, v_new, p_transaction_id, p_note)
  RETURNING * INTO v_entry;

  PERFORM set_config('mp.emergency_fund', 'on', true);
  UPDATE public.settings SET emergency_fund = v_new WHERE user_id = p_user_id;
  PERFORM set_config('mp.emergency_fund', 'off', true);

  RETURN v_entry;
END;
$fn$;

-- Net reserve currently taken by one expense (I3's left-hand side).
CREATE OR REPLACE FUNCTION public.mp_ef_use_of(p_user_id uuid, p_transaction_id uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $fn$
  SELECT coalesce(-sum(e.delta), 0)
    FROM public.emergency_fund_entries e
   WHERE e.user_id = p_user_id AND e.transaction_id = p_transaction_id;
$fn$;

-- Request bookkeeping shared by both RPCs. Caller holds mp_ef_lock.
-- Returns the stored result for an identical retry, NULL for a new request
-- (which it has now claimed), and raises PT409 for a changed retry.
CREATE OR REPLACE FUNCTION public.mp_ef_claim(p_user_id uuid, p_client_id uuid, p_rpc text, p_params jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_req public.emergency_fund_requests;
BEGIN
  SELECT * INTO v_req FROM public.emergency_fund_requests r
   WHERE r.user_id = p_user_id AND r.client_id = p_client_id;
  IF NOT FOUND THEN
    -- Unreachable conflict under the settings lock, kept as a backstop: whoever
    -- loses the insert re-reads and is answered from the stored row, moving nothing.
    INSERT INTO public.emergency_fund_requests (user_id, client_id, rpc, params)
    VALUES (p_user_id, p_client_id, p_rpc, p_params)
    ON CONFLICT (user_id, client_id) DO NOTHING;
    IF FOUND THEN
      RETURN NULL;
    END IF;
    SELECT * INTO v_req FROM public.emergency_fund_requests r
     WHERE r.user_id = p_user_id AND r.client_id = p_client_id;
  END IF;

  IF v_req.rpc <> p_rpc OR v_req.params <> p_params THEN
    RAISE EXCEPTION 'This request id was already used for a different change'
      USING ERRCODE = 'PT409';
  END IF;
  RETURN coalesce(v_req.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
END;
$fn$;


-- ── 4. Set aside / take out / set exact amount ─────────────────────────────
-- p_amount: set_aside / take_out = how much (> 0); adjust = the NEW RESERVE
-- (>= 0). The delta for adjust is computed here, under the lock, so a stale
-- client value can never produce a wrong delta.
--
-- SECURITY DEFINER so it can call the ungranted helpers and write the
-- policy-less tables; every statement is pinned to auth.uid() explicitly.
CREATE OR REPLACE FUNCTION public.mp_emergency_fund_change(
  p_client_id  uuid,
  p_kind       text,
  p_amount     numeric,
  p_entry_date date DEFAULT NULL,
  p_note       text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid     uuid := auth.uid();
  v_params  jsonb;
  v_reserve numeric;
  v_delta   numeric;
  v_entry   public.emergency_fund_entries;
  v_result  jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'Missing request id' USING ERRCODE = 'PT400';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('set_aside', 'take_out', 'adjust') THEN
    RAISE EXCEPTION 'Unknown emergency fund change' USING ERRCODE = 'PT400';
  END IF;
  IF p_amount IS NULL OR p_amount < 0 OR p_amount <> round(p_amount, 2) OR p_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Enter an amount with at most two decimal places' USING ERRCODE = 'PT400';
  END IF;
  IF p_kind <> 'adjust' AND p_amount = 0 THEN
    RAISE EXCEPTION 'Enter an amount more than zero' USING ERRCODE = 'PT400';
  END IF;

  -- The note is not part of the identity: a retry that only reworded it is the same change.
  v_params := jsonb_build_object('kind', p_kind, 'amount', p_amount);

  v_reserve := public.mp_ef_lock(v_uid);

  -- Identical retry → stored answer. Changed retry → PT409 (raised inside).
  -- Checked BEFORE the reserve-dependent validation so a replay of a take_out
  -- that emptied the fund is answered, not refused.
  PERFORM 1 FROM public.emergency_fund_requests r
   WHERE r.user_id = v_uid AND r.client_id = p_client_id;
  IF FOUND THEN
    RETURN public.mp_ef_claim(v_uid, p_client_id, 'change', v_params);
  END IF;

  IF p_kind = 'take_out' AND p_amount > v_reserve THEN
    RAISE EXCEPTION 'You can take out at most ₹%', to_char(v_reserve, 'FM999,999,999,990.00')
      USING ERRCODE = 'PT400';
  END IF;

  -- Validation passed: claim the id (no row was written for a refused call, so
  -- the user can fix the input and retry with the same id).
  PERFORM public.mp_ef_claim(v_uid, p_client_id, 'change', v_params);

  v_delta := CASE p_kind
    WHEN 'set_aside' THEN p_amount
    WHEN 'take_out'  THEN -p_amount
    ELSE p_amount - v_reserve
  END;

  v_entry := public.mp_ef_apply(v_uid, p_kind, v_delta, p_entry_date, NULL, nullif(btrim(p_note), ''));

  v_result := jsonb_build_object(
    'reserve', v_reserve + v_delta,
    'changed', v_delta <> 0,
    'entry',   CASE WHEN v_entry.id IS NULL THEN NULL ELSE to_jsonb(v_entry) END
  );
  UPDATE public.emergency_fund_requests
     SET entry_id = v_entry.id, result = v_result
   WHERE user_id = v_uid AND client_id = p_client_id;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$fn$;


-- ── 5. "Paid from emergency fund" ──────────────────────────────────────────
-- The single path for the toggle on add, edit and untoggle: p_amount is how much
-- of this expense the fund should cover in total (0 = none). The delta is the
-- difference from what it covers now, clamped so the reserve never goes below 0.
-- Deletes and amount cuts are NOT routed here — the triggers in §6 own them.
--
-- Lock order: the transaction row first, then settings — the same order an
-- UPDATE of the transaction followed by its §6 trigger takes, so the two can't
-- deadlock.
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


-- ── 6. Triggers on transactions: give a use back atomically ────────────────
-- Fire inside the statement that deletes / edits the row, so the restore and the
-- row change commit or roll back together — no client ordering, no window.
--
-- SECURITY DEFINER for two reasons: the auth.users read (authenticated cannot
-- select it), and writing the policy-less ledger. Same pattern as
-- mp_guard_card_pair_delete. Uses the ROW's user_id, never auth.uid(), so a
-- service-role edit is handled too.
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
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  PERFORM public.mp_ef_lock(OLD.user_id);
  PERFORM public.mp_ef_apply(OLD.user_id, 'use', v_use - v_allowed, current_date, OLD.id, v_note);

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_transactions_ef_restore_delete ON public.transactions;
CREATE TRIGGER trg_transactions_ef_restore_delete
  BEFORE DELETE ON public.transactions
  FOR EACH ROW
  WHEN (OLD.transaction_type::text = 'expense')
  EXECUTE FUNCTION public.mp_ef_restore_use();

DROP TRIGGER IF EXISTS trg_transactions_ef_restore_update ON public.transactions;
CREATE TRIGGER trg_transactions_ef_restore_update
  BEFORE UPDATE OF amount, transaction_type ON public.transactions
  FOR EACH ROW
  WHEN (OLD.transaction_type::text = 'expense'
        AND (NEW.amount < OLD.amount OR NEW.transaction_type::text <> 'expense'))
  EXECUTE FUNCTION public.mp_ef_restore_use();


-- ── 7. Backfill: an opening row for every existing reserve ─────────────────
-- Under the guard (installed above) nothing else can change the values while
-- this runs. Users created later get theirs lazily from mp_ef_lock.
INSERT INTO public.emergency_fund_entries (user_id, entry_date, kind, delta, balance_after, note)
SELECT s.user_id, current_date, 'opening', s.emergency_fund, s.emergency_fund, 'Starting amount'
  FROM public.settings s
 WHERE s.user_id IS NOT NULL
   AND coalesce(s.emergency_fund, 0) <> 0
   AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = s.user_id)
   AND NOT EXISTS (SELECT 1 FROM public.emergency_fund_entries e WHERE e.user_id = s.user_id);


-- ── 8. Grants ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.mp_guard_emergency_fund(),
  public.mp_ef_lock(uuid),
  public.mp_ef_apply(uuid, text, numeric, date, uuid, text),
  public.mp_ef_use_of(uuid, uuid),
  public.mp_ef_claim(uuid, uuid, text, jsonb),
  public.mp_ef_restore_use(),
  public.mp_emergency_fund_change(uuid, text, numeric, date, text),
  public.mp_emergency_fund_set_use(uuid, uuid, numeric)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.mp_emergency_fund_change(uuid, text, numeric, date, text),
  public.mp_emergency_fund_set_use(uuid, uuid, numeric)
TO authenticated;
-- Trigger functions run as the row-writing role, which needs EXECUTE on them.
-- mp_ef_restore_use is SECURITY DEFINER, so its own calls to the ungranted
-- helpers run as the owner. The guard calls nothing.
GRANT EXECUTE ON FUNCTION
  public.mp_guard_emergency_fund(),
  public.mp_ef_restore_use()
TO authenticated;

GRANT SELECT ON public.emergency_fund_entries, public.emergency_fund_requests TO authenticated;

COMMIT;
