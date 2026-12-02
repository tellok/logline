# Proposal

## Why

In the conversation preview, readers can see a log's timestamp, level and service while the Message column appears empty, even for events with a populated message.

## What Changes

Display message text legibly in the results table on the server and in the embedded demo. Verify the actual painted text against the selected event at the reported preview width.

## Capabilities

### Modified Capabilities

- `logs-explorer` specifies message readability in the light workspace when opened independently or inside a themed host.

## Impact

This affects the presentation of projected messages and the supplied preview. The existing event and query contracts provide the required values.
