# Operating Logline Server

[简体中文](./server-operations.zh-CN.md) · [Ingestion and limits](./server-ingestion.md) · [Administration](./server-admin.md) · [Explorer](./server-explorer.md) · [MCP](./server-mcp.md)

## Start locally

From the repository root, copy `.env.example` to `.env` with mode `0600`. Set **two independent secrets**: generate each with `openssl rand -hex 32`, paste one into `LOGLINE_ADMIN_TOKEN` and one into `POSTGRES_PASSWORD`. Do not reuse a PAT, commit the file, enable shell tracing or share `docker compose config` output. No usable default credential ships. The local database URL is constructed from this hex password; PostgreSQL initializes the password only when creating the volume, not on every boot.

```sh
docker compose up --build --detach --wait
curl --fail http://127.0.0.1:4318/ready
docker compose logs --tail=50 server
docker compose down  # retains both database volumes
```

Compose runs one non-root API and separate PostgreSQL intake and query services on a private network; only HTTP is published, on loopback. Set `LOGLINE_PORT` to change the host port; set `LOGLINE_MCP_ENABLED=true` to enable authenticated `/mcp`. Use the [management API](./server-admin.md) to create a project and a named project ingestion key. Upload `{projectId, events}` with the project key as the bearer; use a user PAT with `logs:read` and a matching project grant for Explorer and MCP. Never inject the administrator credential into a client application or browser. For remote use, terminate TLS before HTTP, rate-limit connections at the edge and keep both the management API and metrics on trusted networks. The Compose database role bootstraps the development database; do not reuse that privileged role for other workloads.

For direct browser ingestion, set `LOGLINE_INGEST_ORIGINS` to a comma-separated list of exact origins (scheme, host and port, no paths), for example `https://app.example.com`. The default is empty, which accepts any browser origin; set exact origins to restrict browser uploads. Requests without an `Origin` (such as server-side reporters) are always unaffected. This is a browser-origin policy, not proof of the sender’s identity: anyone with a public DSN can submit events to its project. Use separate keys for public and trusted clients and inspect the server-assigned `ingestKeyId` for attribution. Keys in one project **share its quota**: use separate projects or enforce an additional budget at your gateway if public traffic must not exhaust a trusted writer’s quota. Never expose admin or read credentials in a public client.

## Separate public ingestion from management

By default one HTTP listener at `HOST=0.0.0.0`, `PORT=4318` serves all routes. Set `MANAGEMENT_PORT` to split the same process into two listeners. `HOST` and `PORT` then serve ingestion. `MANAGEMENT_HOST` defaults to `127.0.0.1`. Specify an integer from 0 through 65535 for the management port. Use a fixed port for deployments or 0 for an OS-assigned port in tests. A blank management port, a blank host or `MANAGEMENT_HOST` alone fails startup.

| Endpoint                                             | Ingestion listener                             | Management listener                                       |
| ---------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| `POST /api/v1/logs` and its `OPTIONS` preflight      | Existing project-key and browser-origin rules  | 404                                                       |
| `GET /health` and `GET /ready`                       | Process liveness and intake database readiness | Process liveness and query database readiness             |
| UI, Explorer, admin, enabled MCP, and `GET /metrics` | 404 with any credential                        | Existing access rules. Metrics requires the admin bearer. |

For a source checkout, start the split Compose example using the same `.env` file and database volume. From a release deployment bundle, omit `--build`.

```sh
docker compose -f compose.yml -f compose.split.yml up --build -d --wait
curl --fail http://127.0.0.1:4318/ready
curl --fail http://127.0.0.1:4319/ready
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4318/ui/  # 404
```

The override binds management to `0.0.0.0:4319` **inside the container** so Docker can forward traffic. Docker publishes both ports on **host loopback**. `LOGLINE_PORT` and `LOGLINE_MANAGEMENT_PORT` control their respective host ports. Point the host's public TLS gateway at `127.0.0.1:4318`. Open the UI locally at `http://127.0.0.1:4319/ui/`, or use a private HTTPS gateway over a VPN with access restricted to operators and readers. Only trusted containers should share the server's Docker network.

**Migration.** Keep the existing proxy restrictions in place while rolling out. After all replicas serve the split configuration, point the public reporting host at ingestion and confirm it accepts uploads and returns 404 for `/ui/` and `/metrics`. Keeping the reporting hostname and prefix preserves existing DSNs. Move the UI and CLI (`LOGLINE_URL`), MCP clients (`/mcp`), administrative clients and metrics scrapers to the private origin. Forward the authorization header over a trusted connection. Existing credentials, grants and stored events carry over. For a reader or MCP client outside the trusted network, grant private access or authorize that client at a TLS gateway and forward only its required Explorer read endpoints or `POST /mcp` to management. It still needs a user PAT and matching project grants.

**Rollback.** Restrict the public frontend to the upload route and its preflight, or withdraw the frontend, before any single-listener replica receives public traffic. Then remove both management settings, restore the prior routing for trusted clients and restart.

## Cluster deployment

Use the Kubernetes manifests with existing persistent PostgreSQL primaries (PostgreSQL 16 or 17). Provision a dedicated database and role allowed to create and migrate its schema. Use a TLS-verified database URL in production; stage the trust chain used by your database provider. Configure the same intake and query primaries on every API replica. The manifests intentionally do not install a database, public Ingress, default Secret, or cluster-wide role.

1. Create a namespace. In a private `logline-secrets.env` file, store `DATABASE_URL=postgresql://…`, `INTAKE_DATABASE_URL=postgresql://…` and `LOGLINE_ADMIN_TOKEN=…`. Use an external secret manager or the command below to inject these values. Kubernetes Secret is not encryption: restrict RBAC, encrypt etcd at rest and rotate credentials. Rotating an environment-backed admin credential requires restarting all pods; old and new credentials may coexist during that roll. To invalidate immediately, stop old replicas before enabling the replacement. PAT and project key revocation do not require a rollout.
2. In a working copy of `deploy/kubernetes/server.yaml`, replace `ghcr.io/tellok/logline-server:replace-with-release-tag` with the **exact** release tag or manifest digest. The release deployment attachment already pins the digest. Adjust the ConfigMap generator in `kustomization.yaml` for site quotas and retention. Its changed hash rolls all replicas on `apply -k`.
3. Install and check readiness. Keep the ClusterIP private and configure your own TLS ingress/gateway, body limits, timeouts, network policy and forwarding of `Authorization` without logging the header.

```sh
kubectl create namespace logline
kubectl -n logline create secret generic logline-server-secrets --from-env-file=logline-secrets.env
kubectl -n logline apply -k deploy/kubernetes
kubectl -n logline rollout status deployment/logline-server
kubectl -n logline port-forward service/logline-server 4318:4318
```

For split listeners, apply the `deploy/kubernetes-split` overlay in place of the base. In a release bundle the overlay directory is `kubernetes-split`. Route the public TLS gateway to `logline-server:4318`. The private ClusterIP Service `logline-server-management:4319` serves operators, approved readers and scrapers. The included ingress NetworkPolicy allows connections to pod port 4319 from pods in the `logline-management` namespace. Choose a trusted namespace, restrict who can deploy there, and use a CNI that enforces NetworkPolicy. Check for other policies granting access to that port. From a machine with authorized Kubernetes access, use `kubectl -n logline port-forward service/logline-server-management 4319:4319` to open the UI locally.

Two stateless replicas, one background consumer per replica and no session affinity. Each requests 250m CPU / 128 MiB and is limited to 1 CPU / 384 MiB; these are **starting budgets**, not measured production sizing. The host spread preference helps on multiple nodes, and the disruption budget protects one replica against voluntary eviction. RollingUpdate allows one surge replica and no unavailable replica. Liveness `/health` checks the process; startup waits for migration; readiness `/ready` checks the intake primary on the Service port. On SIGTERM the server stops admission and drains connections for up to 15 s (30 s pod grace). Retry unacknowledged batches with their original IDs through load balancer changes. Do not assume a graceful response on every connection.

## Durable intake and recovery

Compose keeps `intake-db` and `db` on separate persistent volumes. In Kubernetes point `INTAKE_DATABASE_URL` at an independent durable PostgreSQL instance. Omission shares `DATABASE_URL` and its failure domain. Every replica must point to the same pair. Budget `INGEST_CONCURRENCY + 2 + WORKER_CONCURRENCY` intake connections and `QUERY_CONCURRENCY + 2 + WORKER_CONCURRENCY` final connections per replica, including deployment overlap, plus operational headroom.

Both stores need persistent media and PostgreSQL WAL durability (including fsync). Surviving a disk or node failure depends on storage redundancy and synchronous replication. If restoring from backups, restore and reconcile both stores together, including key revocations and undelivered receipts, before admitting traffic.

For the first upgrade from direct writes, stop the old upload and key-management replicas before starting this version. Both stores must be online for the initial bounded-page import of existing key digests, revocations, retained event identities and the current minute's quota. Allow for this import in startup probe deadlines. Subsequent restarts can admit traffic with the query database offline. Intake binds to the configured query host, port, database name, login role and connection options. Treat a change to these coordinates as a datastore migration.

A dedicated worker thread per replica claims raw batch segments via session advisory locks, bulk-inserts pre-sorted final rows, updates tag keys and derived minute-bucketed severity rollups in one query-store statement, then deletes completed queue segments. Per-project coalescing lanes share synchronous intake commits without noisy-neighbor blocking. A disconnect, ambiguous commit or process exit leaves unresolved inputs available for immediate retry; the final unique key prevents duplicate rows or rollup inflation on replay. Scrape shared `logline_ingest_backlog`, `logline_ingest_backlog_bytes`, `logline_ingest_oldest_age_seconds`, `logline_ingest_quarantined` and `logline_worker_*` once per intake database. The shared `logline_inserted_events_total` and `logline_inserted_bytes_total` count unique receipts checkpointed as delivered, including recovery from an ambiguous commit. Scrape HTTP counters per replica. Estimate sustainable outage time from backlog growth and monitor disk space, WAL and autovacuum.

Raw capacity counts serialized event bytes across striped shards. Allow additional disk for compact completed receipts, indexes, WAL and dead tuples until vacuum. Final retention uses the original receipt time. Events recovered after an outage longer than retention may expire on the next final cleanup sweep.

A permanently failed raw receipt retains its payload, failure code and capacity charge in `log_intake_quarantine`. Inspect metadata from a trusted operator session, repair the cause, then replay a specific receipt. The command uses the configured database credential.

```sql
SELECT project_id, event_id, failure_code, attempts, received_at
FROM log_intake_quarantine ORDER BY seq LIMIT 100;
```

```sh
docker compose exec server node packages/logline-server/src/intake-replay.mjs PROJECT_UUID EVENT_ID
```

The [matched benchmark](./server-ingestion-benchmark.md) covers admission latency, visibility, concurrent queries and recovery.

## Reproduce the workload on a disposable deployment

The Node driver `packages/logline-server/bench/load.mjs` creates one reader and read-only PAT, and **new projects each with its own upload key per run**; use a fresh dedicated database. Set `BENCH_DISPOSABLE=yes`, `LOGLINE_ADMIN_TOKEN` and `BENCH_URLS` (comma-separated replica URLs, not admin credentials). Set `BENCH_MCP=1` on an MCP-enabled server to include authenticated tool calls. The client paces offered batches without building an unbounded queue and retries at most twice, respecting `Retry-After`. It reports unacknowledged/deferred work separately. JSON includes HTTP status counts, request and end-to-end latency, accepted events and serialized request-body bytes per second (not TCP bytes), sampled time from acknowledgment to detail query and whether the returned `ingestKeyId` matches the actual writer, per-project acknowledged vs stored counts after replay, and independent cross-replica revocation checks for the read PAT and a project key. A nonzero exit or missing evidence must not be counted as a passing run.

**Predefined local qualification target, not an SLA:** 24 active projects, 6 writers × 50 events/batch, ~350–400 JSON bytes/event, 120 s, offered 1,000 events/s, three concurrent readers polling filtered search, chart, grouping, refresh, bounded export and optional MCP at 100 ms think time. Target ≥950 accepted events/s and ≥320 KiB/s, upload and read p95 <150 ms / p99 <500 ms, sampled ack-to-visible p99 <500 ms, zero incorrect acknowledgments, duplicates or missing accepted rows. Compare no-reader and single-replica runs at the same offered rate. For a 60 s, 4,000 events/s burst direct 75% of writers to one project: expect explicit quota responses, cold projects still progressing and no silent loss; **not** 4,000 accepted/s through a 60,000/minute hot-project quota. An intake outage should return 503/retry. During a query-store outage monitor successful durable admission until capacity, then measure drain and visibility after recovery. If a containerized cluster shares the load generator host, note interference instead of extrapolating results.

```sh
export BENCH_DISPOSABLE=yes BENCH_MCP=1
# Export LOGLINE_ADMIN_TOKEN securely; set BENCH_URLS to the actual replica URLs.
node packages/logline-server/bench/load.mjs > steady.json
READERS=0 node packages/logline-server/bench/load.mjs > control.json
BENCH_URLS=http://127.0.0.1:4318 node packages/logline-server/bench/load.mjs > single.json
HOT=1 RATE=4000 WRITERS=8 SECONDS_TO_RUN=60 node packages/logline-server/bench/load.mjs > hot.json
```

To expose both replicas locally, create a Compose override containing `services: {server: {ports: !override ['127.0.0.1::4318']}}`. Start with `docker compose -f compose.yml -f override.yml up --build -d --scale server=2 --wait`; use the same `-f` options with `port --index 1 server 4318` and `--index 2` to discover the two URLs. For a 45 s outage run, after fixture setup and the `load-start` message, stop **only the disposable** `db` service for 8 s, start it, and time `/ready` until healthy. Do not stop unrelated Docker containers. Record peak CPU/RSS (`docker stats`) and `pg_total_relation_size('log_events')` before/after; document shared-host and sampling limitations. For a live cluster rollout, use a dedicated two-replica namespace prefixed `logline-bench-` and run:

```sh
BENCH_DISPOSABLE=yes KUBE_CONTEXT=kind-logline-test BENCH_NAMESPACE=logline-bench-test \
  bash packages/logline-server/bench/kubernetes-rollout.sh
```

The probe writes through one pod and reads through the other, writes via the Service during `rollout restart`, verifies each acknowledged ID on replacement pods, replays an event and removes the read grant, checking that both new replicas immediately deny the PAT while the writer can still replay. It then revokes the project key and checks that neither new replica accepts it. It uses an ephemeral probe pod with admin access in that test namespace. Delete disposable workloads and storage after recording results.

## Qualification evidence

[Raw JSON reports and drivers](https://github.com/tellok/logline/tree/master/packages/logline-server/bench) include per-operation percentiles, counts for each project and per-container resource samples. Run `node packages/logline-server/bench/qualify.mjs steady.json` against a two-replica mixed steady report: it prints a PASS/FAIL for every predetermined goal and exits nonzero on a miss. A passing correctness check alone is not a performance qualification.

### Historical direct-writer results with two replicas

[Raw DSN report](https://github.com/tellok/logline/blob/master/packages/logline-server/bench/results/dsn-v2-mixed.json). **Correctness passed; 6/9 gates passed, so this is not a performance pass.** On a fresh dedicated PostgreSQL 17.12 volume, two native arm64 API containers running Node 24.22.1 shared a Docker Desktop host with the driver and other activity. The default 24-project, 120-second profile included 500 MCP reads. All 113,450 generated events were acknowledged and reconciled after replay; all 57 sampled details returned the expected server-assigned `ingestKeyId`. A key targeting a different project received 403. Both replicas returned 401 for the revoked read PAT and for the revoked project key.

The run achieved **944.76 events/s** (goal ≥950) and **338.06 KiB/s** (goal ≥320). Upload p95/p99 **232.83/786.93 ms** missed the <150/<500 ms goals; query p95/p99 **52.63/182.85 ms** and ack-to-visible p99 **97.36 ms** passed. Driver exit: 0; qualifier exit: 1. The current run did not remeasure hot bursts, database outages, or Kubernetes rolling replacement. Do not infer a performance regression from non-isolated runs.

## Release image

Only a verified merged version release runs the image job; preparing a version PR does not build or publish. The job pushes one OCI index for `linux/amd64` and `linux/arm64` to `ghcr.io/tellok/logline-server:<exact-release-tag>`, checks the tag digest and both descriptors, pulls both platforms, copies that exact index and blobs into an OCI archive, and attaches the archive, deployment tarball and SHA-256 checksums to the GitHub Release. The pull command is added to its notes. The deployment bundle contains the base and split Compose and Kubernetes examples, env template and operations guides. From the unpacked bundle use `docker compose up -d --wait` (no build) or apply `-k kubernetes`.

```sh
docker pull ghcr.io/tellok/logline-server:<exact-release-tag>
docker buildx imagetools inspect ghcr.io/tellok/logline-server:<exact-release-tag>
sha256sum -c logline-server.sha256
# Air-gapped: extract logline-server.oci.tar.gz to an empty directory, then copy to a local registry:
oras cp --recursive --from-oci-layout ./image:<exact-release-tag> registry.example/logline-server:<exact-release-tag>
```

Do not use a guessed `latest` tag. Pullability of a **published** GHCR tag and release attachments can only be verified on a real release, not from a PR build. The repository owner must enable package write access for Actions and grant the intended consumers read access to the GHCR package.
