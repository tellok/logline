# Logline server reporter

## 2.0.0-beta.3

### Minor Changes

- 93fe570: Acknowledge durable raw uploads with HTTP 202 via per-project coalesced intake segments, batch final PostgreSQL writes and derived severity rollups in the background, accept optional gzip-compressed uploads, and expose recovery and backpressure controls. Add configurable SDK overflow, rate limiting, deduplication, lifecycle flush and optional persistent retry outbox storage.

### Patch Changes

- Updated dependencies [93fe570]
- Updated dependencies [93fe570]
- Updated dependencies [93fe570]
  - logline@2.0.0-beta.3

## 2.0.0-beta.2

### Patch Changes

- Updated dependencies [dba774e]
  - logline@2.0.0-beta.2

## 2.0.0-beta.1

### Minor Changes

- 5e70db0: Add opt-in asynchronous reporting, a project DSN uploader for self-hosted deployments, and the Logline ingestion, management, Logs Explorer, and MCP service.

### Patch Changes

- Updated dependencies [c90a147]
- Updated dependencies [2928564]
- Updated dependencies [5e70db0]
- Updated dependencies [5b0c8d2]
- Updated dependencies [ce469c7]
- Updated dependencies [4d43ee8]
  - logline@2.0.0-beta.1

See the workspace release notes for changes shared with Logline.
