# Changelog

## 2.0.0-beta.3

### Minor Changes

- 93fe570: Acknowledge durable raw uploads with HTTP 202 via per-project coalesced intake segments, batch final PostgreSQL writes and derived severity rollups in the background, accept optional gzip-compressed uploads, and expose recovery and backpressure controls. Add configurable SDK overflow, rate limiting, deduplication, lifecycle flush and optional persistent retry outbox storage.

### Patch Changes

- 93fe570: Document how to connect to the self-hosted server’s built-in Logs Explorer, filter logs and inspect individual events in the bundled guides and Skills.
- 93fe570: Setting `MANAGEMENT_PORT` now gives Logline Server separate listeners for public ingestion and private management. Existing deployments keep their single listener by default. Compose and Kubernetes examples cover switching the Explorer, CLI and MCP to the management endpoint.

## 2.0.0-beta.2

### Minor Changes

- dba774e: Add `enable` to the Vite plugin and `VITE_LOGLINE_ENABLE` to its environment settings so CI builds can strip every recognized Logline call, including `ERROR`.

## 2.0.0-beta.1

### Minor Changes

- 2928564: Add Sentry-style event tags end to end: global and per-call flat string tags on log records with imperative `setTag`/`setTags`/`removeTag` management and `withScope` for path-local scoping, tags persisted with IndexedDB records and reporting snapshots, a server `tags` column with a GIN index covering every pair, tag-aware filtering and aggregation in the Logs Explorer, and automatic per-project tag key discovery with retention-based expiry.
- 5e70db0: Add opt-in asynchronous reporting, a project DSN uploader for self-hosted deployments, and the Logline ingestion, management, Logs Explorer, and MCP service.

### Patch Changes

- c90a147: Add bilingual online documentation deployed to GitHub Pages after verified beta releases.
- 5b0c8d2: Support Vite 5.2.8 and later with consumer-compatible esbuild types, and test packed-package consumers against the latest Vite 5, 6, 7, and 8 releases in CI.
- ce469c7: Fix Vite 8 development startup by using native Rolldown dependency transforms while preserving dependency attribution, deployment-specific IndexedDB names, and Vite 6/7 support.
- 4d43ee8: Move the library into a pnpm workspace with Nx task caching, pinned development toolchains, and workspace-aware packaging and release verification. Reserve the application workspace for the future logline-server.

## 2.0.0-beta.0

### Major Changes

- 7c6bfa6: Introduce the TypeScript v2 beta with structured logging, Vite integration, IndexedDB persistence, startup capture, and auto-import helpers.

[简体中文](./CHANGELOG.zh-CN.md)

Release entries are generated from Changesets during version preparation.
