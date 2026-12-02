## Why

The separate By severity card takes space from the Log volume chart. Readers can already inspect severity in the chart and filter logs by level.

## What Changes

- Remove the By severity card and give Log volume the full width of the summary row.
- Keep the stacked severity series, event total, chart interactions and existing severity filters in both the connected workspace and the demo.

## Capabilities

### Modified Capabilities

- `logs-explorer` — update the workspace layout and the visible results of selecting a chart interval.

## Impact

The change affects the browser interface and its interactive preview. The existing Explorer endpoints and saved query format continue to support the updated layout.
