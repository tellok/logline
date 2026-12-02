import { readFile } from 'node:fs/promises';
import { digest, validProjectKey } from './auth.mjs';
import { transaction } from './db.mjs';
import { fault, partition } from './ingest.mjs';

export { drainIntake, startIntakeWorker } from './intake-worker.mjs';

/** Initialize the intake store without contacting the final database or rewriting its schema. */
export async function migrateIntake(pool) {
  // This marker is the final table created by a single transactional migration. A warm
  // restart must not acquire DDL locks on receipts currently being processed by another replica.
  const ready = "SELECT to_regclass('log_intake_capacity') IS NOT NULL AS ready";
  if ((await pool.query(ready)).rows[0].ready) return;
  const sql = await readFile(new URL('./intake.sql', import.meta.url), 'utf8');
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1819240293, 2)');
    if (!(await client.query(ready)).rows[0].ready) await client.query(sql);
  });
}

const reservationRace = Symbol('retry capacity reservation');

async function admit(client, token, projectId, body, config, lockCapacity) {
  const {
    rows: [key],
  } = await client.query(
    `WITH authorized AS MATERIALIZED (
       SELECT project_id,key_id FROM log_intake_keys WHERE secret_digest=$1 AND revoked_at IS NULL FOR SHARE
     ), locked AS MATERIALIZED (
       SELECT q.window_start,q.events,q.bytes FROM log_intake_quota q
       JOIN authorized k ON q.project_id=k.project_id WHERE q.project_id=$2 FOR UPDATE OF q
     ), initialize AS (
       INSERT INTO log_intake_quota(project_id,window_start,events,bytes)
       SELECT project_id,date_trunc('minute',clock_timestamp()),0,0 FROM authorized
       WHERE project_id=$2 AND NOT EXISTS(SELECT 1 FROM locked) ON CONFLICT DO NOTHING
     ) SELECT k.*,q.window_start,q.events,q.bytes FROM authorized k LEFT JOIN locked q ON true`,
    [digest(token), projectId],
  );
  if (!key) throw fault(401, 'unauthenticated', 'A valid project key is required.');
  if (key.project_id !== projectId) throw fault(403, 'forbidden', 'Operation not permitted.');
  const { valid, rejectedEventIds } = partition(body.events, true);
  const result = { acceptedEventIds: [], retryableEventIds: [], rejectedEventIds };
  if (!valid.length) return { status: 202, body: result, inserted: 0, bytes: 0 };
  // A competing replica might have initialized this project's first row since the previous snapshot.
  const quota = key.window_start
    ? key
    : (
        await client.query('SELECT window_start,events,bytes FROM log_intake_quota WHERE project_id=$1 FOR UPDATE', [
          projectId,
        ])
      ).rows[0];
  const ids = valid.map(({ event }) => event.id);
  const {
    rows: [capacity],
  } = await client.query(
    `SELECT events,bytes,date_trunc('minute',statement_timestamp()) AS minute,
       ceil(extract(epoch FROM date_trunc('minute',statement_timestamp()) + interval '1 minute' - statement_timestamp())*1000)::int AS delay,
       ARRAY(SELECT event_id FROM log_intake_events WHERE project_id=$1 AND event_id=ANY($2::text[])) AS existing
     FROM log_intake_capacity WHERE id` + (lockCapacity ? ' FOR UPDATE' : ''),
    [projectId, ids],
  );
  const existing = new Set(capacity.existing);
  const fresh = valid.filter(({ event }) => !existing.has(event.id));
  if (!fresh.length) return { status: 202, body: { ...result, acceptedEventIds: ids }, inserted: 0, bytes: 0 };
  const sameMinute = Number(quota.window_start) === Number(capacity.minute);
  const quotaEvents = sameMinute ? Number(quota.events) : 0;
  const quotaBytes = sameMinute ? Number(quota.bytes) : 0;
  const slots = config.queueEvents - Number(capacity.events);
  const space = config.queueBytes - Number(capacity.bytes);
  const freshBytes = fresh.reduce((sum, entry) => sum + entry.bytes, 0);
  const overQuota = fresh.length + quotaEvents > config.projectEvents || freshBytes + quotaBytes > config.projectBytes;
  const retryBatch = config.queueOverflow === 'retry-batch' && (fresh.length > slots || freshBytes > space);
  if (overQuota || retryBatch) {
    result.acceptedEventIds = ids.filter((id) => existing.has(id));
    result.retryableEventIds = fresh.map(({ event }) => event.id);
    result.retryAfterMs = overQuota ? Math.max(1, capacity.delay) : 1000;
    return { status: overQuota ? 429 : 503, body: result, inserted: 0, bytes: 0 };
  }
  const selected = [];
  let bytes = 0;
  for (const entry of fresh) {
    if (selected.length >= slots || bytes + entry.bytes > space) result.retryableEventIds.push(entry.event.id);
    else {
      selected.push(entry);
      existing.add(entry.event.id);
      bytes += entry.bytes;
    }
  }
  result.acceptedEventIds = ids.filter((id) => existing.has(id));
  const status = result.retryableEventIds.length ? 503 : 202;
  if (status === 503) result.retryAfterMs = 1000;
  if (selected.length) {
    // The aggregate dependency keeps the global row unlocked during raw insertion. The
    // compare-and-update below rechecks competing reservations on PostgreSQL's current row.
    const reservation = await client.query(
      `WITH admitted AS (
        INSERT INTO log_intake_events(project_id,event_id,key_id,raw,bytes)
        SELECT $1,e.id,$2,e.raw,e.bytes FROM unnest($3::text[],$4::text[],$5::int[]) AS e(id,raw,bytes)
        RETURNING 1
       ), charged AS (
        UPDATE log_intake_quota SET events=$6,bytes=$7,window_start=$8 WHERE project_id=$1
       ) UPDATE log_intake_capacity c SET events=c.events+a.n,bytes=c.bytes+$9
         FROM (SELECT count(*) AS n FROM admitted) a
         WHERE c.id AND c.events+a.n<=$10 AND c.bytes+$9<=$11`,
      [
        projectId,
        key.key_id,
        selected.map(({ event }) => event.id),
        selected.map(({ raw }) => raw),
        selected.map((e) => e.bytes),
        quotaEvents + selected.length,
        quotaBytes + bytes,
        capacity.minute,
        bytes,
        config.queueEvents,
        config.queueBytes,
      ],
    );
    if (!reservation.rowCount) throw reservationRace;
  }
  return { status, body: result, inserted: selected.length, bytes };
}

/** Authenticate and commit new raw records, shared quota usage, and exact bounded capacity.
 * If another project fills the queue during an optimistic append the whole attempt rolls back;
 * one locked retry then decides which records fit. No uncommitted IDs are acknowledged.
 */
export async function receive(pool, token, projectId, body, config) {
  if (!validProjectKey(token)) throw fault(401, 'unauthenticated', 'A valid project key is required.');
  try {
    return await transaction(pool, (client) => admit(client, token, projectId, body, config, false));
  } catch (error) {
    if (error !== reservationRace) throw error;
  }
  return transaction(pool, (client) => admit(client, token, projectId, body, config, true));
}

/** Return durable queue occupancy and processing counters; quarantined payloads are included in raw bytes. */
export async function intakeStats(pool) {
  const {
    rows: [row],
  } = await pool.query(
    `SELECT events-quarantined AS pending,bytes,quarantined,batches,processed,inserted,retries,
      stored_bytes AS "storedBytes",inserted_bytes AS "insertedBytes",last_batch_events AS "lastBatchEvents",
      last_batch_bytes AS "lastBatchBytes",last_write_ms AS "lastWriteMs",
      greatest(0,extract(epoch FROM clock_timestamp()-(SELECT min(received_at) FROM log_intake_events WHERE state='pending'))) AS "lagSeconds"
     FROM log_intake_capacity WHERE id`,
  );
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
}

/** Requeue a quarantined receipt after its cause is repaired. The original raw payload stays charged to capacity. */
export async function replayIntake(pool, projectId, eventId) {
  const result = await pool.query(
    `WITH replay AS (UPDATE log_intake_events SET state='pending', attempts=0, available_at=clock_timestamp(),failure_code=NULL
      WHERE project_id=$1 AND event_id=$2 AND state='quarantined' RETURNING 1)
     UPDATE log_intake_capacity SET quarantined=quarantined-1 WHERE id AND EXISTS(SELECT 1 FROM replay)`,
    [projectId, eventId],
  );
  return result.rowCount === 1;
}

/** Reclaim at most 5,000 expired completed receipts after confirming that their final rows are gone.
 * An unavailable primary leaves every receipt in place. Sequence IDs prevent a concurrent sweep
 * from deleting a newly created receipt for the same event. Raw inputs are never candidates.
 */
export async function pruneIntakeReceipts(pool, days, final) {
  const { rows } = await pool.query(
    `SELECT seq,project_id,event_id FROM log_intake_events
     WHERE state='stored' AND stored_at < statement_timestamp() - ($1::int * interval '1 day')
       AND available_at <= statement_timestamp()
     ORDER BY stored_at LIMIT 5000`,
    [days],
  );
  if (!rows.length) return 0;
  const { rows: absent } = await final.query(
    `SELECT c.seq FROM unnest($1::bigint[], $2::uuid[], $3::text[]) AS c(seq,project_id,event_id)
     LEFT JOIN LATERAL (SELECT 1 AS present FROM log_events e
       WHERE e.project_id=c.project_id AND e.event_id=c.event_id LIMIT 1) found ON true
     WHERE found.present IS NULL`,
    [rows.map((r) => r.seq), rows.map((r) => r.project_id), rows.map((r) => r.event_id)],
  );
  const gone = new Set(absent.map((r) => r.seq));
  const { rowCount } = await pool.query(
    `WITH deferred AS (
      UPDATE log_intake_events SET available_at=statement_timestamp()+interval '1 hour'
      WHERE state='stored' AND seq=ANY($1::bigint[])
     ) DELETE FROM log_intake_events WHERE state='stored' AND seq=ANY($2::bigint[])`,
    [rows.filter((r) => !gone.has(r.seq)).map((r) => r.seq), [...gone]],
  );
  return rowCount;
}
