## 1. Delivery

- [x] 1.1 Implement bounded SDK controls, lifecycle flush, optional persistent retry outbox (`ReportingStorage` / `createIndexedDBReportingStorage`), optional reporter `gzip` compression, and delivery tests.
- [x] 1.2 Implement compact receipt registry, batch-segment durable intake, latency-adaptive cross-project coalesced group admission, bounded `gzip` request decoding, cutover, and outage-independent key authorization.
- [x] 1.3 Implement zero-WAL session-advisory-lock worker batching (including strict byte-budget lock bounds), pre-sorted bulk writes, derived minute-bucketed severity rollups, metrics, quarantine/replay, and crash recovery tests.
- [x] 1.4 Integrate server readiness, shutdown, deployments and bilingual operator/consumer documentation and bundled Skills.
- [x] 1.5 Run matched head-to-head benchmarks against the direct PostgreSQL batch writer (both run orders, shared and separate PostgreSQL instances), verify downstream outage isolation and 402,200-event reconciliation, and pass full repository verification.
