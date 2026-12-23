-- Savings Challenge goal type (100-cell challenge and custom variants)
--
-- A challenge is a goal (goal_type = 'savings_challenge') plus one row per cell in
-- savings_challenge_cells. Completing a cell is an EARMARK, exactly like every other
-- goal contribution: it writes a goal_contributions row and raises goals.current_saved.
-- It never writes a transaction, never touches an account balance, never counts as an
-- expense.
--
-- Invariant (asserted by supabase/tests/savings_challenge.sql after every step):
--   goals.current_saved × 100
--     = Σ amount_paise of the goal's completed cells
--     = Σ live goal_contributions.amount × 100 for the goal (source 'savings_challenge')
--
-- Who writes: only the mp_challenge_* RPCs below. Guard triggers on goals and
-- goal_contributions refuse any other write to a challenge (transaction-local flag
-- mp.savings_challenge — the technique of mp.emergency_fund / mp.card_pair).
--
-- goals and goal_contributions predate this migrations folder, so their constraint
-- names are not known here: §1 finds the goal_type / source check (or enum) by
-- column and widens it, keeping whatever it allowed before.
--
-- Apply manually in the SQL editor (never `supabase db push`). Verify with
-- supabase/tests/savings_challenge.sql on a non-production database first.

BEGIN;

-- ── 1. goals: new columns, nullable deadline, widened type checks ──────────
ALTER TABLE public.goals
  ADD COLUMN IF NOT EXISTS challenge_start_paise     bigint NULL,
  ADD COLUMN IF NOT EXISTS challenge_increment_paise bigint NULL,
  ADD COLUMN IF NOT EXISTS challenge_cell_count      integer NULL,
  ADD COLUMN IF NOT EXISTS cells_per_week            integer NULL,
  ADD COLUMN IF NOT EXISTS challenge_start_date      date NULL,
  ADD COLUMN IF NOT EXISTS reminder_enabled          boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reminder_time             time NOT NULL DEFAULT '20:00',
  ADD COLUMN IF NOT EXISTS reminder_days             smallint[] NOT NULL DEFAULT '{0,1,2,3,4,5,6}',
  ADD COLUMN IF NOT EXISTS reminder_tz               text NOT NULL DEFAULT 'Asia/Kolkata',
  ADD COLUMN IF NOT EXISTS weekly_summary_enabled    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at               timestamptz NULL;

-- A challenge without a deadline keeps target_date NULL; the projected date is only
-- ever computed. Existing goals all have a value and addGoal always sends one.
ALTER TABLE public.goals ALTER COLUMN target_date DROP NOT NULL;

-- Widen a single-column CHECK (or enum) so it also allows p_value, keeping its old rule.
CREATE OR REPLACE FUNCTION pg_temp.mp_allow_value(p_table text, p_column text, p_value text)
RETURNS void
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_rel    oid := format('public.%I', p_table)::regclass;
  v_att    smallint;
  v_type   oid;
  v_con    record;
  v_expr   text;
BEGIN
  SELECT a.attnum, a.atttypid INTO v_att, v_type
    FROM pg_attribute a WHERE a.attrelid = v_rel AND a.attname = p_column AND NOT a.attisdropped;
  IF v_att IS NULL THEN
    RAISE EXCEPTION 'Column %.% not found', p_table, p_column;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_type t WHERE t.oid = v_type AND t.typtype = 'e') THEN
    EXECUTE format('ALTER TYPE %s ADD VALUE IF NOT EXISTS %L', v_type::regtype, p_value);
  END IF;

  FOR v_con IN
    SELECT c.conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
     WHERE c.conrelid = v_rel AND c.contype = 'c' AND c.conkey = ARRAY[v_att]
  LOOP
    IF position(quote_literal(p_value) IN v_con.def) > 0 THEN
      CONTINUE;
    END IF;
    v_expr := regexp_replace(v_con.def, '^CHECK\s*', '');
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', p_table, v_con.conname);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%s OR (%I)::text = %L)',
                   p_table, v_con.conname, v_expr, p_column, p_value);
  END LOOP;
END;
$fn$;

SELECT pg_temp.mp_allow_value('goals', 'goal_type', 'savings_challenge');
SELECT pg_temp.mp_allow_value('goal_contributions', 'source', 'savings_challenge');

ALTER TABLE public.goals DROP CONSTRAINT IF EXISTS goals_challenge_config_check;
ALTER TABLE public.goals ADD CONSTRAINT goals_challenge_config_check CHECK (
  goal_type::text <> 'savings_challenge' OR (
        challenge_start_paise > 0
    AND challenge_increment_paise >= 0
    AND challenge_cell_count BETWEEN 1 AND 200
    AND cells_per_week BETWEEN 1 AND 14
    AND challenge_start_date IS NOT NULL
  )
);
ALTER TABLE public.goals DROP CONSTRAINT IF EXISTS goals_reminder_check;
ALTER TABLE public.goals ADD CONSTRAINT goals_reminder_check CHECK (
      reminder_days <@ '{0,1,2,3,4,5,6}'::smallint[]
  AND extract(second FROM reminder_time) = 0
  AND extract(minute FROM reminder_time)::int % 30 = 0
);


-- ── 2. Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.savings_challenge_cells (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  goal_id         uuid NOT NULL REFERENCES public.goals(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  cell_index      integer NOT NULL CHECK (cell_index >= 0 AND cell_index < 200),
  amount_paise    bigint NOT NULL CHECK (amount_paise > 0),
  saved_on        date NULL,          -- the date the user says they saved it (editable, default today)
  completed_at    timestamptz NULL,   -- when they ticked it (drives "saved today" for reminders)
  -- SET NULL: a deleted contribution must never take the cell row with it. Only the
  -- RPCs delete contributions, and they clear the cell first.
  contribution_id uuid NULL REFERENCES public.goal_contributions(id) ON DELETE SET NULL,
  note            text NULL CHECK (note IS NULL OR char_length(note) <= 200),
  UNIQUE (goal_id, cell_index),
  -- A link implies completion (not the converse: when a whole goal is deleted the
  -- cascades may null the link before removing the cell).
  CHECK (contribution_id IS NULL OR completed_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_sc_cells_user_completed ON public.savings_challenge_cells(user_id, completed_at)
  WHERE completed_at IS NOT NULL;

-- Audit log: every completion and every undo, kept after an undo deletes the live
-- contribution (so goal_contributions stays "positive rows only" for every reader).
CREATE TABLE IF NOT EXISTS public.savings_challenge_cell_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigserial NOT NULL UNIQUE,
  goal_id         uuid NOT NULL REFERENCES public.goals(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  cell_index      integer NOT NULL,
  action          text NOT NULL CHECK (action IN ('complete', 'undo')),
  amount_paise    bigint NOT NULL,
  contribution_id uuid NULL,          -- no FK: the undo row outlives the contribution on purpose
  saved_on        date NULL,
  note            text NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sc_events_goal ON public.savings_challenge_cell_events(goal_id, seq DESC);

-- Idempotency: one row per RPC call that passed validation (emergency_fund_requests pattern).
CREATE TABLE IF NOT EXISTS public.savings_challenge_requests (
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL,
  rpc        text NOT NULL CHECK (rpc IN ('create', 'complete', 'undo')),
  params     jsonb NOT NULL,
  result     jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);

-- push-savings-challenge: at most one push per user per local day (daily + weekly merged).
CREATE TABLE IF NOT EXISTS public.savings_challenge_push_log (
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  kinds      text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date)
);

ALTER TABLE public.savings_challenge_cells       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.savings_challenge_cell_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.savings_challenge_requests    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.savings_challenge_push_log    ENABLE ROW LEVEL SECURITY;  -- service role only: no policies
DROP POLICY IF EXISTS owner_read ON public.savings_challenge_cells;
CREATE POLICY owner_read ON public.savings_challenge_cells
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS owner_read ON public.savings_challenge_cell_events;
CREATE POLICY owner_read ON public.savings_challenge_cell_events
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS owner_read ON public.savings_challenge_requests;
CREATE POLICY owner_read ON public.savings_challenge_requests
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS notify_savings_challenge boolean NOT NULL DEFAULT true;


-- ── 3. Guards ──────────────────────────────────────────────────────────────
-- goals: a challenge is created and changed only by the RPCs (DELETE stays the
-- existing hard-delete path and is not guarded).
CREATE OR REPLACE FUNCTION public.mp_guard_challenge_goal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  IF coalesce(current_setting('mp.savings_challenge', true), '') = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.goal_type::text = 'savings_challenge'
     OR (TG_OP = 'UPDATE' AND OLD.goal_type::text = 'savings_challenge') THEN
    RAISE EXCEPTION 'A savings challenge changes from its own page, so its cells and total stay in step.'
      USING ERRCODE = 'PT422';
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_goals_challenge_guard ON public.goals;
CREATE TRIGGER trg_goals_challenge_guard
  BEFORE INSERT OR UPDATE ON public.goals
  FOR EACH ROW EXECUTE FUNCTION public.mp_guard_challenge_goal();

-- goal_contributions: challenge rows are written only by the RPCs. A DELETE is
-- allowed when it is a cascade (the goal, or the owner, is already gone).
-- SECURITY DEFINER to read auth.users.
CREATE OR REPLACE FUNCTION public.mp_guard_challenge_contribution()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF coalesce(current_setting('mp.savings_challenge', true), '') = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.source::text = 'savings_challenge' THEN
    RAISE EXCEPTION 'Savings challenge contributions are added by completing a cell.' USING ERRCODE = 'PT422';
  END IF;
  IF TG_OP = 'UPDATE'
     AND (OLD.source::text = 'savings_challenge' OR NEW.source::text = 'savings_challenge')
     AND (NEW.amount IS DISTINCT FROM OLD.amount OR NEW.source IS DISTINCT FROM OLD.source) THEN
    RAISE EXCEPTION 'Savings challenge contributions change by undoing the cell.' USING ERRCODE = 'PT422';
  END IF;
  IF TG_OP = 'DELETE' AND OLD.source::text = 'savings_challenge'
     AND EXISTS (SELECT 1 FROM public.goals g WHERE g.id = OLD.goal_id)
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id) THEN
    RAISE EXCEPTION 'Savings challenge contributions are removed by undoing the cell.' USING ERRCODE = 'PT422';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_goal_contributions_challenge_guard ON public.goal_contributions;
CREATE TRIGGER trg_goal_contributions_challenge_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.goal_contributions
  FOR EACH ROW EXECUTE FUNCTION public.mp_guard_challenge_contribution();


-- ── 4. Internal helpers (no grants) ────────────────────────────────────────

-- Serialises every challenge write of one user (create, complete, undo, update).
CREATE OR REPLACE FUNCTION public.mp_sc_lock(p_user_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $fn$
  SELECT pg_advisory_xact_lock(hashtext('mp_savings_challenge'), hashtext(p_user_id::text));
$fn$;

-- The caller's challenge goal, row-locked. PT404 for missing or someone else's.
CREATE OR REPLACE FUNCTION public.mp_sc_goal(p_user_id uuid, p_goal_id uuid)
RETURNS public.goals
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_goal public.goals;
BEGIN
  SELECT * INTO v_goal FROM public.goals g
   WHERE g.id = p_goal_id AND g.user_id = p_user_id AND g.goal_type::text = 'savings_challenge'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Challenge not found' USING ERRCODE = 'PT404';
  END IF;
  RETURN v_goal;
END;
$fn$;

-- Stored result for an identical retry, NULL for a new request (now claimed),
-- PT409 for a changed retry. Caller holds mp_sc_lock.
CREATE OR REPLACE FUNCTION public.mp_sc_claim(p_user_id uuid, p_client_id uuid, p_rpc text, p_params jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_req public.savings_challenge_requests;
BEGIN
  SELECT * INTO v_req FROM public.savings_challenge_requests r
   WHERE r.user_id = p_user_id AND r.client_id = p_client_id;
  IF NOT FOUND THEN
    INSERT INTO public.savings_challenge_requests (user_id, client_id, rpc, params)
    VALUES (p_user_id, p_client_id, p_rpc, p_params)
    ON CONFLICT (user_id, client_id) DO NOTHING;
    IF FOUND THEN
      RETURN NULL;
    END IF;
    SELECT * INTO v_req FROM public.savings_challenge_requests r
     WHERE r.user_id = p_user_id AND r.client_id = p_client_id;
  END IF;
  IF v_req.rpc <> p_rpc OR v_req.params <> p_params THEN
    RAISE EXCEPTION 'This request id was already used for a different change' USING ERRCODE = 'PT409';
  END IF;
  RETURN coalesce(v_req.result, '{}'::jsonb) || jsonb_build_object('replayed', true);
END;
$fn$;

-- Recompute current_saved from the cells (never incremented) and return the goal.
CREATE OR REPLACE FUNCTION public.mp_sc_resync(p_goal_id uuid)
RETURNS public.goals
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_goal  public.goals;
  v_saved bigint;
BEGIN
  SELECT coalesce(sum(c.amount_paise), 0) INTO v_saved
    FROM public.savings_challenge_cells c
   WHERE c.goal_id = p_goal_id AND c.completed_at IS NOT NULL;
  PERFORM set_config('mp.savings_challenge', 'on', true);
  UPDATE public.goals SET current_saved = v_saved / 100.0 WHERE id = p_goal_id RETURNING * INTO v_goal;
  PERFORM set_config('mp.savings_challenge', 'off', true);
  RETURN v_goal;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.mp_sc_monthly_target(p_target_paise bigint, p_cells integer, p_per_week integer)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
  SELECT round((p_target_paise::numeric * p_per_week / p_cells) * 52 / 12 / 100, 2);
$fn$;


-- ── 5. Create ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mp_challenge_create(
  p_client_id        uuid,
  p_name             text,
  p_start_paise      bigint,
  p_increment_paise  bigint,
  p_cell_count       integer,
  p_cells_per_week   integer,
  p_start_date       date,
  p_target_date      date DEFAULT NULL,
  p_reminder_enabled boolean DEFAULT false,
  p_reminder_time    time DEFAULT '20:00',
  p_reminder_days    smallint[] DEFAULT '{0,1,2,3,4,5,6}',
  p_reminder_tz      text DEFAULT 'Asia/Kolkata',
  p_weekly_summary   boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid     uuid := auth.uid();
  v_name    text := btrim(coalesce(p_name, ''));
  v_target  bigint;
  v_tz      text;
  v_params  jsonb;
  v_stored  jsonb;
  v_goal    public.goals;
  v_result  jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'Missing request id' USING ERRCODE = 'PT400';
  END IF;

  v_params := jsonb_build_object(
    'name', v_name, 'start', p_start_paise, 'inc', p_increment_paise, 'n', p_cell_count,
    'per_week', p_cells_per_week, 'start_date', p_start_date, 'target_date', p_target_date);

  PERFORM public.mp_sc_lock(v_uid);
  PERFORM 1 FROM public.savings_challenge_requests r WHERE r.user_id = v_uid AND r.client_id = p_client_id;
  IF FOUND THEN
    v_stored := public.mp_sc_claim(v_uid, p_client_id, 'create', v_params);
    SELECT * INTO v_goal FROM public.goals g WHERE g.id = (v_stored->>'goal_id')::uuid AND g.user_id = v_uid;
    RETURN v_stored || jsonb_build_object('goal', CASE WHEN v_goal.id IS NULL THEN NULL ELSE to_jsonb(v_goal) END);
  END IF;

  IF v_name = '' OR char_length(v_name) > 80 THEN
    RAISE EXCEPTION 'Give the challenge a name (up to 80 characters)' USING ERRCODE = 'PT400';
  END IF;
  IF p_start_paise IS NULL OR p_start_paise <= 0 THEN
    RAISE EXCEPTION 'Enter a starting amount more than zero' USING ERRCODE = 'PT400';
  END IF;
  IF p_increment_paise IS NULL OR p_increment_paise < 0 THEN
    RAISE EXCEPTION 'The increase can''t be negative' USING ERRCODE = 'PT400';
  END IF;
  IF p_cell_count IS NULL OR p_cell_count < 1 OR p_cell_count > 200 THEN
    RAISE EXCEPTION 'Choose between 1 and 200 cells' USING ERRCODE = 'PT400';
  END IF;
  IF p_cells_per_week IS NULL OR p_cells_per_week < 1 OR p_cells_per_week > 14 THEN
    RAISE EXCEPTION 'Choose between 1 and 14 cells a week' USING ERRCODE = 'PT400';
  END IF;
  IF p_start_date IS NULL THEN
    RAISE EXCEPTION 'Choose a start date' USING ERRCODE = 'PT400';
  END IF;
  IF p_target_date IS NOT NULL AND p_target_date <= p_start_date THEN
    RAISE EXCEPTION 'The target date must be after the start date' USING ERRCODE = 'PT400';
  END IF;
  v_target := (p_cell_count::bigint * (2 * p_start_paise + (p_cell_count - 1) * p_increment_paise)) / 2;
  IF v_target > 9999999999999 THEN
    RAISE EXCEPTION 'That challenge is too large' USING ERRCODE = 'PT400';
  END IF;
  v_tz := CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_reminder_tz)
               THEN p_reminder_tz ELSE 'Asia/Kolkata' END;

  PERFORM public.mp_sc_claim(v_uid, p_client_id, 'create', v_params);

  PERFORM set_config('mp.savings_challenge', 'on', true);
  INSERT INTO public.goals (
    user_id, name, goal_type, goal_amount, current_saved, monthly_target, target_date, is_active,
    challenge_start_paise, challenge_increment_paise, challenge_cell_count, cells_per_week, challenge_start_date,
    reminder_enabled, reminder_time, reminder_days, reminder_tz, weekly_summary_enabled
  ) VALUES (
    v_uid, v_name, 'savings_challenge', v_target / 100.0, 0,
    public.mp_sc_monthly_target(v_target, p_cell_count, p_cells_per_week), p_target_date, true,
    p_start_paise, p_increment_paise, p_cell_count, p_cells_per_week, p_start_date,
    coalesce(p_reminder_enabled, false), coalesce(p_reminder_time, '20:00'),
    coalesce(p_reminder_days, '{0,1,2,3,4,5,6}'), v_tz, coalesce(p_weekly_summary, false)
  ) RETURNING * INTO v_goal;
  PERFORM set_config('mp.savings_challenge', 'off', true);

  INSERT INTO public.savings_challenge_cells (goal_id, user_id, cell_index, amount_paise)
  SELECT v_goal.id, v_uid, i, p_start_paise + p_increment_paise * i
    FROM generate_series(0, p_cell_count - 1) AS i;

  v_result := jsonb_build_object('goal_id', v_goal.id);
  UPDATE public.savings_challenge_requests SET result = v_result WHERE user_id = v_uid AND client_id = p_client_id;
  RETURN v_result || jsonb_build_object('goal', to_jsonb(v_goal), 'replayed', false);
END;
$fn$;


-- ── 6. Complete one or more cells ──────────────────────────────────────────
-- One path for a single tap and for a Smart Save batch. A cell that is already
-- completed is skipped (no-op), so double taps, retries with a new id and
-- concurrent requests can't add a second contribution: the per-user lock
-- serialises them and the conditional UPDATE only matches a pending cell.
CREATE OR REPLACE FUNCTION public.mp_challenge_complete_cells(
  p_client_id    uuid,
  p_goal_id      uuid,
  p_cell_indices integer[],
  p_saved_on     date,
  p_note         text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid       uuid := auth.uid();
  v_indices   integer[];
  v_note      text := nullif(btrim(coalesce(p_note, '')), '');
  v_params    jsonb;
  v_goal      public.goals;
  v_before    integer;
  v_after     integer;
  v_idx       integer;
  v_amount    bigint;
  v_contrib   public.goal_contributions;
  v_completed jsonb := '[]'::jsonb;
  v_contribs  jsonb := '[]'::jsonb;
  v_skipped   jsonb := '[]'::jsonb;
  v_saved     bigint;
  v_result    jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'Missing request id' USING ERRCODE = 'PT400';
  END IF;
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}') INTO v_indices FROM unnest(p_cell_indices) AS x;
  -- The note is not part of the identity (a retry that only reworded it is the same change).
  v_params := jsonb_build_object('goal_id', p_goal_id, 'cells', to_jsonb(v_indices), 'saved_on', p_saved_on);

  PERFORM public.mp_sc_lock(v_uid);
  v_goal := public.mp_sc_goal(v_uid, p_goal_id);

  PERFORM 1 FROM public.savings_challenge_requests r WHERE r.user_id = v_uid AND r.client_id = p_client_id;
  IF FOUND THEN
    RETURN public.mp_sc_claim(v_uid, p_client_id, 'complete', v_params);
  END IF;

  IF NOT v_goal.is_active OR v_goal.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'This challenge is archived' USING ERRCODE = 'PT400';
  END IF;
  IF cardinality(v_indices) = 0 THEN
    RAISE EXCEPTION 'Choose at least one cell' USING ERRCODE = 'PT400';
  END IF;
  IF v_indices[1] < 0 OR v_indices[cardinality(v_indices)] >= v_goal.challenge_cell_count THEN
    RAISE EXCEPTION 'That cell isn''t part of this challenge' USING ERRCODE = 'PT400';
  END IF;
  -- One day of slack for a device ahead of the server's UTC date.
  IF p_saved_on IS NULL OR p_saved_on > current_date + 1 OR p_saved_on < date '2000-01-01' THEN
    RAISE EXCEPTION 'Choose a saving date that isn''t in the future' USING ERRCODE = 'PT400';
  END IF;

  PERFORM public.mp_sc_claim(v_uid, p_client_id, 'complete', v_params);

  SELECT count(*) INTO v_before FROM public.savings_challenge_cells c
   WHERE c.goal_id = p_goal_id AND c.completed_at IS NOT NULL;

  FOREACH v_idx IN ARRAY v_indices LOOP
    UPDATE public.savings_challenge_cells c
       SET completed_at = now(), saved_on = p_saved_on, note = v_note
     WHERE c.goal_id = p_goal_id AND c.cell_index = v_idx AND c.completed_at IS NULL
    RETURNING c.amount_paise INTO v_amount;
    IF NOT FOUND THEN
      v_skipped := v_skipped || to_jsonb(v_idx);
      CONTINUE;
    END IF;

    PERFORM set_config('mp.savings_challenge', 'on', true);
    INSERT INTO public.goal_contributions (goal_id, user_id, amount, source)
    VALUES (p_goal_id, v_uid, v_amount / 100.0, 'savings_challenge')
    RETURNING * INTO v_contrib;
    PERFORM set_config('mp.savings_challenge', 'off', true);

    UPDATE public.savings_challenge_cells c SET contribution_id = v_contrib.id
     WHERE c.goal_id = p_goal_id AND c.cell_index = v_idx;
    INSERT INTO public.savings_challenge_cell_events (goal_id, user_id, cell_index, action, amount_paise, contribution_id, saved_on, note)
    VALUES (p_goal_id, v_uid, v_idx, 'complete', v_amount, v_contrib.id, p_saved_on, v_note);

    v_completed := v_completed || jsonb_build_object('cell_index', v_idx, 'amount_paise', v_amount, 'contribution_id', v_contrib.id);
    v_contribs  := v_contribs || to_jsonb(v_contrib);
  END LOOP;

  v_goal := public.mp_sc_resync(p_goal_id);
  SELECT count(*), coalesce(sum(c.amount_paise), 0) INTO v_after, v_saved
    FROM public.savings_challenge_cells c WHERE c.goal_id = p_goal_id AND c.completed_at IS NOT NULL;

  v_result := jsonb_build_object(
    'goal_id', p_goal_id, 'completed', v_completed, 'skipped', v_skipped, 'contributions', v_contribs,
    'completed_before', v_before, 'completed_after', v_after, 'cell_count', v_goal.challenge_cell_count,
    'saved_paise', v_saved, 'current_saved', v_goal.current_saved);
  UPDATE public.savings_challenge_requests SET result = v_result WHERE user_id = v_uid AND client_id = p_client_id;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$fn$;


-- ── 7. Undo a cell ─────────────────────────────────────────────────────────
-- Pending cell → no-op. Otherwise the audit row first, then the cell back to
-- pending, then the contribution removed, then current_saved recomputed.
CREATE OR REPLACE FUNCTION public.mp_challenge_undo_cell(
  p_client_id  uuid,
  p_goal_id    uuid,
  p_cell_index integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := auth.uid();
  v_params jsonb;
  v_goal   public.goals;
  v_cell   public.savings_challenge_cells;
  v_after  integer;
  v_saved  bigint;
  v_result jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'Missing request id' USING ERRCODE = 'PT400';
  END IF;
  v_params := jsonb_build_object('goal_id', p_goal_id, 'cell', p_cell_index);

  PERFORM public.mp_sc_lock(v_uid);
  v_goal := public.mp_sc_goal(v_uid, p_goal_id);

  PERFORM 1 FROM public.savings_challenge_requests r WHERE r.user_id = v_uid AND r.client_id = p_client_id;
  IF FOUND THEN
    RETURN public.mp_sc_claim(v_uid, p_client_id, 'undo', v_params);
  END IF;

  IF NOT v_goal.is_active OR v_goal.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'This challenge is archived' USING ERRCODE = 'PT400';
  END IF;
  SELECT * INTO v_cell FROM public.savings_challenge_cells c
   WHERE c.goal_id = p_goal_id AND c.cell_index = p_cell_index;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That cell isn''t part of this challenge' USING ERRCODE = 'PT400';
  END IF;

  PERFORM public.mp_sc_claim(v_uid, p_client_id, 'undo', v_params);

  IF v_cell.completed_at IS NOT NULL THEN
    INSERT INTO public.savings_challenge_cell_events (goal_id, user_id, cell_index, action, amount_paise, contribution_id, saved_on, note)
    VALUES (p_goal_id, v_uid, p_cell_index, 'undo', v_cell.amount_paise, v_cell.contribution_id, v_cell.saved_on, v_cell.note);
    UPDATE public.savings_challenge_cells c
       SET completed_at = NULL, saved_on = NULL, note = NULL, contribution_id = NULL
     WHERE c.id = v_cell.id;
    IF v_cell.contribution_id IS NOT NULL THEN
      PERFORM set_config('mp.savings_challenge', 'on', true);
      DELETE FROM public.goal_contributions gc WHERE gc.id = v_cell.contribution_id AND gc.user_id = v_uid;
      PERFORM set_config('mp.savings_challenge', 'off', true);
    END IF;
  END IF;

  v_goal := public.mp_sc_resync(p_goal_id);
  SELECT count(*), coalesce(sum(c.amount_paise), 0) INTO v_after, v_saved
    FROM public.savings_challenge_cells c WHERE c.goal_id = p_goal_id AND c.completed_at IS NOT NULL;

  v_result := jsonb_build_object(
    'goal_id', p_goal_id, 'cell_index', p_cell_index, 'undone', v_cell.completed_at IS NOT NULL,
    'removed_contribution_id', v_cell.contribution_id,
    'completed_after', v_after, 'saved_paise', v_saved, 'current_saved', v_goal.current_saved);
  UPDATE public.savings_challenge_requests SET result = v_result WHERE user_id = v_uid AND client_id = p_client_id;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$fn$;


-- ── 8. Settings, pace, reminders, archive ──────────────────────────────────
-- Plain "set these fields" (no request id needed: repeating it changes nothing).
-- Keys: name, cells_per_week, target_date (null clears), reminder_enabled,
-- reminder_time, reminder_days, reminder_tz, weekly_summary_enabled, archived.
CREATE OR REPLACE FUNCTION public.mp_challenge_update(p_goal_id uuid, p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid  uuid := auth.uid();
  v_goal public.goals;
  v_name text;
  v_pw   integer;
  v_td   date;
  v_tz   text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'Nothing to change' USING ERRCODE = 'PT400';
  END IF;
  PERFORM public.mp_sc_lock(v_uid);
  v_goal := public.mp_sc_goal(v_uid, p_goal_id);

  v_name := CASE WHEN p_patch ? 'name' THEN btrim(coalesce(p_patch->>'name', '')) ELSE v_goal.name END;
  IF v_name = '' OR char_length(v_name) > 80 THEN
    RAISE EXCEPTION 'Give the challenge a name (up to 80 characters)' USING ERRCODE = 'PT400';
  END IF;
  v_pw := CASE WHEN p_patch ? 'cells_per_week' THEN (p_patch->>'cells_per_week')::integer ELSE v_goal.cells_per_week END;
  IF v_pw IS NULL OR v_pw < 1 OR v_pw > 14 THEN
    RAISE EXCEPTION 'Choose between 1 and 14 cells a week' USING ERRCODE = 'PT400';
  END IF;
  v_td := CASE WHEN p_patch ? 'target_date' THEN (p_patch->>'target_date')::date ELSE v_goal.target_date END;
  IF v_td IS NOT NULL AND v_td <= v_goal.challenge_start_date THEN
    RAISE EXCEPTION 'The target date must be after the start date' USING ERRCODE = 'PT400';
  END IF;
  v_tz := CASE WHEN p_patch ? 'reminder_tz' THEN p_patch->>'reminder_tz' ELSE v_goal.reminder_tz END;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = v_tz) THEN
    v_tz := 'Asia/Kolkata';
  END IF;

  PERFORM set_config('mp.savings_challenge', 'on', true);
  UPDATE public.goals g SET
    name                   = v_name,
    cells_per_week         = v_pw,
    monthly_target         = public.mp_sc_monthly_target(round(g.goal_amount * 100)::bigint, g.challenge_cell_count, v_pw),
    target_date            = v_td,
    reminder_enabled       = CASE WHEN p_patch ? 'reminder_enabled' THEN (p_patch->>'reminder_enabled')::boolean ELSE g.reminder_enabled END,
    reminder_time          = CASE WHEN p_patch ? 'reminder_time' THEN (p_patch->>'reminder_time')::time ELSE g.reminder_time END,
    reminder_days          = CASE WHEN p_patch ? 'reminder_days'
                                  THEN ARRAY(SELECT DISTINCT (x)::smallint FROM jsonb_array_elements_text(p_patch->'reminder_days') AS x ORDER BY 1)
                                  ELSE g.reminder_days END,
    reminder_tz            = v_tz,
    weekly_summary_enabled = CASE WHEN p_patch ? 'weekly_summary_enabled' THEN (p_patch->>'weekly_summary_enabled')::boolean ELSE g.weekly_summary_enabled END,
    is_active              = CASE WHEN p_patch ? 'archived' THEN NOT (p_patch->>'archived')::boolean ELSE g.is_active END,
    archived_at            = CASE WHEN p_patch ? 'archived'
                                  THEN CASE WHEN (p_patch->>'archived')::boolean THEN coalesce(g.archived_at, now()) ELSE NULL END
                                  ELSE g.archived_at END
  WHERE g.id = p_goal_id
  RETURNING * INTO v_goal;
  PERFORM set_config('mp.savings_challenge', 'off', true);

  RETURN jsonb_build_object('goal', to_jsonb(v_goal));
END;
$fn$;


-- ── 9. Grants ──────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.mp_guard_challenge_goal(),
  public.mp_guard_challenge_contribution(),
  public.mp_sc_lock(uuid),
  public.mp_sc_goal(uuid, uuid),
  public.mp_sc_claim(uuid, uuid, text, jsonb),
  public.mp_sc_resync(uuid),
  public.mp_sc_monthly_target(bigint, integer, integer),
  public.mp_challenge_create(uuid, text, bigint, bigint, integer, integer, date, date, boolean, time, smallint[], text, boolean),
  public.mp_challenge_complete_cells(uuid, uuid, integer[], date, text),
  public.mp_challenge_undo_cell(uuid, uuid, integer),
  public.mp_challenge_update(uuid, jsonb)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.mp_challenge_create(uuid, text, bigint, bigint, integer, integer, date, date, boolean, time, smallint[], text, boolean),
  public.mp_challenge_complete_cells(uuid, uuid, integer[], date, text),
  public.mp_challenge_undo_cell(uuid, uuid, integer),
  public.mp_challenge_update(uuid, jsonb)
TO authenticated;
-- Trigger functions run as the row-writing role.
GRANT EXECUTE ON FUNCTION
  public.mp_guard_challenge_goal(),
  public.mp_guard_challenge_contribution()
TO authenticated;

GRANT SELECT ON public.savings_challenge_cells, public.savings_challenge_cell_events, public.savings_challenge_requests TO authenticated;

COMMIT;
