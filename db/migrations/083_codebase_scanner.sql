INSERT INTO public.modules (key, name, href, sort_order, parent_key)
VALUES (18, 'Codebase Scanner', '/control-panel/administration/codebase-scanner', 55, 2);

CREATE TABLE public.codebase_indexes (
  company_id uuid NOT NULL REFERENCES public.companies(id),
  target_app_id uuid NOT NULL REFERENCES public.company_target_applications(id),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  source_names jsonb NOT NULL,
  file_count integer NOT NULL,
  chunk_count integer NOT NULL,
  embedding_provider text NOT NULL,
  embedding_model text NOT NULL,
  embedding_dimension integer NOT NULL,
  scanned_at timestamptz NOT NULL DEFAULT now(),
  scanned_by uuid NOT NULL REFERENCES public.users(id),
  PRIMARY KEY (company_id, target_app_id)
);

CREATE TABLE public.codebase_chunks (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL,
  target_app_id uuid NOT NULL,
  source_name text NOT NULL,
  file_path text NOT NULL,
  start_line integer NOT NULL,
  end_line integer NOT NULL,
  content text NOT NULL,
  embedding public.vector NOT NULL,
  FOREIGN KEY (company_id, target_app_id)
    REFERENCES public.codebase_indexes(company_id, target_app_id) ON DELETE CASCADE
);

CREATE INDEX codebase_chunks_scope_idx ON public.codebase_chunks(company_id, target_app_id);
CREATE INDEX codebase_chunks_text_idx ON public.codebase_chunks USING gin (to_tsvector('simple', content));

CREATE TABLE public.codebase_scan_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id),
  target_app_id uuid NOT NULL REFERENCES public.company_target_applications(id),
  requested_by uuid NOT NULL REFERENCES public.users(id),
  status text NOT NULL CHECK (status IN ('uploading', 'queued', 'scanning', 'completed', 'failed', 'cancelled')),
  initial_revision uuid,
  local_sources jsonb NOT NULL,
  shared_folders jsonb NOT NULL,
  uploaded_files integer NOT NULL DEFAULT 0,
  uploaded_bytes bigint NOT NULL DEFAULT 0,
  processed_files integer NOT NULL DEFAULT 0,
  chunk_count integer NOT NULL DEFAULT 0,
  error_message text,
  lease_token uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE UNIQUE INDEX codebase_scan_jobs_active_idx ON public.codebase_scan_jobs(company_id, target_app_id)
  WHERE status IN ('uploading', 'queued', 'scanning');
CREATE INDEX codebase_scan_jobs_queue_idx ON public.codebase_scan_jobs(status, updated_at);

CREATE TABLE public.codebase_scan_files (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.codebase_scan_jobs(id) ON DELETE CASCADE,
  source_name text NOT NULL,
  file_path text NOT NULL,
  content bytea NOT NULL,
  UNIQUE (job_id, source_name, file_path)
);

CREATE TABLE public.codebase_scan_chunks (
  job_id uuid NOT NULL REFERENCES public.codebase_scan_jobs(id) ON DELETE CASCADE,
  source_name text NOT NULL,
  file_path text NOT NULL,
  start_line integer NOT NULL,
  end_line integer NOT NULL,
  content text NOT NULL,
  embedding public.vector NOT NULL
);

CREATE INDEX codebase_scan_files_job_idx ON public.codebase_scan_files(job_id, id);
CREATE INDEX codebase_scan_chunks_job_idx ON public.codebase_scan_chunks(job_id);
