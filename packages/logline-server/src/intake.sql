-- Kept independently of final-store foreign keys so an unavailable query database cannot stall receipt.
CREATE TABLE IF NOT EXISTS log_intake_keys (
  key_id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  secret_digest bytea UNIQUE NOT NULL CHECK (octet_length(secret_digest) = 32),
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS log_intake_quota (
  project_id uuid PRIMARY KEY,
  window_start timestamptz NOT NULL,
  events bigint NOT NULL,
  bytes bigint NOT NULL
);

-- Compact append-only receipt registry for idempotent replay across retention.
-- Workers never update this table, avoiding MVCC dead-tuple and index churn during consumption.
CREATE TABLE IF NOT EXISTS log_intake_receipts (
  project_id uuid NOT NULL,
  event_id text NOT NULL,
  prune_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (project_id, event_id)
);
CREATE INDEX IF NOT EXISTS log_intake_receipts_expiry ON log_intake_receipts (prune_at);

-- Ephemeral batch-segment stream. Normal uploads append one compact segment row per project batch
-- and workers physically DELETE segments only after the final query store commits.
CREATE TABLE IF NOT EXISTS log_intake_queue (
  seq bigserial PRIMARY KEY,
  project_id uuid NOT NULL,
  key_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  event_count integer NOT NULL CHECK (event_count > 0),
  bytes integer NOT NULL CHECK (bytes >= 0),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  failure_code text,
  event_ids text[] NOT NULL,
  event_bytes integer[] NOT NULL,
  payload text NOT NULL
);
CREATE INDEX IF NOT EXISTS log_intake_queue_ready ON log_intake_queue (available_at, seq);
CREATE INDEX IF NOT EXISTS log_intake_queue_lag ON log_intake_queue (received_at);

-- Durable, replayable quarantine store for permanently unprocessable individual events.
CREATE TABLE IF NOT EXISTS log_intake_quarantine (
  seq bigserial PRIMARY KEY,
  project_id uuid NOT NULL,
  event_id text NOT NULL,
  key_id uuid NOT NULL,
  received_at timestamptz NOT NULL,
  raw text NOT NULL,
  bytes integer NOT NULL CHECK (bytes >= 0),
  attempts integer NOT NULL DEFAULT 1,
  failure_code text NOT NULL,
  quarantined_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (project_id, event_id)
);

-- Striped capacity & worker telemetry counters (slots 0..15 admission, 16..31 workers).
CREATE TABLE IF NOT EXISTS log_intake_capacity (
  slot smallint PRIMARY KEY,
  events bigint NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  quarantined bigint NOT NULL DEFAULT 0,
  batches bigint NOT NULL DEFAULT 0,
  processed bigint NOT NULL DEFAULT 0,
  inserted bigint NOT NULL DEFAULT 0,
  stored_bytes bigint NOT NULL DEFAULT 0,
  inserted_bytes bigint NOT NULL DEFAULT 0,
  retries bigint NOT NULL DEFAULT 0,
  last_batch_events integer NOT NULL DEFAULT 0,
  last_batch_bytes bigint NOT NULL DEFAULT 0,
  last_write_ms double precision NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT '-infinity'
);
INSERT INTO log_intake_capacity (slot)
SELECT generate_series(0, 31) ON CONFLICT DO NOTHING;

-- Single-round-trip cross-project group admission. Authenticates keys lock-free, locks per-project
-- quotas in UUID order (using SKIP LOCKED for multi-project groups so contended projects fall back to
-- isolated lanes without head-of-line blocking), uses shared advisory locks while well below capacity
-- and exclusive locks near capacity, records compact idempotent receipts, and appends packed raw batch
-- segments before synchronous WAL commit.
CREATE OR REPLACE FUNCTION log_intake_admit(
  p_req_projects uuid[],
  p_req_digests bytea[],
  p_req_counts integer[],
  p_req_bytes bigint[],
  p_req_ndjson text[],
  p_ev_req integer[],
  p_ev_ids text[],
  p_ev_bytes integer[],
  p_has_intra_dups boolean,
  p_project_events bigint,
  p_project_bytes bigint,
  p_queue_events bigint,
  p_queue_bytes bigint,
  p_overflow text,
  p_seg_events integer,
  p_seg_bytes integer,
  p_slot smallint,
  p_force_exclusive boolean,
  p_skip_busy boolean
) RETURNS TABLE (
  out_req integer,
  out_status integer,
  out_code text,
  out_retry_ms integer,
  out_accepted text[],
  out_retryable text[],
  out_inserted integer,
  out_bytes integer
) LANGUAGE plpgsql AS $$
DECLARE
  v_req_count integer := coalesce(cardinality(p_req_digests), 0);
  v_req_keys uuid[];
  v_req_status integer[];
  v_req_code text[];
  v_key_id uuid;
  v_key_proj uuid;
  v_cand_events bigint := 0;
  v_cand_bytes bigint := 0;
  v_now timestamptz := statement_timestamp();
  v_minute timestamptz := date_trunc('minute', v_now);
  v_delay integer := greatest(1, ceil(extract(epoch FROM v_minute + interval '1 minute' - v_now) * 1000)::integer);
  v_proj_ids uuid[] := '{}'::uuid[];
  v_proj_q_events bigint[] := '{}'::bigint[];
  v_proj_q_bytes bigint[] := '{}'::bigint[];
  v_proj_charged boolean[] := '{}'::boolean[];
  v_proj_count integer := 0;
  v_req_pidx integer[];
  v_pidx integer;
  v_q_rec RECORD;
  v_cap_events bigint;
  v_cap_bytes bigint;
  v_margin_events constant bigint := 16384;
  v_margin_bytes constant bigint := 16777216;
  v_seen jsonb;
  v_has_seen boolean;
  v_pos integer := 1;
  v_cnt integer;
  v_rbytes bigint;
  v_start integer;
  v_end integer;
  v_req_raws text[];
  v_raw_line text;
  v_fresh_count integer;
  v_fresh_bytes bigint;
  v_over_quota boolean;
  v_retry_all boolean;
  v_acc text[];
  v_ret text[];
  v_req_admitted_keys text[];
  v_req_ins integer;
  v_req_ins_bytes integer;
  v_tot_ins integer := 0;
  v_tot_ins_bytes bigint := 0;
  v_new_projs uuid[] := '{}'::uuid[];
  v_new_ids text[] := '{}'::text[];
  v_seg_proj uuid;
  v_seg_key uuid;
  v_seg_ids text[] := '{}'::text[];
  v_seg_bytes_arr integer[] := '{}'::integer[];
  v_seg_payload text := '';
  v_seg_len integer := 0;
  v_seg_sum_bytes integer := 0;
  v_id text;
  v_pair text;
  v_b integer;
  r integer;
  i integer;
  p integer;
BEGIN
  PERFORM set_config('synchronous_commit', 'on', false);

  FOR r IN 1..v_req_count LOOP
    SELECT k.key_id, k.project_id INTO v_key_id, v_key_proj
    FROM log_intake_keys k
    WHERE k.secret_digest = p_req_digests[r] AND k.revoked_at IS NULL;

    IF NOT FOUND THEN
      v_req_status[r] := 401;
      v_req_code[r] := 'unauthenticated';
      v_req_pidx[r] := 0;
    ELSIF v_key_proj <> p_req_projects[r] THEN
      v_req_status[r] := 403;
      v_req_code[r] := 'forbidden';
      v_req_pidx[r] := 0;
    ELSE
      v_req_status[r] := 202;
      v_req_code[r] := NULL;
      v_req_keys[r] := v_key_id;
      IF p_req_counts[r] > 0 THEN
        v_cand_events := v_cand_events + p_req_counts[r];
        v_cand_bytes := v_cand_bytes + p_req_bytes[r];
        v_req_pidx[r] := -1;
      ELSE
        v_req_pidx[r] := 0;
      END IF;
    END IF;
  END LOOP;

  IF v_cand_events = 0 THEN
    FOR r IN 1..v_req_count LOOP
      out_req := r;
      out_status := v_req_status[r];
      out_code := v_req_code[r];
      out_retry_ms := 0;
      out_accepted := '{}'::text[];
      out_retryable := '{}'::text[];
      out_inserted := 0;
      out_bytes := 0;
      RETURN NEXT;
    END LOOP;
    RETURN;
  END IF;

  IF NOT p_skip_busy THEN
    INSERT INTO log_intake_quota (project_id, window_start, events, bytes)
    SELECT DISTINCT p_req_projects[idx], v_minute, 0, 0
    FROM generate_series(1, v_req_count) AS idx
    WHERE v_req_pidx[idx] = -1
    ORDER BY 1
    ON CONFLICT DO NOTHING;

    FOR v_q_rec IN
      SELECT q.project_id, q.window_start, q.events, q.bytes
      FROM log_intake_quota q
      WHERE q.project_id = ANY(
        ARRAY(SELECT DISTINCT p_req_projects[idx] FROM generate_series(1, v_req_count) AS idx WHERE v_req_pidx[idx] = -1)
      )
      ORDER BY q.project_id
      FOR UPDATE
    LOOP
      v_proj_count := v_proj_count + 1;
      v_proj_ids[v_proj_count] := v_q_rec.project_id;
      v_proj_q_events[v_proj_count] := CASE WHEN v_q_rec.window_start = v_minute THEN v_q_rec.events ELSE 0 END;
      v_proj_q_bytes[v_proj_count] := CASE WHEN v_q_rec.window_start = v_minute THEN v_q_rec.bytes ELSE 0 END;
      v_proj_charged[v_proj_count] := false;
    END LOOP;
  ELSE
    INSERT INTO log_intake_quota (project_id, window_start, events, bytes)
    SELECT DISTINCT p_req_projects[idx], v_minute, 0, 0
    FROM generate_series(1, v_req_count) AS idx
    WHERE v_req_pidx[idx] = -1
      AND NOT EXISTS (SELECT 1 FROM log_intake_quota q WHERE q.project_id = p_req_projects[idx])
    ORDER BY 1
    ON CONFLICT DO NOTHING;

    FOR v_q_rec IN
      SELECT q.project_id, q.window_start, q.events, q.bytes
      FROM log_intake_quota q
      WHERE q.project_id = ANY(
        ARRAY(SELECT DISTINCT p_req_projects[idx] FROM generate_series(1, v_req_count) AS idx WHERE v_req_pidx[idx] = -1)
      )
      ORDER BY q.project_id
      FOR UPDATE SKIP LOCKED
    LOOP
      v_proj_count := v_proj_count + 1;
      v_proj_ids[v_proj_count] := v_q_rec.project_id;
      v_proj_q_events[v_proj_count] := CASE WHEN v_q_rec.window_start = v_minute THEN v_q_rec.events ELSE 0 END;
      v_proj_q_bytes[v_proj_count] := CASE WHEN v_q_rec.window_start = v_minute THEN v_q_rec.bytes ELSE 0 END;
      v_proj_charged[v_proj_count] := false;
    END LOOP;
  END IF;

  v_cand_events := 0;
  v_cand_bytes := 0;
  FOR r IN 1..v_req_count LOOP
    IF v_req_pidx[r] = -1 THEN
      v_pidx := 0;
      FOR p IN 1..v_proj_count LOOP
        IF v_proj_ids[p] = p_req_projects[r] THEN
          v_pidx := p;
          EXIT;
        END IF;
      END LOOP;
      IF v_pidx = 0 THEN
        v_req_status[r] := -2;
        v_req_pidx[r] := 0;
      ELSE
        v_req_pidx[r] := v_pidx;
        v_cand_events := v_cand_events + p_req_counts[r];
        v_cand_bytes := v_cand_bytes + p_req_bytes[r];
      END IF;
    END IF;
  END LOOP;

  IF v_cand_events = 0 THEN
    FOR r IN 1..v_req_count LOOP
      out_req := r;
      out_status := v_req_status[r];
      out_code := v_req_code[r];
      out_retry_ms := 0;
      out_accepted := '{}'::text[];
      out_retryable := '{}'::text[];
      out_inserted := 0;
      out_bytes := 0;
      RETURN NEXT;
    END LOOP;
    RETURN;
  END IF;

  IF NOT p_force_exclusive THEN
    SELECT coalesce(sum(c.events), 0), coalesce(sum(c.bytes), 0)
    INTO v_cap_events, v_cap_bytes
    FROM log_intake_capacity c;

    IF v_cap_events + v_cand_events + v_margin_events * 2 <= p_queue_events
       AND v_cap_bytes + v_cand_bytes + v_margin_bytes * 2 <= p_queue_bytes THEN
      PERFORM pg_advisory_xact_lock_shared(1819240293, 3);
      SELECT coalesce(sum(c.events), 0), coalesce(sum(c.bytes), 0)
      INTO v_cap_events, v_cap_bytes
      FROM log_intake_capacity c;
      IF v_cap_events + v_cand_events + v_margin_events > p_queue_events
         OR v_cap_bytes + v_cand_bytes + v_margin_bytes > p_queue_bytes THEN
        out_req := 0;
        out_status := -1;
        RETURN NEXT;
        RETURN;
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock(1819240293, 3);
      SELECT coalesce(sum(c.events), 0), coalesce(sum(c.bytes), 0)
      INTO v_cap_events, v_cap_bytes
      FROM log_intake_capacity c;
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(1819240293, 3);
    SELECT coalesce(sum(c.events), 0), coalesce(sum(c.bytes), 0)
    INTO v_cap_events, v_cap_bytes
    FROM log_intake_capacity c;
  END IF;

  SELECT coalesce(jsonb_object_agg(rec.project_id::text || '/' || rec.event_id, true), '{}'::jsonb)
  INTO v_seen
  FROM unnest(p_ev_req, p_ev_ids) AS u(r_idx, event_id)
  JOIN log_intake_receipts rec
    ON v_req_pidx[u.r_idx] > 0
   AND rec.project_id = p_req_projects[u.r_idx]
   AND rec.event_id = u.event_id;

  v_has_seen := p_has_intra_dups OR (v_seen <> '{}'::jsonb);

  FOR r IN 1..v_req_count LOOP
    v_cnt := p_req_counts[r];
    v_rbytes := p_req_bytes[r];
    v_start := v_pos;
    v_end := v_pos + v_cnt - 1;
    v_pos := v_end + 1;

    IF v_req_status[r] <> 202 OR v_cnt = 0 THEN
      out_req := r;
      out_status := v_req_status[r];
      out_code := v_req_code[r];
      out_retry_ms := 0;
      out_accepted := '{}'::text[];
      out_retryable := '{}'::text[];
      out_inserted := 0;
      out_bytes := 0;
      RETURN NEXT;
      CONTINUE;
    END IF;

    v_pidx := v_req_pidx[r];

    -- Fast path: zero duplicates, fits project quota, fits queue capacity, and fits segment bounds.
    IF NOT v_has_seen
       AND v_cnt <= p_seg_events
       AND v_rbytes <= p_seg_bytes
       AND v_proj_q_events[v_pidx] + v_cnt <= p_project_events
       AND v_proj_q_bytes[v_pidx] + v_rbytes <= p_project_bytes
       AND v_cap_events + v_cnt <= p_queue_events
       AND v_cap_bytes + v_rbytes <= p_queue_bytes THEN
      IF v_seg_len > 0 AND (
        v_seg_proj <> p_req_projects[r]
        OR v_seg_key <> v_req_keys[r]
        OR v_seg_len + v_cnt > p_seg_events
        OR v_seg_sum_bytes + v_rbytes > p_seg_bytes
      ) THEN
        INSERT INTO log_intake_queue (project_id, key_id, received_at, event_count, bytes, available_at, event_ids, event_bytes, payload)
        VALUES (v_seg_proj, v_seg_key, v_now, v_seg_len, v_seg_sum_bytes, v_now, v_seg_ids, v_seg_bytes_arr, v_seg_payload);
        v_seg_ids := '{}'::text[];
        v_seg_bytes_arr := '{}'::integer[];
        v_seg_payload := '';
        v_seg_len := 0;
        v_seg_sum_bytes := 0;
      END IF;
      v_seg_proj := p_req_projects[r];
      v_seg_key := v_req_keys[r];
      v_seg_ids := v_seg_ids || p_ev_ids[v_start:v_end];
      v_seg_bytes_arr := v_seg_bytes_arr || p_ev_bytes[v_start:v_end];
      v_seg_payload := CASE WHEN v_seg_len = 0 THEN p_req_ndjson[r] ELSE v_seg_payload || E'\n' || p_req_ndjson[r] END;
      v_seg_len := v_seg_len + v_cnt;
      v_seg_sum_bytes := v_seg_sum_bytes + v_rbytes::integer;

      v_new_projs := v_new_projs || array_fill(p_req_projects[r], ARRAY[v_cnt]);
      v_new_ids := v_new_ids || p_ev_ids[v_start:v_end];
      v_proj_q_events[v_pidx] := v_proj_q_events[v_pidx] + v_cnt;
      v_proj_q_bytes[v_pidx] := v_proj_q_bytes[v_pidx] + v_rbytes;
      v_proj_charged[v_pidx] := true;
      v_cap_events := v_cap_events + v_cnt;
      v_cap_bytes := v_cap_bytes + v_rbytes;
      v_tot_ins := v_tot_ins + v_cnt;
      v_tot_ins_bytes := v_tot_ins_bytes + v_rbytes;

      out_req := r;
      out_status := 202;
      out_code := NULL;
      out_retry_ms := 0;
      out_accepted := p_ev_ids[v_start:v_end];
      out_retryable := '{}'::text[];
      out_inserted := v_cnt;
      out_bytes := v_rbytes::integer;
      RETURN NEXT;
      CONTINUE;
    END IF;

    -- Slow path: duplicate receipt, intra-group duplicate, quota boundary, queue overflow, or jumbo batch.
    v_req_raws := string_to_array(p_req_ndjson[r], E'\n');
    v_fresh_count := 0;
    v_fresh_bytes := 0;
    FOR i IN v_start..v_end LOOP
      v_pair := p_req_projects[r]::text || '/' || p_ev_ids[i];
      IF NOT (v_seen ? v_pair) THEN
        v_fresh_count := v_fresh_count + 1;
        v_fresh_bytes := v_fresh_bytes + p_ev_bytes[i];
      END IF;
    END LOOP;

    v_over_quota := v_fresh_count > 0
      AND (v_proj_q_events[v_pidx] + v_fresh_count > p_project_events OR v_proj_q_bytes[v_pidx] + v_fresh_bytes > p_project_bytes);
    v_retry_all := p_overflow = 'retry-batch'
      AND v_fresh_count > 0
      AND (v_cap_events + v_fresh_count > p_queue_events OR v_cap_bytes + v_fresh_bytes > p_queue_bytes);

    v_acc := '{}'::text[];
    v_ret := '{}'::text[];
    v_req_admitted_keys := '{}'::text[];
    v_req_ins := 0;
    v_req_ins_bytes := 0;

    FOR i IN v_start..v_end LOOP
      v_id := p_ev_ids[i];
      v_pair := p_req_projects[r]::text || '/' || v_id;
      v_b := p_ev_bytes[i];
      IF v_seen ? v_pair THEN
        v_acc := array_append(v_acc, v_id);
      ELSIF v_over_quota OR v_retry_all OR v_cap_events >= p_queue_events OR v_cap_bytes + v_b > p_queue_bytes THEN
        v_ret := array_append(v_ret, v_id);
      ELSE
        v_raw_line := v_req_raws[i - v_start + 1];
        IF v_seg_len > 0 AND (
          v_seg_proj <> p_req_projects[r]
          OR v_seg_key <> v_req_keys[r]
          OR v_seg_len >= p_seg_events
          OR v_seg_sum_bytes + v_b > p_seg_bytes
        ) THEN
          INSERT INTO log_intake_queue (project_id, key_id, received_at, event_count, bytes, available_at, event_ids, event_bytes, payload)
          VALUES (v_seg_proj, v_seg_key, v_now, v_seg_len, v_seg_sum_bytes, v_now, v_seg_ids, v_seg_bytes_arr, v_seg_payload);
          v_seg_ids := '{}'::text[];
          v_seg_bytes_arr := '{}'::integer[];
          v_seg_payload := '';
          v_seg_len := 0;
          v_seg_sum_bytes := 0;
        END IF;
        v_seg_proj := p_req_projects[r];
        v_seg_key := v_req_keys[r];
        v_seg_ids := array_append(v_seg_ids, v_id);
        v_seg_bytes_arr := array_append(v_seg_bytes_arr, v_b);
        v_seg_payload := CASE WHEN v_seg_len = 0 THEN v_raw_line ELSE v_seg_payload || E'\n' || v_raw_line END;
        v_seg_len := v_seg_len + 1;
        v_seg_sum_bytes := v_seg_sum_bytes + v_b;

        v_acc := array_append(v_acc, v_id);
        v_req_admitted_keys := array_append(v_req_admitted_keys, v_pair);
        v_new_projs := array_append(v_new_projs, p_req_projects[r]);
        v_new_ids := array_append(v_new_ids, v_id);
        v_proj_q_events[v_pidx] := v_proj_q_events[v_pidx] + 1;
        v_proj_q_bytes[v_pidx] := v_proj_q_bytes[v_pidx] + v_b;
        v_proj_charged[v_pidx] := true;
        v_cap_events := v_cap_events + 1;
        v_cap_bytes := v_cap_bytes + v_b;
        v_req_ins := v_req_ins + 1;
        v_req_ins_bytes := v_req_ins_bytes + v_b;
        v_tot_ins := v_tot_ins + 1;
        v_tot_ins_bytes := v_tot_ins_bytes + v_b;
      END IF;
    END LOOP;

    IF r < v_req_count AND cardinality(v_req_admitted_keys) > 0 THEN
      v_seen := v_seen || (SELECT coalesce(jsonb_object_agg(x, true), '{}'::jsonb) FROM unnest(v_req_admitted_keys) AS x);
      v_has_seen := true;
    END IF;

    out_req := r;
    IF cardinality(v_ret) > 0 THEN
      out_status := CASE WHEN v_over_quota THEN 429 ELSE 503 END;
      out_retry_ms := CASE WHEN v_over_quota THEN v_delay ELSE 1000 END;
    ELSE
      out_status := 202;
      out_retry_ms := 0;
    END IF;
    out_code := NULL;
    out_accepted := v_acc;
    out_retryable := v_ret;
    out_inserted := v_req_ins;
    out_bytes := v_req_ins_bytes;
    RETURN NEXT;
  END LOOP;

  IF v_tot_ins > 0 THEN
    IF v_seg_len > 0 THEN
      INSERT INTO log_intake_queue (project_id, key_id, received_at, event_count, bytes, available_at, event_ids, event_bytes, payload)
      VALUES (v_seg_proj, v_seg_key, v_now, v_seg_len, v_seg_sum_bytes, v_now, v_seg_ids, v_seg_bytes_arr, v_seg_payload);
    END IF;

    INSERT INTO log_intake_receipts (project_id, event_id, prune_at)
    SELECT p_id, e_id, v_now
    FROM unnest(v_new_projs, v_new_ids) AS x(p_id, e_id)
    ON CONFLICT (project_id, event_id) DO NOTHING;

    FOR p IN 1..v_proj_count LOOP
      IF v_proj_charged[p] THEN
        UPDATE log_intake_quota
        SET window_start = v_minute, events = v_proj_q_events[p], bytes = v_proj_q_bytes[p]
        WHERE project_id = v_proj_ids[p];
      END IF;
    END LOOP;

    UPDATE log_intake_capacity
    SET events = events + v_tot_ins, bytes = bytes + v_tot_ins_bytes
    WHERE slot = p_slot;
  END IF;
END;
$$;

-- Zero-WAL, zero-XID batch claim using 64-bit session advisory locks.
-- Stops before locking a segment that would exceed count or byte limits, so sibling workers stay unblocked.
CREATE OR REPLACE FUNCTION log_intake_claim(
  p_max_events integer,
  p_max_bytes integer
) RETURNS SETOF log_intake_queue LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamptz := statement_timestamp();
  v_table_hi bigint := (('log_intake_queue'::regclass::oid::bigint - 2147483648::bigint) << 32);
  v_claimed_events integer := 0;
  v_claimed_bytes integer := 0;
  v_cand RECORD;
  v_row log_intake_queue%ROWTYPE;
  v_lock_id bigint;
BEGIN
  FOR v_cand IN
    SELECT q.seq, q.event_count, q.bytes
    FROM log_intake_queue q
    WHERE q.available_at <= v_now
    ORDER BY (q.seq >> 4), q.project_id, q.seq
  LOOP
    IF v_claimed_events > 0
       AND (v_claimed_events + v_cand.event_count > p_max_events OR v_claimed_bytes + v_cand.bytes > p_max_bytes) THEN
      EXIT;
    END IF;
    v_lock_id := v_table_hi | (v_cand.seq & x'ffffffff'::bigint);
    IF pg_try_advisory_lock(v_lock_id) THEN
      SELECT * INTO v_row
      FROM log_intake_queue q
      WHERE q.seq = v_cand.seq AND q.available_at <= v_now;
      IF FOUND THEN
        IF v_claimed_events > 0
           AND (v_claimed_events + v_row.event_count > p_max_events OR v_claimed_bytes + v_row.bytes > p_max_bytes) THEN
          PERFORM pg_advisory_unlock(v_lock_id);
          EXIT;
        END IF;
        v_claimed_events := v_claimed_events + v_row.event_count;
        v_claimed_bytes := v_claimed_bytes + v_row.bytes;
        RETURN NEXT v_row;
        IF v_claimed_events >= p_max_events OR v_claimed_bytes >= p_max_bytes THEN
          EXIT;
        END IF;
      ELSE
        PERFORM pg_advisory_unlock(v_lock_id);
      END IF;
    END IF;
  END LOOP;
END;
$$;
