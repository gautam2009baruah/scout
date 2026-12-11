LOCK TABLE public.codebase_indexes, public.codebase_chunks,
  public.codebase_scan_jobs, public.codebase_scan_settings IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT company_id, target_app_id FROM public.codebase_indexes
      UNION ALL SELECT company_id, target_app_id FROM public.codebase_chunks
      UNION ALL SELECT company_id, target_app_id FROM public.codebase_scan_jobs
      UNION ALL SELECT company_id, target_app_id FROM public.codebase_scan_settings
    ) scoped
    JOIN public.company_target_applications app ON app.id = scoped.target_app_id
    WHERE scoped.company_id <> app.company_id
  ) THEN
    RAISE EXCEPTION 'Codebase data ownership does not match its target application. Correct ownership before migrating.';
  END IF;
END;
$$;

ALTER TABLE public.codebase_chunks DROP CONSTRAINT codebase_chunks_company_id_target_app_id_fkey;
ALTER TABLE public.codebase_indexes DROP CONSTRAINT codebase_indexes_pkey;
ALTER TABLE public.codebase_scan_settings DROP CONSTRAINT codebase_scan_settings_pkey;
DROP INDEX public.codebase_chunks_scope_idx;
DROP INDEX public.codebase_scan_jobs_active_idx;

ALTER TABLE public.codebase_chunks DROP COLUMN company_id;
ALTER TABLE public.codebase_indexes DROP COLUMN company_id;
ALTER TABLE public.codebase_scan_jobs DROP COLUMN company_id;
ALTER TABLE public.codebase_scan_settings DROP COLUMN company_id;

ALTER TABLE public.codebase_indexes ADD PRIMARY KEY (target_app_id);
ALTER TABLE public.codebase_scan_settings ADD PRIMARY KEY (target_app_id);
ALTER TABLE public.codebase_chunks
  ADD CONSTRAINT codebase_chunks_target_app_id_fkey FOREIGN KEY (target_app_id)
  REFERENCES public.codebase_indexes(target_app_id) ON DELETE CASCADE;

CREATE INDEX codebase_chunks_scope_idx ON public.codebase_chunks(target_app_id);
CREATE UNIQUE INDEX codebase_scan_jobs_active_idx ON public.codebase_scan_jobs(target_app_id)
  WHERE status IN ('uploading', 'queued', 'scanning');
