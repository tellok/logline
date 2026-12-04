# Proposal

## Why

Operators can already query structured events through the Explorer API, CLI and MCP. A built-in browser interface makes it possible to move from a spike in volume to the matching events, attributes and request context in one investigation.

## What Changes

- Serve a Logs Explorer with project, environment and time selectors, structured search and a severity timeline.
- Provide cursor-paged rows, related events, configurable columns, grouped counts, live refresh, private saved views and bounded downloads.
- From a scalar event attribute, add its field to the log table or group by it, then inspect the matching rows for an individual group.
- Let visitors try these workflows with labeled synthetic data before connecting to their own projects.
- Follow Sentry Logs for investigation workflows and the GitLab application workspace for presentation. Center search in the header and provide collapsible desktop navigation, severity summaries and keyboard-accessible event details.
- Make the default log list readable on phones while retaining sorting, custom columns and grouped results. Deliver an interactive preview with synthetic data that opens independently of the local server.

## Capabilities

### Modified Capabilities

- `logs-explorer` gains an interactive browser client for the existing query and authorization contracts.

## Impact

The server image includes the UI assets, GitLab Sans and its license. Connecting to stored events requires the same user read grants as the Explorer HTTP API. The change also updates the bilingual guides and bundled consumer Skills.
