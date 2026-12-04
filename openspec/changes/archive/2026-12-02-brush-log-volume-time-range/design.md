# Design

## Context

Rows and aggregates already return evaluated UTC bounds. The series query reuses those bounds, and the server accepts absolute timestamps in every explorer query.

## Decisions

- Capture the primary pointer on the plotted area. Map its horizontal position linearly to the rendered response's timestamps, including partial and empty buckets. Apply the range on release after a small drag threshold. Use a transient SVG overlay and keep hover tooltips for ordinary inspection.
- Keep the active period as either a rolling preset or a fixed pair of timestamps. Derive bucket width from that duration and send the same range through the shared query builder for filters, discovery, rows, groups, exports and saved views.
- Show a custom option in the existing time control with UTC bounds and keep all relative presets available. A completed selection stops rolling updates and resets pagination. A background Live tick must allow an in-progress drag to finish.

## Risks

- Losing capture or pressing Escape must clear the highlight and preserve the previous query. An actual query change can replace a stale plot.
- Very short intervals need millisecond endpoint precision and at least one-second buckets. The demo and connected explorer use the same selection semantics.
