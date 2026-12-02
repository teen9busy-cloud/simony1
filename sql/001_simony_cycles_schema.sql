-- Simony 1.0 Multi-Year Program Cycles, Security & R2 Registry Schema (Expand-Phase, Zero-Loss)
-- Target: simony-v1 (jrpbdhhnyyjsuohnvapu, ap-northeast-2)

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

-- 1. Ensure public.users has auth-hardening columns (existing 5 users stay must_change_password = false)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS temp_password_expires_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS password_changed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS failed_login_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS is_demo boolean NOT NULL DEFAULT false;

-- 2. Program Cycles Master (single-tenant Simony 1.0: region_id NULL = all regions, or regional override)
CREATE TABLE IF NOT EXISTS public.program_cycles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region_id uuid NULL REFERENCES public.regions(id),
  program_key text NOT NULL DEFAULT 'default',
  name text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'closing', 'closed', 'archived')),
  grace_until date NULL,
  unlock_until timestamptz NULL,
  unlock_reason text NULL,
  targets jsonb NOT NULL DEFAULT '{"screening_pct":100,"indepth_min":4,"session_scope":"cycle"}'::jsonb,
  final_stats jsonb NULL,
  closed_at timestamptz NULL,
  closed_by uuid NULL REFERENCES public.users(id),
  created_by uuid NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  EXCLUDE USING gist (
    (COALESCE(region_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    program_key WITH =,
    daterange(start_date, end_date, '[]') WITH &&
  ) WHERE (status IN ('draft', 'active', 'closing'))
);

CREATE INDEX IF NOT EXISTS idx_program_cycles_status_dates
  ON public.program_cycles (status, start_date DESC, end_date DESC);

-- 3. Cycle Members Snapshot (preserves yearly denominator & carry-over flags)
CREATE TABLE IF NOT EXISTS public.cycle_members (
  cycle_id uuid NOT NULL REFERENCES public.program_cycles(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id),
  region_id uuid NOT NULL REFERENCES public.regions(id),
  dept_snapshot text NULL,
  station_snapshot text NULL,
  joined_on date NULL,
  left_on date NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'transferred', 'retired', 'excluded')),
  carried_over boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cycle_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_cycle_members_region ON public.cycle_members (cycle_id, region_id, status);
CREATE INDEX IF NOT EXISTS idx_cycle_members_client ON public.cycle_members (client_id);

-- 4. R2 & Legacy Storage File Objects Registry
CREATE TABLE IF NOT EXISTS public.file_objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_id uuid NULL REFERENCES public.program_cycles(id),
  client_id uuid NULL REFERENCES public.clients(id),
  region_id uuid NULL REFERENCES public.regions(id),
  owner_id uuid NULL REFERENCES public.users(id),
  bucket_type text NOT NULL DEFAULT 'report'
    CHECK (bucket_type IN ('report', 'board', 'comp_test', 'template', 'archive', 'other')),
  r2_key text NOT NULL UNIQUE,
  legacy_bucket text NULL,
  legacy_path text NULL,
  original_name text NULL,
  mime_type text NULL,
  bytes integer NOT NULL DEFAULT 0,
  sha256 text NULL,
  archived_at timestamptz NULL,
  archive_batch_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_file_objects_cycle ON public.file_objects (cycle_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_file_objects_client ON public.file_objects (client_id);
CREATE INDEX IF NOT EXISTS idx_file_objects_legacy ON public.file_objects (legacy_bucket, legacy_path);
CREATE INDEX IF NOT EXISTS idx_file_objects_owner ON public.file_objects (owner_id);

-- 5. Worker Rate Limit Table (service_role only)
CREATE TABLE IF NOT EXISTS public.public_rate_limits (
  rate_key text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  hit_count integer NOT NULL DEFAULT 1
);

-- 6. Add nullable cycle_id to clinical/test/trash tables (Expand phase: keeps old UI compatible)
ALTER TABLE public.form_records
  ADD COLUMN IF NOT EXISTS cycle_id uuid NULL REFERENCES public.program_cycles(id);
ALTER TABLE public.deleted_records
  ADD COLUMN IF NOT EXISTS cycle_id uuid NULL REFERENCES public.program_cycles(id);
ALTER TABLE public.simple_tests
  ADD COLUMN IF NOT EXISTS cycle_id uuid NULL REFERENCES public.program_cycles(id);
ALTER TABLE public.comp_tests
  ADD COLUMN IF NOT EXISTS cycle_id uuid NULL REFERENCES public.program_cycles(id);
ALTER TABLE public.survey_responses
  ADD COLUMN IF NOT EXISTS cycle_id uuid NULL REFERENCES public.program_cycles(id);

CREATE INDEX IF NOT EXISTS idx_form_records_cycle_client ON public.form_records (cycle_id, client_id);
CREATE INDEX IF NOT EXISTS idx_form_records_cycle_region ON public.form_records (cycle_id, region_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_simple_tests_cycle_client ON public.simple_tests (cycle_id, client_id);
CREATE INDEX IF NOT EXISTS idx_comp_tests_cycle_client ON public.comp_tests (cycle_id, client_id);
CREATE INDEX IF NOT EXISTS idx_survey_responses_cycle ON public.survey_responses (cycle_id, region_id);

-- 7. Update private.log_changes() to allow clean bulk backfill suppression via GUC
CREATE OR REPLACE FUNCTION private.log_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  a record; b_row jsonb; a_row jsonb; diffs jsonb := '[]'::jsonb;
  k text; v_before text; v_after text;
  skip_keys text[] := ARRAY['updated_at','last_synced_at','created_at'];
  rec_id uuid; sum_txt text; data_before jsonb; data_after jsonb; dk text;
BEGIN
  IF current_setting('app.bulk_backfill', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT * INTO a FROM private.current_actor();
  IF TG_OP = 'DELETE' THEN b_row := to_jsonb(OLD); a_row := NULL; rec_id := OLD.id;
  ELSIF TG_OP = 'INSERT' THEN b_row := NULL; a_row := to_jsonb(NEW); rec_id := NEW.id;
  ELSE b_row := to_jsonb(OLD); a_row := to_jsonb(NEW); rec_id := NEW.id;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT jsonb_object_keys(a_row) LOOP
      IF k = ANY(skip_keys) THEN CONTINUE; END IF;
      v_before := b_row ->> k; v_after := a_row ->> k;
      IF v_before IS DISTINCT FROM v_after THEN
        IF k = 'data' THEN
          data_before := COALESCE(b_row -> 'data', '{}'::jsonb);
          data_after  := COALESCE(a_row -> 'data', '{}'::jsonb);
          FOR dk IN SELECT key FROM jsonb_each(data_after) UNION SELECT key FROM jsonb_each(data_before) LOOP
            IF (data_before ->> dk) IS DISTINCT FROM (data_after ->> dk) THEN
              diffs := diffs || jsonb_build_object('field', 'data.' || dk, 'before', data_before ->> dk, 'after', data_after ->> dk);
            END IF;
          END LOOP;
        ELSE
          diffs := diffs || jsonb_build_object('field', k, 'before', v_before, 'after', v_after);
        END IF;
      END IF;
    END LOOP;
    IF jsonb_array_length(diffs) = 0 THEN RETURN NEW; END IF;
  END IF;

  sum_txt := CASE TG_OP WHEN 'INSERT' THEN '새로 만듦' WHEN 'DELETE' THEN '지움' ELSE jsonb_array_length(diffs) || '개 항목 수정' END;
  IF TG_TABLE_NAME = 'clients' THEN
    sum_txt := COALESCE((CASE WHEN TG_OP='DELETE' THEN b_row->>'name' ELSE a_row->>'name' END), '내담자') || ' — ' || sum_txt;
  ELSIF TG_TABLE_NAME = 'form_records' THEN
    sum_txt := COALESCE((CASE WHEN TG_OP='DELETE' THEN b_row->>'client_name' ELSE a_row->>'client_name' END), '기록') || ' — ' || sum_txt;
  END IF;

  INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_name, actor_role, actor_email, summary, changes, before_row, after_row)
  VALUES (TG_TABLE_NAME, rec_id, lower(TG_OP), a.id, COALESCE(a.name, '시스템'), COALESCE(a.role, 'system'), a.email, sum_txt, diffs, b_row, a_row);

  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;

-- 8. Auto-assign cycle_id on INSERT when legacy UI/client omits cycle_id
CREATE OR REPLACE FUNCTION private.auto_assign_cycle_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_date date;
  v_cycle_id uuid;
  v_root_region uuid;
BEGIN
  IF NEW.cycle_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_date := (COALESCE(NEW.created_at, now()) AT TIME ZONE 'Asia/Seoul')::date;

  -- Resolve top-level parent region if region_id provided
  IF NEW.region_id IS NOT NULL THEN
    SELECT COALESCE(parent_id, id) INTO v_root_region FROM public.regions WHERE id = NEW.region_id LIMIT 1;
  END IF;

  SELECT c.id INTO v_cycle_id
  FROM public.program_cycles c
  WHERE c.status IN ('active', 'closing')
    AND daterange(c.start_date, c.end_date, '[]') @> v_date
    AND (c.region_id IS NULL OR c.region_id = NEW.region_id OR c.region_id = v_root_region)
  ORDER BY (c.region_id IS NULL) ASC, c.start_date DESC
  LIMIT 1;

  NEW.cycle_id := v_cycle_id;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_auto_cycle_form_records ON public.form_records;
CREATE TRIGGER trg_auto_cycle_form_records
  BEFORE INSERT ON public.form_records
  FOR EACH ROW EXECUTE FUNCTION private.auto_assign_cycle_id();

DROP TRIGGER IF EXISTS trg_auto_cycle_simple_tests ON public.simple_tests;
CREATE TRIGGER trg_auto_cycle_simple_tests
  BEFORE INSERT ON public.simple_tests
  FOR EACH ROW EXECUTE FUNCTION private.auto_assign_cycle_id();

DROP TRIGGER IF EXISTS trg_auto_cycle_comp_tests ON public.comp_tests;
CREATE TRIGGER trg_auto_cycle_comp_tests
  BEFORE INSERT ON public.comp_tests
  FOR EACH ROW EXECUTE FUNCTION private.auto_assign_cycle_id();

DROP TRIGGER IF EXISTS trg_auto_cycle_survey_responses ON public.survey_responses;
CREATE TRIGGER trg_auto_cycle_survey_responses
  BEFORE INSERT ON public.survey_responses
  FOR EACH ROW EXECUTE FUNCTION private.auto_assign_cycle_id();

-- 9. Cycle Config & Overlap Guard (fixes global NULL vs regional overlap edge case + 72h unlock limit)
CREATE OR REPLACE FUNCTION private.trg_cycle_config_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_conflict uuid;
BEGIN
  NEW.updated_at := now();

  IF NEW.unlock_until IS NOT NULL THEN
    IF NEW.unlock_until > now() + interval '72 hours' THEN
      RAISE EXCEPTION 'UNLOCK_LIMIT: 임시 잠금 해제는 최대 72시간까지만 허용됩니다.';
    END IF;
    IF COALESCE(btrim(NEW.unlock_reason), '') = '' THEN
      RAISE EXCEPTION 'UNLOCK_REASON_REQUIRED: 임시 잠금 해제 사유를 입력해야 합니다.';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status IN ('closed', 'archived') THEN
    IF auth.role() <> 'service_role' THEN
      IF NEW.start_date IS DISTINCT FROM OLD.start_date
        OR NEW.end_date IS DISTINCT FROM OLD.end_date
        OR NEW.region_id IS DISTINCT FROM OLD.region_id
        OR NEW.program_key IS DISTINCT FROM OLD.program_key THEN
        RAISE EXCEPTION 'CYCLE_CONFIG_LOCKED: 마감된 과업의 기간·권역·구분 코드는 변경할 수 없습니다.';
      END IF;
    END IF;
  END IF;

  -- Prevent overlapping global (region_id IS NULL) and regional (region_id IS NOT NULL) cycles of same program_key
  IF NEW.status IN ('draft', 'active', 'closing') THEN
    SELECT c.id INTO v_conflict
    FROM public.program_cycles c
    WHERE c.id <> NEW.id
      AND c.status IN ('draft', 'active', 'closing')
      AND c.program_key = NEW.program_key
      AND daterange(c.start_date, c.end_date, '[]') && daterange(NEW.start_date, NEW.end_date, '[]')
      AND (c.region_id IS NULL OR NEW.region_id IS NULL OR c.region_id = NEW.region_id)
    LIMIT 1;
    IF v_conflict IS NOT NULL THEN
      RAISE EXCEPTION 'CYCLE_OVERLAP: 동일 사업 구분에서 기간이 겹치는 활성/대기 과업이 이미 존재합니다.';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_cycle_config_guard ON public.program_cycles;
CREATE TRIGGER trg_cycle_config_guard
  BEFORE INSERT OR UPDATE ON public.program_cycles
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_config_guard();

-- 10. Closed-Cycle Mutation Lock Trigger
CREATE OR REPLACE FUNCTION private.trg_cycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_cycle_id uuid;
  v_cyc record;
  v_is_service boolean;
BEGIN
  IF current_setting('app.bulk_backfill', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_is_service := (auth.role() = 'service_role');

  IF TG_OP = 'UPDATE' AND NOT v_is_service THEN
    IF NEW.cycle_id IS DISTINCT FROM OLD.cycle_id THEN
      RAISE EXCEPTION 'CYCLE_LOCKED: 기록의 귀속 과업은 직접 변경할 수 없습니다.';
    END IF;
  END IF;

  v_cycle_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.cycle_id ELSE COALESCE(NEW.cycle_id, OLD.cycle_id) END;
  IF v_cycle_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT id, name, status, unlock_until INTO v_cyc
  FROM public.program_cycles WHERE id = v_cycle_id;

  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF v_cyc.status IN ('closed', 'archived') THEN
    IF v_cyc.unlock_until IS NOT NULL AND v_cyc.unlock_until > now() THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'CYCLE_LOCKED: 임시 잠금해제 중에도 마감 과업의 레코드 삭제는 허용되지 않습니다.';
      END IF;
      RETURN COALESCE(NEW, OLD);
    END IF;
    RAISE EXCEPTION 'CYCLE_LOCKED: 마감된 과업(%)은 수정하거나 삭제할 수 없습니다.', v_cyc.name;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

DROP TRIGGER IF EXISTS trg_lock_form_records ON public.form_records;
CREATE TRIGGER trg_lock_form_records
  BEFORE INSERT OR UPDATE OR DELETE ON public.form_records
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_guard();

DROP TRIGGER IF EXISTS trg_lock_simple_tests ON public.simple_tests;
CREATE TRIGGER trg_lock_simple_tests
  BEFORE INSERT OR UPDATE OR DELETE ON public.simple_tests
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_guard();

DROP TRIGGER IF EXISTS trg_lock_comp_tests ON public.comp_tests;
CREATE TRIGGER trg_lock_comp_tests
  BEFORE INSERT OR UPDATE OR DELETE ON public.comp_tests
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_guard();

DROP TRIGGER IF EXISTS trg_lock_cycle_members ON public.cycle_members;
CREATE TRIGGER trg_lock_cycle_members
  BEFORE INSERT OR UPDATE OR DELETE ON public.cycle_members
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_guard();

DROP TRIGGER IF EXISTS trg_lock_survey_responses ON public.survey_responses;
CREATE TRIGGER trg_lock_survey_responses
  BEFORE INSERT OR UPDATE OR DELETE ON public.survey_responses
  FOR EACH ROW EXECUTE FUNCTION private.trg_cycle_guard();

-- 11. Progress View (security_invoker = true so RLS applies per user)
CREATE OR REPLACE VIEW public.v_cycle_progress
WITH (security_invoker = true) AS
SELECT
  c.id AS cycle_id,
  c.region_id,
  c.program_key,
  c.name,
  c.start_date,
  c.end_date,
  c.status,
  (SELECT count(*)::int FROM public.cycle_members m WHERE m.cycle_id = c.id AND m.status = 'active') AS active_members,
  (SELECT count(*)::int FROM public.cycle_members m WHERE m.cycle_id = c.id AND m.carried_over = true) AS carried_over_count,
  (SELECT count(DISTINCT fr.client_id)::int
     FROM public.form_records fr
     JOIN public.forms f ON f.id = fr.form_id
    WHERE fr.cycle_id = c.id
      AND fr.client_id IS NOT NULL
      AND COALESCE(f.links_client, true) = true
      AND COALESCE(f.manager_only, false) = false) AS counseled_members,
  (SELECT count(*)::int FROM public.form_records fr WHERE fr.cycle_id = c.id) AS total_records
FROM public.program_cycles c;

GRANT SELECT ON public.v_cycle_progress TO authenticated, service_role;

-- 12. Service-role Transactional Cycle Close Function
CREATE OR REPLACE FUNCTION public.svc_close_cycle(
  p_cycle_id uuid,
  p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_cyc record;
  v_actor record;
  v_active_members int;
  v_carried_over int;
  v_counseled int;
  v_total_records int;
  v_pct numeric;
  v_stats jsonb;
BEGIN
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  SELECT * INTO v_cyc FROM public.program_cycles WHERE id = p_cycle_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CYCLE_NOT_FOUND';
  END IF;
  IF v_cyc.status NOT IN ('active', 'closing') THEN
    RAISE EXCEPTION 'INVALID_CYCLE_STATUS: 이미 마감되었거나 시작 전인 과업입니다.';
  END IF;

  SELECT id, name, role, email INTO v_actor FROM public.users WHERE id = p_actor_id LIMIT 1;

  SELECT count(*)::int INTO v_active_members
    FROM public.cycle_members WHERE cycle_id = p_cycle_id AND status = 'active';
  SELECT count(*)::int INTO v_carried_over
    FROM public.cycle_members WHERE cycle_id = p_cycle_id AND carried_over = true;
  SELECT count(DISTINCT fr.client_id)::int INTO v_counseled
    FROM public.form_records fr
    JOIN public.forms f ON f.id = fr.form_id
   WHERE fr.cycle_id = p_cycle_id
     AND fr.client_id IS NOT NULL
     AND COALESCE(f.links_client, true) = true
     AND COALESCE(f.manager_only, false) = false;
  SELECT count(*)::int INTO v_total_records
    FROM public.form_records WHERE cycle_id = p_cycle_id;

  v_pct := CASE WHEN v_active_members > 0
    THEN round((v_counseled::numeric / v_active_members::numeric) * 100.0, 1)
    ELSE 0 END;

  v_stats := jsonb_build_object(
    'active_members', v_active_members,
    'counseled_members', v_counseled,
    'screening_pct', v_pct,
    'carried_over_count', v_carried_over,
    'total_records', v_total_records,
    'closed_at', now()
  );

  UPDATE public.program_cycles
     SET status = 'closed',
         final_stats = v_stats,
         closed_at = now(),
         closed_by = p_actor_id,
         unlock_until = NULL,
         unlock_reason = NULL,
         updated_at = now()
   WHERE id = p_cycle_id;

  INSERT INTO public.audit_logs (
    table_name, record_id, action, actor_id, actor_name, actor_role, actor_email, summary, changes
  ) VALUES (
    'program_cycles', p_cycle_id, 'update',
    p_actor_id, COALESCE(v_actor.name, '관리자'), COALESCE(v_actor.role, 'super_admin'), v_actor.email,
    format('과업 마감 확정: %s (대상 %s명, 실시 %s명, %s%%)', v_cyc.name, v_active_members, v_counseled, v_pct),
    jsonb_build_array(jsonb_build_object('field', 'status', 'before', v_cyc.status, 'after', 'closed'))
  );

  RETURN jsonb_build_object('ok', true, 'cycle_id', p_cycle_id, 'final_stats', v_stats);
END;
$function$;

REVOKE ALL ON FUNCTION public.svc_close_cycle(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_close_cycle(uuid, uuid) TO service_role;

-- 13. Service-role Rate Limit RPC
CREATE OR REPLACE FUNCTION public.check_rate_limit(
  p_key text,
  p_max integer,
  p_window_sec integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_now timestamptz := now();
  v_cnt integer;
BEGIN
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  INSERT INTO public.public_rate_limits (rate_key, window_start, hit_count)
  VALUES (p_key, v_now, 1)
  ON CONFLICT (rate_key) DO UPDATE
    SET hit_count = CASE
          WHEN public.public_rate_limits.window_start + make_interval(secs => p_window_sec) < v_now THEN 1
          ELSE public.public_rate_limits.hit_count + 1
        END,
        window_start = CASE
          WHEN public.public_rate_limits.window_start + make_interval(secs => p_window_sec) < v_now THEN v_now
          ELSE public.public_rate_limits.window_start
        END
  RETURNING hit_count INTO v_cnt;

  RETURN v_cnt <= p_max;
END;
$function$;

REVOKE ALL ON FUNCTION public.check_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(text, integer, integer) TO service_role;

-- 14. RLS Enablement on New Tables (immediately closed to anon)
ALTER TABLE public.program_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cycle_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.file_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_rate_limits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_cycles_select ON public.program_cycles;
CREATE POLICY p_cycles_select ON public.program_cycles FOR SELECT TO authenticated
  USING (
    region_id IS NULL
    OR (SELECT private.my_role()) = 'super_admin'
    OR region_id IN (SELECT private.accessible_regions())
  );

DROP POLICY IF EXISTS p_cycles_admin ON public.program_cycles;
CREATE POLICY p_cycles_admin ON public.program_cycles FOR ALL TO authenticated
  USING ((SELECT private.my_role()) = 'super_admin')
  WITH CHECK ((SELECT private.my_role()) = 'super_admin');

DROP POLICY IF EXISTS p_cm_select ON public.cycle_members;
CREATE POLICY p_cm_select ON public.cycle_members FOR SELECT TO authenticated
  USING (
    (SELECT private.my_role()) = 'super_admin'
    OR region_id IN (SELECT private.accessible_regions())
  );

DROP POLICY IF EXISTS p_cm_insert ON public.cycle_members;
CREATE POLICY p_cm_insert ON public.cycle_members FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.my_role()) = 'super_admin'
    OR (
      (SELECT private.my_role()) = 'manager'
      AND region_id IN (SELECT private.accessible_regions())
    )
  );

DROP POLICY IF EXISTS p_cm_update ON public.cycle_members;
CREATE POLICY p_cm_update ON public.cycle_members FOR UPDATE TO authenticated
  USING (
    (SELECT private.my_role()) = 'super_admin'
    OR (
      (SELECT private.my_role()) = 'manager'
      AND region_id IN (SELECT private.accessible_regions())
    )
  )
  WITH CHECK (
    (SELECT private.my_role()) = 'super_admin'
    OR (
      (SELECT private.my_role()) = 'manager'
      AND region_id IN (SELECT private.accessible_regions())
    )
  );

DROP POLICY IF EXISTS p_cm_delete ON public.cycle_members;
CREATE POLICY p_cm_delete ON public.cycle_members FOR DELETE TO authenticated
  USING ((SELECT private.my_role()) = 'super_admin');

DROP POLICY IF EXISTS p_fo_select ON public.file_objects;
CREATE POLICY p_fo_select ON public.file_objects FOR SELECT TO authenticated
  USING (
    (SELECT private.my_role()) = 'super_admin'
    OR owner_id = (SELECT private.my_user_id())
    OR (region_id IS NOT NULL AND region_id IN (SELECT private.accessible_regions()))
  );

-- 15. Idempotent Zero-Loss Seed & Backfill of Existing Production Data (2026 Cycle)
DO $$
DECLARE
  v_2026_id uuid;
  v_rec_cnt int := 0;
  v_st_cnt int := 0;
  v_ct_cnt int := 0;
  v_mem_cnt int := 0;
BEGIN
  PERFORM set_config('app.bulk_backfill', 'on', true);

  SELECT id INTO v_2026_id
  FROM public.program_cycles
  WHERE region_id IS NULL AND program_key = 'default'
    AND start_date = DATE '2026-01-01' AND end_date = DATE '2026-12-31'
  LIMIT 1;

  IF v_2026_id IS NULL THEN
    INSERT INTO public.program_cycles (
      region_id, program_key, name, start_date, end_date, status, targets
    ) VALUES (
      NULL,
      'default',
      '2026년 찾아가는 상담실',
      DATE '2026-01-01',
      DATE '2026-12-31',
      'active',
      '{"screening_pct":100,"indepth_min":4,"session_scope":"cycle"}'::jsonb
    )
    RETURNING id INTO v_2026_id;
  END IF;

  UPDATE public.form_records SET cycle_id = v_2026_id WHERE cycle_id IS NULL;
  GET DIAGNOSTICS v_rec_cnt = ROW_COUNT;

  UPDATE public.deleted_records SET cycle_id = v_2026_id WHERE cycle_id IS NULL;
  UPDATE public.simple_tests SET cycle_id = v_2026_id WHERE cycle_id IS NULL;
  GET DIAGNOSTICS v_st_cnt = ROW_COUNT;

  UPDATE public.comp_tests SET cycle_id = v_2026_id WHERE cycle_id IS NULL;
  GET DIAGNOSTICS v_ct_cnt = ROW_COUNT;

  UPDATE public.survey_responses SET cycle_id = v_2026_id WHERE cycle_id IS NULL;

  INSERT INTO public.cycle_members (
    cycle_id, client_id, region_id, dept_snapshot, joined_on, status, carried_over
  )
  SELECT
    v_2026_id,
    c.id,
    c.region_id,
    NULLIF(btrim(COALESCE(c.extra->>'department', '')), ''),
    COALESCE((c.created_at AT TIME ZONE 'Asia/Seoul')::date, DATE '2026-01-01'),
    CASE WHEN c.status IN ('전출','퇴직') THEN 'retired' ELSE 'active' END,
    false
  FROM public.clients c
  WHERE c.status IN ('재직', '휴직')
  ON CONFLICT (cycle_id, client_id) DO NOTHING;
  GET DIAGNOSTICS v_mem_cnt = ROW_COUNT;

  PERFORM set_config('app.bulk_backfill', 'off', true);

  INSERT INTO public.audit_logs (
    table_name, record_id, action, actor_name, actor_role, summary, changes
  ) VALUES (
    'program_cycles', v_2026_id, 'insert', '시스템', 'system',
    format('2026년 과업 무손실 백필 완료 (명부 %s명, 기록 %s건, 간이검사 %s건, 종합검사 %s건)',
      v_mem_cnt, v_rec_cnt, v_st_cnt, v_ct_cnt),
    jsonb_build_array(jsonb_build_object('field', 'backfill_2026', 'members', v_mem_cnt, 'records', v_rec_cnt))
  );
END $$;
