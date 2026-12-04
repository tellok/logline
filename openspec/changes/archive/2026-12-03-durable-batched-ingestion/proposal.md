## Why

Synchronous final writes couple upload latency and availability to indexing. Issue #69 calls for separating durable raw receipt from batched query-database commits so burst latency stays low and sustained end-to-end throughput improves without risking accepted reports.

## What Changes

- **BREAKING** Valid uploads return HTTP 202 after durable raw intake. Authorized queries see events after a background worker batch commits.
- Bound shared raw storage via compact append-only receipts and batch-segment queues, coalesce overlapping per-project uploads, accept optional gzip-compressed payloads, retry transient failures, and preserve replayable failed records in quarantine.
- Maintain atomic derived minute-bucketed severity rollups alongside per-event records so Explorer volume and severity aggregations stay fast during heavy writes without inflating counts on replay.
- Add bounded client rate limiting, deduplication, overflow selection, best-effort lifecycle flush, optional gzip upload compression, and optional persistent retry outbox storage.
- Qualify the new path against the direct PostgreSQL batch writer under matched query, burst, saturation and fault workloads.

## Capabilities

### New Capabilities

### Modified Capabilities

- `server-ingestion`: coalesced segment-batched durable admission, bounded gzip decoding, session-advisory-lock worker batches, derived rollups, overload and replay.
- `server-operations`: independent storage, striped capacity telemetry, observable consumer progress, recovery and shutdown.
- `server-reporting`: optional gzip compression and partial durable capacity acknowledgments on HTTP 503.
- `async-reporting`: bounded reporting policies, lifecycle flush and optional persistent retry outbox.

## Impact

Changes the SDK, reporter, server, deployment templates, benchmarks and bilingual operator and consumer guidance. Existing event IDs, payloads, keys, quotas and API paths remain compatible.
