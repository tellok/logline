# 日志写入 HTTP API

[English](./server-ingestion.md)

使用绑定到目标项目的命名[项目密钥](./server-admin.zh-CN.md)，只允许写入。PAT 和管理员凭据都不能上传。公开客户端的 DSN 仅标识项目，不能证明事件来源可信：获取 DSN 的人可以提交事件，但不能读取。不要暴露后端密钥；项目的所有密钥共用配额。入口应启用 TLS 并保护数据库连接。本服务不提供浏览器登录。

reporter 接受 `https://<key>@<host>[/prefix]/<projectUUID>`（仅回环地址可使用 HTTP）。实际请求发送至 `<部署根路径>/api/v1/logs`，不在 URL 中携带凭据。不要在日志中记录 DSN 或 Authorization 请求头。

**浏览器上报：** 将 `LOGLINE_INGEST_ORIGINS` 设为逗号分隔的精确浏览器 Origin 列表，例如 `https://app.example.org`。留空则接受任意浏览器来源；填入精确来源列表后仅允许这些来源。不带 `Origin` 的后端请求始终不受影响。上传路由支持 `OPTIONS` 预检，允许 `POST` 携带 `Authorization`、`Content-Type` 和 `Content-Encoding`。Origin 白名单只是浏览器策略，不是来源鉴真，也不能保证阻止垃圾上报。

## 批量上报

`POST /api/v1/logs`，请求头为 `Content-Type: application/json` 和 `Authorization: Bearer <project-key>`：

```json
{
  "projectId": "00000000-0000-4000-8000-000000000001",
  "events": [
    {
      "id": "example-request-01",
      "level": "WARN",
      "timestamp": 1760000000000,
      "message": "Example request exceeded its time budget",
      "fields": { "durationMs": 125 },
      "context": { "environment": "test", "traceId": "example-trace" }
    }
  ]
}
```

使用**服务端生成的项目 UUID** 而不是 slug。请求体仅接受 `projectId` 和 `events`，发送旧版 `service` 字段会被拒绝。事件 ID 为非空白字符串，UTF-8 编码不超过 128 字节。每批至少一个事件，ID 不得重复。级别为 `TRACE`、`DEBUG`、`LOG`、`WARN`、`ERROR`。时间戳为 Unix 毫秒整数，范围 `[0,253402300799999]`；消息为字符串。可选 `fields` 和 `context` 均为 JSON 对象。若提供 `context.environment`、`release`、`traceId`、`sessionId`、`userId`，值必须为不超过 1,024 字节的字符串。`tags` 为可选的扁平字符串映射：最多 16 个条目，键匹配 `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`，值为非空字符串且不超过 256 字节。写入时每个标签对都会通过 GIN 索引被收录，新业务键无需任何 DDL；服务端按项目记录出现过的标签键，并随保留期清理过期键。保留其他事件属性，但顶层 `ingestKeyId` 为保留名：客户端提供此属性时该事件会被拒绝。服务端记录首次实际提交该事件的项目密钥 ID（不是原始密钥）。重放不会覆盖来源；从 v1 迁移的记录不标记密钥 ID。每个完整事件序列化后最多 65,536 UTF-8 字节，嵌套深度不超过 24，键名不超过 1,024 字节。拒绝非有限数值、NUL 和无效 Unicode。请求体为 UTF-8 JSON（支持未压缩或 `Content-Encoding: gzip`，压缩前后均受 `MAX_BODY_BYTES` 限制）。

`202 Accepted` 响应将每个输入 ID 分类，不保证顺序：

```json
{ "acceptedEventIds": ["example-request-01"], "retryableEventIds": [], "rejectedEventIds": [] }
```

- **已接受**表示原始事件及其身份已持久化。后台批量事务提交后，Explorer、CLI 和 MCP 才可以查询到事件。同一个项目中的同一 ID 重试不覆盖首条内容、归属或标签，也不重复消耗配额。
- 对能识别 ID 的非法事件**永久拒绝**，同批其他有效事件仍可提交。缺失或重复 ID 时整批 `400`；请求体或事件数量超限时 `413`。`401` 表示凭据缺失、无效、已撤销或类型错误；`403` 表示密钥有效但绑定的是其他项目。非确认类错误格式为 `{"error":{"code":"…","message":"…"}}`。
- `429` 表示该项目剩余的自然分钟事件数或字节配额无法容纳**全部新增有效事件**。响应区分已接受的重复 ID、可重试的新 ID、永久拒绝的 ID，并含 `retryAfterMs`；`Retry-After` 以秒向上取整。批量大小应小于整分钟配额。`503` 带 `Retry-After`，表示存储暂时不可用、容量不足或正在退出；使用退避与抖动重试未确认批次。原响应丢失或提交结果不明时允许重试，在数据仍被保留时不会生成第二行。
- 缓冲达到事件数或字节上限时，`503` 可同时包含已接收、拒绝和可重试的 ID；只重发可重试的原始 ID。若响应无 ID 分类或连接中断，可安全重试整个未确认批次。SDK 的 flush 等待接收确认；查询可按 ID 有界轮询。

## 运维边界

所有副本共享接收库与查询库，并使用相同的配额、容量和保留期。首次初始化需要两个库在线。接收库保存项目密钥摘要，查询库掉线期间仍可鉴权；只有两侧持久化后才会返回新密钥。准入并发包含读取请求体的时间。

| 设置                                                    |              默认值 | 用途                                                                                                           |
| ------------------------------------------------------- | ------------------: | -------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                          |                必填 | PostgreSQL 主库 URL；PostgreSQL 16/17（集成测试使用 16，部署使用 17）                                          |
| `INTAKE_DATABASE_URL`                                   |      `DATABASE_URL` | 原始事件持久化连接。使用独立 PostgreSQL 实例可在查询库故障时继续上报。                                         |
| `INTAKE_MAX_EVENTS`、`INTAKE_MAX_BYTES`                 |   100000、268435456 | 全部副本共享的原始事件数与 UTF-8 字节上限，含隔离记录。                                                        |
| `WORKER_CONCURRENCY`                                    |                   3 | 每副本同时写入查询库的批次数（1–16）。按查询延迟与数据库剩余容量调节。                                         |
| `WORKER_BATCH_EVENTS`、`WORKER_BATCH_BYTES`             |        500、1048576 | 每次批处理上限，字节上限至少 65536。                                                                           |
| `INTAKE_OVERFLOW_POLICY`                                |    `accept-fitting` | 默认尽量接收可容纳的事件。`retry-batch` 在容量不足时推迟所有新增 ID。两种策略都确认已接收的重复 ID。           |
| `WORKER_FLUSH_MS`                                       |                 100 | 小批量最长轮询间隔（毫秒）；繁忙时连续处理。                                                                   |
| `WORKER_RETRY_MS`、`WORKER_RETRY_MAX_MS`                |          250、10000 | 临时故障的初始和最大指数退避时间（毫秒）。                                                                     |
| `LOGLINE_ADMIN_TOKEN`                                   |                必填 | 随机部署密钥，至少 32 个非空格可打印 ASCII 字节，不含逗号，不以 `llpat_` 或 `llpk_` 开头                       |
| `HOST`、`PORT`                                          |   `0.0.0.0`、`4318` | 默认是单端口监听地址；分端口时用于上报                                                                         |
| `MANAGEMENT_HOST`、`MANAGEMENT_PORT`                    | `127.0.0.1`、未设置 | 设置端口后启用独立管理监听器。管理监听地址须与管理端口一起设置。详见[运维指南](./server-operations.zh-CN.md)。 |
| `MAX_BODY_BYTES`、`MAX_BATCH_EVENTS`                    |        1048576、500 | 请求体字节数（也限制管理和查询请求体）、每批日志数                                                             |
| `PROJECT_EVENTS_PER_MINUTE`、`PROJECT_BYTES_PER_MINUTE` |     60000、67108864 | 按数据库时钟自然分钟计算的每项目新增事件数与序列化 UTF-8 字节数，不代表线上流量或磁盘大小                      |
| `INGEST_CONCURRENCY`、`QUERY_CONCURRENCY`               |               12、4 | 每副本准入和连接池上限；健康检查与保留任务另预留最多两个连接                                                   |
| `RETENTION_DAYS`                                        |                  30 | 按**接收**时间保留，不是按客户端时间                                                                           |
| `LOGLINE_MCP_ENABLED`                                   |              `true` | `false` 禁用 `/mcp`                                                                                            |

事件保留期按服务端接收时间计算，过期后分批清理查询记录。已完成的 ID 凭据从后台确认写入时起至少保留一个配置的保留周期，且仅在查询记录已移除后清理。待处理、重试中、隔离中的原始数据会保留并持续占用容量。

`/health` 检查进程。合并端口与上报端口的 `/ready` 检查接收库，管理端口检查查询库。管理员可从 `/metrics` 读取积压、最早事件等待时间、隔离数、批次大小和写入耗时。终止时先停止接单，再完成或释放在途批次。详见[部署和恢复](./server-operations.zh-CN.md)。
