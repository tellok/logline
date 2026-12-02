## ADDED Requirements

### Requirement: Open an isolated demo in the browser

The server SHALL provide a browser explorer at `/ui/` with a clearly labeled synthetic workspace that can be used without a credential.

#### Scenario: Try a search before connecting

- **WHEN** a visitor opens the explorer and searches demo data
- **THEN** the browser displays matching synthetic rows and counts without requesting stored logs.

#### Scenario: Use the supplied interactive preview without a running server

- **WHEN** a visitor opens the standalone preview while the Logline service and external network are unavailable
- **THEN** the visitor can search, filter and inspect synthetic events and view the current query's export text without supplying credentials.

#### Scenario: Open an installation behind a path prefix

- **WHEN** a reverse proxy forwards the deployment root under a URL prefix
- **THEN** the browser resolves the explorer, its assets and its API requests under that prefix.

### Requirement: Navigate the GitLab-style log workspace

The browser SHALL present a light GitLab-style workspace with a centered header search, lavender navigation and rounded white content panels. The workspace SHALL serve its interface font from the deployment origin and keep the active query when navigation is resized.

#### Scenario: Open the desktop workspace

- **WHEN** a reader opens the explorer in a wide desktop viewport
- **THEN** the header search, active sidebar item, workspace breadcrumb, log volume, severity breakdown and query results are visible, and the interface can load its GitLab Sans font with external network access blocked.

#### Scenario: Collapse and reopen navigation

- **WHEN** a desktop reader collapses the expanded navigation and opens it again while a query is active
- **THEN** the control exposes its current expanded state, navigation actions retain accessible names, and the applied filters and displayed results stay in place.

#### Scenario: Search with the keyboard

- **WHEN** a reader presses `/` outside an editable control or open dialog
- **THEN** the header search receives focus, and submitting a valid term updates the current investigation.

#### Scenario: Inspect a log with the keyboard

- **WHEN** a reader activates a row's details button using the keyboard
- **THEN** focus stays inside the details dialog when the event finishes loading, and pressing Escape returns focus to the invoking control if it is still present.

### Requirement: Read logs on narrow screens

The browser SHALL adapt navigation and results to the available width. The default four columns SHALL become a list at viewport widths of 600 CSS pixels or less.

#### Scenario: Read a default row on a phone

- **WHEN** a reader inspects the default timestamp, level, message and service layout on a phone as narrow as 320 CSS pixels
- **THEN** the complete message wraps within the row, the reader can see the timestamp, level and service, and timestamp sorting and event details remain accessible without horizontal scrolling.

#### Scenario: Switch the result layout

- **WHEN** a reader changes the selected columns or opens aggregates on a narrow screen
- **THEN** the selected fields or grouped values are available in a table, and any necessary horizontal scrolling stays inside the results panel.
- **AND** restoring the default columns in log mode restores the compact list.

### Requirement: Connect with the reader's current access

The browser SHALL query the server on the deployment origin with the reader's personal access token held in page memory.

#### Scenario: Change from sample to project logs

- **WHEN** the server accepts the reader's token
- **THEN** project selectors show the reader's granted projects and queries display their authorized results.

#### Scenario: End the browser session

- **WHEN** the reader disconnects or reloads the page
- **THEN** the page returns to the demo and requires the reader to enter a token to access server logs again.

### Requirement: Explore the same query across rows and counts

The browser SHALL apply the active project, environment, relative time, severity and search conditions to the event table, volume chart and aggregate counts.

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

The browser SHALL offer periodic live refresh on the first page of newest-first event results.

#### Scenario: A matching log arrives

- **WHEN** live refresh is active and a newly committed event matches the rolling query
- **THEN** a subsequent successful refresh updates the page and the severity chart.

#### Scenario: Move away from the newest page

- **WHEN** a reader pages forward, changes to ascending order or switches to aggregates
- **THEN** live refresh stops, allowing the reader to inspect the selected results.

#### Scenario: Report a failed refresh

- **WHEN** a live query fails
- **THEN** the browser pauses polling and displays an error so the reader can retry.

### Requirement: Restore private views in the browser

The browser SHALL allow readers to save and reopen their supported query, column, sort and grouping settings as a private view in the active workspace.

#### Scenario: Reopen a saved investigation

- **WHEN** a connected reader selects their saved view after changing filters
- **THEN** the browser restores the saved settings and runs the query using the reader's current permissions.

#### Scenario: Open a view that exceeds browser controls

- **WHEN** a reader opens a view with an unsupported filter or visualization
- **THEN** an error identifies the limitation and the browser preserves the current query.

#### Scenario: Restore a view scoped to the empty environment name

- **WHEN** a reader opens a saved definition that explicitly selects the empty string as its only environment
- **THEN** the browser reports that it cannot represent the selection, keeps the current investigation, and does not issue a query across all environments.

### Requirement: Download the active query

The browser SHALL offer the active event or aggregate query as a CSV or JSON Lines download within the Explorer export budgets.

#### Scenario: Download beyond the current table page

- **WHEN** a reader exports a query with multiple pages
- **THEN** CSV contains the selected columns and JSON Lines contains full events or grouped values, up to 1,000 records or 1 MiB, and the interface identifies a limit reached.
