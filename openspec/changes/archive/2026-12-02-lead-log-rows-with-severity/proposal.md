## Why

The labeled Level column takes space from log messages. A compact indicator at the start of each row lets readers scan severity in the same place across column layouts.

## What Changes

- When Level is selected, show its value as a leading indicator with an accessible name and a hover label. Keep the column heading visually blank.
- Apply this presentation to default, custom and saved log layouts, including the compact phone list. Keep the selected column order for persistence and CSV export.

## Capabilities

### Modified Capabilities

- `logs-explorer` — specify the display and accessible identification of severity in log rows.

## Impact

This affects the server UI, interactive preview and Explorer guides. Existing queries and saved-view definitions can use their current projection.
