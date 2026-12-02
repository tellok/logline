## ADDED Requirements

### Requirement: Select an absolute time range on the log volume chart

The browser SHALL let a reader select a fixed event-time interval by dragging horizontally across the log volume plot in either direction. The selection SHALL use the displayed axis and the Explorer's inclusive start and exclusive end.

#### Scenario: Inspect a spike

- **WHEN** a reader presses the primary mouse button inside the plot, drags across it and releases
- **THEN** the chart highlights the interval while dragging, clamps the endpoints to the visible axis, and applies the interval on release. The time filter identifies the selected UTC range.
- **AND** the chart, severity counts and current result mode refresh from the first page with the same project, environment, search, severity, columns and ordering.

#### Scenario: Cancel or hover

- **WHEN** the reader hovers, clicks without dragging far enough, cancels with Escape or loses the pointer before release
- **THEN** no time filter changes, transient highlighting disappears and ordinary bucket hover remains available.

#### Scenario: Refine a fixed interval or return to a preset

- **WHEN** the reader brushes the updated plot again
- **THEN** the new selection is relative to the currently displayed axis, including empty portions.
- **AND** choosing a relative time preset restores the rolling query. Applying a fixed interval pauses Live and keeps it unavailable until a rolling interval is active.

#### Scenario: Reuse the selected range

- **WHEN** the reader refreshes, pages, changes result mode, exports, or saves and reopens a view after selecting a range
- **THEN** the query retains both absolute endpoints. Existing relative views continue to use a rolling range.

## MODIFIED Requirements

### Requirement: Explore the same query across rows and counts

The browser SHALL apply the active project, environment, relative or absolute time range, severity and search conditions to the event table, volume chart and aggregate counts.

#### Scenario: Combine message and field filters

- **WHEN** a reader submits text together with a typed field comparison
- **THEN** matching events satisfy both conditions, and the severity chart uses the evaluated time bounds of the displayed query.

#### Scenario: Reject an invalid typed comparison

- **WHEN** a reader submits an ordering comparison on a Boolean attribute in either the demo or a connected workspace
- **THEN** the browser reports the invalid comparison and preserves the last applied query.

#### Scenario: Inspect an event from a projected page

- **WHEN** a reader changes columns, pages through the results and opens a log
- **THEN** its full event is available with same-project nearby, trace and session lookups where the corresponding identifiers exist.

#### Scenario: Compare aggregate counts

- **WHEN** a reader switches to aggregates and chooses a group field
- **THEN** the table shows counts for observed values of that field within the current filters.

#### Scenario: Add a column from an event

- **WHEN** a reader selects a queryable scalar attribute in log details and adds it as a column
- **THEN** the table includes that field alongside the existing columns and keeps the current filters.

#### Scenario: Follow a group to its events

- **WHEN** a reader groups the current query by a scalar attribute from log details and chooses a group's matching events
- **THEN** the browser shows rows satisfying the previous scope and filters plus equality with the selected group's typed value.

#### Scenario: A group cannot become an equality filter

- **WHEN** a group represents a missing value or its equality condition would exceed the query's predicate budget
- **THEN** the browser displays the group count and omits the action to open matching events.

#### Scenario: Reuse a group filter at the predicate limit

- **WHEN** the query already contains the selected group's exact field, type and value at the predicate limit
- **THEN** the reader can still open the group and see its matching events without adding a duplicate condition.

### Requirement: Follow recent events in the browser

The browser SHALL offer periodic live refresh on the first page of newest-first event results for a rolling time range.

#### Scenario: A matching log arrives

- **WHEN** live refresh is active and a newly committed event matches the rolling query
- **THEN** a subsequent successful refresh updates the page and the severity chart.

#### Scenario: Move away from the newest page

- **WHEN** a reader pages forward, changes to ascending order or switches to aggregates
- **THEN** live refresh stops, allowing the reader to inspect the selected results.

#### Scenario: Report a failed refresh

- **WHEN** a live query fails
- **THEN** the browser pauses polling and displays an error so the reader can retry.
