# Proposal

## Why

The Explorer labels actions in English and shows UTC times. Readers comparing an incident to their local clock must convert each timestamp themselves.

## What Changes

Use browser language and time zone defaults and offer independent overrides in the Explorer. Start with English and Simplified Chinese. Apply these preferences to presentation throughout the workspace and remember them in the browser.

## Capabilities

### Modified Capabilities

- `logs-explorer` supports localized controls and time displays, including the chart's selected interval.

## Impact

The browser assets, UI tests and Explorer walkthroughs change. Existing events, query instants, API responses, exports and saved view definitions retain their formats.
