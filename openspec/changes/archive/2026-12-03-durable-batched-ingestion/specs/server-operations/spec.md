## MODIFIED Requirements

### Requirement: Share durable intake and query stores across replicas

Server replicas SHALL complete serialized database initialization before listening and use shared durable PostgreSQL intake and query stores with matching quota, capacity and retention settings. Each replica SHALL isolate upload admission and pooling from Explorer, export, and MCP work. The local Compose deployment SHALL expose the API on loopback and keep PostgreSQL on the private network.

#### Scenario: Run multiple replicas

- **WHEN** a replica acknowledges an upload
- **THEN** after the worker commits, an authorized query can find the event through another replica without a sticky session.

### Requirement: Expose health, metrics and bounded shutdown

The server SHALL provide liveness at `/health`, intake readiness on the combined or ingestion listener and query readiness on the management listener at `/ready`, and administrator-authenticated admission and worker metrics at `/metrics`. Shutdown SHALL stop admission, drain HTTP requests with a 15-second connection deadline, and finish or release in-flight worker batches before closing database pools.

#### Scenario: The primary becomes unavailable

- **WHEN** connectivity to the probed database fails while the process remains alive
- **THEN** liveness remains available and database readiness fails.

### Requirement: Expire stored events by receipt time

Retention SHALL use time received by the server and delete records in bounded sweeps. Pending, retrying and quarantined raw inputs SHALL be excluded from ordinary retention. Retained final identities SHALL remain idempotent.

#### Scenario: Replay after retention

- **WHEN** a previously committed ID is submitted after its retained row is physically removed
- **THEN** it may be accepted as a new event.

### Requirement: Isolate ingestion and management listeners

When `MANAGEMENT_PORT` is set, the server SHALL bind ingestion to `HOST` and `PORT` and management to `MANAGEMENT_HOST` and `MANAGEMENT_PORT`. The management address SHALL default to `127.0.0.1`. Each listener SHALL route requests according to its own role, regardless of the credentials supplied.

#### Scenario: Receive a report on the ingestion listener

- **WHEN** a reporter posts to `/api/v1/logs` or a browser sends its CORS preflight there
- **THEN** the ingestion listener handles the request using the existing upload authorization, origin policy, limits and acknowledgment semantics.
- **AND** requests other than this POST, this OPTIONS or the two GET probes return 404 on ingestion, including management, UI, Explorer, MCP and metrics requests.

#### Scenario: Use a private management endpoint

- **WHEN** a reader or operator uses the management listener
- **THEN** it serves the existing UI, management and Explorer APIs, configured MCP endpoint and administrator-authenticated metrics at their existing paths with their existing access rules.
- **AND** the upload path returns 404 there for both POST and OPTIONS.

#### Scenario: Probe and stop a split deployment

- **WHEN** an operator checks either listener
- **THEN** `GET /health` reports process liveness and `GET /ready` checks intake on the ingestion listener and the query primary on the management listener.
- **AND** shutting down the process stops admission on both listeners, drains connections within the existing deadline and closes their shared database pools.

#### Scenario: Configure or fail to start the listeners

- **WHEN** neither management setting is supplied
- **THEN** the server keeps the existing combined listener at `HOST` and `PORT`, which default to `0.0.0.0` and `4318`.
- **AND** an explicit management port accepts integers from 0 through 65535, with 0 requesting an OS-assigned port. A blank host, an empty or invalid management port, or a management host without a management port fails startup.
- **AND** if either configured socket fails to bind, startup fails and the replica releases any socket it already opened.

## RENAMED Requirements

- FROM: `### Requirement: Run against one shared PostgreSQL primary`
- TO: `### Requirement: Share durable intake and query stores across replicas`
