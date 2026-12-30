-- A row is both an idempotent inbox entry and its run. Only the current epoch can publish.
CREATE TABLE IF NOT EXISTS tiny_runs (
  id uuid PRIMARY KEY,
  inbox_key text UNIQUE NOT NULL,
  task text NOT NULL,
  model text NOT NULL,
  memory text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting','paused','done','failed','cancelled')),
  epoch int NOT NULL DEFAULT 0,
  lease_until timestamptz,
  snapshot text,
  steps int NOT NULL DEFAULT 0,
  approval jsonb,
  decision boolean,
  answer text,
  CHECK ((status = 'running') = (lease_until IS NOT NULL))
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tiny_runs'::regclass
    AND conname='tiny_runs_status_check' AND pg_get_constraintdef(oid) NOT LIKE '%paused%') THEN
    ALTER TABLE tiny_runs DROP CONSTRAINT tiny_runs_status_check;
    ALTER TABLE tiny_runs ADD CONSTRAINT tiny_runs_status_check
      CHECK (status IN ('queued','running','waiting','paused','done','failed','cancelled'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS tiny_sessions (
  id uuid PRIMARY KEY,
  revision int NOT NULL DEFAULT 0,
  head_run_id uuid REFERENCES tiny_runs,
  initial_source text NOT NULL
);
ALTER TABLE tiny_sessions ADD COLUMN IF NOT EXISTS project_files jsonb;
ALTER TABLE tiny_sessions ADD COLUMN IF NOT EXISTS personal boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS tiny_personal_profile (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision int NOT NULL DEFAULT 0,
  travel_minutes int NOT NULL DEFAULT 30 CHECK (travel_minutes BETWEEN 0 AND 180),
  daily text,
  next_at timestamptz,
  CHECK ((daily IS NULL) = (next_at IS NULL))
);
INSERT INTO tiny_personal_profile(singleton) VALUES (true) ON CONFLICT DO NOTHING;
-- The stable tool call ID is also the receipt for a replay after loss of a Worker.
CREATE TABLE IF NOT EXISTS tiny_personal_calendar (
  id text PRIMARY KEY,
  run_id uuid NOT NULL UNIQUE REFERENCES tiny_runs,
  title text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at>starts_at),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tiny_calendar_start ON tiny_personal_calendar(starts_at);
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES tiny_sessions;
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS parent_run_id uuid REFERENCES tiny_runs;
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS base_revision int;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_session ON tiny_runs(session_id)
  WHERE session_id IS NOT NULL AND status IN ('queued','running','waiting','paused');
CREATE INDEX IF NOT EXISTS tiny_runs_queued_idx ON tiny_runs(created_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS tiny_runs_running_lease_idx ON tiny_runs(lease_until, created_at)
  WHERE status = 'running';
CREATE TABLE IF NOT EXISTS tiny_attempts (
  run_id uuid REFERENCES tiny_runs,
  epoch int,
  worker text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL DEFAULT 'running',
  PRIMARY KEY(run_id, epoch)
);
CREATE TABLE IF NOT EXISTS tiny_events (
  seq serial PRIMARY KEY,
  run_id uuid REFERENCES tiny_runs,
  kind text NOT NULL,
  detail text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tiny_event_cursor ON tiny_events(run_id,seq);
CREATE TABLE IF NOT EXISTS tiny_dispatches (
  run_id uuid REFERENCES tiny_runs,
  step int,
  input_tokens int,
  output_tokens int,
  outcome text NOT NULL DEFAULT 'pending',
  PRIMARY KEY(run_id,step)
);
-- Register before upload, so a crash between PUT and commit leaves a collectible object.
CREATE TABLE IF NOT EXISTS tiny_objects (
  key text PRIMARY KEY,
  run_id uuid REFERENCES tiny_runs,
  epoch int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tiny_memory (
  scope text PRIMARY KEY,
  note text NOT NULL,
  revision int NOT NULL
);

ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS context jsonb NOT NULL DEFAULT '{}';
ALTER TABLE tiny_attempts ADD COLUMN IF NOT EXISTS ended_at timestamptz;
ALTER TABLE tiny_attempts ADD COLUMN IF NOT EXISTS sandbox_id uuid;
ALTER TABLE tiny_attempts ADD COLUMN IF NOT EXISTS sandbox_bound_at timestamptz;
ALTER TABLE tiny_attempts ADD COLUMN IF NOT EXISTS sandbox_closed_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS tiny_sandbox_ids ON tiny_attempts(sandbox_id) WHERE sandbox_id IS NOT NULL;
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS routes jsonb NOT NULL DEFAULT '[]';
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS cached_tokens int;
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS reasoning_tokens int;
CREATE TABLE IF NOT EXISTS tiny_spans (
  trace_id uuid NOT NULL,
  id text NOT NULL,
  parent text,
  kind text NOT NULL,
  name text NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL,
  ms int NOT NULL,
  input jsonb,
  output jsonb,
  tokens int,
  PRIMARY KEY(trace_id,id)
);
CREATE TABLE IF NOT EXISTS tiny_scores (
  trace_id uuid,
  name text,
  value real NOT NULL CHECK (value BETWEEN 0 AND 1),
  comment text NOT NULL,
  PRIMARY KEY(trace_id,name)
);
CREATE TABLE IF NOT EXISTS tiny_batches (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  config text NOT NULL
);
CREATE TABLE IF NOT EXISTS tiny_cells (
  id uuid PRIMARY KEY,
  batch uuid REFERENCES tiny_batches,
  created_at timestamptz NOT NULL,
  label text NOT NULL,
  provider text NOT NULL,
  test text NOT NULL,
  prompt text NOT NULL,
  output text NOT NULL,
  grade jsonb NOT NULL,
  ms int NOT NULL
);

CREATE TABLE IF NOT EXISTS tiny_runtime_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision int NOT NULL DEFAULT 0,
  config jsonb NOT NULL
);

ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS single_step boolean NOT NULL DEFAULT false;
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS verification jsonb;
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS published boolean NOT NULL DEFAULT false;
ALTER TABLE tiny_runs ADD COLUMN IF NOT EXISTS elapsed_ms int NOT NULL DEFAULT 0;
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS context_report jsonb;
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS context_payload bytea;
ALTER TABLE tiny_dispatches ADD COLUMN IF NOT EXISTS context_key text;
CREATE INDEX IF NOT EXISTS tiny_context_refs ON tiny_dispatches(context_key) WHERE context_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS tiny_child_runs (
  run_id uuid NOT NULL REFERENCES tiny_runs ON DELETE CASCADE,
  call_id text NOT NULL,
  child_id text NOT NULL,
  task_hash text NOT NULL,
  status text NOT NULL,
  answer text NOT NULL,
  steps int NOT NULL,
  mode text NOT NULL,
  spans jsonb NOT NULL DEFAULT '[]',
  calls int NOT NULL DEFAULT 0,
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  tokens int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, call_id, child_id)
);
ALTER TABLE tiny_child_runs ADD COLUMN IF NOT EXISTS calls int NOT NULL DEFAULT 0;
ALTER TABLE tiny_child_runs ADD COLUMN IF NOT EXISTS input_tokens int NOT NULL DEFAULT 0;
ALTER TABLE tiny_child_runs ADD COLUMN IF NOT EXISTS output_tokens int NOT NULL DEFAULT 0;

-- Observations are separate from recovery snapshots and never replay tool effects.
CREATE TABLE IF NOT EXISTS tiny_debug_frames (
  seq serial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES tiny_runs ON DELETE CASCADE,
  epoch int NOT NULL,
  step int NOT NULL,
  phase text NOT NULL,
  status text NOT NULL,
  snapshot text,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS tiny_debug_by_run ON tiny_debug_frames(run_id,seq);
CREATE TABLE IF NOT EXISTS tiny_debug_controls (
  run_id uuid PRIMARY KEY REFERENCES tiny_runs ON DELETE CASCADE,
  epoch int NOT NULL,
  points text[] NOT NULL DEFAULT '{}',
  stepping boolean NOT NULL DEFAULT false,
  held int,
  expires_at timestamptz
);
