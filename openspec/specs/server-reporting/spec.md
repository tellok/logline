# Logline Server reporter

## Purpose

Define the optional DSN-based adapter between Logline reporting and self-hosted ingestion. See the [reporter README](../../../packages/logline-server-reporter/README.md).

## Requirements

### Requirement: Resolve a project DSN to an authenticated upload

The reporter SHALL expose a transport factory and a reporting-plugin factory. It SHALL extract the project UUID and project key from `https://<key>@<host>[/prefix]/<project-uuid>`, allow HTTP only on loopback, reject passwords, query strings, and fragments, and optionally compress eligible payloads with `Content-Encoding: gzip`.

#### Scenario: Upload via a reverse proxy prefix

- **WHEN** the reporter sends a batch using a valid DSN with a path prefix
- **THEN** it posts `{projectId, events}` to `/api/v1/logs` under that prefix and sends the project key only in the bearer header.
- **AND** the request omits ambient cookies and does not follow redirects.

### Requirement: Preserve ingestion acknowledgement semantics

The adapter SHALL validate acknowledgement partitions and preserve per-event outcomes on HTTP 202 and valid partial quota or capacity acknowledgements on HTTP 429 or 503. Network failures and HTTP 408, 425, 429, and 5xx SHALL be eligible for bounded retries. Other HTTP failures SHALL reject the batch.

#### Scenario: Retry only the quota-deferred events

- **WHEN** a 429 body contains a valid partition and retry delay
- **THEN** accepted replays and permanently rejected IDs leave the queue and only the retryable IDs remain eligible for resend.

#### Scenario: Retry only capacity-deferred events

- **WHEN** HTTP 503 includes a valid partition with durable receipts and retryable new IDs
- **THEN** only retryable IDs are resent, respecting the later of the response retry delay and the Retry-After header.

#### Scenario: Generic upstream failure

- **WHEN** an upstream returns 503 without a valid partition
- **THEN** the client retains every unacknowledged ID for bounded retry.
