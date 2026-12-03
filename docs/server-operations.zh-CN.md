# Logline Server 运维指南

[English](./server-operations.md) · [上传与限制](./server-ingestion.zh-CN.md) · [管理 API](./server-admin.zh-CN.md) · [日志浏览器](./server-explorer.zh-CN.md) · [MCP](./server-mcp.zh-CN.md)

## 本地启动

在仓库根目录将 `.env.example` 复制为权限为 `0600` 的 `.env`。运行 **两次** `openssl rand -hex 32`，将两个不同的随机值分别填入 `LOGLINE_ADMIN_TOKEN` 与 `POSTGRES_PASSWORD`。不提供默认凭据；不要使用 PAT 代替管理令牌、把文件提交到仓库、开启 shell 跟踪或公开 `docker compose config` 输出。Compose 用十六进制密码构建数据库 URL。数据库初始化密码仅在数据卷首次创建时生效，修改环境变量并不会自动改库内密码。

```sh
docker compose up --build --detach --wait
curl --fail http://127.0.0.1:4318/ready
docker compose logs --tail=50 server
docker compose down  # 保留数据库卷
```

本地部署包括一个非 root API 容器和独立的 PostgreSQL 接收库和查询库，数据库不发布端口，HTTP 默认只监听宿主机回环地址。用 `LOGLINE_PORT` 修改端口；`LOGLINE_MCP_ENABLED=true` 启用带认证的 `/mcp`。用[管理 API](./server-admin.zh-CN.md)创建项目，并为该项目签发有名称的上传密钥。上传时用项目密钥作为 bearer，发送 `{projectId, events}`；Explorer 和 MCP 则用带 `logs:read` 范围且用户具有该项目读权限的 PAT。管理员令牌不得交给应用或浏览器。对外使用时必须在入口终止 TLS，限制连接数，并将管理和指标接口置于可信网络。本地数据库的引导账户权限较高，不应与其他工作负载共用。

浏览器直传时，将 `LOGLINE_INGEST_ORIGINS` 设为逗号分隔的精确来源列表（协议、主机及端口，不含路径），例如 `https://app.example.com`。默认列表为空，接受任意浏览器来源；填入精确来源后可限制浏览器上传。不带 `Origin` 的服务端上报始终不受影响。这项配置不是来源身份证明：拿到公开 DSN 的人仍可向对应项目写入。公开客户端与可信服务端应使用不同密钥，通过服务端写入的 `ingestKeyId` 区分来源。**同一项目的不同密钥共享项目配额**；若必须避免公开流量挤占可信写入，请使用独立项目或在网关另设预算。公开客户端不得持有管理员或读取凭据。

## 分开公开上报入口和管理入口

默认使用 `HOST=0.0.0.0`、`PORT=4318` 在同一 HTTP 监听器上提供所有路由。设置 `MANAGEMENT_PORT` 后，同一进程会启动两个监听器：`HOST` 和 `PORT` 用于上报，`MANAGEMENT_HOST` 默认是 `127.0.0.1`。管理端口接受 0 到 65535 的整数；部署时使用固定端口，在测试中可用 0 让操作系统分配。管理端口为空、主机地址为空，或仅设置 `MANAGEMENT_HOST`，都会导致启动失败。

| 端点                                                           | 上报监听器                       | 管理监听器                                 |
| -------------------------------------------------------------- | -------------------------------- | ------------------------------------------ |
| `POST /api/v1/logs` 及其 `OPTIONS` 预检                        | 沿用项目密钥验证及浏览器来源规则 | 404                                        |
| `GET /health` 与 `GET /ready`                                  | 分别检查进程存活和接收库就绪     | 分别检查进程存活和查询库就绪               |
| 网页、Explorer API、管理 API、已启用的 MCP 以及 `GET /metrics` | 无论使用何种凭据均返回 404       | 沿用各自的访问规则，指标接口需要管理员令牌 |

从源码启动分端口 Compose 示例时，继续使用原有的 `.env` 和数据库卷。如使用 Release 部署包，省略 `--build`。

```sh
docker compose -f compose.yml -f compose.split.yml up --build -d --wait
curl --fail http://127.0.0.1:4318/ready
curl --fail http://127.0.0.1:4319/ready
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4318/ui/  # 404
```

该示例让管理服务在**容器内**监听 `0.0.0.0:4319`，使 Docker 可以转发连接。两个端口均只发布至**宿主机回环地址**。`LOGLINE_PORT` 和 `LOGLINE_MANAGEMENT_PORT` 分别控制宿主机上报端口和管理端口。将宿主机上的公网 TLS 网关指向 `127.0.0.1:4318`。可在本机打开 `http://127.0.0.1:4319/ui/`，或通过仅允许受信运维人员和读者访问的 VPN 与私有 HTTPS 网关连接。仅允许可信容器加入服务端所在的 Docker 网络。

**迁移。** 滚动更新期间保留现有反向代理的访问限制。全部副本都启用双监听后，将公网上报域名转发至上报端口；验证上报成功，并检查 `/ui/` 和 `/metrics` 都返回 404。保留原有上报域名和路径前缀即可继续使用已有 DSN。将网页、CLI 的 `LOGLINE_URL`、MCP 客户端的 `/mcp`、管理客户端和指标采集器切换到私有源站，通过可信连接转发认证请求头。原有凭据、项目授权和事件数据可继续使用。网络之外的读者或 MCP 客户端可通过私网接入，也可以在 TLS 网关验证该客户端，仅将它所需的 Explorer 只读端点或 `POST /mcp` 转发到管理端口。读取仍须使用个人 PAT 并具有目标项目的授权。

**回滚。** 在任何单监听副本接收公网流量前，先在公网入口仅允许上报路由及其预检，或停用该入口。然后移除两个管理监听设置，为受信客户端恢复原路由并重新启动。

## Kubernetes

集群清单对接**已有持久化 PostgreSQL 主库**（16 或 17）；提前建立专用数据库，数据库账户应能创建/迁移其 schema。生产环境校验数据库 TLS 证书并配置信任链。各 API 副本须使用同一组接收库和查询库的主库地址。清单不部署数据库、公共 Ingress、默认 Secret 或集群级权限。

1. 创建命名空间，用私有 `logline-secrets.env` 提供 `DATABASE_URL=postgresql://…`、`INTAKE_DATABASE_URL=postgresql://…` 和 `LOGLINE_ADMIN_TOKEN=…`，或由 Secret 管理系统注入。Kubernetes Secret 不等于加密：约束 RBAC、启用 etcd 静态加密并轮换凭据。通过环境变量注入的管理令牌需重启所有副本后才完全切换；滚动过程中两个令牌可能短暂并存。若必须立即禁用旧令牌，先停所有旧副本。撤销用户 PAT 或项目密钥都不需要重启。
2. 在工作副本的 `deploy/kubernetes/server.yaml` 中将 `ghcr.io/tellok/logline-server:replace-with-release-tag` 替换为**精确**发布标签或索引摘要。Release 部署附件已固定摘要。在 `kustomization.yaml` 修改配额、保留期等 ConfigMap 参数；`apply -k` 后名称哈希变化会触发滚动更新。
3. 创建资源，确认就绪。Service 仅为 ClusterIP；自行设置 TLS 网关、请求体限额、超时、网络策略。转发 `Authorization` 时不得记录其值。

```sh
kubectl create namespace logline
kubectl -n logline create secret generic logline-server-secrets --from-env-file=logline-secrets.env
kubectl -n logline apply -k deploy/kubernetes
kubectl -n logline rollout status deployment/logline-server
kubectl -n logline port-forward service/logline-server 4318:4318
```

需要分端口时，将 `apply -k` 的目标改为 `deploy/kubernetes-split`，从 Release 部署包执行则使用 `kubernetes-split`。将公网 TLS 网关指向 `logline-server:4318`。私有 ClusterIP 服务 `logline-server-management:4319` 供运维人员、获准读者和指标采集器使用。随附的入站 NetworkPolicy 允许来自 `logline-management` 命名空间的 Pod 连接管理端口 4319。请选择受信命名空间，限制其工作负载部署权限，使用能执行 NetworkPolicy 的 CNI，并检查其他策略是否也放行该端口。已获 Kubernetes 授权的机器可以用 `kubectl -n logline port-forward service/logline-server-management 4319:4319` 在本机打开网页。

默认两个无状态副本，无粘性会话，每个副本内置一个后台消费者。每副本请求 250m CPU / 128 MiB，限制 1 CPU / 384 MiB，这是**起始配置**而非生产容量保证。跨节点尽量分散；中断预算至少保留一副本。滚动更新 `maxSurge: 1`、`maxUnavailable: 0`。启动探针等待数据库迁移完成；`/health` 查看进程存活，服务端口的 `/ready` 检查接收库。SIGTERM 后停止接单，连接最多排空 15 秒，Pod 宽限期 30 秒。切换时用原 ID 重试未确认批次，不能假设所有请求都收到优雅响应。

## 持久化接收与恢复

Compose 的 `intake-db` 和 `db` 分别使用独立持久卷。Kubernetes 用 `INTAKE_DATABASE_URL` 指向独立持久化 PostgreSQL 实例。若省略此项，接收库与查询库共用 `DATABASE_URL`；同一实例停机时，上报返回可重试错误。所有副本应使用同一对数据库。按最大副本数为接收库预留每副本 `INGEST_CONCURRENCY + 2 + WORKER_CONCURRENCY` 个连接，查询库 `QUERY_CONCURRENCY + 2 + WORKER_CONCURRENCY` 个连接，并另留运维余量。

两个库都需要持久化介质并开启 PostgreSQL 的 WAL 落盘保障（包括 fsync）。能否承受磁盘或节点丢失取决于存储冗余和同步复制。若需要从备份恢复，应同时核对两个库中的密钥撤销状态及待处理事件，再恢复接单。

从同步写入版首次升级时，先停止旧版上报和密钥管理实例，再启动新版。首次启动需要两个库在线，服务分批导入密钥摘要、撤销记录、现有事件 ID 和当分钟配额。数据量较大时请延长启动探针宽限期。之后重启时可在查询库离线期间继续上报。接收库与配置的查询库主机、端口、数据库名、登录角色及连接 options 绑定；更换域名或数据库请按数据迁移处理。

每副本的独立工作线程通过会话级咨询锁批量领取原始段，在单条查询库语句内批量插入预排序事件、更新标签键和分钟级级别统计视图，提交成功后物理删除已完成的队列段。接收端按项目通道合并同步提交，互不阻塞邻近项目。查询库断开、事务结果不明或进程终止时，未完成段立即可供重试；最终表的唯一键保证重放不会产生重复行或放大统计计数。每个接收库只需采集一次共享指标 `logline_ingest_backlog`、`logline_ingest_backlog_bytes`、`logline_ingest_oldest_age_seconds`、`logline_ingest_quarantined` 和 `logline_worker_*`。共享的 `logline_inserted_events_total` 与 `logline_inserted_bytes_total` 按已确认写入的唯一事件累计，覆盖提交结果不明后重放的情况。HTTP 请求指标按副本采集。用积压增长率估算可承受的停机时间，同时观察 WAL、磁盘余量和 autovacuum。

接收容量按分片统计序列化事件字节，磁盘还需为精简已完成凭据表、索引、WAL 及 vacuum 前的旧数据留出空间。查询库保留期从原始接收时间开始。若断连时间超过保留期，恢复写入的事件可能在下一次清理时即过期。

永久失败的原始事件及失败码保留在 `log_intake_quarantine` 表中，继续占用容量。在受信任的运维环境查看元数据，修复原因后重放指定事件。命令仅使用数据库凭据，不新增公网入口。

```sql
SELECT project_id, event_id, failure_code, attempts, received_at
FROM log_intake_quarantine ORDER BY seq LIMIT 100;
```

```sh
docker compose exec server node packages/logline-server/src/intake-replay.mjs PROJECT_UUID EVENT_ID
```

[同负载压测结果](./server-ingestion-benchmark.zh-CN.md)包含确认耗时、可见延迟、查询和恢复。

## 可复现压测

仅针对可丢弃的独立数据库运行 `packages/logline-server/bench/load.mjs`。每轮新建一个读用户、一枚只读 PAT 和多个项目（每个项目有独立的上传密钥）；设置 `BENCH_DISPOSABLE=yes`、`LOGLINE_ADMIN_TOKEN`、以逗号分隔副本 URL 的 `BENCH_URLS`。服务启用 MCP 时用 `BENCH_MCP=1` 加入认证工具查询。驱动限速且不会无限排队；遵守 `Retry-After`，最多重试两次，单列未确认工作。输出 HTTP 状态、尝试延迟和确认延迟、确认事件数/秒及 JSON 请求体字节/秒（非网络总字节）、确认至详情可见时间抽样及读回的 `ingestKeyId` 与真实写入密钥是否匹配、重放后每项目确认数与存储行数比较，以及分别针对只读 PAT 与项目密钥的跨副本撤权验证。非零退出或缺失证据不得作为成功结果。

**预设本地目标，非 SLA：** 24 个活跃项目、6 个写客户端、50 条/批，每条约 350–400 JSON 字节；持续 120 秒，目标发送 1,000 条/秒；3 个并发读客户端间隔 100 毫秒，轮转过滤搜索、时序、聚合、增量刷新、有限导出和可选 MCP 调用。目标确认 ≥950 条/秒、≥320 KiB/s，上传和读取 p95 <150 毫秒、p99 <500 毫秒，确认后可见时间 p99 <500 毫秒，错误确认/重复/已确认数据丢失均为零。对照同速无读负载及单入口。60 秒突发以 4,000 条/秒发送，75% 写客户端集中一个热点项目；应显式返回限流，冷项目仍能写入，不应误读为热点每分钟配额 60,000 时仍可确认 4,000 条/秒。接收库故障时应返回可重试的 503。查询库故障时验证仍能接单，观察容量水位与恢复后的可见延迟。负载生成器与集群共享硬件时禁止直接外推。

```sh
export BENCH_DISPOSABLE=yes BENCH_MCP=1
# 安全导出 LOGLINE_ADMIN_TOKEN 并设置 BENCH_URLS 为实际副本地址。
node packages/logline-server/bench/load.mjs > steady.json
READERS=0 node packages/logline-server/bench/load.mjs > control.json
BENCH_URLS=http://127.0.0.1:4318 node packages/logline-server/bench/load.mjs > single.json
HOT=1 RATE=4000 WRITERS=8 SECONDS_TO_RUN=60 node packages/logline-server/bench/load.mjs > hot.json
```

本机多副本：编写包含 `services: {server: {ports: !override ['127.0.0.1::4318']}}` 的 Compose override，用 `docker compose -f compose.yml -f override.yml up --build -d --scale server=2 --wait` 启动；同样的 `-f` 参数配合 `port --index 1 server 4318` 和 `--index 2` 查实际地址。45 秒故障注入中，在 `load-start` 后只对**测试项目**的 `db` 服务停机 8 秒再启动，计时到 `/ready` 恢复；不要操作其他容器。用 `docker stats` 抽样 CPU/内存，记录每轮前后的 `pg_total_relation_size('log_events')`，说明共享宿主和抽样误差。

真实滚动测试须在以 `logline-bench-` 开头、已部署两个副本的专用测试命名空间中运行：

```sh
BENCH_DISPOSABLE=yes KUBE_CONTEXT=kind-logline-test BENCH_NAMESPACE=logline-bench-test \
  bash packages/logline-server/bench/kubernetes-rollout.sh
```

临时探针 Pod 在一个副本写入、另一副本读取；`rollout restart` 时继续通过 Service 上传。在替换 Pod 上逐条验证已确认 ID、重放检查去重，然后删除读授权，确认两个新副本都拒绝原 PAT，项目密钥却仍可重放；最后撤销项目密钥，确认两个新副本都拒绝写入。探针在测试命名空间有管理员令牌；记录结果后清理测试资源及数据卷。

## 验证证据

[原始 JSON 与测试驱动](https://github.com/tellok/logline/tree/master/packages/logline-server/bench)提供按操作的延迟、每项目计数与各容器资源采样。用 `node packages/logline-server/bench/qualify.mjs steady.json` 检验两副本混合持续负载，各预设门槛分别输出 PASS/FAIL，未达标则非零退出。未带当前 `project-dsn-v2` 协议标记的旧报告不能参与达标验证。仅正确性通过不等于性能达标。

### 双副本同步写入版的历史结果

[本轮原始 DSN 报告](https://github.com/tellok/logline/blob/master/packages/logline-server/bench/results/dsn-v2-mixed.json)。**正确性通过，9 项中 6 项达标，不能算性能验证通过。** 在全新专属 PostgreSQL 17.12 卷与两个原生 arm64 API 容器（Node 24.22.1）上运行默认 24 个项目、120 秒的负载；发压器与其他活动共享 Docker Desktop 宿主。包括 500 次 MCP 读取；生成的 113,450 个事件全部确认，重放后各项目计数相符，57 次详情抽样的服务端 `ingestKeyId` 均匹配实际写入密钥。跨项目写入返回 403，撤销只读 PAT 和撤销项目密钥后两副本均各自返回 401。

确认吞吐 **944.76 条/秒**（目标 ≥950）、**338.06 KiB/s**（目标 ≥320）。上传 p95/p99 为 **232.83/786.93 毫秒**，未达 <150/<500 毫秒目标；查询 p95/p99 **52.63/182.85 毫秒**、确认至可见 p99 **97.36 毫秒**均达标。驱动退出码 0，达标检查退出码 1。本轮未复测热点突发、数据库故障或 Kubernetes 滚动替换。不能由非隔离的前后运行推断性能回退。

## 发布镜像

只有经验证合并的版本发布才构建镜像，准备版本 PR 不构建或发布。发布作业将 `linux/amd64` 和 `linux/arm64` 合为一个 OCI 索引，推送至 `ghcr.io/tellok/logline-server:<精确发布标签>`，检查标签摘要和两个平台描述符，分别实际拉取，再将同一索引和 blobs 复制为 OCI 归档。Release 附件含归档、部署包和 SHA-256 校验，说明中有精确的 `docker pull` 命令。部署包内含固定镜像摘要的单端口与分端口 Compose、Kubernetes 示例、环境变量模板及双语运维文档。解包部署请使用 `docker compose up -d --wait`（不构建）或 `kubectl apply -k kubernetes`。

```sh
docker pull ghcr.io/tellok/logline-server:<exact-release-tag>
docker buildx imagetools inspect ghcr.io/tellok/logline-server:<exact-release-tag>
sha256sum -c logline-server.sha256
# 将 OCI 附件解压到空目录 image，再复制到隔离环境的仓库：
oras cp --recursive --from-oci-layout ./image:<exact-release-tag> registry.example/logline-server:<exact-release-tag>
```

不要猜测 `latest` 标签。已发布 GHCR 标签的可拉取性和 Release 附件只能在实际发布后验证；PR 构建不是发布凭证。仓库管理员须允许 Actions 写入 GHCR 并授予使用方读取权限。
