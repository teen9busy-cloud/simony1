-- Simony 1.0 P0/P1 Hardening Patch (v_cycle_progress numerator cap, recursive auto-assign, cycle status transition guard)

-- 1. Fix auto_assign_cycle_id to walk full region hierarchy cleanly
CREATE OR REPLACE FUNCTION private.auto_assign_cycle_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_date date;
  v_cycle_id uuid;
BEGIN
  IF NEW.cycle_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_date := (COALESCE(NEW.created_at, now()) AT TIME ZONE 'Asia/Seoul')::date;

  WITH RECURSIVE anc AS (
    SELECT r.id, r.parent_id, 0 AS depth
    FROM public.regions r
    WHERE r.id = NEW.region_id
    UNION ALL
    SELECT p.id, p.parent_id, anc.depth + 1
    FROM public.regions p
    JOIN anc ON anc.parent_id = p.id
    WHERE anc.depth < 8
  )
  SELECT c.id INTO v_cycle_id
  FROM public.program_cycles c
  LEFT JOIN anc ON anc.id = c.region_id
  WHERE c.status IN ('active', 'closing')
    AND daterange(c.start_date, c.end_date, '[]') @> v_date
    AND (c.region_id IS NULL OR anc.id IS NOT NULL)
  ORDER BY (c.region_id IS NULL) ASC, COALESCE(anc.depth, 99) ASC, c.start_date DESC
  LIMIT 1;

  NEW.cycle_id := v_cycle_id;
  RETURN NEW;
END;
$function$;

-- 2. Harden cycle status transition guard (prevent reopening closed/archived cycles without service_role + enforce close path)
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
        OR NEW.program_key IS DISTINCT FROM OLD.program_key
        OR (NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'closed' AND NEW.status = 'archived')) THEN
        RAISE EXCEPTION 'CYCLE_CONFIG_LOCKED: 마감된 과업의 상태·기간·권역·구분 코드는 변경할 수 없습니다.';
      END IF;
    END IF;
  END IF;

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

-- 3. Cap counseled_members to active cycle_members in v_cycle_progress & svc_close_cycle so rate <= 100%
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
     JOIN public.cycle_members cm ON cm.cycle_id = fr.cycle_id AND cm.client_id = fr.client_id AND cm.status = 'active'
    WHERE fr.cycle_id = c.id
      AND fr.client_id IS NOT NULL
      AND COALESCE(f.links_client, true) = true
      AND COALESCE(f.manager_only, false) = false) AS counseled_members,
  (SELECT count(*)::int FROM public.form_records fr WHERE fr.cycle_id = c.id) AS total_records
FROM public.program_cycles c;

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
    JOIN public.cycle_members cm ON cm.cycle_id = fr.cycle_id AND cm.client_id = fr.client_id AND cm.status = 'active'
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
