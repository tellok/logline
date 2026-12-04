# Direct and durable ingestion benchmark

[简体中文](./server-ingestion-benchmark.zh-CN.md)

This benchmark sends real HTTP uploads and authorized Explorer queries to one server process. The direct implementation returns HTTP 200 after PostgreSQL commits the queryable rows. The durable implementation returns HTTP 202 after the intake commit. The benchmark times both the HTTP acknowledgment and the point at which all events are queryable and intake is empty.

## Reproduce

Use Node.js 22.12 or later with the project dependencies installed, two source trees, and a disposable **local** PostgreSQL instance. The database login needs permission to create databases. The preceding direct source snapshot is required for the direct comparison. The driver creates randomly named databases on that instance and drops them after each run. For the durable run, intake and the query store use separate databases on the same PostgreSQL instance.

1. Keep a copy of the direct version before upgrading, including `packages/logline-server/src`, its installed dependencies, and the repository's `skills` directory in the same relative location. Install the current repository's dependencies with `pnpm install --frozen-lockfile`.
2. Set `BENCH_DATABASE_URL` to a maintenance database on the disposable instance. The example below assumes a local PostgreSQL login is already configured.
3. Run the two commands sequentially on the same host. Repeat them in reverse order when comparing small latency differences. Progress goes to stderr. The JSON on stdout includes the source-file content hashes, PostgreSQL version and durability settings, request counts and per-phase measurements.

```sh
export BENCH_DATABASE_URL=postgresql://localhost/postgres
node packages/logline-server/bench/durable.mjs direct ../logline-direct/packages/logline-server/src/server.mjs > direct.json
node packages/logline-server/bench/durable.mjs durable > durable.json
```

To compare a deployment with two PostgreSQL instances on the same host, set `BENCH_INTAKE_DATABASE_URL` to the second local instance's maintenance database when running the durable command. Leave it unset for the same-instance comparison. The script always creates the query database at `BENCH_DATABASE_URL`.

The driver records process CPU using `/proc/<pid>/stat` on Linux or POSIX `ps` elsewhere, host CPU utilization and load, and samples active Logline PostgreSQL sessions once per second. Set `BENCH_PG_CONTAINERS` to the local Docker container name for the query store, optionally followed by a comma and the intake container name, to record their cgroup v2 CPU and block I/O counters. One reported CPU core means one second of CPU time per second of wall time. Container and host counters include other work sharing those resources.

## Workload and measurement

| Phase                | Workload                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warmup               | 800 events, 16 batches. Excluded from the performance comparison.                                                                                                                                                                                                                 |
| Steady               | 36,000 events, paced at 1,200 events/s for 30 seconds.                                                                                                                                                                                                                            |
| Burst                | 4,800 events, 96 batches, six concurrent uploaders with no pacing.                                                                                                                                                                                                                |
| Final writes stalled | 600 events. The driver holds a PostgreSQL `SHARE` lock on the final events table for 6.25 seconds. Reads and independent intake commits can proceed. It records acknowledgments and checks final row growth while holding the lock, then releases it and retries refused batches. |
| Saturation           | 360,000 events, 7,200 batches. Six uploaders send the next batch immediately after receiving the previous response. This measures the achieved throughput of this configuration under sustained demand.                                                                           |

The four synthetic projects receive an equal share of 50-event envelopes. Each event has a timestamp, severity, padded message, numeric field, service tag, environment and trace ID. Two concurrent query clients share a target of 20 requests/s, cycling through filtered rows, groups and time series. They run throughout intake and drain. Each run starts with fresh databases. The durable worker defaults to three concurrent workers (`WORKER_CONCURRENCY=3`), a 500-event / 1 MiB batch target, a 50 ms flush interval, 100–1,000 ms retry backoff, and an intake capacity of 500,000 events / 512 MiB.

- Intake rates count first-pass acknowledgments and their uncompressed JSON envelope bytes. Each phase also reports the rate from first offer through final visibility and an empty queue. Retries and explicit replays are reported separately.
- Upload p95/p99 measure successful first attempts through receipt of the response body. All-attempt latency includes retryable responses. Query latency includes every workload query and successful QPS excludes HTTP errors.
- Visibility measures the delay from acknowledgment to the first successful authenticated Explorer detail lookup for one event in every eighth steady batch. Probes initially poll after 40 ms and back off to 250 ms. The unpaced saturation phase uses six probes to limit measurement traffic. Probe requests and metrics scrapes are excluded from query QPS.
- Queue depth is the largest server-reported event/byte count observed during 100 ms sampling. Drain time includes the check that the final row count is correct and the queue is empty. It is an observed upper bound. Each phase replays one acknowledged envelope, checks every expected project/event identity against the query database, and verifies the cumulative count through the Explorer aggregation endpoint.

## Local results (Apple Silicon NVMe)

Measured on an Apple M4 (10 logical CPUs, 24 GiB RAM), macOS 26.1 arm64, Node.js 26.12.0 and PostgreSQL 17.6 in Docker. The Docker VM had 10 CPUs and 11.7 GiB of RAM. All runs used PostgreSQL fsync and synchronous commits. Both PostgreSQL containers in the separate-instance run shared the same host and disk. The four-worker run set `BENCH_WORKER_CONCURRENCY=4`; all other durable runs used the default of three workers.

With both databases on one PostgreSQL instance, all 600 events received a durable acknowledgment while final writes were blocked. Under continuous upload, the default durable configuration acknowledged 33,173 events/s and made 32,444 events/s fully visible against 23,225 events/s for direct writes, while writing 24% fewer container bytes (`0.88 GiB` vs `1.16 GiB`) and keeping peak queue depth at 6,750 events (`0.24 s` drain). All configurations preserved all 402,200 unique events, including the burst and the interrupted writes, with zero HTTP query errors. Replays added zero extra rows, and Explorer aggregate counts matched.

### Steady mixed load

| Configuration      | Ack events/s | Ack KiB/s | Upload p95 / p99 (ms) | Visibility p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s |
| ------------------ | ------------ | --------- | --------------------- | ------------------------- | -------------------- | -------------------- | ---------- |
| Direct             | 1,200        | 477       | 26 / 35               | 5 / 6                     | 20.00                | 27 / 30              | 0          |
| Durable, shared PG | 1,201        | 478       | 15 / 20               | 149 / 180                 | 20.02                | 32 / 39              | 0          |

### Sustained saturation

| Configuration      | Ack events/s | Ack MiB/s | Fully visible events/s | Peak pending events | After last ack to drain (s) | Upload p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s |
| ------------------ | ------------ | --------- | ---------------------- | ------------------- | --------------------------- | --------------------- | -------------------- | -------------------- | ---------- |
| Direct             | 23,308       | 9.10      | 23,225                 | 0                   | 0.05                        | 28 / 44               | 19.93                | 92 / 112             | 0          |
| Durable, shared PG | 33,173       | 12.95     | 32,444                 | 6,750               | 0.24                        | 21 / 28               | 20.01                | 72 / 93              | 0          |

### Burst and final-write interruption

| Configuration      | Burst ack / fully visible (events/s) | Burst upload p95 / p99 (ms) | Acked while writes stalled / 600 | Rows inserted during stall | Initial stall timeouts/refusals | Release to fully visible (ms) |
| ------------------ | ------------------------------------ | --------------------------- | -------------------------------- | -------------------------- | ------------------------------- | ----------------------------- |
| Direct             | 26,402 / 25,862                      | 30 / 38                     | 0                                | 0                          | 6                               | 115                           |
| Durable, shared PG | 36,173 / 21,466                      | 22 / 34                     | 600                              | 0                          | 0                               | 66                            |

### Separate PostgreSQL instance and four-worker trials

| Configuration and phase                    | Ack events/s | Fully visible events/s | Upload p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s | Drain (s) |
| ------------------------------------------ | ------------ | ---------------------- | --------------------- | -------------------- | -------------------- | ---------- | --------- |
| Durable, separate PG · steady              | 1,201        | 1,199                  | 16 / 22               | 20.02                | 31 / 37              | 0          | 0.05      |
| Durable, separate PG · burst               | 29,118       | 22,261                 | 25 / 39               | 23.19                | 40 / 40              | 0          | 0.05      |
| Durable, separate PG · saturation          | 33,881       | 29,591                 | 20 / 28               | 20.06                | 29 / 35              | 0          | 1.54      |
| Durable, shared PG, 4 workers · steady     | 1,201        | 1,199                  | 14 / 18               | 20.02                | 31 / 39              | 0          | 0.06      |
| Durable, shared PG, 4 workers · burst      | 29,603       | 22,478                 | 19 / 24               | 23.42                | 41 / 41              | 0          | 0.05      |
| Durable, shared PG, 4 workers · saturation | 32,076       | 31,480                 | 20 / 30               | 19.94                | 83 / 114             | 0          | 0.21      |

### Resource use during saturation

| Configuration                 | Node CPU cores | PostgreSQL CPU cores (query / intake) | PostgreSQL written GiB (query / intake) | Host CPU busy | Worker batches | Worker retries (events) | HTTP query failures |
| ----------------------------- | -------------- | ------------------------------------- | --------------------------------------- | ------------- | -------------- | ----------------------- | ------------------- |
| Direct                        | 0.42           | 2.89                                  | 1.16                                    | 91.0%         | —              | —                       | 0                   |
| Durable, shared PG            | 0.62           | 2.86                                  | 0.88                                    | 84.0%         | 736            | 0                       | 0                   |
| Durable, separate PG          | 0.60           | 1.32 / 1.18                           | 1.06 / 0.38                             | 84.5%         | 724            | 0                       | 0                   |
| Durable, shared PG, 4 workers | 0.61           | 3.47                                  | 0.92                                    | 87.1%         | 822            | 0                       | 0                   |

Isolating intake on its own PostgreSQL instance reduced saturation Explorer query latency to `29 / 35 ms` p95/p99 (`3×` lower than direct writes) and drained all 360,000 events in `1.54 s`. Under heavy external CPU contention on the same Apple M4 host (1-minute load average `25–37`), direct saturation dropped to `1,990` visible events/s (`180` `Lock/transactionid` wait samples), whereas durable shared intake sustained `9,478` acknowledgments/s and `9,286` fully visible events/s (`4.7×` higher).

## Linux x86_64 SATA SSD verification

To verify behavior when synchronous WAL `fsync` latency dominates CPU, the same forward-and-reverse sequence (`direct`, `durable` shared PG, `durable` separate PG, then reversed) ran on an Intel Core i7-1165G7 host (8 logical CPUs, 30 GiB RAM), Linux 6.12 x86_64, Node.js 24.22.1 and PostgreSQL 17.12 in Docker backed by one shared SATA SSD (`fsync = on`, `synchronous_commit = on`).

| Configuration        | Forward / reverse saturation ack (events/s) | Forward / reverse fully visible (events/s) | Mean fully visible (events/s) | Acked while writes stalled / 600 | Query 503s |
| -------------------- | ------------------------------------------- | ------------------------------------------ | ----------------------------- | -------------------------------- | ---------- |
| Direct               | 7,932 / 4,528                               | 7,921 / 4,523                              | 6,222                         | 0                                | 0          |
| Durable, shared PG   | 8,178 / 4,738                               | 8,163 / 4,723                              | 6,443                         | 600                              | 0          |
| Durable, separate PG | 5,633 / 9,828                               | 5,604 / 9,794                              | 7,699                         | 600                              | 0          |

All six Linux SATA SSD runs reconciled all 402,200 unique events with zero missing rows, zero duplicates and zero query 503s. Latency-adaptive group admission automatically folded concurrent writers onto one cross-project WAL flush lane whenever commit latency exceeded 14 ms, keeping peak queue depth at `1,150–1,450` events (`0.08–0.33 s` drain).

The hashes recorded in `durable-comparison.json` identify the source measured in the unloaded Apple M4 tables above; subsequent refinements added latency-adaptive shard coalescing (`intake.mjs`), bounded project-grouped segment claims (`intake.sql`) and a shared sub-batch signal accumulator (`consumer.mjs`, `intake-worker.mjs`) verified in the contended-host and Linux SATA SSD runs. Use the matched profile on your deployment to size intake capacity and worker concurrency. The byte counts, sample sizes, worker counters, active database waits, status codes and source fingerprints for each published local run are available in the [raw benchmark data](https://github.com/tellok/logline/blob/master/packages/logline-server/bench/results/durable-comparison.json).
