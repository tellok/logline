## 1. Delivery

- [x] 1.1 Implement bounded SDK controls, lifecycle flush and delivery tests.
- [x] 1.2 Implement durable intake, cutover and outage-independent key authorization.
- [x] 1.3 Implement batched worker, metrics, quarantine/replay and crash recovery tests.
- [x] 1.4 Integrate server readiness, shutdown, deployments and bilingual operator/consumer documentation.
- [x] 1.5 Run matched benchmarks and verify downstream outage, reconciliation and existing project tests.

Verified with two isolated PostgreSQL 17 instances, independent fault switches, process-exit tests across all three commit boundaries, multi-worker reconciliation, the full 263-test verification gate and the bilingual documentation build. Benchmark reports cover direct, shared, independent and parallel-worker profiles. See `docs/server-ingestion-benchmark.md`.
