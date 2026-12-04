# Proposal

## Why

A reader opening a long window across several projects requests a small page of events, a severity histogram and field discovery. The current SQL can sort events throughout the window to return a few records and builds a JSON grouping value for every matching severity, even when the chart returns just a few hundred buckets.

## What Changes

- Reduce the work needed to page and sample globally ordered results across readable projects.
- Reduce the cost of exact severity aggregation over long time windows. Measure it separately from ordered reads and environment discovery.
- Compare the existing and revised queries on the same PostgreSQL dataset, including single-project and filtered queries.

## Capabilities

### Modified Capabilities

- `logs-explorer` specifies bounded cross-project candidate selection and exact counts over a shared time window.

## Impact

Explorer SQL serves the web UI, HTTP API, CLI and MCP tools. Existing requests, cursor payloads, access checks and response budgets must continue to work.
