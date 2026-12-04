# Server ingestion

## Purpose

Define the authenticated batch upload protocol, durability and overload behavior. See the [ingestion API](../../../docs/server-ingestion.md).

## Requirements

### Requirement: Authorize and validate uploads

The server SHALL accept event uploads only through `POST /api/v1/logs`. This endpoint SHALL require a write-only project key for the envelope's server-issued `projectId`. Its UTF-8 JSON envelope (`identity` or bounded `gzip` content encoding) SHALL contain only `projectId` and a nonempty `events` array. The server SHALL enforce request, batch and event bounds and validate event IDs, severity, timestamp, message and optional structured data. Malformed or duplicate IDs that prevent identifying batch entries SHALL invalidate the envelope.

#### Scenario: Reject one invalid event

- **WHEN** a batch has distinct valid IDs and an event has invalid content or supplies the reserved top-level `ingestKeyId`
- **THEN** the response marks that ID permanently rejected and valid siblings remain eligible for commit.

#### Scenario: Prevent cross-project writes

- **WHEN** a valid project key targets another project UUID
- **THEN** the server returns 403.

#### Scenario: Attempt an upload through an unsupported path

- **WHEN** a client submits an event batch to an unsupported upload path
- **THEN** the request fails without acknowledging or storing any event from that batch.

### Requirement: Acknowledge durable idempotent writes

The server SHALL acknowledge accepted IDs with HTTP 202 only after raw intake commits to durable storage. Query visibility SHALL follow a separate worker commit. Event identity SHALL be `(projectId, id)`, and the first commit SHALL record the project key ID as server-owned provenance. Tags SHALL be indexed and discovered per project without requiring DDL for new tag keys.

#### Scenario: Replay a retained ID

- **WHEN** a valid request replays a committed event ID in the same project
- **THEN** the server acknowledges the existing event without modifying its payload or key attribution and without charging new storage quota.

### Requirement: Bound admission and per-project quotas

Replicas SHALL share an intake store bounded by raw event count and serialized bytes and enforce per-project fixed-minute limits on new events and serialized event bytes. The upload path SHALL use bounded concurrency, including body reads, and return retry guidance for saturation or primary unavailability.

#### Scenario: Exhaust a project quota

- **WHEN** the remaining quota cannot fit all new valid events in the batch
- **THEN** the server returns 429 with accepted duplicates, retryable new IDs, permanent rejections, and retry timing.

#### Scenario: Overflow policy

- **WHEN** a new batch would exceed raw count or bytes
- **THEN** the default policy accepts fitting events and an operator may instead configure the server to defer all fresh IDs in that batch. Existing acknowledged inputs are never evicted.

#### Scenario: Final database offline

- **WHEN** the independently deployed query database is unavailable
- **THEN** intake continues to authenticate existing keys and durably acknowledge uploads until capacity is reached, then supplies retry guidance for unaccepted IDs.

### Requirement: Apply browser upload origin policy

The upload route SHALL support browser preflight for POST with Authorization, Content-Type, and Content-Encoding. An empty `LOGLINE_INGEST_ORIGINS` SHALL allow browser origins by default. A configured list SHALL match exact origins. Requests without an Origin header SHALL continue through normal upload authorization.

#### Scenario: Browser origin outside the allowlist

- **WHEN** a browser supplies an origin outside a configured allowlist
- **THEN** the upload origin policy denies the request.

### Requirement: Process and checkpoint durable batches

Workers SHALL claim raw inputs in bounded batches by count, bytes and flush interval without locking beyond the byte budget, bulk-write final records and derived tag keys and minute-bucketed severity rollups atomically, and delete raw queue segments only after a known successful commit. A transient failure or unknown outcome SHALL retain raw inputs for retry. Permanent failures SHALL leave a durable raw payload and reason available in quarantine for replay.

#### Scenario: Worker crashes during delivery

- **WHEN** a worker stops after fetching, after final commit or immediately before reclaiming raw inputs
- **THEN** another worker resumes without losing an accepted event, replacing its provenance, or applying its tag or rollup updates twice.

#### Scenario: Poison record in an otherwise valid batch

- **WHEN** an input repeatedly fails due to a permanent data error
- **THEN** valid siblings can commit and an operator can replay the preserved failed input after correcting the cause.
