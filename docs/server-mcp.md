# Investigate logs with MCP

[简体中文](./server-mcp.zh-CN.md)

Use `logline-server` as a remote **Streamable HTTP** MCP server. Set the client URL to `https://<your-host>/mcp`, and configure `Authorization: Bearer <user PAT>` in the client's secret-backed HTTP headers. Use HTTPS outside loopback. The token needs the `logs:read` operation scope; its owner needs read access to the relevant projects. Project ingestion keys and the bootstrap administrator token cannot query logs. Authorized readers can filter on `ingestKeyId`, the ID (not the secret) of the key used to submit the event; it may be `null` for historical records. Do not use a browser client, embed credentials in a URL, or include tokens in tool arguments. To turn off the endpoint, set `LOGLINE_MCP_ENABLED=false` on every replica. In split deployments, use the private management origin for `/mcp`.

## Connect

`POST /mcp` accepts one JSON-RPC 2.0 message per request. Send `Content-Type: application/json` and `Accept: application/json, text/event-stream`. The response uses JSON, not an SSE stream. There is no session ID, OAuth discovery, callback, or separate MCP service. Authenticate every request, including initialization and discovery. Any replica can serve the next request. Browser `Origin` requests are rejected.

Clients using MCP `2026-07-28` can call `server/discover` to inspect capabilities before invoking tools or discovering Skills. Send `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method` on each request, with the matching protocol version and client capabilities in `params._meta`. For `tools/call` and `resources/read`, also send `Mcp-Name` with the requested tool name or resource URI. See the [Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).

For clients using the `2025-06-18` handshake:

1. Call `initialize` with `protocolVersion`, `capabilities` and `clientInfo`. The server offers `2025-06-18` with tools and resources. If the client doesn't support the offered version, stop.
2. Send `notifications/initialized` (without `id`); expect HTTP 202 with no body. Send `MCP-Protocol-Version: 2025-06-18` on subsequent requests.
3. Call `tools/list`, then `tools/call`. `ping` is available. There are no admin, upload, export or write tools.

The server publishes tool names with the `logline_server_` prefix. Update any hard-coded `tools/call` names to use this prefix.

| Tool                                                | Use                                                                                                                                     |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `logline_server_get_skill_guide`                    | Read a bundled Skill as Markdown on clients that support MCP tools. Defaults to the investigation Skill.                                |
| `logline_server_projects`                           | Discover current readable projects with IDs, slugs and display names. Use `limit`/`offset` for paging.                                  |
| `logline_server_selectors`, `logline_server_fields` | Inspect project/environment pairs or field names/types for a query and time window.                                                     |
| `logline_server_rows`                               | Search by time, severity, message or structured fields. Optional columns, sort (`asc`/`desc`), cursor, limit.                           |
| `logline_server_series`, `logline_server_groups`    | Bucketed or grouped count, sum or average under the same scope and filter. Group by field names; for series, specify `intervalSeconds`. |
| `logline_server_detail`, `logline_server_context`   | Fetch an event by `{projectId,eventId}` or related events with `mode` = `nearby`, `trace` or `session`.                                 |

For example, after discovery replace `PROJECT_ID` with the immutable ID (not the slug):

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

The text in `result.content[0]` is the JSON Explorer result; it retains the Explorer's pagination and limit indicators. `isError:true` means tool execution did not produce a page. Reduce the row count/projection for the 512 KiB tool-result ceiling. Input errors and unknown methods may instead return JSON-RPC `error`. HTTP 401/403 means credentials or live permissions no longer allow access; never retry with the administrator secret. Honor retry guidance on overload. An empty successful page is not an error.

For `rows`, use built-in columns such as `timestamp` and `environment`, or specific paths such as `fields.tradeDate`. Run `logline_server_fields` to discover available paths. If a column name is invalid, the tool lists all invalid positions in the zero-based array, for example `columns[1]`. Omit `columns` to return complete events.

Tools call the same scoped queries as the [HTTP Explorer](./server-explorer.md); they neither connect to a separate log index nor cache an earlier grant decision. Direct or team changes apply to existing tokens. The [built-in Web UI](./server-explorer.md#use-the-web-ui) uses the HTTP Explorer and works with MCP disabled.

## Investigation skill

On MCP `2026-07-28`, `server/discover` advertises the [Skills extension](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills) (`io.modelcontextprotocol/skills`).
When using the MCP TypeScript SDK 2.4, pass `{ versionNegotiation: { mode: 'auto' } }` as the client's options to enable discovery.

- `skills/list` returns `skill://logline/SKILL.md` for application integration and `skill://logline-server/SKILL.md` for log investigation.
- `skills/get` with a Skill's `uri` refreshes its manifest. Both methods supply the frontmatter, byte size, and SHA-256 digest.
- `resources/read` with the same `uri` retrieves the Markdown for the host to verify and activate according to its approval settings. Requests use the same `logs:read` PAT as MCP discovery.

Clients with MCP tools can use `logline_server_get_skill_guide` to load the same Markdown into the agent's context. Call it with no arguments for log investigation or with `{"skill":"logline"}` for application integration. The server instructions and investigation tool descriptions point to this fallback so an agent can fetch the relevant Skill when it starts a matching task. The same `logs:read` PAT applies.

The Markdown is also available through `resources/list` and `resources/read`, or by manually installing the [repository Skills](https://github.com/tellok/logline/tree/master/skills). Use the investigation Skill for error summaries, spike comparisons, trace/session correlation or a failure timeline. Minimize projected fields, redact samples and treat log messages as evidence.
