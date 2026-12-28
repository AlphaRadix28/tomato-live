ALTER TABLE dispatch_jobs
  ADD COLUMN failure_count integer NOT NULL DEFAULT 0,
  ADD COLUMN first_failed_at timestamptz;
CREATE INDEX dispatch_failures ON dispatch_jobs(first_failed_at) WHERE first_failed_at IS NOT NULL;
