# Ingestion HTTP API

[简体中文](./server-ingestion.zh-CN.md)

Use a named, write-only [project key](./server-admin.md) bound to the target project. Neither PATs nor deployment administrator credentials can upload. A public client DSN identifies a project, not an authentic producer: anyone who sees it can submit events, not read them. Do not expose backend keys. Project quotas are shared across keys. Use TLS at the ingress and protect the database connection. The server does not provide browser sign-in.

The reporter accepts `https://<key>@<host>[/prefix]/<projectUUID>` (HTTP only for loopback). It sends requests to `<deployment-root>/api/v1/logs` without credentials in the URL. Keep DSNs and Authorization headers out of logs.

**Browser uploads:** Set `LOGLINE_INGEST_ORIGINS` to a comma-separated list of exact browser origins, e.g. `https://app.example.org`. An empty setting accepts any browser origin; list origins to restrict browser uploads. Backend uploads without `Origin` are always unaffected. The upload route supports `OPTIONS` preflight for `POST` with `Authorization`, `Content-Type` and `Content-Encoding`. An origin allowlist is a browser policy, not proof of event origin or protection against spam.

## Upload a batch

`POST /api/v1/logs`, `Content-Type: application/json`, `Authorization: Bearer <project-key>`:

```json
{
  "projectId": "00000000-0000-4000-8000-000000000001",
  "events": [
    {
      "id": "example-request-01",
      "level": "WARN",
      "timestamp": 1760000000000,
      "message": "Example request exceeded its time budget",
      "fields": { "durationMs": 125 },
      "context": { "environment": "test", "traceId": "example-trace" }
    }
  ]
}
```

Use the **server-issued project UUID**, not its slug. The envelope accepts exactly `projectId` and `events`; the retired `service` field is rejected. Event IDs are nonblank strings of at most 128 UTF-8 bytes. A batch needs at least one event and distinct IDs. Levels: `TRACE`, `DEBUG`, `LOG`, `WARN`, `ERROR`. Timestamps are integer Unix epoch milliseconds in `[0,253402300799999]`. Message must be a string. `fields` and `context` are optional JSON objects. If present, `context.environment`, `release`, `traceId`, `sessionId`, `userId` must be strings ≤1,024 bytes. `tags` is an optional flat string map: at most 16 entries, keys matching `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`, non-empty string values ≤256 bytes. Every tag pair is indexed at write time through a GIN index, so new business keys need no DDL; the server records discovered keys per project and expires them with retention. Additional event attributes are preserved except the reserved top-level `ingestKeyId`: supplying it rejects that event. The server records the ID (never the secret) of the project key that first committed an event. Replays do not overwrite attribution; migrated v1 records have no known key ID. Keep an entire event ≤65,536 UTF-8 bytes after JSON serialization, nesting ≤24, and object keys ≤1,024 bytes. Non-finite numbers, NUL and ill-formed Unicode are rejected. Input is UTF-8 JSON (`Content-Encoding: identity` or `gzip`, bounded by `MAX_BODY_BYTES` both compressed and decompressed).

A `202 Accepted` response partitions every input ID (ordering is not a contract):

```json
{ "acceptedEventIds": ["example-request-01"], "retryableEventIds": [], "rejectedEventIds": [] }
```

- **Accepted** means the raw event and its identity are durable. Explorer, CLI and MCP see it after a background batch commits. Retrying a retained project/event ID preserves the first payload, key and tags without charging quota again.
- An individually identifiable invalid event is permanently **rejected**; valid siblings can still commit. Missing/repeated IDs invalidate the entire envelope (`400`); excessively large bodies/batches return `413`. `401` = missing, invalid, revoked, or wrong credential type; `403` = active key for another project. Non-acknowledgment errors use `{"error":{"code":"…","message":"…"}}`.
- `429` means the project's remaining fixed-minute event or byte quota cannot admit **all new valid events**. The body partitions accepted duplicates, retryable new IDs and permanent rejections and adds `retryAfterMs`; `Retry-After` is rounded up to seconds. Keep batches smaller than a whole minute's quota. `503` with `Retry-After` means retry the unacknowledged batch with backoff/jitter; this includes connection/statement failures, a busy replica/project or draining. A lost response or ambiguous commit may cause a replay, not a second stored row while the original remains retained.
- At the raw count or byte limit a `503` may contain accepted, rejected and retryable IDs together. Retry only its retryable IDs. Without a partition (e.g. lost response), retry the unacknowledged batch with the original IDs. SDK flush waits for intake acknowledgment. Poll detail with a deadline when a consumer needs query visibility.

## Operating bounds

All replicas share the same intake and query stores, quota, capacity and retention settings. Initial migration needs both stores online. Intake authenticates against its own durable key digests, including while the query store is offline. A new project key is returned only after publication to both stores. Admission concurrency includes body reads.

| Setting                                                 |            Default | Meaning                                                                                                                                                                |
| ------------------------------------------------------- | -----------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                          |           required | PostgreSQL primary URL; PostgreSQL 16/17 (integration tests on 16; deployment on 17)                                                                                   |
| `INTAKE_DATABASE_URL`                                   |     `DATABASE_URL` | Raw intake primary. Choose an independent PostgreSQL instance for query-store outage isolation.                                                                        |
| `INTAKE_MAX_EVENTS`, `INTAKE_MAX_BYTES`                 |  100000, 268435456 | Shared raw capacity including quarantine, by count and serialized UTF-8 bytes.                                                                                         |
| `WORKER_CONCURRENCY`                                    |                  3 | Concurrent batches per replica (1–16). Increase only with query latency and database headroom in view.                                                                 |
| `WORKER_BATCH_EVENTS`, `WORKER_BATCH_BYTES`             |       500, 1048576 | Per-worker fetch and write limits. Byte limit must be at least 65536.                                                                                                  |
| `INTAKE_OVERFLOW_POLICY`                                |   `accept-fitting` | Admit the events that fit, or select `retry-batch` to defer all fresh IDs when a batch exceeds remaining capacity. Existing IDs stay acknowledged under both policies. |
| `WORKER_FLUSH_MS`                                       |                100 | Maximum idle poll interval for a small batch, in milliseconds. Backlogged workers continue immediately.                                                                |
| `WORKER_RETRY_MS`, `WORKER_RETRY_MAX_MS`                |         250, 10000 | Initial and maximum exponential retry delays, in milliseconds.                                                                                                         |
| `LOGLINE_ADMIN_TOKEN`                                   |           required | Random deployment secret, at least 32 non-space printable ASCII bytes; no comma or reserved `llpat_`/`llpk_` prefix                                                    |
| `HOST`, `PORT`                                          |  `0.0.0.0`, `4318` | Combined listener by default, or ingestion in split mode                                                                                                               |
| `MANAGEMENT_HOST`, `MANAGEMENT_PORT`                    | `127.0.0.1`, unset | Set the port to enable the separate management listener. Set the host only with the port. See [operations](./server-operations.md).                                    |
| `MAX_BODY_BYTES`, `MAX_BATCH_EVENTS`                    |       1048576, 500 | Raw request bytes (also bounds admin/query bodies); upload events per batch                                                                                            |
| `PROJECT_EVENTS_PER_MINUTE`, `PROJECT_BYTES_PER_MINUTE` |    60000, 67108864 | New events and their serialized UTF-8 bytes per project per DB-clock minute; not wire bytes or on-disk size                                                            |
| `INGEST_CONCURRENCY`, `QUERY_CONCURRENCY`               |              12, 4 | Per-replica admission and pool limits; reserve up to two additional connections per replica for health/retention                                                       |
| `RETENTION_DAYS`                                        |                 30 | Keep by **receipt** time, irrespective of producer time                                                                                                                |
| `LOGLINE_MCP_ENABLED`                                   |             `true` | Set `false` to disable `/mcp`                                                                                                                                          |

Retention uses server receipt time. Bounded sweeps remove expired final records. Completed ID receipts remain for at least the configured retention after checkpoint and are pruned only after the final row is gone. Pending, retrying and quarantined raw records continue consuming capacity until resolved.

`/health` checks process liveness. Combined and ingestion `/ready` probes check intake. Management readiness checks the query store. Administrator metrics at `/metrics` expose backlog, oldest pending age, quarantine, batch sizes and write time. Shutdown stops admission and finishes or releases in-flight batches. See [deployment and recovery](./server-operations.md).
