-- A row is both an idempotent submission record and a Run. Only the active lease_version can commit.
CREATE TABLE IF NOT EXISTS runs (
  id uuid PRIMARY KEY,
  idempotency_key text UNIQUE NOT NULL,
  task text NOT NULL,
  model text NOT NULL,
  shared_note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','waiting','paused','done','failed','cancelled')),
  lease_version int NOT NULL DEFAULT 0,
  lease_expires_at timestamptz,
  checkpoint_path text,
  steps_used int NOT NULL DEFAULT 0,
  approval_request jsonb,
  approval_allowed boolean,
  answer text,
  frozen_inputs jsonb NOT NULL DEFAULT '{}',
  pause_after_tool boolean NOT NULL DEFAULT false,
  CHECK ((status = 'running') = (lease_expires_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  revision int NOT NULL DEFAULT 0,
  head_run_id uuid REFERENCES runs,
  workspace_mode text NOT NULL DEFAULT 'demo' CHECK (workspace_mode IN ('project', 'demo')),
  initial_files jsonb NOT NULL
);

ALTER TABLE runs ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES sessions;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS parent_run_id uuid REFERENCES runs;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS base_revision int;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS verification jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS published boolean NOT NULL DEFAULT false;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS elapsed_ms int NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS child_runs (
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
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
ALTER TABLE child_runs ADD COLUMN IF NOT EXISTS calls int NOT NULL DEFAULT 0;
ALTER TABLE child_runs ADD COLUMN IF NOT EXISTS input_tokens int NOT NULL DEFAULT 0;
ALTER TABLE child_runs ADD COLUMN IF NOT EXISTS output_tokens int NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_session_idx ON runs(session_id)
  WHERE session_id IS NOT NULL AND status IN ('queued','running','waiting','paused');
CREATE INDEX IF NOT EXISTS runs_queued_idx ON runs(created_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS runs_running_lease_idx ON runs(lease_expires_at, created_at)
  WHERE status = 'running';

CREATE TABLE IF NOT EXISTS run_leases (
  run_id uuid REFERENCES runs,
  lease_version int,
  worker text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  outcome text NOT NULL DEFAULT 'running',
  sandbox_id uuid,
  sandbox_bound_at timestamptz,
  sandbox_closed_at timestamptz,
  PRIMARY KEY(run_id, lease_version)
);
CREATE UNIQUE INDEX IF NOT EXISTS run_leases_sandbox_ids ON run_leases(sandbox_id) WHERE sandbox_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS run_events (
  seq serial PRIMARY KEY,
  run_id uuid REFERENCES runs,
  kind text NOT NULL,
  detail text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS run_events_cursor ON run_events(run_id, seq);

CREATE TABLE IF NOT EXISTS model_calls (
  run_id uuid REFERENCES runs,
  step int,
  input_tokens int,
  output_tokens int,
  cached_tokens int,
  reasoning_tokens int,
  outcome text NOT NULL DEFAULT 'pending',
  route_tries jsonb NOT NULL DEFAULT '[]',
  budget_report jsonb,
  model_input_gzip bytea,
  model_input_path text,
  PRIMARY KEY(run_id, step)
);
CREATE INDEX IF NOT EXISTS model_calls_input_refs ON model_calls(model_input_path) WHERE model_input_path IS NOT NULL;

-- Register before upload, so a crash between PUT and commit leaves a collectible object.
CREATE TABLE IF NOT EXISTS stored_objects (
  object_path text PRIMARY KEY,
  run_id uuid REFERENCES runs,
  lease_version int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shared_note (
  scope text PRIMARY KEY,
  note text NOT NULL,
  revision int NOT NULL
);

CREATE TABLE IF NOT EXISTS trace_spans (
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
  PRIMARY KEY(trace_id, id)
);

CREATE TABLE IF NOT EXISTS trace_scores (
  trace_id uuid,
  name text,
  value real NOT NULL CHECK (value BETWEEN 0 AND 1),
  comment text NOT NULL,
  PRIMARY KEY(trace_id, name)
);

CREATE TABLE IF NOT EXISTS eval_batches (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  config text NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_results (
  id uuid PRIMARY KEY,
  batch_id uuid REFERENCES eval_batches,
  created_at timestamptz NOT NULL,
  label text NOT NULL,
  provider text NOT NULL,
  test text NOT NULL,
  prompt text NOT NULL,
  output text NOT NULL,
  grade jsonb NOT NULL,
  ms int NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision int NOT NULL DEFAULT 0,
  config jsonb NOT NULL
);

-- Observations are separate from recovery checkpoints and never replay tool effects.
CREATE TABLE IF NOT EXISTS debug_frames (
  seq serial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  lease_version int NOT NULL,
  step int NOT NULL,
  phase text NOT NULL,
  status text NOT NULL,
  checkpoint_path text,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS debug_frames_by_run ON debug_frames(run_id, seq);

CREATE TABLE IF NOT EXISTS debug_controls (
  run_id uuid PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
  lease_version int NOT NULL,
  breakpoints text[] NOT NULL DEFAULT '{}',
  pause_at_next_breakpoint boolean NOT NULL DEFAULT false,
  paused_frame_seq int,
  expires_at timestamptz
);
