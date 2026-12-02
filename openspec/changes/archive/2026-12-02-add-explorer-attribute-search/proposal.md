# Proposal

## Why

Readers currently have to know field names and values to filter a log investigation. The search input also sits apart from the time range that defines the query.

## What Changes

Place log search beside its time scope. Let readers discover fields, inspect values seen in that scope and apply them as editable filters alongside free text. Make suggestions fast enough to open on demand during a long cross-project investigation.

## Capabilities

### Modified Capabilities

- `logs-explorer` gains attribute and value selection in its query toolbar and bounded value discovery in connected and synthetic workspaces.

## Impact

This change touches the browser, demo, Explorer HTTP query handler and reference docs. Existing clients and saved queries remain usable.
