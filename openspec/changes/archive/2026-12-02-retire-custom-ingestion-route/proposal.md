## Why

A deployment-specific ingestion route allowed a second upload protocol. The repository already ships the standard project-key protocol.

## What Changes

- Deploy the standard server and remove the custom route from the reporting gateway. Clients still configured for that route will receive an error. Their new reports will not reach storage.
- Keep retained events available to authorized readers. This cutover updates the deployment only. Client code and configuration are outside its scope.

## Capabilities

### Modified Capabilities

- `server-ingestion` — make explicit that `POST /api/v1/logs` is the sole reporting endpoint.

## Impact

Reporters using a standard project DSN continue to use the same path, credentials and envelope.
