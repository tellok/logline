## MODIFIED Requirements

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
