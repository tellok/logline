# Proposal

## Why

A spike in the log volume chart already shows when an incident happened. Readers need to inspect just that interval while keeping their current investigation.

## What Changes

- Let readers drag horizontally across the plotted timeline, see the selection, and release to apply a fixed UTC time range to the explorer.
- Reflect the selection in the time filter and support narrowing the result again or returning to a rolling preset. Preserve fixed ranges in private views and exports.

## Capabilities

### Modified Capabilities

- `logs-explorer` gains time selection directly on the log volume chart in both the synthetic and connected workspaces.

## Impact

The browser client, offline preview and explorer guides use the existing absolute-range query contract. The server API and storage schema already support fixed intervals.
