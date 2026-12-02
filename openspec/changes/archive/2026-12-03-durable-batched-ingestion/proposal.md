## Why

Synchronous final writes couple upload latency and availability to indexing. Issue #69 calls for durable receipt during bursts and downstream outages, with measured recovery and visibility.

## What Changes

- **BREAKING** Valid uploads return HTTP 202 after durable intake. Authorized queries see events after the background batch commits.
- Bound shared raw storage, retry failures and preserve replayable failed records.
- Add bounded client rate limiting, deduplication, overflow selection and best-effort lifecycle flush.
- Qualify the new path against the direct PostgreSQL writer under the same query and fault workloads.

## Capabilities

### New Capabilities

### Modified Capabilities

- `server-ingestion`: durable admission, asynchronous processing, overload and replay.
- `server-operations`: independent storage, observable consumer progress, recovery and shutdown.
- `server-reporting`: preserve partial durable capacity acknowledgments on HTTP 503.
- `async-reporting`: bounded reporting policies and lifecycle flush.

## Impact

Changes the SDK, reporter, server, deployment templates, benchmarks and bilingual operator and consumer guidance. Existing event IDs, payloads, keys, quotas and API paths remain compatible.
