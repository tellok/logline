---
logline: minor
logline-server-reporter: minor
---

Acknowledge durable raw uploads with HTTP 202 via per-project coalesced intake segments, batch final PostgreSQL writes and derived severity rollups in the background, accept optional gzip-compressed uploads, and expose recovery and backpressure controls. Add configurable SDK overflow, rate limiting, deduplication, lifecycle flush and optional persistent retry outbox storage.
