LOCK TABLE public.codebase_indexes, public.codebase_chunks,
  public.codebase_scan_jobs, public.codebase_scan_settings IN ACCESS EXCLUSIVE MODE;

DELETE FROM public.codebase_scan_jobs;
DELETE FROM public.codebase_indexes;

CREATE TABLE public.codebase_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_app_id uuid NOT NULL REFERENCES public.company_target_applications(id),
  name text NOT NULL,
  folder_name text NOT NULL,
  file_count integer NOT NULL,
  chunk_count integer NOT NULL,
  scanned_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_app_id, id)
);

CREATE UNIQUE INDEX codebase_sources_name_idx
  ON public.codebase_sources (target_app_id, lower(name));

ALTER TABLE public.codebase_chunks ADD COLUMN source_id uuid NOT NULL;
ALTER TABLE public.codebase_chunks
  ADD CONSTRAINT codebase_chunks_source_fkey FOREIGN KEY (target_app_id, source_id)
  REFERENCES public.codebase_sources(target_app_id, id) ON DELETE CASCADE;
CREATE INDEX codebase_chunks_source_idx ON public.codebase_chunks(target_app_id, source_id);

ALTER TABLE public.codebase_scan_jobs
  ADD COLUMN source_label text,
  ADD COLUMN folder_name text;
