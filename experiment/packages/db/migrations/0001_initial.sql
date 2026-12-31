-- TwinCut v1 Initial Relational Schema (PostgreSQL 16+)

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memberships (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'administrator')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, subject)
);

CREATE TABLE IF NOT EXISTS runs (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('local', 'live')),
  scenario TEXT NOT NULL CHECK (scenario IN ('booking-v1', 'retail-v1')),
  scenario_version TEXT NOT NULL,
  normalized_request_hash TEXT NOT NULL,
  request_body_json JSONB NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PREPARING', 'CAPTURING', 'RUNNING', 'CLEANING', 'RECONCILING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  generation INTEGER NOT NULL DEFAULT 0,
  cleanup_debt INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_runs_workspace_created ON runs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS histories (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  fixture_digest TEXT NOT NULL,
  line_alias TEXT,
  host_version TEXT NOT NULL,
  sdk_version TEXT NOT NULL,
  manifest_status TEXT NOT NULL CHECK (manifest_status IN ('CAPTURING', 'SEALED', 'INVALIDATED')),
  source_ids_json JSONB NOT NULL,
  marker_comparison TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS points (
  id UUID PRIMARY KEY,
  history_id UUID NOT NULL REFERENCES histories(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL CHECK (symbol IN ('P', 'A', 'R0', 'R1', 'R2')),
  external_id TEXT NOT NULL,
  disk_manifest_json JSONB NOT NULL,
  readiness_ms DOUBLE PRECISION NOT NULL,
  captured_sequence INTEGER NOT NULL,
  simulated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (history_id, symbol)
);

CREATE TABLE IF NOT EXISTS trials (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  history_id UUID REFERENCES histories(id) ON DELETE SET NULL,
  pair TEXT NOT NULL CHECK (pair IN ('P0', 'P1', 'P2', 'A0', 'A1', 'A2')),
  policy TEXT NOT NULL CHECK (policy IN ('fresh', 'stable', 'guard', 'witness')),
  attempt INTEGER NOT NULL DEFAULT 1,
  line_alias TEXT NOT NULL DEFAULT 'booking',
  status TEXT NOT NULL CHECK (status IN ('PLANNED', 'ALLOCATING', 'GATED', 'EXECUTING', 'OBSERVING', 'CLASSIFIED', 'DISPOSING', 'CLOSED')),
  expected TEXT NOT NULL CHECK (expected IN ('PASS', 'DUP', 'MISSING', 'BLOCK', 'CONFLICT', 'UNKNOWN')),
  observed TEXT CHECK (observed IS NULL OR observed IN ('PASS', 'DUP', 'MISSING', 'BLOCK', 'CONFLICT', 'UNKNOWN')),
  matched BOOLEAN,
  unsafe BOOLEAN,
  cleanup_status TEXT NOT NULL CHECK (cleanup_status IN ('PENDING', 'IN_PROGRESS', 'CLEAN', 'UNCERTAIN', 'QUARANTINED')),
  timings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  explanation TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, pair, policy, attempt, line_alias)
);

CREATE TABLE IF NOT EXISTS operations (
  id UUID PRIMARY KEY,
  operation_label TEXT NOT NULL UNIQUE,
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  trial_id UUID REFERENCES trials(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  desired_shape_fingerprint TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('INTENT', 'COMPLETED', 'AMBIGUOUS', 'FAILED', 'RECONCILED')),
  observed_external_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS resources (
  id UUID PRIMARY KEY,
  cluster TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('network', 'machine', 'disk', 'point')),
  external_id TEXT NOT NULL,
  owner_run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  owner_trial_id UUID REFERENCES trials(id) ON DELETE SET NULL,
  creating_operation_id UUID REFERENCES operations(id) ON DELETE SET NULL,
  removal_state TEXT NOT NULL CHECK (removal_state IN ('ACTIVE', 'REMOVING', 'REMOVED', 'UNCERTAIN', 'QUARANTINED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (cluster, kind, external_id)
);

CREATE TABLE IF NOT EXISTS events (
  event_id BIGSERIAL PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  trial_id UUID REFERENCES trials(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  timestamp_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  redacted_body_json JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events(run_id, event_id ASC);

CREATE TABLE IF NOT EXISTS observations (
  id UUID PRIMARY KEY,
  trial_id UUID NOT NULL REFERENCES trials(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('sender', 'receiver')),
  stage TEXT NOT NULL CHECK (stage IN ('before', 'after')),
  schema_version TEXT NOT NULL,
  rows_json JSONB NOT NULL,
  confirmation INTEGER,
  completeness BOOLEAN NOT NULL,
  marker_matches BOOLEAN,
  captured_at_utc TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS witnesses (
  id UUID PRIMARY KEY,
  history_id UUID NOT NULL REFERENCES histories(id) ON DELETE CASCADE,
  intent TEXT NOT NULL,
  payload TEXT NOT NULL,
  original_receipt INTEGER,
  coverage_status TEXT NOT NULL CHECK (coverage_status IN ('COMPLETE_EMPTY', 'COMMITTED', 'UNAVAILABLE')),
  provenance TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
