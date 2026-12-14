ALTER TABLE public.codebase_sources
  ADD COLUMN method text NOT NULL DEFAULT 'upload'
  CHECK (method IN ('upload', 'direct', 'agent'));
