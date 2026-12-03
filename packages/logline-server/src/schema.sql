-- Query rows become visible when a worker commits its batch to the final primary.
CREATE TABLE IF NOT EXISTS log_events (
  project_id uuid NOT NULL REFERENCES projects(project_id),
  event_id text NOT NULL,
  ingest_key_id uuid REFERENCES project_keys(key_id),
  level text NOT NULL CHECK (level IN ('TRACE','DEBUG','LOG','WARN','ERROR')),
  timestamp_ms bigint NOT NULL,
  message text NOT NULL,
  fields jsonb NOT NULL,
  context jsonb NOT NULL,
  tags jsonb NOT NULL DEFAULT '{}'::jsonb,
  event jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ingest_seq bigserial NOT NULL,
  ingest_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  PRIMARY KEY(project_id, event_id)
);
CREATE INDEX IF NOT EXISTS log_events_by_time ON log_events(project_id, timestamp_ms DESC, event_id);
DROP INDEX IF EXISTS log_events_by_seq;
CREATE INDEX IF NOT EXISTS log_events_by_trace ON log_events(project_id, (context->>'traceId'), timestamp_ms) WHERE context ? 'traceId';
CREATE INDEX IF NOT EXISTS log_events_by_session ON log_events(project_id, (context->>'sessionId'), timestamp_ms) WHERE context ? 'sessionId';
CREATE INDEX IF NOT EXISTS log_events_by_receipt ON log_events(received_at);
-- Every tag key/value pair of every event is indexed at write time; new keys need no DDL.
CREATE INDEX IF NOT EXISTS log_events_by_tags ON log_events USING GIN (tags jsonb_path_ops);

-- One row per discovered tag key; the Explorer lists live keys and prunes stale ones.
CREATE TABLE IF NOT EXISTS project_tag_keys (
  project_id uuid NOT NULL REFERENCES projects(project_id),
  tag_key text NOT NULL CHECK (length(tag_key) BETWEEN 1 AND 64 AND tag_key ~ '^[A-Za-z_][A-Za-z0-9_-]*$'),
  first_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id, tag_key)
);

-- Derived minute-bucketed severity counts maintained atomically per statement from log_events transitions.
-- Accelerates Explorer volume histograms and severity group counts without replacing per-event records;
-- ON CONFLICT DO NOTHING replays emit zero transition rows and never double-count.
CREATE TABLE IF NOT EXISTS project_level_buckets (
  project_id uuid NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  bucket_ms bigint NOT NULL,
  level text NOT NULL CHECK (level IN ('TRACE','DEBUG','LOG','WARN','ERROR')),
  slot integer NOT NULL DEFAULT 0,
  event_count bigint NOT NULL CHECK (event_count >= 0),
  PRIMARY KEY(project_id, bucket_ms, level, slot)
);

CREATE OR REPLACE FUNCTION log_events_rollup_on_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_slot integer := pg_backend_pid();
BEGIN
  PERFORM set_config('search_path', quote_ident(TG_TABLE_SCHEMA) || ', pg_catalog', true);
  INSERT INTO project_level_buckets (project_id, bucket_ms, level, slot, event_count)
  SELECT i.project_id, i.timestamp_ms - (i.timestamp_ms % 60000) AS bkt, i.level, v_slot, count(*)
  FROM inserted_rows i
  GROUP BY i.project_id, bkt, i.level
  ORDER BY i.project_id, bkt, i.level
  ON CONFLICT (project_id, bucket_ms, level, slot)
  DO UPDATE SET event_count = project_level_buckets.event_count + excluded.event_count;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION log_events_rollup_on_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('search_path', quote_ident(TG_TABLE_SCHEMA) || ', pg_catalog', true);
  WITH deltas AS (
    SELECT d.project_id, d.timestamp_ms - (d.timestamp_ms % 60000) AS bucket_ms, d.level, count(*) AS n
    FROM deleted_rows d
    GROUP BY d.project_id, bucket_ms, d.level
    ORDER BY d.project_id, bucket_ms, d.level
  ), removed AS (
    DELETE FROM project_level_buckets b
    USING deltas d
    WHERE b.project_id = d.project_id AND b.bucket_ms = d.bucket_ms AND b.level = d.level
    RETURNING b.project_id, b.bucket_ms, b.level, b.event_count
  ), remaining AS (
    SELECT r.project_id, r.bucket_ms, r.level, sum(r.event_count)::bigint - d.n AS rem
    FROM removed r
    JOIN deltas d USING (project_id, bucket_ms, level)
    GROUP BY r.project_id, r.bucket_ms, r.level, d.n
  )
  INSERT INTO project_level_buckets (project_id, bucket_ms, level, slot, event_count)
  SELECT project_id, bucket_ms, level, 0, rem
  FROM remaining
  WHERE rem > 0;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS log_events_rollup_insert ON log_events;
CREATE TRIGGER log_events_rollup_insert
  AFTER INSERT ON log_events
  REFERENCING NEW TABLE AS inserted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION log_events_rollup_on_insert();

DROP TRIGGER IF EXISTS log_events_rollup_delete ON log_events;
CREATE TRIGGER log_events_rollup_delete
  AFTER DELETE ON log_events
  REFERENCING OLD TABLE AS deleted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION log_events_rollup_on_delete();

-- Legacy direct-writer quotas are imported on first durable-intake startup.
CREATE TABLE IF NOT EXISTS log_ingest_quota (
  project_id uuid PRIMARY KEY REFERENCES projects(project_id),
  window_start timestamptz NOT NULL,
  events bigint NOT NULL,
  bytes bigint NOT NULL
);
