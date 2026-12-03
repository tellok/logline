import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { digest, validProjectKey } from './auth.mjs';
import { getKeyCache, rememberKeyState } from './admission-catalog.mjs';
import { transaction } from './db.mjs';
import { fault, partition } from './ingest.mjs';

export { drainIntake, startIntakeWorker } from './intake-worker.mjs';

const ADMIT_SIGNATURE =
  'log_intake_admit(uuid[],bytea[],integer[],bigint[],text[],integer[],text[],integer[],boolean,bigint,bigint,bigint,bigint,text,integer,integer,smallint,boolean,boolean)';

/** Initialize the intake store without contacting the final database or rewriting its schema. */
export async function migrateIntake(pool) {
  // This marker is the final function created by a single transactional migration. A warm
  // restart must not acquire DDL locks on receipts currently being processed by another replica.
  const ready = `SELECT to_regprocedure('${ADMIT_SIGNATURE}') IS NOT NULL AS ready`;
  if ((await pool.query(ready)).rows[0].ready) return;
  const sql = await readFile(new URL('./intake.sql', import.meta.url), 'utf8');
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1819240293, 2)');
    if (!(await client.query(ready)).rows[0].ready) await client.query(sql);
  });
}

const busyProject = Symbol('busy project');
const invalidKey = () => fault(401, 'unauthenticated', 'A valid project key is required.');
const forbiddenKey = () => fault(403, 'forbidden', 'Operation not permitted.');

function prepareRequest(pool, token, projectId, body) {
  if (!validProjectKey(token)) throw invalidKey();
  const secretDigest = digest(token);
  const hex = secretDigest.toString('hex');
  const cached = getKeyCache(pool).get(hex);
  if (cached) {
    if (cached.revoked) {
      if (Date.now() < cached.until) throw invalidKey();
      getKeyCache(pool).delete(hex);
    }
  }
  const { valid, rejectedEventIds } = partition(body.events, true);
  let validBytes = 0;
  const raws = new Array(valid.length);
  for (let i = 0; i < valid.length; i++) {
    validBytes += valid[i].bytes;
    raws[i] = valid[i].raw;
  }
  return { secretDigest, hex, projectId, valid, validBytes, ndjson: raws.join('\n'), rejectedEventIds };
}

let nextAdmissionSlot = 0;

async function admitGroup(pool, group, config, skipBusy = false, forceExclusive = false) {
  const slot = nextAdmissionSlot++ & 15;
  const indexed = group.map((req, origIdx) => ({ req, origIdx }));
  if (indexed.length > 1) {
    indexed.sort(
      (a, b) =>
        (a.req.projectId < b.req.projectId ? -1 : a.req.projectId > b.req.projectId ? 1 : 0) ||
        (a.req.hex < b.req.hex ? -1 : a.req.hex > b.req.hex ? 1 : 0) ||
        a.origIdx - b.origIdx,
    );
  }
  const reqProjects = new Array(indexed.length);
  const reqDigests = new Array(indexed.length);
  const reqCounts = new Array(indexed.length);
  const reqBytes = new Array(indexed.length);
  const reqNdjson = new Array(indexed.length);
  const evReq = [];
  const evIds = [];
  const evBytes = [];
  let hasIntraDups = false;
  const seenInGroup = indexed.length > 1 ? new Set() : null;
  for (let i = 0; i < indexed.length; i++) {
    const req = indexed[i].req;
    reqProjects[i] = req.projectId;
    reqDigests[i] = req.secretDigest;
    reqCounts[i] = req.valid.length;
    reqBytes[i] = req.validBytes;
    reqNdjson[i] = req.ndjson;
    const reqNo = i + 1;
    for (let j = 0; j < req.valid.length; j++) {
      const entry = req.valid[j];
      const id = entry.event.id;
      evReq.push(reqNo);
      evIds.push(id);
      evBytes.push(entry.bytes);
      if (seenInGroup && !hasIntraDups) {
        const pair = req.projectId + '/' + id;
        if (seenInGroup.has(pair)) hasIntraDups = true;
        else seenInGroup.add(pair);
      }
    }
  }
  const segEvents = Math.max(1, Math.min(256, config.workerBatchEvents ?? 500));
  const segBytes = Math.max(1, Math.min(524288, config.workerBatchBytes ?? 1048576));
  const overflow = config.queueOverflow ?? 'accept-fitting';
  const { rows } = await pool.query(
    `SELECT * FROM log_intake_admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      reqProjects,
      reqDigests,
      reqCounts,
      reqBytes,
      reqNdjson,
      evReq,
      evIds,
      evBytes,
      hasIntraDups,
      config.projectEvents,
      config.projectBytes,
      config.queueEvents,
      config.queueBytes,
      overflow,
      segEvents,
      segBytes,
      slot,
      forceExclusive,
      skipBusy,
    ],
  );
  if (rows.length === 1 && rows[0].out_status === -1) {
    return admitGroup(pool, group, config, skipBusy, true);
  }
  const outcomes = new Array(group.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const { req, origIdx } = indexed[row.out_req - 1];
    if (row.out_status === -2) {
      outcomes[origIdx] = busyProject;
    } else if (row.out_status === 401) {
      // Short negative cache shields the intake database from revoked/invalid credential floods.
      rememberKeyState(pool, req.hex, { revoked: true, until: Date.now() + 250 });
      outcomes[origIdx] = invalidKey();
    } else if (row.out_status === 403) {
      outcomes[origIdx] = forbiddenKey();
    } else {
      rememberKeyState(pool, req.hex, { revoked: false, projectId: req.projectId, until: Infinity });
      const body = {
        acceptedEventIds: row.out_accepted ?? [],
        retryableEventIds: row.out_retryable ?? [],
        rejectedEventIds: req.rejectedEventIds,
      };
      if (row.out_retry_ms > 0) body.retryAfterMs = row.out_retry_ms;
      outcomes[origIdx] = {
        status: row.out_status,
        body,
        inserted: row.out_inserted,
        bytes: row.out_bytes,
      };
    }
  }
  return outcomes;
}

/** Authenticate and durably admit a single upload envelope. */
export async function receive(pool, token, projectId, body, config) {
  const req = prepareRequest(pool, token, projectId, body);
  const [outcome] = await admitGroup(pool, [req], config, false);
  if (outcome instanceof Error) throw outcome;
  return outcome;
}

const MAX_GROUP_REQUESTS = 16;
const MAX_GROUP_EVENTS = 2500;
const MAX_GROUP_BYTES = 4 * 1024 * 1024;
const MAX_SHARDS = 4;

function takeGroup(queue) {
  const group = [];
  let events = 0;
  let bytes = 0;
  while (queue.length && group.length < MAX_GROUP_REQUESTS) {
    const next = queue[0];
    const nextEvents = next.valid.length;
    if (group.length && (events + nextEvents > MAX_GROUP_EVENTS || bytes + next.wireBytes > MAX_GROUP_BYTES)) {
      break;
    }
    queue.shift();
    group.push(next);
    events += nextEvents;
    bytes += next.wireBytes;
  }
  return group;
}

/**
 * Latency-adaptive sharded cross-project coalescing admission coordinator with noisy-neighbor isolation.
 * On low-latency NVMe WAL (<10ms commit), projects fan across 4 non-overlapping lanes to feed parallel CPU
 * cores; on higher-latency disks (>14ms commit, such as single SATA SSDs or throttled cloud volumes), traffic
 * folds smoothly onto 1 group-commit lane so all concurrent writers coalesce into a single WAL fsync.
 * Multi-project groups use SKIP LOCKED so any externally locked project falls out to an isolated lane.
 */
export function createIntakeAdmission(pool, config) {
  const isolatedProjects = new Map();
  const projectShards = new Map();
  let nextShard = 0;
  let activeShards = MAX_SHARDS;
  let commitEmaMs = 3;

  function shardFor(projectId) {
    let base = projectShards.get(projectId);
    if (base === undefined) {
      base = nextShard++ & (MAX_SHARDS - 1);
      if (projectShards.size < 4096) projectShards.set(projectId, base);
    }
    return base & (activeShards - 1);
  }

  async function drainIsolated(projectId, queue) {
    try {
      while (queue.length) {
        const group = takeGroup(queue);
        try {
          const outcomes = await admitGroup(pool, group, config, false);
          for (let i = 0; i < group.length; i++) {
            if (outcomes[i] instanceof Error) group[i].reject(outcomes[i]);
            else group[i].resolve(outcomes[i]);
          }
        } catch (error) {
          for (let i = 0; i < group.length; i++) group[i].reject(error);
        }
      }
    } finally {
      if (!queue.length) isolatedProjects.delete(projectId);
      else void drainIsolated(projectId, queue);
    }
  }

  function createShardLane() {
    const pending = [];
    let running = false;
    let scheduled = false;

    async function drain() {
      try {
        while (pending.length) {
          const group = takeGroup(pending);
          const multiProject = group.some((r) => r.projectId !== group[0].projectId);
          const started = performance.now();
          let outcomes;
          try {
            outcomes = await admitGroup(pool, group, config, multiProject);
          } catch (error) {
            for (let i = 0; i < group.length; i++) group[i].reject(error);
            continue;
          }
          const elapsed = performance.now() - started;
          const newlyIsolated = new Set();
          for (let i = 0; i < group.length; i++) {
            const req = group[i];
            const outcome = outcomes[i];
            if (outcome === busyProject) {
              let pQueue = isolatedProjects.get(req.projectId);
              if (!pQueue) {
                pQueue = [];
                isolatedProjects.set(req.projectId, pQueue);
                newlyIsolated.add(req.projectId);
              }
              pQueue.push(req);
            } else if (outcome instanceof Error) {
              req.reject(outcome);
            } else {
              req.resolve(outcome);
            }
          }
          if (!newlyIsolated.size) {
            commitEmaMs = commitEmaMs * 0.8 + elapsed * 0.2;
            if (commitEmaMs > 14) activeShards = 1;
            else if (commitEmaMs < 10) activeShards = MAX_SHARDS;
          } else {
            for (let i = 0; i < pending.length;) {
              const req = pending[i];
              if (newlyIsolated.has(req.projectId)) {
                isolatedProjects.get(req.projectId).push(req);
                pending.splice(i, 1);
              } else {
                i++;
              }
            }
            for (const projectId of newlyIsolated) {
              void drainIsolated(projectId, isolatedProjects.get(projectId));
            }
          }
        }
      } finally {
        running = false;
        if (pending.length && !scheduled) {
          running = true;
          void drain();
        }
      }
    }

    return {
      enqueue(req) {
        pending.push(req);
        if (!running && !scheduled) {
          scheduled = true;
          setImmediate(() => {
            scheduled = false;
            if (!running && pending.length) {
              running = true;
              void drain();
            }
          });
        }
      },
    };
  }

  const lanes = Array.from({ length: MAX_SHARDS }, createShardLane);

  return (token, projectId, body, wireBytes = 0) => {
    let req;
    try {
      req = prepareRequest(pool, token, projectId, body);
    } catch (error) {
      return Promise.reject(error);
    }
    const maxBytes = config.maxBytes ?? 1048576;
    req.wireBytes = Number.isSafeInteger(wireBytes) && wireBytes > 0 && wireBytes <= maxBytes ? wireBytes : maxBytes;
    return new Promise((resolve, reject) => {
      req.resolve = resolve;
      req.reject = reject;
      const pQueue = isolatedProjects.get(projectId);
      if (pQueue) pQueue.push(req);
      else lanes[shardFor(projectId)].enqueue(req);
    });
  };
}

/** Return durable queue occupancy and processing counters; quarantined payloads are included in raw bytes. */
export async function intakeStats(pool) {
  const {
    rows: [row],
  } = await pool.query(
    `WITH totals AS (
       SELECT
         greatest(0, coalesce(sum(events), 0) - coalesce(sum(quarantined), 0)) AS pending,
         greatest(0, coalesce(sum(bytes), 0)) AS bytes,
         greatest(0, coalesce(sum(quarantined), 0)) AS quarantined,
         coalesce(sum(batches), 0) AS batches,
         coalesce(sum(processed), 0) AS processed,
         coalesce(sum(inserted), 0) AS inserted,
         coalesce(sum(retries), 0) AS retries,
         coalesce(sum(stored_bytes), 0) AS "storedBytes",
         coalesce(sum(inserted_bytes), 0) AS "insertedBytes"
       FROM log_intake_capacity
     ), latest AS (
       SELECT
         last_batch_events AS "lastBatchEvents",
         last_batch_bytes AS "lastBatchBytes",
         last_write_ms AS "lastWriteMs"
       FROM log_intake_capacity
       ORDER BY updated_at DESC, slot ASC
       LIMIT 1
     )
     SELECT totals.*, latest.*,
       coalesce(greatest(0, extract(epoch FROM clock_timestamp() - (SELECT min(received_at) FROM log_intake_queue))), 0) AS "lagSeconds"
     FROM totals CROSS JOIN latest`,
  );
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
}

/** Requeue a quarantined receipt after its cause is repaired. The original raw payload stays charged to capacity. */
export async function replayIntake(pool, projectId, eventId) {
  const result = await pool.query(
    `WITH removed AS (
       DELETE FROM log_intake_quarantine
       WHERE project_id = $1 AND event_id = $2
       RETURNING project_id, event_id, key_id, received_at, raw, bytes
     ), queued AS (
       INSERT INTO log_intake_queue (project_id, key_id, received_at, event_count, bytes, available_at, event_ids, event_bytes, payload)
       SELECT project_id, key_id, received_at, 1, bytes, clock_timestamp(), ARRAY[event_id], ARRAY[bytes], raw
       FROM removed
       RETURNING 1
     )
     UPDATE log_intake_capacity
     SET quarantined = quarantined - 1
     WHERE slot = 0 AND EXISTS (SELECT 1 FROM queued)`,
    [projectId, eventId],
  );
  return result.rowCount === 1;
}

/** Reclaim at most 5,000 expired completed receipts after confirming that their final rows are gone.
 * An unavailable primary leaves every receipt in place. Pending and quarantined inputs are never candidates.
 */
export async function pruneIntakeReceipts(pool, days, final) {
  const { rows } = await pool.query(
    `SELECT r.project_id, r.event_id
     FROM log_intake_receipts r
     WHERE r.prune_at < statement_timestamp() - ($1::int * interval '1 day')
       AND NOT EXISTS (
         SELECT 1 FROM log_intake_quarantine q
         WHERE q.project_id = r.project_id AND q.event_id = r.event_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM log_intake_queue p
         WHERE p.project_id = r.project_id AND r.event_id = ANY(p.event_ids)
       )
     ORDER BY r.prune_at
     LIMIT 5000`,
    [days],
  );
  if (!rows.length) return 0;
  const { rows: absent } = await final.query(
    `SELECT c.ord FROM unnest($1::int[], $2::uuid[], $3::text[]) AS c(ord, project_id, event_id)
     LEFT JOIN LATERAL (
       SELECT 1 AS present FROM log_events e
       WHERE e.project_id = c.project_id AND e.event_id = c.event_id LIMIT 1
     ) found ON true
     WHERE found.present IS NULL`,
    [rows.map((_, i) => i), rows.map((r) => r.project_id), rows.map((r) => r.event_id)],
  );
  const gone = new Set(absent.map((r) => r.ord));
  const deferProj = [],
    deferIds = [],
    delProj = [],
    delIds = [];
  for (let i = 0; i < rows.length; i++) {
    if (gone.has(i)) {
      delProj.push(rows[i].project_id);
      delIds.push(rows[i].event_id);
    } else {
      deferProj.push(rows[i].project_id);
      deferIds.push(rows[i].event_id);
    }
  }
  const { rowCount } = await pool.query(
    `WITH deferred AS (
       UPDATE log_intake_receipts r
       SET prune_at = statement_timestamp() - ($1::int * interval '1 day') + interval '1 hour'
       FROM unnest($2::uuid[], $3::text[]) AS d(project_id, event_id)
       WHERE r.project_id = d.project_id AND r.event_id = d.event_id
     )
     DELETE FROM log_intake_receipts r
     USING unnest($4::uuid[], $5::text[]) AS x(project_id, event_id)
     WHERE r.project_id = x.project_id AND r.event_id = x.event_id`,
    [days, deferProj, deferIds, delProj, delIds],
  );
  return rowCount;
}
