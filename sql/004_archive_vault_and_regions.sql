-- Simony 1.0 Stage 3 (Phase A): Add 중구본 -> 소방청 region, deactivate 진해소방서 department,
-- and enrich file_objects + RLS for Regional Archive Vault (보관함)

-- 1. Create '소방청' region under '중구본' (for 339 clients & 362 counseling records in 0.5)
INSERT INTO public.regions (name, parent_id, sort_order)
SELECT '소방청', p.id, 5
FROM public.regions p
WHERE p.name = '중구본' AND p.parent_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.regions c WHERE c.parent_id = p.id AND c.name = '소방청'
  );

-- 2. Deactivate legacy '진해소방서' department entry (0 clients in 0.5 & 1.0; merged into 창원소방본부)
UPDATE public.departments
SET is_active = false
WHERE name = '진해소방서'
  AND region_id = (SELECT id FROM public.regions WHERE name = '창원소방' AND parent_id IS NULL LIMIT 1);

-- 3. Enrich file_objects for Archive Vault (보관함) browsing, search, deduplication & compression tracking
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS hq_name text NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS source_folder text NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS link_status text NOT NULL DEFAULT 'linked';
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS record_id uuid NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS comp_test_id uuid NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS legacy_drive_id text NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS orig_bytes integer NULL;
ALTER TABLE public.file_objects ADD COLUMN IF NOT EXISTS notes text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'file_objects_link_status_check'
  ) THEN
    ALTER TABLE public.file_objects
      ADD CONSTRAINT file_objects_link_status_check
      CHECK (link_status IN ('linked', 'unlinked', 'matched'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_file_objects_legacy_drive_id
  ON public.file_objects (legacy_drive_id) WHERE legacy_drive_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_file_objects_region_bucket
  ON public.file_objects (region_id, bucket_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_file_objects_link_status
  ON public.file_objects (link_status, bucket_type, created_at DESC);

-- 4. Tighten file_objects RLS:
--    - super_admin: full access (including region_id IS NULL uncategorized archive files)
--    - manager: own accessible regions subtree (never region_id IS NULL; archive stays strictly scoped by region_id)
--    - counselor: blocked from 'archive' bucket_type; retains clinical/own access for non-archive rows
DROP POLICY IF EXISTS "p_fo_select" ON public.file_objects;
CREATE POLICY "p_fo_select" ON public.file_objects FOR SELECT TO authenticated
USING (
  (SELECT private.my_role()) = 'super_admin'
  OR (
    (SELECT private.my_role()) IN ('manager', 'counselor')
    AND (bucket_type <> 'archive' OR (SELECT private.my_role()) = 'manager')
    AND (
      owner_id = (SELECT private.my_user_id())
      OR (region_id IS NOT NULL AND region_id IN (SELECT private.accessible_regions()))
      OR (
        bucket_type <> 'archive'
        AND (SELECT private.client_history_visible())
        AND client_id IS NOT NULL
        AND client_id IN (
          SELECT c.id FROM public.clients c
          WHERE c.region_id IN (SELECT private.accessible_regions())
        )
      )
    )
  )
);
