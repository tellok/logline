## Context

The direct writer charges quota, parses and indexes every event across all query indexes, updates tag metadata, and waits for a final-store WAL commit on every HTTP request. All reporters already transmit stable event IDs.

## Goals / Non-Goals

A positive acknowledgment survives process loss and query-store outages when independently deployed. Sustained end-to-end throughput and burst acknowledgment latency must beat the direct PostgreSQL batch writer under concurrent Explorer load. Workers must reconcile ambiguous commits without duplicating rows or inflating derived rollups. External message brokers, binary attachment stores and lossy server-side dynamic sampling remain outside the default deployment footprint.

## Decisions

Separate the intake database schema by access pattern instead of updating one heavily indexed per-event table twice:

1. **Compact append-only receipt registry (`log_intake_receipts`)**: stores `(project_id, event_id, prune_at)` once at admission and is never updated by workers, eliminating MVCC dead-tuple and index churn during consumption.
2. **Ephemeral batch-segment stream (`log_intake_queue`)**: latency-adaptive sharded cross-project coalescing lanes execute a single-round-trip PL/pgSQL admission function (`log_intake_admit`) that verifies credentials lock-free (backed by a bounded edge revocation cache), uses `FOR UPDATE SKIP LOCKED` on multi-project quota rows so blocked projects fall back to isolated lanes without head-of-line blocking, enforces striped capacity shards (`log_intake_capacity`), and appends packed NDJSON batch segments (`<= 256` events) before synchronous WAL commit. On low-latency NVMe WAL, traffic fans across four lanes; on higher-latency disks, traffic folds onto a single group-commit lane so concurrent writers share one WAL `fsync`.
3. **Zero-WAL session-advisory-lock claiming (`log_intake_claim`) & single-parameter bulk writes**: background workers claim project-grouped segments using 64-bit table-scoped session advisory locks (zero WAL, zero dirty pages, zero held `xmin` horizon on intake, instantaneous release on process exit) while stopping before locking beyond `workerBatchEvents` or `workerBatchBytes`. Workers pre-sort events in a dedicated worker thread, bulk-insert final rows via a single `jsonb_to_recordset` statement (`ON CONFLICT DO NOTHING`), and delete completed segments asynchronously only after the synchronous final-store commit succeeds. Permanently failed events move to `log_intake_quarantine` with raw payload and failure code preserved for operator replay.
4. **Derived minute-bucketed severity rollups (`project_level_buckets`)**: statement-level transition triggers on `log_events` maintain exact backend-striped `(project_id, bucket_ms, level, slot)` counts from newly inserted and pruned rows only, avoiding cross-worker row-lock contention. Replays after ambiguous commits emit zero transition rows and never double-count. Explorer `count` groups and minute-aligned series read interior minutes from `project_level_buckets` and partial sub-minute edges from `log_events`.
5. **Client compression and optional offline outbox**: `logline-server-reporter` supports opt-in `compression: 'gzip'` (paired with bounded async `gunzip` on `POST /api/v1/logs`), and `logline/plugin/reporting` supports an optional `ReportingStorage` outbox (including `createIndexedDBReportingStorage`) for retrying unacknowledged events across reloads without blocking `onLog`.

## Risks / Trade-offs

Intake capacity reserves striped shards in parallel while headroom exceeds the in-flight margin and switches to a serialized advisory lock near capacity so exact count and byte bounds hold. Async commit is used strictly for post-final-commit segment deletion; intake admission, retry backoff, quarantine and final query commits all enforce synchronous WAL flushes. First cutover from direct writes requires both stores online to stream existing keys, retained event IDs and active minute quotas.
