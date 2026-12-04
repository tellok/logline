## ADDED Requirements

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
- **THEN** `GET /health` reports process liveness and `GET /ready` checks the same PostgreSQL primary on both listeners.
- **AND** shutting down the process stops admission on both listeners, drains connections within the existing deadline and closes their shared database pools.

#### Scenario: Configure or fail to start the listeners

- **WHEN** neither management setting is supplied
- **THEN** the server keeps the existing combined listener at `HOST` and `PORT`, which default to `0.0.0.0` and `4318`.
- **AND** an explicit management port accepts integers from 0 through 65535, with 0 requesting an OS-assigned port. A blank host, an empty or invalid management port, or a management host without a management port fails startup.
- **AND** if either configured socket fails to bind, startup fails and the replica releases any socket it already opened.
