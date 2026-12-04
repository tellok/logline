## MODIFIED Requirements

### Requirement: Authorize and validate uploads

The server SHALL accept event uploads only through `POST /api/v1/logs`. This endpoint SHALL require a write-only project key for the envelope's server-issued `projectId`. Its UTF-8 JSON envelope SHALL contain only `projectId` and a nonempty `events` array. The server SHALL enforce request, batch and event bounds and validate event IDs, severity, timestamp, message and optional structured data. Malformed or duplicate IDs that prevent identifying batch entries SHALL invalidate the envelope.

#### Scenario: Reject one invalid event

- **WHEN** a batch has distinct valid IDs and an event has invalid content or supplies the reserved top-level `ingestKeyId`
- **THEN** the response marks that ID permanently rejected and valid siblings remain eligible for commit.

#### Scenario: Prevent cross-project writes

- **WHEN** a valid project key targets another project UUID
- **THEN** the server returns 403.

#### Scenario: Attempt an upload through an unsupported path

- **WHEN** a client submits an event batch to an unsupported upload path
- **THEN** the request fails without acknowledging or storing any event from that batch.
