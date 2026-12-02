## Context

The direct writer currently charges quota, writes every accepted event, indexes tags and commits on the HTTP path. All reporters already transmit stable event IDs.

## Goals / Non-Goals

A positive acknowledgment survives process loss. The intake must continue through a query-primary outage when independently deployed, and workers must reconcile ambiguous commits. Gzip, offline device storage, attachment stores and heuristic server-side sampling are outside the required reliability path.

## Decisions

Use a logged PostgreSQL intake on durable storage. Its transaction authenticates against a local digest catalog, accounts for quota and capacity, and stores the raw event and its identity before acknowledging the request. An independent PostgreSQL service reuses existing operational tooling and supports transactional admission without introducing a broker. The shared-primary fallback has a shared failure domain.

A dedicated Node worker thread keeps normalizing payloads and decoding database results off the HTTP event loop. Workers lock a count- and byte-bounded slice with SKIP LOCKED, bulk-insert final rows and their tag metadata, and only then checkpoint and release raw bytes. Quarantine preserves raw data and consumes capacity. Replays use the first durable identity and the final primary key. Multi-replica workers need no process-local ownership or sticky sessions. Only successful inserts contribute to derived metadata.

Copy existing key digests, retained identities and the current quota window before initial admission. Publish new secrets only after both stores persist their metadata and revoke on intake before confirming revocation. Bootstrap requires both databases. Subsequent intake restarts can run with the final primary offline.

## Risks / Trade-offs

The bounded buffer trades an extra WAL write and delayed visibility for downstream isolation. Size it to the expected outage window and measure both intake and eventual drain. A lost intake volume or asynchronous failover can violate the deployment durability assumption. First migration requires quiescing older writers and key administration. No new heavy payload type, source-map resolution or lossy server-side sampling is introduced.


## Alternatives considered

A replicated broker also provides durable intake and horizontal partitioning. PostgreSQL offers transactional decisions across key revocation, quota, deduplication and queue capacity with the existing driver. Per-project admission locks and per-replica concurrency caps isolate hot projects; the final short capacity reservation enforces one hard shared bound. Dynamic server-side sampling, fingerprint throttling and stale credential caches could hide loss or delay revocation. Use explicit pressure and opt-in client policies instead. The protocol limits whole JSON events to 64 KiB and has no binary attachment or source-map pipeline. Repeated IDs reuse their existing receipt. If those heavier payload types are introduced, content-addressed blobs can be evaluated independently.
