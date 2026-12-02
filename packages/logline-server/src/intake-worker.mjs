import { performance } from 'node:perf_hooks';
import { transaction } from './db.mjs';
import { validEvent } from './ingest.mjs';

// A constraint or invalid value can be isolated to its offending event. Connectivity, schema,
// resource and unknown-commit failures must preserve every unresolved raw receipt for retry.
function dataFailure(error) {
  return /^22[0-9A-Z]{3}$/.test(error.code ?? '') || ['23502', '23503', '23514'].includes(error.code);
}

async function bulkWrite(client, records) {
  const {
    rows: [totals],
  } = await client.query(
    `WITH inserted AS (
       INSERT INTO log_events(project_id,event_id,ingest_key_id,received_at,level,timestamp_ms,message,fields,context,tags,event)
       SELECT project_id,event_id,key_id,received_at,event->>'level',(event->>'timestamp')::bigint,event->>'message',
              coalesce(event->'fields','{}'::jsonb),coalesce(event->'context','{}'::jsonb),coalesce(event->'tags','{}'::jsonb),event
       FROM unnest($1::uuid[],$2::text[],$3::uuid[],$4::timestamptz[],$5::jsonb[])
         r(project_id,event_id,key_id,received_at,event) ORDER BY project_id,event_id
       ON CONFLICT (project_id,event_id) DO NOTHING RETURNING project_id,tags,received_at
     ), tag_keys AS (
       INSERT INTO project_tag_keys(project_id,tag_key,first_seen,last_seen)
       SELECT i.project_id,t.tag_key,min(i.received_at),max(i.received_at)
       FROM inserted i CROSS JOIN LATERAL jsonb_object_keys(i.tags) t(tag_key)
       GROUP BY i.project_id,t.tag_key ORDER BY i.project_id,t.tag_key
       ON CONFLICT(project_id,tag_key) DO UPDATE SET first_seen=least(project_tag_keys.first_seen,excluded.first_seen),
         last_seen=greatest(project_tag_keys.last_seen,excluded.last_seen)
     ) SELECT count(*)::int AS inserted FROM inserted`,
    [
      records.map((r) => r.project_id),
      records.map((r) => r.event_id),
      records.map((r) => r.key_id),
      records.map((r) => r.received_at),
      records.map((r) => r.raw),
    ],
  );
  return totals.inserted;
}

function writeBatch(db, records) {
  return transaction(db, (client) => bulkWrite(client, records));
}

// Bisect only a failed data-dependent write. Healthy traffic takes one bulk statement;
// in this recovery transaction a savepoint contains each rejected subset.
async function isolate(client, records, failures) {
  await client.query('SAVEPOINT intake_subset');
  try {
    const result = await bulkWrite(client, records);
    await client.query('RELEASE SAVEPOINT intake_subset');
    return result;
  } catch (error) {
    if (!dataFailure(error)) throw error;
    await client.query('ROLLBACK TO SAVEPOINT intake_subset; RELEASE SAVEPOINT intake_subset');
    if (records.length === 1) {
      failures.set(records[0].seq, 'final_' + error.code);
      return 0;
    }
    const middle = Math.floor(records.length / 2);
    const left = await isolate(client, records.slice(0, middle), failures);
    const right = await isolate(client, records.slice(middle), failures);
    return left + right;
  }
}

async function store(db, records, failures) {
  if (!records.length) return 0;
  try {
    return await writeBatch(db, records);
  } catch (error) {
    if (!dataFailure(error)) throw error;
    if (records.length === 1) {
      failures.set(records[0].seq, 'final_' + error.code);
      return 0;
    }
    return transaction(db, (client) => isolate(client, records, failures));
  }
}

function validRaw(row) {
  try {
    const event = JSON.parse(row.raw);
    return event?.id === row.event_id && Buffer.byteLength(row.raw) <= 65536 && validEvent(event);
  } catch {
    // Keep the actual raw input in quarantine rather than replacing it with the parser's diagnostic.
    return false;
  }
}

/** Lock a bounded set of receipts until the final commit and atomic acknowledgment. A crash releases the claims.
 * Optional hooks surround durable boundaries for recovery tests and deployment benchmarks.
 */
export async function drainIntake(intake, final, config, hooks = {}) {
  return transaction(intake, async (client) => {
    const { rows } = await client.query(
      `WITH candidates AS MATERIALIZED (
        SELECT seq,project_id,event_id,key_id,received_at::text,raw,bytes,available_at FROM log_intake_events
        WHERE state='pending' AND available_at<=statement_timestamp()
        ORDER BY available_at,seq LIMIT $1 FOR UPDATE SKIP LOCKED
      ) SELECT * FROM (SELECT c.*,sum(bytes) OVER (ORDER BY available_at,seq) AS cumulative FROM candidates c) sized
        WHERE cumulative<=$2 ORDER BY available_at,seq`,
      [config.workerBatchEvents, config.workerBatchBytes],
    );
    if (!rows.length) return { claimed: 0, processed: 0, quarantined: 0, retries: 0, inserted: 0, bytes: 0 };
    // A checked-out claim deliberately waits on another database. Its per-statement timeouts still
    // apply; disabling only this idle timer also permits a large bad batch to finish isolation.
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    await hooks.afterFetch?.(rows);
    const failures = new Map(),
      records = [];
    for (const row of rows) {
      if (validRaw(row)) records.push(row);
      else failures.set(row.seq, 'invalid_raw');
    }
    const started = performance.now();
    let written = 0,
      retryCode;
    try {
      written = await store(final, records, failures);
    } catch (error) {
      // A commit can succeed just before disconnection. Retain all unconfirmed receipts.
      retryCode = /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : 'store_unavailable';
      for (const record of records) failures.delete(record.seq);
    }
    const elapsed = performance.now() - started;
    if (!retryCode) await hooks.afterCommit?.(rows);
    const stored = retryCode ? [] : records.filter((r) => !failures.has(r.seq));
    const retry = retryCode ? records : [];
    const storedBytes = stored.reduce((sum, r) => sum + r.bytes, 0);
    const batchBytes = rows.reduce((sum, r) => sum + r.bytes, 0);
    await client.query(
      `WITH settled AS (
         UPDATE log_intake_events SET state='stored',raw=NULL,stored_at=statement_timestamp(),failure_code=NULL
         WHERE seq=ANY($1::bigint[]) RETURNING bytes
       ), failed AS (
         UPDATE log_intake_events AS e SET state='quarantined',failure_code=f.reason,attempts=attempts+1
         FROM unnest($2::bigint[],$3::text[]) AS f(seq,reason) WHERE e.seq=f.seq RETURNING 1
       ), delayed AS (
         UPDATE log_intake_events SET attempts=least(attempts,1000000000)+1, failure_code=$5,
           available_at=statement_timestamp()+least($6::float8*power(2::float8,least(attempts,30)),$7::float8)*interval '1 millisecond'
         WHERE seq=ANY($4::bigint[]) RETURNING 1
       ), totals AS (
         SELECT count(*) AS n,coalesce(sum(bytes),0) AS size,(SELECT count(*) FROM failed) AS bad,
                (SELECT count(*) FROM delayed) AS retry FROM settled
       ) UPDATE log_intake_capacity c SET events=c.events-t.n,bytes=c.bytes-t.size,quarantined=c.quarantined+t.bad,
         batches=c.batches+1,processed=c.processed+t.n,inserted=c.inserted+t.n,
         stored_bytes=c.stored_bytes+t.size,inserted_bytes=c.inserted_bytes+t.size,retries=c.retries+t.retry,
         last_batch_events=$8,last_batch_bytes=$9,last_write_ms=$10 FROM totals t WHERE c.id`,
      [
        stored.map((r) => r.seq),
        [...failures.keys()],
        [...failures.values()],
        retry.map((r) => r.seq),
        retryCode,
        config.workerRetryMs,
        config.workerRetryMaxMs,
        rows.length,
        batchBytes,
        elapsed,
      ],
    );
    // The acknowledgment and removal of raw data commit together. A crash here undoes both.
    await hooks.beforeCleanup?.(rows);
    return {
      claimed: rows.length,
      processed: stored.length,
      quarantined: failures.size,
      retries: retry.length,
      inserted: written,
      bytes: storedBytes,
    };
  });
}

/** Start a bounded single-flight worker; a full batch wakes early and small batches flush on the timer.
 * close() stops scheduling and waits for the current transaction, leaving its unresolved receipts durable.
 */
export function startIntakeWorker(intake, final, config) {
  let stopped = false,
    timer,
    active,
    signaledEvents = 0,
    signaledBytes = 0,
    backoff = 0,
    immediate = false;
  function full() {
    return signaledEvents >= config.workerBatchEvents || signaledBytes >= config.workerBatchBytes;
  }
  function schedule(delay) {
    if (timer && immediate && delay === 0) return;
    clearTimeout(timer);
    immediate = delay === 0;
    if (!stopped) timer = setTimeout(run, delay).unref();
  }
  function run() {
    timer = undefined;
    if (stopped || active) return;
    signaledEvents = 0;
    signaledBytes = 0;
    active = drainIntake(intake, final, config)
      .then(
        (result) => {
          backoff = result.retries
            ? Math.min(config.workerRetryMaxMs, backoff ? backoff * 2 : config.workerRetryMs)
            : 0;
          return backoff || (result.claimed ? 0 : config.workerFlushMs);
        },
        () => {
          backoff = Math.min(config.workerRetryMaxMs, backoff ? backoff * 2 : config.workerRetryMs);
          return backoff;
        },
      )
      .then((delay) => {
        active = undefined;
        schedule(!backoff && full() ? 0 : delay);
      });
  }
  schedule(config.workerFlushMs);
  return {
    wake(events = 1, bytes = 0) {
      signaledEvents += events;
      signaledBytes += bytes;
      if (!active && !backoff && full()) schedule(0);
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
