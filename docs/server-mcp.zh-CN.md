# 使用 MCP 排查日志

[English](./server-mcp.md)

将 `logline-server` 作为远程 **Streamable HTTP** MCP 服务使用。在客户端配置 `https://<主机名>/mcp`，并通过其密钥管理功能向每次请求添加 `Authorization: Bearer <用户 PAT>`。除本机回环地址外应使用 HTTPS。令牌需要 `logs:read` 操作范围，令牌所属用户还需拥有相应项目的读取权限。项目上报密钥和部署管理员令牌均不可用于查询日志。授权读者可用 `ingestKeyId` 筛选实际使用的上报密钥 ID；它不包含密钥本体，历史记录可能为 `null`。不要在浏览器中连接、将凭据写入 URL 或作为工具参数传递。需要禁用时，在所有副本设置 `LOGLINE_MCP_ENABLED=false`。 分端口部署时，`/mcp` 位于私有管理入口。

## 连接步骤

`POST /mcp` 每次接收一条 JSON-RPC 2.0 消息。发送 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`；响应为 JSON，而非 SSE 事件流。无需会话 ID、OAuth 发现、回调或单独部署 MCP 服务。每个请求都须鉴权，包括初始化和工具发现；连续请求可落在不同副本上。服务拒绝带浏览器 `Origin` 的请求。

MCP `2026-07-28` 客户端可先调用 `server/discover` 查看工具和 Skill 能力。每次请求发送 `MCP-Protocol-Version: 2026-07-28` 和 `Mcp-Method`，并在 `params._meta` 中声明匹配的协议版本及客户端能力。`tools/call` 和 `resources/read` 还需在 `Mcp-Name` 中发送工具名或资源 URI。具体格式见 [Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)。

使用 `2025-06-18` 握手的客户端按以下步骤连接。

1. 使用 `protocolVersion`、`capabilities` 和 `clientInfo` 调用 `initialize`。服务返回 `2025-06-18`，提供工具和资源。客户端不支持返回的版本时应停止。
2. 发送不带 `id` 的 `notifications/initialized`；预期 HTTP 202 且无响应体。后续请求发送 `MCP-Protocol-Version: 2025-06-18`。
3. 调用 `tools/list`，再调用 `tools/call`。支持 `ping`，不提供管理、上传、导出或写入工具。

服务端发布的工具名统一使用 `logline_server_` 前缀。若客户端在 `tools/call` 中写死了工具名，请更新为此前缀。

| 工具                                                | 用途                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `logline_server_get_skill_guide`                    | 通过普通 MCP 工具读取 Skill 的 Markdown 正文，默认返回日志排障 Skill。                                     |
| `logline_server_projects`                           | 列出当前可读项目的 ID、slug 和显示名。使用 `limit`、`offset` 分页。                                        |
| `logline_server_selectors`、`logline_server_fields` | 查看指定查询和时间窗内的项目与环境组合，或字段名称及类型。                                                 |
| `logline_server_rows`                               | 按时间、级别、消息或结构化字段检索；可指定列、排序（`asc`/`desc`）、游标和数量。                           |
| `logline_server_series`、`logline_server_groups`    | 在相同权限和过滤条件下计算分桶或分组的计数、总和、平均值。按字段名分组；时间序列可指定 `intervalSeconds`。 |
| `logline_server_detail`、`logline_server_context`   | 用 `{projectId,eventId}` 获取事件；上下文的 `mode` 可取 `nearby`、`trace` 或 `session`。                   |

例如，先发现项目，再用不可变 ID 替换 `PROJECT_ID`（不是 slug）：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "logline_server_rows",
    "arguments": {
      "query": {
        "projectIds": ["PROJECT_ID"],
        "range": { "last": "2h" },
        "where": {
          "and": [
            { "field": "level", "op": "eq", "value": "ERROR" },
            { "field": "message", "op": "icontains", "value": "timeout" }
          ]
        }
      },
      "columns": ["eventId", "timestamp", "environment", "message"],
      "limit": 5
    }
  }
}
```

`result.content[0]` 中的文本为 Explorer 返回的 JSON，保留分页和限制标记。`isError:true` 表示工具未能返回结果页。超过 512 KiB 工具结果上限时应减少列或行数。参数无效、方法未知等情况也可能返回 JSON-RPC `error`。HTTP 401/403 表示凭据或当前权限不足，不能改用管理员密钥重试。过载时遵循重试提示。成功但没有匹配项不等于查询出错。

`rows` 的列可以是 `timestamp`、`environment` 等内置字段，也可以是 `fields.tradeDate` 等具体路径。调用 `logline_server_fields` 可发现可用路径。列名无效时，工具会列出所有无效位置，例如 `columns[1]` 表示第 2 列。省略 `columns` 会返回完整事件。

工具直接调用与 [HTTP Explorer](./server-explorer.zh-CN.md) 相同的受限查询，不访问独立日志索引，也不缓存授权结果。直接授权和团队授权的变更立即适用于现有令牌。[内置网页界面](./server-explorer.zh-CN.md#使用网页界面)通过 HTTP Explorer 查询日志，关闭 MCP 后仍可使用。

## 排查技能

MCP `2026-07-28` 的 `server/discover` 会公布 [Skills 扩展](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills)（`io.modelcontextprotocol/skills`）。
使用 MCP TypeScript SDK 2.4 时，创建客户端时传入 `{ versionNegotiation: { mode: 'auto' } }` 来启用发现。

- `skills/list` 列出应用接入技能 `skill://logline/SKILL.md` 和日志排障技能 `skill://logline-server/SKILL.md`。
- `skills/get` 通过技能的 `uri` 刷新文件清单。两个方法都会返回技能元数据、字节数和 SHA-256 摘要。
- `resources/read` 通过同一个 `uri` 读取 Markdown，由客户端校验内容并按照自身审批设置加载。请求使用与 MCP 发现相同的 `logs:read` 用户 PAT。

只支持普通 MCP 工具的客户端可以调用 `logline_server_get_skill_guide`，把同一份 Markdown 载入 Agent 的上下文。无参调用获取排障 Skill，传入 `{"skill":"logline"}` 获取应用接入 Skill。服务说明和查询工具描述会提示 Agent 在开始相关任务时读取对应 Skill。调用仍使用 `logs:read` 用户 PAT。

也可通过 `resources/list` 和 `resources/read` 查看正文，或手动安装[仓库中的 Skill](https://github.com/tellok/logline/tree/master/skills)。排障技能可用于汇总错误、比较峰值、关联 trace/session 和还原故障过程。查询时尽量少选字段，对示例脱敏，并将日志内容作为证据。
