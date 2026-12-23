-- Savings Challenge verification: create, complete, idempotent replay, changed
-- retry, duplicate completion with a new id (no-op), batch with mixed cells,
-- undo + audit, undo of a pending cell (no-op), the goals / goal_contributions
-- guards, RLS + per-user RPC scoping, archive refusing writes, the invariant after
-- every step, account balances and transactions untouched, goal deletion and
-- account deletion cascading through the guard, and target_date staying NULL.
-- See supabase/migrations/20261223000001_savings_challenge.sql (must be applied).
--
-- NON-PRODUCTION DATABASE ONLY. One transaction ending in ROLLBACK, throwaway
-- users only. Paste into the SQL editor of a non-prod project, or:
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/savings_challenge.sql
-- Each check RAISEs on failure; success ends with 'SAVINGS CHALLENGE CHECKS PASSED'.
--
-- NOT covered here (needs two live sessions): a true concurrent double-complete.
-- Run by hand on non-prod after committing this file's setup block:
--   session 1: BEGIN; <claims as A>; SELECT mp_challenge_complete_cells('<id1>', '<goal>', '{5}', current_date);
--   session 2: <claims as A>; SELECT mp_challenge_complete_cells('<id2>', '<goal>', '{5}', current_date);  -- blocks on the per-user lock
--   session 1: COMMIT;  → session 2 returns completed=[] skipped=[5]; exactly one contribution for cell 5.
--
-- Users: A (main), B (outsider), C (account deletion).

BEGIN;

INSERT INTO auth.users (id, email, is_anonymous, aud, role, created_at, updated_at) VALUES
  ('00000000-0000-4000-5c00-00000000000a', 'sc-a@example.invalid', false, 'authenticated', 'authenticated', now(), now()),
  ('00000000-0000-4000-5c00-00000000000b', 'sc-b@example.invalid', false, 'authenticated', 'authenticated', now(), now()),
  ('00000000-0000-4000-5c00-00000000000c', 'sc-c@example.invalid', false, 'authenticated', 'authenticated', now(), now());
INSERT INTO public.settings (user_id) VALUES
  ('00000000-0000-4000-5c00-00000000000a'), ('00000000-0000-4000-5c00-00000000000b'), ('00000000-0000-4000-5c00-00000000000c');
INSERT INTO public.accounts (id, user_id, name, type, current_balance) VALUES
  ('00000000-0000-4000-5c01-00000000000a', '00000000-0000-4000-5c00-00000000000a', 'A bank', 'bank', 25000);
-- An ordinary goal of A's, to prove the guards leave it alone.
INSERT INTO public.goals (id, user_id, name, goal_type, goal_amount, current_saved, monthly_target, target_date, is_active) VALUES
  ('00000000-0000-4000-5c02-00000000000a', '00000000-0000-4000-5c00-00000000000a', 'Bike', 'purchase', 60000, 0, 5000, '2027-12-01', true);

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END $$;

CREATE FUNCTION pg_temp.sc_call(p_user uuid, p_sql text) RETURNS jsonb LANGUAGE plpgsql AS $$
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

CREATE FUNCTION pg_temp.sc_refused(p_user uuid, p_sql text, p_code text, p_label text) RETURNS void LANGUAGE plpgsql AS $$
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
    RAISE NOTICE '% ok: refused % (%)', p_label, SQLSTATE, SQLERRM;
    RETURN;
  END;
  RAISE EXCEPTION '%: expected % but the call succeeded', p_label, p_code;
END $$;

-- current_saved×100 = Σ completed cells = Σ live challenge contributions×100; links consistent.
CREATE FUNCTION pg_temp.sc_invariant(p_goal uuid, p_done int, p_saved_paise bigint, p_label text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_goal numeric; v_cells bigint; v_done int; v_contrib numeric; v_bad int;
BEGIN
  SELECT current_saved INTO v_goal FROM public.goals WHERE id = p_goal;
  SELECT coalesce(sum(amount_paise), 0), count(*) INTO v_cells, v_done FROM public.savings_challenge_cells WHERE goal_id = p_goal AND completed_at IS NOT NULL;
  SELECT coalesce(sum(amount), 0) INTO v_contrib FROM public.goal_contributions WHERE goal_id = p_goal AND source::text = 'savings_challenge';
  IF v_goal * 100 <> v_cells OR v_contrib * 100 <> v_cells THEN
    RAISE EXCEPTION '%: invariant broken (goal %, cells %, contributions %)', p_label, v_goal * 100, v_cells, v_contrib * 100;
  END IF;
  IF v_done <> p_done OR v_cells <> p_saved_paise THEN
    RAISE EXCEPTION '%: expected % cells / % paise, got % / %', p_label, p_done, p_saved_paise, v_done, v_cells;
  END IF;
  SELECT count(*) INTO v_bad FROM public.savings_challenge_cells c
   LEFT JOIN public.goal_contributions gc ON gc.id = c.contribution_id
   WHERE c.goal_id = p_goal AND ((c.completed_at IS NULL) <> (c.contribution_id IS NULL) OR (c.contribution_id IS NOT NULL AND gc.amount * 100 <> c.amount_paise));
  IF v_bad > 0 THEN RAISE EXCEPTION '%: % cells with a broken contribution link', p_label, v_bad; END IF;
  RAISE NOTICE '% ok: % cells, % paise', p_label, v_done, v_cells;
END $$;

DO $$
DECLARE
  A  constant uuid := '00000000-0000-4000-5c00-00000000000a';
  B  constant uuid := '00000000-0000-4000-5c00-00000000000b';
  C  constant uuid := '00000000-0000-4000-5c00-00000000000c';
  BIKE constant uuid := '00000000-0000-4000-5c02-00000000000a';
  r  jsonb;
  g  uuid;
  gc uuid;
  v_balance numeric;
  v_txns int;
  v_n int;
  v_contrib uuid;
BEGIN
  SELECT sum(current_balance) INTO v_balance FROM public.accounts WHERE user_id = A;
  SELECT count(*) INTO v_txns FROM public.transactions WHERE user_id = A;

  -- ── Create: preset, no deadline ─────────────────────────────────────────
  r := pg_temp.sc_call(A, $q$ SELECT public.mp_challenge_create('11111111-0000-4000-8000-000000000001', '100-Cell', 2000, 2000, 100, 2, current_date) $q$);
  g := (r->>'goal_id')::uuid;
  IF (r->>'replayed')::boolean THEN RAISE EXCEPTION 'create: first call replayed'; END IF;
  SELECT count(*) INTO v_n FROM public.savings_challenge_cells WHERE goal_id = g;
  IF v_n <> 100 THEN RAISE EXCEPTION 'create: % cells, expected 100', v_n; END IF;
  PERFORM 1 FROM public.goals WHERE id = g AND goal_amount = 101000 AND current_saved = 0 AND target_date IS NULL AND goal_type::text = 'savings_challenge';
  IF NOT FOUND THEN RAISE EXCEPTION 'create: goal row wrong (target ₹1,01,000, target_date NULL expected)'; END IF;
  PERFORM 1 FROM public.savings_challenge_cells WHERE goal_id = g AND cell_index = 99 AND amount_paise = 200000;
  IF NOT FOUND THEN RAISE EXCEPTION 'create: last cell is not ₹2,000'; END IF;
  r := pg_temp.sc_call(A, $q$ SELECT public.mp_challenge_create('11111111-0000-4000-8000-000000000001', '100-Cell', 2000, 2000, 100, 2, current_date) $q$);
  IF NOT (r->>'replayed')::boolean OR (r->>'goal_id')::uuid <> g THEN RAISE EXCEPTION 'create: replay made a second challenge'; END IF;
  SELECT count(*) INTO v_n FROM public.goals WHERE user_id = A AND goal_type::text = 'savings_challenge';
  IF v_n <> 1 THEN RAISE EXCEPTION 'create: % challenges after replay', v_n; END IF;
  PERFORM pg_temp.sc_refused(A, $q$ SELECT public.mp_challenge_create('11111111-0000-4000-8000-000000000001', 'Other', 2000, 2000, 50, 2, current_date) $q$, 'PT409', 'create changed retry');
  PERFORM pg_temp.sc_refused(A, $q$ SELECT public.mp_challenge_create('11111111-0000-4000-8000-000000000002', 'Bad', 0, 2000, 100, 2, current_date) $q$, 'PT400', 'create zero start');
  PERFORM pg_temp.sc_refused(A, $q$ SELECT public.mp_challenge_create('11111111-0000-4000-8000-000000000003', 'Bad', 2000, 2000, 201, 2, current_date) $q$, 'PT400', 'create 201 cells');
  PERFORM pg_temp.sc_invariant(g, 0, 0, 'after create');

  -- ── Complete one cell, replay, new id on the same cell ──────────────────
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000001', %L, '{0}', current_date, 'first') $q$, g));
  IF jsonb_array_length(r->'completed') <> 1 OR (r->>'completed_after')::int <> 1 THEN RAISE EXCEPTION 'complete: %', r; END IF;
  PERFORM pg_temp.sc_invariant(g, 1, 2000, 'complete cell 0');
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000001', %L, '{0}', current_date, 'reworded note') $q$, g));
  IF NOT (r->>'replayed')::boolean THEN RAISE EXCEPTION 'complete replay not replayed: %', r; END IF;
  PERFORM pg_temp.sc_invariant(g, 1, 2000, 'complete replay');
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000002', %L, '{0}', current_date) $q$, g));
  IF jsonb_array_length(r->'completed') <> 0 OR r->'skipped' <> '[0]'::jsonb THEN RAISE EXCEPTION 'duplicate complete was not a no-op: %', r; END IF;
  PERFORM pg_temp.sc_invariant(g, 1, 2000, 'duplicate complete, new id');
  PERFORM pg_temp.sc_refused(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000001', %L, '{1}', current_date) $q$, g), 'PT409', 'complete changed retry');
  PERFORM pg_temp.sc_refused(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000003', %L, '{100}', current_date) $q$, g), 'PT400', 'complete out of range');
  PERFORM pg_temp.sc_refused(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000004', %L, '{1}', current_date + 5) $q$, g), 'PT400', 'complete future date');

  -- ── Batch: mixed pending and completed, duplicates in the input ─────────
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000005', %L, '{0,1,2,2,99}', current_date - 3) $q$, g));
  IF jsonb_array_length(r->'completed') <> 3 OR r->'skipped' <> '[0]'::jsonb THEN RAISE EXCEPTION 'batch: %', r; END IF;
  -- cells 0,1,2,99 = 20+40+60+2000
  PERFORM pg_temp.sc_invariant(g, 4, 212000, 'batch');
  PERFORM 1 FROM public.savings_challenge_cells WHERE goal_id = g AND cell_index = 99 AND saved_on = current_date - 3;
  IF NOT FOUND THEN RAISE EXCEPTION 'batch: saved_on not stored'; END IF;

  -- ── Undo, undo replay, undo of a pending cell ───────────────────────────
  SELECT contribution_id INTO v_contrib FROM public.savings_challenge_cells WHERE goal_id = g AND cell_index = 99;
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_undo_cell('33333333-0000-4000-8000-000000000001', %L, 99) $q$, g));
  IF NOT (r->>'undone')::boolean THEN RAISE EXCEPTION 'undo: %', r; END IF;
  PERFORM pg_temp.sc_invariant(g, 3, 12000, 'undo cell 99');
  PERFORM 1 FROM public.goal_contributions WHERE id = v_contrib;
  IF FOUND THEN RAISE EXCEPTION 'undo: contribution still live'; END IF;
  PERFORM 1 FROM public.savings_challenge_cell_events WHERE goal_id = g AND cell_index = 99 AND action = 'undo' AND contribution_id = v_contrib AND amount_paise = 200000;
  IF NOT FOUND THEN RAISE EXCEPTION 'undo: no audit row'; END IF;
  SELECT count(*) INTO v_n FROM public.savings_challenge_cell_events WHERE goal_id = g AND action = 'complete';
  IF v_n <> 4 THEN RAISE EXCEPTION 'audit: % complete rows, expected 4', v_n; END IF;
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_undo_cell('33333333-0000-4000-8000-000000000001', %L, 99) $q$, g));
  IF NOT (r->>'replayed')::boolean THEN RAISE EXCEPTION 'undo replay: %', r; END IF;
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_undo_cell('33333333-0000-4000-8000-000000000002', %L, 50) $q$, g));
  IF (r->>'undone')::boolean THEN RAISE EXCEPTION 'undo of a pending cell acted: %', r; END IF;
  PERFORM pg_temp.sc_invariant(g, 3, 12000, 'undo pending');
  -- complete → undo → complete again works with a fresh id
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000006', %L, '{99}', current_date) $q$, g));
  PERFORM pg_temp.sc_invariant(g, 4, 212000, 're-complete');

  -- ── Guards ───────────────────────────────────────────────────────────────
  PERFORM pg_temp.sc_refused(A, format($q$ UPDATE public.goals SET current_saved = 999 WHERE id = %L $q$, g), 'PT422', 'direct current_saved');
  PERFORM pg_temp.sc_refused(A, format($q$ UPDATE public.goals SET name = 'x' WHERE id = %L $q$, g), 'PT422', 'direct goal update');
  PERFORM pg_temp.sc_refused(A, format($q$ INSERT INTO public.goal_contributions (goal_id, user_id, amount, source) VALUES (%L, %L, 20, 'savings_challenge') $q$, g, A), 'PT422', 'direct challenge contribution');
  SELECT contribution_id INTO v_contrib FROM public.savings_challenge_cells WHERE goal_id = g AND cell_index = 0;
  PERFORM pg_temp.sc_refused(A, format($q$ DELETE FROM public.goal_contributions WHERE id = %L $q$, v_contrib), 'PT422', 'direct delete of a challenge contribution');
  PERFORM pg_temp.sc_refused(A, format($q$ INSERT INTO public.goals (user_id, name, goal_type, goal_amount, current_saved, monthly_target, is_active, challenge_start_paise, challenge_increment_paise, challenge_cell_count, cells_per_week, challenge_start_date) VALUES (%L, 'x', 'savings_challenge', 1, 0, 1, true, 100, 0, 1, 1, current_date) $q$, A), 'PT422', 'direct challenge insert');
  -- An ordinary goal is untouched by the guards.
  PERFORM pg_temp.sc_call(A, format($q$ WITH u AS (UPDATE public.goals SET current_saved = 500 WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM u $q$, BIKE));
  PERFORM pg_temp.sc_call(A, format($q$ WITH i AS (INSERT INTO public.goal_contributions (goal_id, user_id, amount, source) VALUES (%L, %L, 500, 'manual') RETURNING 1) SELECT to_jsonb(count(*)) FROM i $q$, BIKE, A));
  PERFORM 1 FROM public.goals WHERE id = BIKE AND current_saved = 500 AND target_date = '2027-12-01';
  IF NOT FOUND THEN RAISE EXCEPTION 'ordinary goal: update was blocked'; END IF;
  PERFORM pg_temp.sc_invariant(g, 4, 212000, 'after guards');

  -- ── RLS and scoping ──────────────────────────────────────────────────────
  r := pg_temp.sc_call(B, format($q$ SELECT to_jsonb(count(*)) FROM public.savings_challenge_cells WHERE goal_id = %L $q$, g));
  IF r <> '0'::jsonb THEN RAISE EXCEPTION 'RLS: B sees % of A''s cells', r; END IF;
  PERFORM pg_temp.sc_refused(B, format($q$ SELECT public.mp_challenge_complete_cells('44444444-0000-4000-8000-000000000001', %L, '{5}', current_date) $q$, g), 'PT404', 'B completes A''s cell');
  PERFORM pg_temp.sc_refused(B, format($q$ SELECT public.mp_challenge_undo_cell('44444444-0000-4000-8000-000000000002', %L, 0) $q$, g), 'PT404', 'B undoes A''s cell');
  PERFORM pg_temp.sc_refused(B, format($q$ SELECT public.mp_challenge_update(%L, '{"archived": true}') $q$, g), 'PT404', 'B archives A''s challenge');
  -- No write policies: a direct write (even by the owner) touches no row.
  r := pg_temp.sc_call(A, format($q$ WITH u AS (UPDATE public.savings_challenge_cells SET completed_at = now() WHERE goal_id = %L AND completed_at IS NULL RETURNING 1) SELECT to_jsonb(count(*)) FROM u $q$, g));
  IF r <> '0'::jsonb THEN RAISE EXCEPTION 'direct cell write changed % rows', r; END IF;
  -- Same client id from another user is a different request.
  r := pg_temp.sc_call(B, $q$ SELECT public.mp_challenge_create('22222222-0000-4000-8000-000000000001', 'B challenge', 1000, 0, 10, 1, current_date) $q$);
  IF (r->>'replayed')::boolean THEN RAISE EXCEPTION 'request ids are not per user'; END IF;

  -- ── Settings, deadline, archive ──────────────────────────────────────────
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_update(%L, '{"cells_per_week": 3, "target_date": "2027-12-31", "reminder_enabled": true, "reminder_time": "08:30", "reminder_days": [1,3,5], "weekly_summary_enabled": true}') $q$, g));
  PERFORM 1 FROM public.goals WHERE id = g AND cells_per_week = 3 AND target_date = '2027-12-31' AND reminder_time = '08:30' AND reminder_days = '{1,3,5}' AND weekly_summary_enabled;
  IF NOT FOUND THEN RAISE EXCEPTION 'update: fields not saved'; END IF;
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_update(%L, '{"target_date": null}') $q$, g));
  PERFORM 1 FROM public.goals WHERE id = g AND target_date IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'update: deadline not cleared'; END IF;
  PERFORM pg_temp.sc_refused(A, format($q$ SELECT public.mp_challenge_update(%L, '{"reminder_time": "08:15"}') $q$, g), '23514', 'reminder off the 30-minute grid');
  r := pg_temp.sc_call(A, format($q$ SELECT public.mp_challenge_update(%L, '{"archived": true}') $q$, g));
  PERFORM 1 FROM public.goals WHERE id = g AND NOT is_active AND archived_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'archive: not archived'; END IF;
  PERFORM pg_temp.sc_refused(A, format($q$ SELECT public.mp_challenge_complete_cells('22222222-0000-4000-8000-000000000007', %L, '{10}', current_date) $q$, g), 'PT400', 'complete on archived');
  PERFORM pg_temp.sc_invariant(g, 4, 212000, 'archived keeps its history');

  -- ── Accounting: no account or transaction was touched ───────────────────
  PERFORM 1 FROM public.accounts WHERE user_id = A GROUP BY user_id HAVING sum(current_balance) = v_balance;
  IF NOT FOUND THEN RAISE EXCEPTION 'balances moved'; END IF;
  SELECT count(*) INTO v_n FROM public.transactions WHERE user_id = A;
  IF v_n <> v_txns THEN RAISE EXCEPTION 'transactions written: % → %', v_txns, v_n; END IF;

  -- ── Deletion paths cascade through the guard ────────────────────────────
  r := pg_temp.sc_call(C, $q$ SELECT public.mp_challenge_create('55555555-0000-4000-8000-000000000001', 'C', 1000, 1000, 5, 1, current_date) $q$);
  gc := (r->>'goal_id')::uuid;
  PERFORM pg_temp.sc_call(C, format($q$ SELECT public.mp_challenge_complete_cells('55555555-0000-4000-8000-000000000002', %L, '{0,1}', current_date) $q$, gc));
  -- goal delete (the existing hard-delete path)
  PERFORM pg_temp.sc_call(A, format($q$ WITH d AS (DELETE FROM public.goals WHERE id = %L RETURNING 1) SELECT to_jsonb(count(*)) FROM d $q$, g));
  SELECT count(*) INTO v_n FROM public.savings_challenge_cells WHERE goal_id = g;
  IF v_n <> 0 THEN RAISE EXCEPTION 'goal delete left % cells', v_n; END IF;
  -- account deletion
  DELETE FROM auth.users WHERE id = C;
  SELECT count(*) INTO v_n FROM public.goals WHERE id = gc;
  IF v_n <> 0 THEN RAISE EXCEPTION 'account deletion left the challenge'; END IF;

  RAISE NOTICE 'SAVINGS CHALLENGE CHECKS PASSED';
END $$;

ROLLBACK;
