CREATE TABLE dispatch_jobs (
  order_id text PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispatch_jobs_ready_idx ON dispatch_jobs(available_at) WHERE locked_until IS NULL;
