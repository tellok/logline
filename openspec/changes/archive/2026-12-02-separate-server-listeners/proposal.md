## Why

Server operators need to accept reports from internet clients while keeping log reads and administration on a private network. A single listener makes this depend on the reverse proxy routing every path correctly.

## What Changes

- Opt in to independent ingestion and management listeners with `MANAGEMENT_PORT`. Preserve the existing single listener by default.
- Route uploads and preflight to the ingestion listener, and the UI, read APIs, MCP and metrics to management. Make health and readiness available on both.
- Provide Compose and Kubernetes examples and a migration path for existing reporters and readers.

## Capabilities

### Modified Capabilities

- `server-operations` — define the two listeners' network exposure, credentials, probes and lifecycle.

## Impact

The change affects server startup and routing, the deployment bundle and the bilingual operator and consumer documentation.
