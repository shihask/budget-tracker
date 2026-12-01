-- Emergency Fund ledger verification: the four invariants after every
-- operation, idempotent retry, changed retry (incl. after a zero-delta call),
-- refused calls leaving no claim, set_use validation and clamping, the restore
-- triggers (edit down, type change, delete, delete rolled back), the settings
-- guard, RLS, per-user request ids, account deletion with a linked use, and the
-- transactions.emergency_use mirror (I4) with its guard.
-- See supabase/migrations/20261130000001_emergency_fund_ledger.sql and
-- 20261201000002_transaction_emergency_use.sql (both must be applied).
--
-- NON-PRODUCTION DATABASE ONLY. One transaction ending in ROLLBACK, throwaway
-- users only. Paste into the SQL editor of a non-prod project, or:
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/emergency_fund.sql
-- Each check RAISEs on failure; success ends with 'EMERGENCY FUND CHECKS PASSED'.
--
-- NOT covered here (needs two live sessions): the concurrent duplicate. Run by
-- hand on non-prod, after the setup block of this file has been committed:
--   session 1: BEGIN; <claims as A>; SELECT mp_emergency_fund_change('<id>', 'set_aside', 100);
--   session 2: <claims as A>; SELECT mp_emergency_fund_change('<id>', 'set_aside', 100);  -- blocks on the settings lock
--   session 1: COMMIT;   → session 2 returns replayed=true; the reserve moved by 100 exactly once.
--
-- Users: A (main), B (outsider), C (account deletion).
-- Running example: reserve 4,131 · bank expense E1 3,000.

BEGIN;

INSERT INTO auth.users (id, email, is_anonymous, aud, role, created_at, updated_at) VALUES
  ('00000000-0000-4000-ef00-00000000000a', 'ef-a@example.invalid', false, 'authenticated', 'authenticated', now(), now()),
  ('00000000-0000-4000-ef00-00000000000b', 'ef-b@example.invalid', false, 'authenticated', 'authenticated', now(), now()),
  ('00000000-0000-4000-ef00-00000000000c', 'ef-c@example.invalid', false, 'authenticated', 'authenticated', now(), now());

-- Inserted AFTER the migration ran, so A has no opening row yet: the first RPC
-- must write it lazily.
INSERT INTO public.settings (user_id, emergency_fund) VALUES
  ('00000000-0000-4000-ef00-00000000000a', 4131),
  ('00000000-0000-4000-ef00-00000000000b', 0),
  ('00000000-0000-4000-ef00-00000000000c', 2000);

INSERT INTO public.accounts (id, user_id, name, type, current_balance) VALUES
  ('00000000-0000-4000-ef01-00000000000a', '00000000-0000-4000-ef00-00000000000a', 'A bank', 'bank', 25839.29),
  ('00000000-0000-4000-ef01-00000000000b', '00000000-0000-4000-ef00-00000000000b', 'B bank', 'bank', 1000),
  ('00000000-0000-4000-ef01-00000000000c', '00000000-0000-4000-ef00-00000000000c', 'C bank', 'bank', 1000);

INSERT INTO public.credit_cards (id, user_id, name, last_four, credit_limit, cycle_start_day, bill_day, due_day, current_balance, is_active) VALUES
  ('00000000-0000-4000-ef02-00000000000a', '00000000-0000-4000-ef00-00000000000a', 'A card', '1234', 50000, 16, 15, 5, 0, true);

-- E1 bank expense 3,000 · E2 card expense · E3 income · E4 bank expense 5,000 ·
-- EB B's expense · EC C's expense.
INSERT INTO public.transactions (id, user_id, transaction_date, description, amount, transaction_type, from_account_id, credit_card_id) VALUES
  ('00000000-0000-4000-ef03-0000000000e1', '00000000-0000-4000-ef00-00000000000a', '2026-11-28', 'Hospital',  3000, 'expense', '00000000-0000-4000-ef01-00000000000a', NULL),
  ('00000000-0000-4000-ef03-0000000000e2', '00000000-0000-4000-ef00-00000000000a', '2026-11-28', 'Card buy',  500,  'expense', NULL, '00000000-0000-4000-ef02-00000000000a'),
  ('00000000-0000-4000-ef03-0000000000e3', '00000000-0000-4000-ef00-00000000000a', '2026-11-28', 'Salary',    900,  'income',  '00000000-0000-4000-ef01-00000000000a', NULL),
  ('00000000-0000-4000-ef03-0000000000e4', '00000000-0000-4000-ef00-00000000000a', '2026-11-29', 'Car repair', 5000, 'expense', '00000000-0000-4000-ef01-00000000000a', NULL),
  ('00000000-0000-4000-ef03-0000000000eb', '00000000-0000-4000-ef00-00000000000b', '2026-11-28', 'B row',     10,   'expense', '00000000-0000-4000-ef01-00000000000b', NULL),
  ('00000000-0000-4000-ef03-0000000000ec', '00000000-0000-4000-ef00-00000000000c', '2026-11-28', 'C row',     800,  'expense', '00000000-0000-4000-ef01-00000000000c', NULL);

-- ── Assertion helpers (run as the table owner, after RESET ROLE) ────────────
CREATE FUNCTION pg_temp.ef_invariants(p_user uuid, p_label text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_bad      record;
  v_last     numeric;
  v_settings numeric;
BEGIN
  -- I1: balance_after = previous balance_after + delta (first row: = delta)
  SELECT * INTO v_bad FROM (
    SELECT seq, delta, balance_after,
           coalesce(lag(balance_after) OVER (ORDER BY seq), 0) AS prev
      FROM public.emergency_fund_entries WHERE user_id = p_user
  ) x WHERE balance_after <> prev + delta LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '%: I1 broken at seq % (prev % + delta % <> %)', p_label, v_bad.seq, v_bad.prev, v_bad.delta, v_bad.balance_after;
  END IF;
  -- I2: settings = latest balance_after (no entries ⇒ reserve 0)
  SELECT balance_after INTO v_last FROM public.emergency_fund_entries
   WHERE user_id = p_user ORDER BY seq DESC LIMIT 1;
  SELECT emergency_fund INTO v_settings FROM public.settings WHERE user_id = p_user;
  IF coalesce(v_last, 0) <> v_settings THEN
    RAISE EXCEPTION '%: I2 broken (latest % <> settings %)', p_label, v_last, v_settings;
  END IF;
  -- I3: 0 <= net use <= amount, for every linked transaction
  SELECT * INTO v_bad FROM (
    SELECT t.id, t.amount, t.transaction_type::text AS ty, coalesce(-sum(e.delta), 0) AS used
      FROM public.transactions t JOIN public.emergency_fund_entries e ON e.transaction_id = t.id
     WHERE t.user_id = p_user GROUP BY t.id, t.amount, t.transaction_type
  ) x WHERE used < 0 OR used > CASE WHEN ty = 'expense' THEN amount ELSE 0 END LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '%: I3 broken for % (used % of %)', p_label, v_bad.id, v_bad.used, v_bad.amount;
  END IF;
  -- I4: every row's emergency_use mirror = its net use in the ledger
  SELECT * INTO v_bad FROM (
    SELECT t.id, t.emergency_use,
           coalesce((SELECT -sum(e.delta) FROM public.emergency_fund_entries e WHERE e.transaction_id = t.id), 0) AS used
      FROM public.transactions t WHERE t.user_id = p_user
  ) x WHERE emergency_use <> used LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '%: I4 broken for % (row says %, ledger says %)', p_label, v_bad.id, v_bad.emergency_use, v_bad.used;
  END IF;
END $$;

CREATE FUNCTION pg_temp.ef_expect(p_user uuid, p_reserve numeric, p_entries int, p_label text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_r numeric; v_n int;
BEGIN
  PERFORM pg_temp.ef_invariants(p_user, p_label);
  SELECT emergency_fund INTO v_r FROM public.settings WHERE user_id = p_user;
  SELECT count(*) INTO v_n FROM public.emergency_fund_entries WHERE user_id = p_user;
  IF v_r <> p_reserve THEN RAISE EXCEPTION '%: reserve % expected %', p_label, v_r, p_reserve; END IF;
  IF v_n <> p_entries THEN RAISE EXCEPTION '%: % entries expected %', p_label, v_n, p_entries; END IF;
  RAISE NOTICE '% ok — reserve %, % entries', p_label, v_r, v_n;
END $$;

-- Runs one RPC call as a user and returns its jsonb. Raises what the RPC raised.
CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END $$;

-- Expects the SQL in p_sql (run as p_user) to fail with p_code.
CREATE FUNCTION pg_temp.ef_refused(p_user uuid, p_sql text, p_code text, p_label text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.as_user(p_user);
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    EXECUTE p_sql;
    EXECUTE 'RESET ROLE';
  EXCEPTION WHEN OTHERS THEN
    EXECUTE 'RESET ROLE';
    IF SQLSTATE <> p_code THEN
      RAISE EXCEPTION '%: expected %, got % (%)', p_label, p_code, SQLSTATE, SQLERRM;
    END IF;
    RAISE NOTICE '% ok — refused % (%)', p_label, SQLSTATE, SQLERRM;
    RETURN;
  END;
  RAISE EXCEPTION '%: expected % but the call succeeded', p_label, p_code;
END $$;

-- Runs p_sql as p_user and returns its single jsonb result.
CREATE FUNCTION pg_temp.ef_call(p_user uuid, p_sql text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM pg_temp.as_user(p_user);
  EXECUTE 'SET LOCAL ROLE authenticated';
  EXECUTE p_sql INTO v;
  EXECUTE 'RESET ROLE';
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  EXECUTE 'RESET ROLE';
  RAISE;
END $$;

DO $$
DECLARE
  A  constant uuid := '00000000-0000-4000-ef00-00000000000a';
  B  constant uuid := '00000000-0000-4000-ef00-00000000000b';
  C  constant uuid := '00000000-0000-4000-ef00-00000000000c';
  E1 constant text := '00000000-0000-4000-ef03-0000000000e1';
  E4 constant text := '00000000-0000-4000-ef03-0000000000e4';
  r  jsonb;
  n  int;
BEGIN
  -- ── 1. Set aside: writes the lazy opening row first ──────────────────────
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000001', 'set_aside', 1000, '2026-11-30', 'Bonus')$q$);
  IF (r->>'replayed')::boolean OR (r->>'reserve')::numeric <> 5131 THEN RAISE EXCEPTION '1: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 5131, 2, '1 set aside (opening + set_aside)');
  IF (SELECT kind FROM public.emergency_fund_entries WHERE user_id = A ORDER BY seq LIMIT 1) <> 'opening' THEN
    RAISE EXCEPTION '1: first entry is not the opening row';
  END IF;

  -- ── 2. Identical retry: answered, nothing moves ──────────────────────────
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000001', 'set_aside', 1000.00, '2026-11-30', 'reworded note')$q$);
  IF NOT (r->>'replayed')::boolean OR (r->>'reserve')::numeric <> 5131 THEN RAISE EXCEPTION '2: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 5131, 2, '2 duplicate retry');

  -- ── 3. Changed retry: PT409 ──────────────────────────────────────────────
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000001', 'set_aside', 2000)$q$, 'PT409', '3 changed retry');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000001', 'take_out', 1000)$q$, 'PT409', '3b changed kind');
  PERFORM pg_temp.ef_expect(A, 5131, 2, '3 after changed retries');

  -- ── 4. Take out ──────────────────────────────────────────────────────────
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000002', 'take_out', 131)$q$);
  PERFORM pg_temp.ef_expect(A, 5000, 3, '4 take out');

  -- ── 5. A refused call leaves no claim; the same id then works ────────────
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000003', 'take_out', 999999)$q$, 'PT400', '5 take out more than the reserve');
  IF EXISTS (SELECT 1 FROM public.emergency_fund_requests WHERE user_id = A AND client_id = '00000000-0000-4000-ef10-000000000003') THEN
    RAISE EXCEPTION '5: a refused call left a request row';
  END IF;
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000003', 'take_out', 100)$q$);
  PERFORM pg_temp.ef_expect(A, 4900, 4, '5b same id after a refusal');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000099', 'set_aside', 0)$q$, 'PT400', '5c zero set aside');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000099', 'set_aside', 10.005)$q$, 'PT400', '5d three decimals');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000099', 'adjust', -1)$q$, 'PT400', '5e negative');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000099', 'opening', 10)$q$, 'PT400', '5f unknown kind');

  -- ── 6. Set exact amount: the RPC computes the delta ──────────────────────
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000004', 'adjust', 4131)$q$);
  IF (r->'entry'->>'delta')::numeric <> -769 THEN RAISE EXCEPTION '6: delta %', r->'entry'->>'delta'; END IF;
  PERFORM pg_temp.ef_expect(A, 4131, 5, '6 set exact amount');

  -- ── 7. Zero-delta call: one request row, no entry; a changed retry is still caught
  r := pg_temp.ef_call(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000005', 'adjust', 4131)$q$);
  IF (r->>'changed')::boolean OR r->'entry' <> 'null'::jsonb THEN RAISE EXCEPTION '7: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 4131, 5, '7 zero delta (no entry)');
  IF (SELECT count(*) FROM public.emergency_fund_requests WHERE user_id = A AND client_id = '00000000-0000-4000-ef10-000000000005') <> 1 THEN
    RAISE EXCEPTION '7: zero-delta call left no request row';
  END IF;
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000005', 'adjust', 5000)$q$, 'PT409', '7b changed retry after a zero-delta call');
  PERFORM pg_temp.ef_expect(A, 4131, 5, '7b after');

  -- ── 8. Paid from emergency fund: 3,000 of E1 ─────────────────────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000006', %L, 3000)$q$, E1));
  IF (r->>'applied_use')::numeric <> 3000 OR (r->>'reserve')::numeric <> 1131 THEN RAISE EXCEPTION '8: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 1131, 6, '8 use 3,000');

  -- ── 9. Duplicate set_use: replayed ───────────────────────────────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000006', %L, 3000)$q$, E1));
  IF NOT (r->>'replayed')::boolean THEN RAISE EXCEPTION '9: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 1131, 6, '9 duplicate set_use');
  PERFORM pg_temp.ef_refused(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000006', %L, 2500)$q$, E1), 'PT409', '9b changed set_use retry');

  -- ── 10. Edit the use down to 2,000: gives 1,000 back ─────────────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000007', %L, 2000)$q$, E1));
  PERFORM pg_temp.ef_expect(A, 2131, 7, '10 use down to 2,000');

  -- ── 11. Expense edited down below its use: the trigger restores ──────────
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.transactions SET amount = 1500 WHERE id = E1::uuid;
  RESET ROLE;
  IF public.mp_ef_use_of(A, E1::uuid) <> 1500 THEN RAISE EXCEPTION '11: use %', public.mp_ef_use_of(A, E1::uuid); END IF;
  PERFORM pg_temp.ef_expect(A, 2631, 8, '11 expense edited to 1,500');
  -- Edited UP: nothing moves.
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.transactions SET amount = 1800 WHERE id = E1::uuid;
  RESET ROLE;
  PERFORM pg_temp.ef_expect(A, 2631, 8, '11b expense edited up (no movement)');

  -- ── 12. set_use validation ───────────────────────────────────────────────
  PERFORM pg_temp.ef_refused(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000020', %L, 1801)$q$, E1), 'PT400', '12a above the expense amount');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000021', '00000000-0000-4000-ef03-0000000000eb', 5)$q$, 'PT404', '12b another user''s expense');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000022', '00000000-0000-4000-ef03-0000000000e3', 5)$q$, 'PT400', '12c income');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000023', '00000000-0000-4000-ef03-0000000000e2', 5)$q$, 'PT400', '12d card expense');
  PERFORM pg_temp.ef_refused(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000024', %L, -1)$q$, E1), 'PT400', '12e negative');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000025', '00000000-0000-4000-ef03-0000000000ff', 5)$q$, 'PT404', '12f missing expense');
  PERFORM pg_temp.ef_expect(A, 2631, 8, '12 after refusals');

  -- ── 13. Untoggle: everything back ────────────────────────────────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000008', %L, 0)$q$, E1));
  IF public.mp_ef_use_of(A, E1::uuid) <> 0 THEN RAISE EXCEPTION '13: use not 0'; END IF;
  PERFORM pg_temp.ef_expect(A, 4131, 9, '13 untoggle');

  -- ── 14. Clamp: a 5,000 expense against a 4,131 reserve ───────────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000009', %L, 5000)$q$, E4));
  IF (r->>'applied_use')::numeric <> 4131 OR (r->>'requested_use')::numeric <> 5000 OR (r->>'reserve')::numeric <> 0 THEN RAISE EXCEPTION '14: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 0, 10, '14 clamped at the reserve');
  -- With an empty reserve a further use is a zero-delta no-op.
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000010', %L, 1800)$q$, E1));
  IF (r->>'applied_use')::numeric <> 0 OR (r->>'changed')::boolean THEN RAISE EXCEPTION '14b: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 0, 10, '14b empty reserve → no movement');

  -- ── 15. Expense stops being an expense: everything back ──────────────────
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.transactions SET transaction_type = 'income' WHERE id = E4::uuid;
  RESET ROLE;
  PERFORM pg_temp.ef_expect(A, 4131, 11, '15 type changed to income');
  UPDATE public.transactions SET transaction_type = 'expense' WHERE id = E4::uuid;

  -- ── 16. Delete rolled back: the restore rolls back with it ───────────────
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000011', %L, 1800)$q$, E1));
  PERFORM pg_temp.ef_expect(A, 2331, 12, '16 use 1,800 again');
  BEGIN
    PERFORM pg_temp.as_user(A);
    SET LOCAL ROLE authenticated;
    DELETE FROM public.transactions WHERE id = E1::uuid;
    RAISE EXCEPTION 'simulated failure after the delete' USING ERRCODE = 'P0001';
  EXCEPTION WHEN raise_exception THEN
    RESET ROLE;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.transactions WHERE id = E1::uuid) THEN RAISE EXCEPTION '16: delete was not rolled back'; END IF;
  PERFORM pg_temp.ef_expect(A, 2331, 12, '16b failed delete → reserve untouched');

  -- ── 17. Delete: the trigger gives the use back, the link is nulled ───────
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  DELETE FROM public.transactions WHERE id = E1::uuid;
  RESET ROLE;
  PERFORM pg_temp.ef_expect(A, 4131, 13, '17 delete restores 1,800');
  IF EXISTS (SELECT 1 FROM public.emergency_fund_entries WHERE transaction_id = E1::uuid) THEN
    RAISE EXCEPTION '17: entries still point at the deleted expense';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.emergency_fund_entries WHERE user_id = A AND note = 'Expense deleted: Hospital') THEN
    RAISE EXCEPTION '17: no restore row';
  END IF;
  -- A set_use retry for the deleted expense is answered from the stored result.
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000011', %L, 1800)$q$, E1));
  IF NOT (r->>'replayed')::boolean THEN RAISE EXCEPTION '17b: %', r; END IF;
  PERFORM pg_temp.ef_expect(A, 4131, 13, '17b retry after delete');

  -- ── 18. Guard: a direct write to settings.emergency_fund is refused ──────
  PERFORM pg_temp.ef_refused(A, $q$UPDATE public.settings SET emergency_fund = 99 WHERE user_id = '00000000-0000-4000-ef00-00000000000a'$q$, 'PT422', '18 direct settings write');
  -- Other settings columns still save, including a no-op rewrite of the same value.
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.settings SET weekly_budget = 6000, emergency_fund = 4131 WHERE user_id = A;
  RESET ROLE;
  PERFORM pg_temp.ef_expect(A, 4131, 13, '18b unrelated settings write');

  -- ── 19. RLS: no direct ledger writes, no cross-user reads ────────────────
  PERFORM pg_temp.ef_refused(A, $q$INSERT INTO public.emergency_fund_entries (user_id, entry_date, kind, delta, balance_after) VALUES ('00000000-0000-4000-ef00-00000000000a', current_date, 'adjust', 1, 4132)$q$, '42501', '19a direct entry insert');
  PERFORM pg_temp.ef_refused(A, $q$INSERT INTO public.emergency_fund_requests (user_id, client_id, rpc, params) VALUES ('00000000-0000-4000-ef00-00000000000a', gen_random_uuid(), 'change', '{}')$q$, '42501', '19b direct request insert');
  PERFORM pg_temp.ef_refused(A, $q$SELECT public.mp_ef_apply('00000000-0000-4000-ef00-00000000000a', 'adjust', 1, current_date, NULL, NULL)$q$, '42501', '19c helper not callable');
  PERFORM pg_temp.as_user(B);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO n FROM public.emergency_fund_entries;
  RESET ROLE;
  IF n <> 0 THEN RAISE EXCEPTION '19d: B sees % of A''s entries', n; END IF;

  -- ── 20. Request ids are per user: B reusing A's id is B's own request ────
  r := pg_temp.ef_call(B, $q$SELECT public.mp_emergency_fund_change('00000000-0000-4000-ef10-000000000001', 'set_aside', 50)$q$);
  IF (r->>'replayed')::boolean OR (r->>'reserve')::numeric <> 50 THEN RAISE EXCEPTION '20: B got %', r; END IF;
  PERFORM pg_temp.ef_expect(B, 50, 1, '20 B with A''s client id');
  PERFORM pg_temp.ef_expect(A, 4131, 13, '20b A untouched');

  -- ── 21. Account deletion with a linked use ───────────────────────────────
  r := pg_temp.ef_call(C, $q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000030', '00000000-0000-4000-ef03-0000000000ec', 800)$q$);
  PERFORM pg_temp.ef_expect(C, 1200, 2, '21 C uses 800');
  DELETE FROM auth.users WHERE id = C;
  IF EXISTS (SELECT 1 FROM public.emergency_fund_entries WHERE user_id = C)
     OR EXISTS (SELECT 1 FROM public.emergency_fund_requests WHERE user_id = C) THEN
    RAISE EXCEPTION '21: C''s ledger survived account deletion';
  END IF;
  RAISE NOTICE '21b account deletion ok';

  -- ── 22. emergency_use guard: client writes are ignored, never refused ────
  -- E4 (5,000) currently has no use. Give it 1,000 through the RPC first.
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000040', %L, 1000)$q$, E4));
  IF (SELECT emergency_use FROM public.transactions WHERE id = E4::uuid) <> 1000 THEN RAISE EXCEPTION '22: mirror not set by set_use'; END IF;
  PERFORM pg_temp.ef_expect(A, 3131, 14, '22 set_use writes the mirror');
  -- a) Direct raise and direct clear: both silently kept at 1,000; the save itself succeeds.
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.transactions SET emergency_use = 5000, description = 'Car repair (edited)' WHERE id = E4::uuid;
  UPDATE public.transactions SET emergency_use = 0 WHERE id = E4::uuid;
  RESET ROLE;
  IF (SELECT emergency_use FROM public.transactions WHERE id = E4::uuid) <> 1000 THEN RAISE EXCEPTION '22a: client write changed the mirror'; END IF;
  IF (SELECT description FROM public.transactions WHERE id = E4::uuid) <> 'Car repair (edited)' THEN RAISE EXCEPTION '22a: the rest of the edit was lost'; END IF;
  PERFORM pg_temp.ef_expect(A, 3131, 14, '22a direct writes ignored');
  -- b) A whole-row resend that also cuts the amount below the use: guard keeps
  --    1,000, then the restore trigger lowers it to 600 and gives 400 back.
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  UPDATE public.transactions SET amount = 600, emergency_use = 9999 WHERE id = E4::uuid;
  RESET ROLE;
  IF (SELECT emergency_use FROM public.transactions WHERE id = E4::uuid) <> 600 THEN RAISE EXCEPTION '22b: mirror %', (SELECT emergency_use FROM public.transactions WHERE id = E4::uuid); END IF;
  PERFORM pg_temp.ef_expect(A, 3531, 15, '22b cut + client value → restore wins');
  -- c) An insert can't arrive pre-funded (a duplicate copying the row).
  PERFORM pg_temp.as_user(A);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.transactions (id, user_id, transaction_date, description, amount, transaction_type, from_account_id, emergency_use)
  VALUES ('00000000-0000-4000-ef03-0000000000e5', A, '2026-11-30', 'Copy', 600, 'expense', '00000000-0000-4000-ef01-00000000000a', 600);
  RESET ROLE;
  IF (SELECT emergency_use FROM public.transactions WHERE id = '00000000-0000-4000-ef03-0000000000e5') <> 0 THEN RAISE EXCEPTION '22c: insert kept a client mirror'; END IF;
  PERFORM pg_temp.ef_expect(A, 3531, 15, '22c insert forced to 0');
  -- d) The flag is transaction-local and reset: after an RPC in this same
  --    transaction, a client write is still ignored.
  IF coalesce(current_setting('mp.emergency_fund', true), 'off') <> 'off' THEN RAISE EXCEPTION '22d: flag left on'; END IF;
  -- e) Untoggle clears the mirror; the expense then counts in full.
  r := pg_temp.ef_call(A, format($q$SELECT public.mp_emergency_fund_set_use('00000000-0000-4000-ef10-000000000041', %L, 0)$q$, E4));
  IF (SELECT emergency_use FROM public.transactions WHERE id = E4::uuid) <> 0 THEN RAISE EXCEPTION '22e: mirror not cleared'; END IF;
  PERFORM pg_temp.ef_expect(A, 4131, 16, '22e untoggle clears the mirror');
  -- f) The CHECK backs it all up: even the trusted path can't exceed the amount.
  BEGIN
    PERFORM set_config('mp.emergency_fund', 'on', true);
    UPDATE public.transactions SET emergency_use = 601 WHERE id = E4::uuid;
    RAISE EXCEPTION '22f: CHECK did not fire';
  EXCEPTION WHEN check_violation THEN
    PERFORM set_config('mp.emergency_fund', 'off', true);
    RAISE NOTICE '22f ok — CHECK refused emergency_use above the amount';
  END;
END $$;

SELECT 'EMERGENCY FUND CHECKS PASSED' AS result;

ROLLBACK;
