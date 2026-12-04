import { performance } from 'node:perf_hooks';
import { transaction } from './db.mjs';
import { validEvent } from './ingest.mjs';

// A constraint or invalid value can be isolated to its offending event. Connectivity, schema,
// resource and unknown-commit failures must preserve every unresolved raw receipt for retry.
function dataFailure(error) {
  return /^22[0-9A-Z]{3}$/.test(error.code ?? '') || ['23502', '23503', '23514'].includes(error.code);
}

function compareRecords(a, b) {
  if (a.project_id !== b.project_id) return a.project_id < b.project_id ? -1 : 1;
  if (a.event_id !== b.event_id) return a.event_id < b.event_id ? -1 : 1;
  return 0;
}

const BULK_WRITE_SQL = `WITH inserted AS (
  INSERT INTO log_events(project_id,event_id,ingest_key_id,received_at,level,timestamp_ms,message,fields,context,tags,event)
  SELECT x.p, x.e->>'id', x.k, x.r, x.e->>'level', (x.e->>'timestamp')::bigint, x.e->>'message',
         coalesce(x.e->'fields','{}'::jsonb), coalesce(x.e->'context','{}'::jsonb), coalesce(x.e->'tags','{}'::jsonb), x.e
  FROM jsonb_to_recordset($1::jsonb) AS x(p uuid, k uuid, r timestamptz, e jsonb)
  ON CONFLICT (project_id,event_id) DO NOTHING
  RETURNING project_id, tags, received_at
), tag_keys AS (
  INSERT INTO project_tag_keys(project_id,tag_key,first_seen,last_seen)
  SELECT i.project_id, t.tag_key, min(i.received_at), max(i.received_at)
  FROM inserted i CROSS JOIN LATERAL jsonb_object_keys(i.tags) t(tag_key)
  GROUP BY i.project_id, t.tag_key
  ORDER BY i.project_id, t.tag_key
  ON CONFLICT (project_id,tag_key) DO UPDATE
    SET first_seen = least(project_tag_keys.first_seen, excluded.first_seen),
        last_seen = greatest(project_tag_keys.last_seen, excluded.last_seen)
    WHERE project_tag_keys.first_seen > excluded.first_seen
       OR project_tag_keys.last_seen < excluded.last_seen
)
SELECT count(*)::int AS inserted FROM inserted`;

function encodeBulkPayload(records) {
  const parts = new Array(records.length);
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    parts[i] = `{"p":"${r.project_id}","k":"${r.key_id}","r":${JSON.stringify(r.received_at)},"e":${r.raw}}`;
  }
  return '[' + parts.join(',') + ']';
}

async function bulkWrite(executor, sortedRecords) {
  const {
    rows: [totals],
  } = await executor.query(BULK_WRITE_SQL, [encodeBulkPayload(sortedRecords)]);
  return totals.inserted;
}

// Bisect only a failed data-dependent write. Healthy traffic takes one single-round-trip bulk statement;
// in this recovery transaction a savepoint contains each rejected subset.
async function isolate(client, sortedRecords, failures) {
  await client.query('SAVEPOINT intake_subset');
  try {
    const result = await bulkWrite(client, sortedRecords);
    await client.query('RELEASE SAVEPOINT intake_subset');
    return result;
  } catch (error) {
    if (!dataFailure(error)) throw error;
    await client.query('ROLLBACK TO SAVEPOINT intake_subset; RELEASE SAVEPOINT intake_subset');
    if (sortedRecords.length === 1) {
      failures.set(sortedRecords[0].uid, { item: sortedRecords[0], reason: 'final_' + error.code });
      return 0;
    }
    const middle = Math.floor(sortedRecords.length / 2);
    const left = await isolate(client, sortedRecords.slice(0, middle), failures);
    const right = await isolate(client, sortedRecords.slice(middle), failures);
    return left + right;
  }
}

async function store(db, records, failures) {
  if (!records.length) return 0;
  const sorted = records.length > 1 ? [...records].sort(compareRecords) : records;
  try {
    return await bulkWrite(db, sorted);
  } catch (error) {
    if (!dataFailure(error)) throw error;
    if (sorted.length === 1) {
      failures.set(sorted[0].uid, { item: sorted[0], reason: 'final_' + error.code });
      return 0;
    }
    return transaction(db, (client) => isolate(client, sorted, failures));
  }
}

function validRaw(row) {
  try {
    const event = JSON.parse(row.raw);
    return (
      event?.id === row.event_id &&
      (row.raw.length * 3 <= 65536 || Buffer.byteLength(row.raw) <= 65536) &&
      validEvent(event)
    );
  } catch {
    // Keep the actual raw input in quarantine rather than replacing it with the parser's diagnostic.
    return false;
  }
}

function unpackSegments(segs) {
  const items = [];
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s];
    const ids = seg.event_ids;
    const sizes = seg.event_bytes;
    const lines = seg.payload.split('\n');
    const aligned = lines.length === ids.length;
    const receivedAt = seg.received_at instanceof Date ? seg.received_at.toISOString() : String(seg.received_at);
    for (let i = 0; i < ids.length; i++) {
      items.push({
        uid: items.length,
        segSeq: seg.seq,
        segAttempts: seg.attempts,
        project_id: seg.project_id,
        event_id: ids[i],
        key_id: seg.key_id,
        received_at: receivedAt,
        raw: aligned ? lines[i] : seg.payload,
        bytes: sizes[i],
      });
    }
  }
  return items;
}

let nextWorkerSlot = 0;

/**
 * Claim a count- and byte-bounded set of raw segments via session advisory locks (zero WAL, zero XID),
 * split any dynamically oversized tail segment before running hooks, bulk-write final rows, and delete
 * raw inputs only after the final commit succeeds. A process crash drops the session locks immediately.
 */
export async function drainIntake(intake, final, config, hooks = {}, slotHint) {
  const workerSlot = 16 + ((slotHint ?? nextWorkerSlot++) & 15);
  const client = await intake.connect();
  let discard = false;
  let heldLocks = false;
  try {
    const { rows: segs } = await client.query('SELECT * FROM log_intake_claim($1, $2)', [
      config.workerBatchEvents,
      config.workerBatchBytes,
    ]);
    if (!segs.length) {
      return { claimed: 0, processed: 0, quarantined: 0, retries: 0, inserted: 0, bytes: 0 };
    }
    heldLocks = true;

    let items = unpackSegments(segs);
    let totalBytes = 0;
    let keepCount = 0;
    for (let i = 0; i < items.length; i++) {
      const nextBytes = totalBytes + items[i].bytes;
      if (keepCount > 0 && (keepCount + 1 > config.workerBatchEvents || nextBytes > config.workerBatchBytes)) {
        break;
      }
      totalBytes = nextBytes;
      keepCount++;
      if (keepCount >= config.workerBatchEvents || totalBytes >= config.workerBatchBytes) {
        break;
      }
    }

    // If a segment admitted under wider batch settings exceeds the current worker limits,
    // peel off the excess tail into an unlocked queue row before proceeding so sibling workers can claim it.
    if (keepCount < items.length) {
      const lastSeg = segs[segs.length - 1];
      const lastSegKept = items.slice(0, keepCount).filter((it) => it.segSeq === lastSeg.seq);
      const excess = items.slice(keepCount);
      const keptBytes = lastSegKept.reduce((sum, it) => sum + it.bytes, 0);
      const excessBytes = excess.reduce((sum, it) => sum + it.bytes, 0);
      await client.query('BEGIN; SET LOCAL synchronous_commit = on');
      try {
        await client.query(
          `UPDATE log_intake_queue
           SET event_count = $2, bytes = $3, event_ids = $4, event_bytes = $5, payload = $6
           WHERE seq = $1`,
          [
            lastSeg.seq,
            lastSegKept.length,
            keptBytes,
            lastSegKept.map((it) => it.event_id),
            lastSegKept.map((it) => it.bytes),
            lastSegKept.map((it) => it.raw).join('\n'),
          ],
        );
        await client.query(
          `INSERT INTO log_intake_queue (project_id, key_id, received_at, event_count, bytes, attempts, available_at, failure_code, event_ids, event_bytes, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            lastSeg.project_id,
            lastSeg.key_id,
            lastSeg.received_at,
            excess.length,
            excessBytes,
            lastSeg.attempts,
            lastSeg.available_at,
            lastSeg.failure_code,
            excess.map((it) => it.event_id),
            excess.map((it) => it.bytes),
            excess.map((it) => it.raw).join('\n'),
          ],
        );
        await client.query('COMMIT');
      } catch (splitError) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        throw splitError;
      }
      items = items.slice(0, keepCount);
    }

    await hooks.afterFetch?.(items);

    const failures = new Map();
    const records = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (validRaw(item)) records.push(item);
      else failures.set(item.uid, { item, reason: 'invalid_raw' });
    }

    const started = performance.now();
    let written = 0;
    let retryCode;
    try {
      written = await store(final, records, failures);
    } catch (error) {
      // A commit can succeed just before disconnection. Retain all unconfirmed receipts.
      retryCode = /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : 'store_unavailable';
      failures.clear();
    }
    const elapsed = performance.now() - started;

    if (!retryCode) await hooks.afterCommit?.(items);

    const segSeqs = segs.map((s) => s.seq);
    const batchBytes = items.reduce((sum, r) => sum + r.bytes, 0);

    if (retryCode) {
      await client.query('BEGIN; SET LOCAL synchronous_commit = on');
      try {
        await client.query(
          `WITH delayed AS (
             UPDATE log_intake_queue
             SET attempts = least(attempts, 1000000000) + 1,
                 failure_code = $2,
                 available_at = statement_timestamp() + least($3::float8 * power(2::float8, least(attempts, 30)), $4::float8) * interval '1 millisecond'
             WHERE seq = ANY($1::bigint[])
             RETURNING event_count
           )
           UPDATE log_intake_capacity
           SET batches = batches + 1,
               retries = retries + coalesce((SELECT sum(event_count) FROM delayed), 0),
               last_batch_events = $5,
               last_batch_bytes = $6,
               last_write_ms = $7,
               updated_at = clock_timestamp()
           WHERE slot = $8`,
          [
            segSeqs,
            retryCode,
            config.workerRetryMs,
            config.workerRetryMaxMs,
            items.length,
            batchBytes,
            elapsed,
            workerSlot,
          ],
        );
        await hooks.beforeCleanup?.(items);
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        throw err;
      }
      return {
        claimed: items.length,
        processed: 0,
        quarantined: 0,
        retries: items.length,
        inserted: 0,
        bytes: 0,
      };
    }

    const stored = failures.size ? items.filter((it) => !failures.has(it.uid)) : items;
    const storedBytes = failures.size ? stored.reduce((sum, it) => sum + it.bytes, 0) : batchBytes;

    // Final query rows are already synchronously WAL-flushed. Deleting clean queue segments can commit
    // asynchronously on the intake WAL: even an intake host power loss within ~200ms only replays
    // idempotent rows guarded by ON CONFLICT DO NOTHING, while halving SSD fsync contention.
    await client.query(
      failures.size ? 'BEGIN; SET LOCAL synchronous_commit = on' : 'BEGIN; SET LOCAL synchronous_commit = off',
    );
    try {
      if (failures.size) {
        const failedList = [...failures.values()];
        await client.query(
          `WITH cleared AS (
             DELETE FROM log_intake_queue WHERE seq = ANY($1::bigint[])
           ), isolated AS (
             INSERT INTO log_intake_quarantine (project_id, event_id, key_id, received_at, raw, bytes, attempts, failure_code)
             SELECT * FROM unnest($2::uuid[], $3::text[], $4::uuid[], $5::timestamptz[], $6::text[], $7::int[], $8::int[], $9::text[])
             ON CONFLICT (project_id, event_id) DO UPDATE
               SET raw = excluded.raw,
                   bytes = excluded.bytes,
                   attempts = log_intake_quarantine.attempts + 1,
                   failure_code = excluded.failure_code,
                   quarantined_at = statement_timestamp()
             RETURNING (xmax = 0) AS fresh
           ), quarantine_delta AS (
             UPDATE log_intake_capacity
             SET quarantined = quarantined + coalesce((SELECT count(*) FROM isolated WHERE fresh), 0)
             WHERE slot = 0
           )
           UPDATE log_intake_capacity
           SET events = events - $10,
               bytes = bytes - $11,
               batches = batches + 1,
               processed = processed + $10,
               inserted = inserted + $10,
               stored_bytes = stored_bytes + $11,
               inserted_bytes = inserted_bytes + $11,
               last_batch_events = $12,
               last_batch_bytes = $13,
               last_write_ms = $14,
               updated_at = clock_timestamp()
           WHERE slot = $15`,
          [
            segSeqs,
            failedList.map((f) => f.item.project_id),
            failedList.map((f) => f.item.event_id),
            failedList.map((f) => f.item.key_id),
            failedList.map((f) => f.item.received_at),
            failedList.map((f) => f.item.raw),
            failedList.map((f) => f.item.bytes),
            failedList.map((f) => f.item.segAttempts + 1),
            failedList.map((f) => f.reason),
            stored.length,
            storedBytes,
            items.length,
            batchBytes,
            elapsed,
            workerSlot,
          ],
        );
      } else {
        await client.query(
          `WITH cleared AS (
             DELETE FROM log_intake_queue WHERE seq = ANY($1::bigint[])
           )
           UPDATE log_intake_capacity
           SET events = events - $2,
               bytes = bytes - $3,
               batches = batches + 1,
               processed = processed + $2,
               inserted = inserted + $2,
               stored_bytes = stored_bytes + $3,
               inserted_bytes = inserted_bytes + $3,
               last_batch_events = $4,
               last_batch_bytes = $5,
               last_write_ms = $6,
               updated_at = clock_timestamp()
           WHERE slot = $7`,
          [segSeqs, stored.length, storedBytes, items.length, batchBytes, elapsed, workerSlot],
        );
      }
      await hooks.beforeCleanup?.(items);
      await client.query('COMMIT');
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw err;
    }

    return {
      claimed: items.length,
      processed: stored.length,
      quarantined: failures.size,
      retries: 0,
      inserted: written,
      bytes: storedBytes,
    };
  } finally {
    if (heldLocks && !discard) {
      try {
        await client.query('SELECT pg_advisory_unlock_all()');
      } catch {
        discard = true;
      }
    }
    client.release(discard);
  }
}

/** Start a bounded single-flight worker; a full batch wakes early and small batches flush on the timer.
 * close() stops scheduling and waits for the current transaction, leaving its unresolved receipts durable.
 */
export function startIntakeWorker(intake, final, config, { slot, onBacklog, onClaim } = {}) {
  let stopped = false,
    timer,
    active,
    signaledEvents = 0,
    signaledBytes = 0,
    backoff = 0,
    scheduledDelay = Infinity;

  function full() {
    return signaledEvents >= config.workerBatchEvents || signaledBytes >= config.workerBatchBytes;
  }

  function schedule(delay) {
    if (stopped || delay >= scheduledDelay) return;
    clearTimeout(timer);
    scheduledDelay = delay;
    timer = setTimeout(run, delay).unref();
  }

  function run() {
    timer = undefined;
    scheduledDelay = Infinity;
    if (stopped || active) return;
    const consumedSignalEvents = signaledEvents;
    const consumedSignalBytes = signaledBytes;
    signaledEvents = 0;
    signaledBytes = 0;
    active = drainIntake(intake, final, config, {}, slot)
      .then(
        (result) => {
          onClaim?.(
            Math.max(0, result.claimed - consumedSignalEvents),
            Math.max(0, result.bytes - consumedSignalBytes),
          );
          backoff = result.retries
            ? Math.min(config.workerRetryMaxMs, backoff ? backoff * 2 : config.workerRetryMs)
            : 0;
          const isFullBatch = result.claimed >= config.workerBatchEvents || result.bytes >= config.workerBatchBytes;
          if (!backoff && isFullBatch) {
            onBacklog?.();
          }
          return backoff || (isFullBatch ? 0 : config.workerFlushMs);
        },
        () => {
          backoff = Math.min(config.workerRetryMaxMs, backoff ? backoff * 2 : config.workerRetryMs);
          return backoff;
        },
      )
      .then((delay) => {
        active = undefined;
        const nextDelay =
          !backoff && full() ? 0 : !backoff && signaledEvents > 0 ? Math.min(delay, config.workerFlushMs) : delay;
        schedule(nextDelay);
      });
  }

  schedule(config.workerFlushMs);

  return {
    get busy() {
      return Boolean(active);
    },
    wake(events = 1, bytes = 0, immediate = false) {
      signaledEvents += events;
      signaledBytes += bytes;
      if (!active && !backoff) {
        if (immediate || full()) schedule(0);
        else schedule(config.workerFlushMs);
      }
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      scheduledDelay = Infinity;
      await active;
    },
  };
}
