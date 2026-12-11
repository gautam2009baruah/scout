CREATE TABLE public.codebase_scan_settings (
  company_id uuid NOT NULL REFERENCES public.companies(id),
  target_app_id uuid NOT NULL REFERENCES public.company_target_applications(id),
  method text NOT NULL CHECK (method IN ('direct', 'agent', 'upload')),
  direct_folders jsonb NOT NULL DEFAULT '[]',
  agent_folders jsonb NOT NULL DEFAULT '[]',
  scout_url text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, target_app_id)
);

ALTER TABLE public.codebase_scan_jobs
  ADD COLUMN method text NOT NULL DEFAULT 'upload' CHECK (method IN ('direct', 'agent', 'upload')),
  ADD COLUMN agent_token_hash text,
  ADD COLUMN agent_token_expires_at timestamptz,
  ADD COLUMN next_batch integer NOT NULL DEFAULT 0,
  ADD COLUMN incoming_chunks integer NOT NULL DEFAULT 0;

CREATE TABLE public.codebase_agent_batches (
  job_id uuid NOT NULL REFERENCES public.codebase_scan_jobs(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  payload_hash text NOT NULL,
  PRIMARY KEY (job_id, sequence)
);

CREATE TABLE public.codebase_agent_chunks (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.codebase_scan_jobs(id) ON DELETE CASCADE,
  source_name text NOT NULL,
  file_path text NOT NULL,
  start_line integer NOT NULL,
  end_line integer NOT NULL,
  content text NOT NULL
);
CREATE INDEX codebase_agent_chunks_job_idx ON public.codebase_agent_chunks(job_id, id);
