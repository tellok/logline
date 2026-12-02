-- Kept independently of final-store foreign keys so an unavailable query database cannot stall receipt.
CREATE TABLE IF NOT EXISTS log_intake_keys (
  key_id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  secret_digest bytea UNIQUE NOT NULL CHECK (octet_length(secret_digest)=32),
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS log_intake_quota (
  project_id uuid PRIMARY KEY,
  window_start timestamptz NOT NULL,
  events bigint NOT NULL,
  bytes bigint NOT NULL
);

-- A completed receipt retains identity but no raw payload. Pending and quarantined data never expire.
CREATE TABLE IF NOT EXISTS log_intake_events (
  seq bigserial PRIMARY KEY,
  project_id uuid NOT NULL,
  event_id text NOT NULL,
  key_id uuid,
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  raw text,
  bytes integer NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','stored','quarantined')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  failure_code text,
  stored_at timestamptz,
  UNIQUE (project_id,event_id),
  CHECK ((state='stored' AND raw IS NULL AND stored_at IS NOT NULL)
      OR (state<>'stored' AND raw IS NOT NULL AND key_id IS NOT NULL AND stored_at IS NULL))
);
CREATE INDEX IF NOT EXISTS log_intake_ready ON log_intake_events(available_at,seq) WHERE state='pending';
CREATE INDEX IF NOT EXISTS log_intake_lag ON log_intake_events(received_at) WHERE state='pending';
CREATE INDEX IF NOT EXISTS log_intake_expiry ON log_intake_events(stored_at) WHERE state='stored';

-- Reserve capacity within the admission transaction. Workers touch this row only after final writes finish.
CREATE TABLE IF NOT EXISTS log_intake_capacity (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  events bigint NOT NULL DEFAULT 0 CHECK (events >= 0),
  bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  quarantined bigint NOT NULL DEFAULT 0 CHECK (quarantined BETWEEN 0 AND events),
  batches bigint NOT NULL DEFAULT 0,
  processed bigint NOT NULL DEFAULT 0,
  inserted bigint NOT NULL DEFAULT 0,
  stored_bytes bigint NOT NULL DEFAULT 0,
  inserted_bytes bigint NOT NULL DEFAULT 0,
  retries bigint NOT NULL DEFAULT 0,
  last_batch_events integer NOT NULL DEFAULT 0,
  last_batch_bytes bigint NOT NULL DEFAULT 0,
  last_write_ms double precision NOT NULL DEFAULT 0
);
INSERT INTO log_intake_capacity(id) VALUES(true) ON CONFLICT DO NOTHING;
