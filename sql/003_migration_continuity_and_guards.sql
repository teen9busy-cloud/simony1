-- Simony 1.0 Stage 2: Migration Idempotency, Trigger Guards & Cross-Region Transfer Continuity RLS

-- 1. Add legacy_uid & migration_batch_id columns + partial UNIQUE indexes for 100% idempotent ETL
ALTER TABLE public.form_records ADD COLUMN IF NOT EXISTS legacy_uid text NULL;
ALTER TABLE public.simple_tests ADD COLUMN IF NOT EXISTS legacy_uid text NULL;
ALTER TABLE public.comp_tests ADD COLUMN IF NOT EXISTS legacy_uid text NULL;
ALTER TABLE public.form_records ADD COLUMN IF NOT EXISTS migration_batch_id text NULL;
ALTER TABLE public.simple_tests ADD COLUMN IF NOT EXISTS migration_batch_id text NULL;
ALTER TABLE public.comp_tests ADD COLUMN IF NOT EXISTS migration_batch_id text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_form_records_legacy_uid
  ON public.form_records (legacy_uid) WHERE legacy_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_simple_tests_legacy_uid
  ON public.simple_tests (legacy_uid) WHERE legacy_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_comp_tests_legacy_uid
  ON public.comp_tests (legacy_uid) WHERE legacy_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_simple_tests_client_id ON public.simple_tests (client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_comp_tests_client_id ON public.comp_tests (client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_file_objects_client_id ON public.file_objects (client_id) WHERE client_id IS NOT NULL;

-- 2. Harden private.log_changes() & private.notify_highrisk_simple_test() for safe bulk migration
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
  IF current_setting('app.bulk_backfill', true) = 'on'
     OR current_setting('app.migration', true) = 'on' THEN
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

CREATE OR REPLACE FUNCTION private.notify_highrisk_simple_test()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE v_secret text;
BEGIN
  IF current_setting('app.bulk_backfill', true) = 'on'
     OR current_setting('app.migration', true) = 'on'
     OR (NEW.tested_at IS NOT NULL AND NEW.tested_at < (now() - interval '7 days')) THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.ptsd_score, 0) < 6 AND COALESCE(NEW.dep_score, 0) < 3 AND COALESCE(NEW.suicide_risk, 0) < 1 THEN
    RETURN NEW;
  END IF;
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'highrisk_trigger_secret' LIMIT 1;
  IF v_secret IS NULL OR v_secret = '' THEN RETURN NEW; END IF;
  PERFORM net.http_post(
    url := 'https://jrpbdhhnyyjsuohnvapu.supabase.co/functions/v1/highrisk-alert',
    body := jsonb_build_object('type', TG_OP, 'table', TG_TABLE_NAME, 'schema', TG_TABLE_SCHEMA, 'record', to_jsonb(NEW)),
    params := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', v_secret),
    timeout_milliseconds := 5000
  );
  RETURN NEW;
END;
$function$;

-- 3. Transfer-continuity SELECT RLS for simple_tests, comp_tests, file_objects (matches p_records_read)
DROP POLICY IF EXISTS "p_simple_select" ON public.simple_tests;
CREATE POLICY "p_simple_select" ON public.simple_tests FOR SELECT TO authenticated
USING (
  (SELECT private.my_role()) = 'super_admin'
  OR region_id IN (SELECT private.accessible_regions())
  OR (
    (SELECT private.client_history_visible())
    AND client_id IS NOT NULL
    AND client_id IN (
      SELECT c.id FROM public.clients c
      WHERE c.region_id IN (SELECT private.accessible_regions())
    )
  )
);

DROP POLICY IF EXISTS "p_comp_select" ON public.comp_tests;
CREATE POLICY "p_comp_select" ON public.comp_tests FOR SELECT TO authenticated
USING (
  (SELECT private.my_role()) = 'super_admin'
  OR region_id IN (SELECT private.accessible_regions())
  OR (
    (SELECT private.client_history_visible())
    AND client_id IS NOT NULL
    AND client_id IN (
      SELECT c.id FROM public.clients c
      WHERE c.region_id IN (SELECT private.accessible_regions())
    )
  )
);

DROP POLICY IF EXISTS "p_fo_select" ON public.file_objects;
CREATE POLICY "p_fo_select" ON public.file_objects FOR SELECT TO authenticated
USING (
  (SELECT private.my_role()) = 'super_admin'
  OR owner_id = (SELECT private.my_user_id())
  OR (region_id IS NOT NULL AND region_id IN (SELECT private.accessible_regions()))
  OR (
    (SELECT private.client_history_visible())
    AND client_id IS NOT NULL
    AND client_id IN (
      SELECT c.id FROM public.clients c
      WHERE c.region_id IN (SELECT private.accessible_regions())
    )
  )
);
