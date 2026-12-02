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

The driver records process CPU using POSIX `ps`, host CPU utilization and load, and samples active Logline PostgreSQL sessions once per second. Set `BENCH_PG_CONTAINERS` to the local Docker container name for the query store, optionally followed by a comma and the intake container name, to record their cgroup v2 CPU and block I/O counters. One reported CPU core means one second of CPU time per second of wall time. Container and host counters include other work sharing those resources.

## Workload and measurement

| Phase                | Workload                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warmup               | 800 events, 16 batches. Excluded from the performance comparison.                                                                                                                                                                                                                 |
| Steady               | 36,000 events, paced at 1,200 events/s for 30 seconds.                                                                                                                                                                                                                            |
| Burst                | 4,800 events, 96 batches, six concurrent uploaders with no pacing.                                                                                                                                                                                                                |
| Final writes stalled | 600 events. The driver holds a PostgreSQL `SHARE` lock on the final events table for 6.25 seconds. Reads and independent intake commits can proceed. It records acknowledgments and checks final row growth while holding the lock, then releases it and retries refused batches. |
| Saturation           | 360,000 events, 7,200 batches. Six uploaders send the next batch immediately after receiving the previous response. This measures the achieved throughput of this configuration under sustained demand.                                                                           |

The four synthetic projects receive an equal share of 50-event envelopes. Each event has a timestamp, severity, padded message, numeric field, service tag, environment and trace ID. Two concurrent query clients share a target of 20 requests/s, cycling through filtered rows, groups and time series. They run throughout intake and drain. Each run starts with fresh databases. The durable worker has a 500-event / 1 MiB batch target, a 50 ms flush interval, 100–1,000 ms retry backoff, and an intake capacity of 500,000 events / 512 MiB.

- Intake rates count first-pass acknowledgments and their uncompressed JSON envelope bytes. Each phase also reports the rate from first offer through final visibility and an empty queue. Retries and explicit replays are reported separately.
- Upload p95/p99 measure successful first attempts through receipt of the response body. All-attempt latency includes retryable responses. Query latency includes every workload query and successful QPS excludes HTTP errors.
- Visibility measures the delay from acknowledgment to the first successful authenticated Explorer detail lookup for one event in every eighth steady batch. Probes initially poll after 40 ms and back off to 250 ms. The unpaced saturation phase uses six probes to limit measurement traffic. Probe requests and metrics scrapes are excluded from query QPS.
- Queue depth is the largest server-reported event/byte count observed during 100 ms sampling. Drain time includes the check that the final row count is correct and the queue is empty. It is an observed upper bound. Each phase replays one acknowledged envelope, checks every expected project/event identity against the query database, and verifies the cumulative count through the Explorer aggregation endpoint.

## Local results

Measured on an Apple M4 (10 logical CPUs, 24 GiB RAM), macOS 26.1 arm64, Node.js 26.12.0 and PostgreSQL 17.6 in Docker. The Docker VM had 10 CPUs and 11.7 GiB of RAM. All runs used PostgreSQL fsync and synchronous commits. Both PostgreSQL containers in the separate-instance run shared the same host and disk. The four-worker run set `BENCH_WORKER_CONCURRENCY=4`; all other durable runs used one worker.

With one worker and both databases on one PostgreSQL instance, all 600 events received a durable acknowledgment while final writes were blocked. Under continuous upload, this configuration made 3,891 events/s fully visible against 17,913 events/s for direct writes and accumulated up to 215,600 pending events. All configurations preserved all 402,200 unique events, including the burst and the interrupted writes. Replays added zero extra rows, and Explorer aggregate counts matched.

### Steady mixed load

| Configuration      | Ack events/s | Ack KiB/s | Upload p95 / p99 (ms) | Visibility p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s |
| ------------------ | ------------ | --------- | --------------------- | ------------------------- | -------------------- | -------------------- | ---------- |
| Direct             | 1,201        | 478       | 209 / 401             | 113 / 516                 | 19.21                | 114 / 210            | 0          |
| Durable, shared PG | 1,202        | 478       | 30 / 259              | 161 / 619                 | 19.63                | 32 / 100             | 0          |

### Sustained saturation

| Configuration      | Ack events/s | Ack MiB/s | Fully visible events/s | Peak pending events | After last ack to drain (s) | Upload p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s |
| ------------------ | ------------ | --------- | ---------------------- | ------------------- | --------------------------- | --------------------- | -------------------- | -------------------- | ---------- |
| Direct             | 17,982       | 7.02      | 17,913                 | 0                   | 0.08                        | 44 / 100              | 19.26                | 140 / 179            | 0          |
| Durable, shared PG | 14,660       | 5.72      | 3,891                  | 215,600             | 67.97                       | 57 / 168              | 13.56                | 198 / 477            | 4          |

### Burst and final-write interruption

| Configuration      | Burst ack / fully visible (events/s) | Burst upload p95 / p99 (ms) | Acked while writes stalled / 600 | Rows inserted during stall | Initial stall timeouts/refusals | Release to fully visible (ms) |
| ------------------ | ------------------------------------ | --------------------------- | -------------------------------- | -------------------------- | ------------------------------- | ----------------------------- |
| Direct             | 8,170 / 7,981                        | 174 / 179                   | 0                                | 0                          | 6                               | 69                            |
| Durable, shared PG | 22,348 / 10,022                      | 28 / 34                     | 600                              | 0                          | 0                               | 114                           |

### Separate PostgreSQL instance and four-worker trials

| Configuration and phase                    | Ack events/s | Fully visible events/s | Upload p95 / p99 (ms) | Successful query QPS | Query p95 / p99 (ms) | Query 503s | Drain (s) |
| ------------------------------------------ | ------------ | ---------------------- | --------------------- | -------------------- | -------------------- | ---------- | --------- |
| Durable, separate PG · steady              | 1,201        | 1,197                  | 41 / 56               | 20.02                | 43 / 58              | 0          | 0.10      |
| Durable, separate PG · burst               | 27,500       | 12,097                 | 21 / 29               | 20.16                | 22 / 22              | 0          | 0.22      |
| Durable, separate PG · saturation          | 32,842       | 3,785                  | 22 / 51               | 11.87                | 228 / 800            | 4          | 84.14     |
| Durable, shared PG, 4 workers · steady     | 1,199        | 1,185                  | 252 / 581             | 18.14                | 156 / 418            | 0          | 0.35      |
| Durable, shared PG, 4 workers · burst      | 8,123        | 7,427                  | 99 / 159              | 20.12                | 79 / 79              | 0          | 0.06      |
| Durable, shared PG, 4 workers · saturation | 4,877        | 4,814                  | 160 / 492             | 14.40                | 272 / 924            | 2          | 0.85      |

### Resource use during saturation

| Configuration                 | Node CPU cores | PostgreSQL CPU cores (query / intake) | Host CPU busy | Worker batches | Worker retries (events) | HTTP query failures |
| ----------------------------- | -------------- | ------------------------------------- | ------------- | -------------- | ----------------------- | ------------------- |
| Direct                        | 0.35           | 2.20                                  | 81.3%         | —              | —                       | 0                   |
| Durable, shared PG            | 0.16           | 1.68                                  | 72.5%         | 721            | 0                       | 4                   |
| Durable, separate PG          | 0.13           | 0.75 / 0.30                           | 71.2%         | 722            | 500                     | 4                   |
| Durable, shared PG, 4 workers | 0.23           | 2.56                                  | 86.2%         | 2,334          | 0                       | 2                   |

Separate intake admitted 32,842 events/s, while the final store needed another 84.14 s to drain. The sampler observed 212 active final-store sessions waiting on PostgreSQL’s WAL write lock across 94 snapshots. On the shared instance, raising worker concurrency from one to four changed fully visible throughput from 3,891 to 4,814 events/s.

The recorded hashes identify the measured source. The worker launcher subsequently began passing an explicit empty list of Node.js flags. These benchmark processes started without Node.js flags.

The host was shared. Three successive runs of the frozen direct code produced 3,979–17,982 acknowledgments/s in the saturation phase. Use the matched profile on your deployment to size intake capacity and worker concurrency. The byte counts, sample sizes, worker counters, active database waits, status codes and source fingerprints for each published run are available in the [raw benchmark data](https://github.com/tellok/logline/blob/master/packages/logline-server/bench/results/durable-comparison.json).
