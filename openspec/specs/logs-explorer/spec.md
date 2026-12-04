# Logs Explorer

## Purpose

Define the HTTP query, discovery, visualization, refresh, saved-view, and export contracts. See the [Explorer reference](../../../docs/server-explorer.md).

## Requirements

### Requirement: Scope each query to current permissions

The Explorer SHALL require an authorized user PAT whose owner has current project grants. Omitting project selection SHALL search all currently readable projects. Explicit UUID selection SHALL be authorized as a whole. The query model SHALL support relative or absolute event-time ranges, exact environment filters, and bounded Boolean field predicates.

#### Scenario: Request an inaccessible project

- **WHEN** one explicit project UUID is unknown or inaccessible
- **THEN** the Explorer returns 403 for the request.

### Requirement: Discover, page and correlate events

The Explorer SHALL provide project discovery, project/environment selectors, field discovery, row projections, detail, and context. Rows SHALL carry canonical project/event identities even with projections and use signed continuation cursors for deterministic timestamp/project/event ordering. Discovery and row queries SHALL expose their applicable limits.

#### Scenario: Continue a projected rows query

- **WHEN** a client sends the returned cursor with the same query shape and sort
- **THEN** it receives the next page under the cursor's resolved time range.

#### Scenario: Correlate an event

- **WHEN** the caller requests nearby, trace, or session context for a visible event
- **THEN** context is bounded to its project and time window and excludes the anchor.

### Requirement: Aggregate and export bounded results

The Explorer SHALL provide grouped and bucketed count, sum, and average under the same filter and grant rules. It SHALL support synchronous bounded row or group exports as CSV or JSONL, with truncation indicators.

#### Scenario: Hit an export budget

- **WHEN** the next record would exceed the export's row or byte budget
- **THEN** the result stops at a complete record and reports the limiting budget.

### Requirement: Incrementally refresh safely

The Explorer SHALL start refresh with an initialization cursor. Subsequent polls SHALL advance a safe frontier based on the oldest active PostgreSQL transaction so a concurrently committed event is not skipped because it committed out of allocation order.

#### Scenario: Poll while a transaction holds the frontier

- **WHEN** an active transaction prevents safe advancement
- **THEN** the response can mark `pendingTransactions` and continue with a cursor.

### Requirement: Save query definitions with live access

The Explorer SHALL persist named definitions with a version and private or link visibility. Only the owner SHALL modify or delete a view. Link sharing SHALL require explicit project IDs and current access for the viewer. A view SHALL store the query definition rather than its results.

#### Scenario: Edit a stale version

- **WHEN** the owner submits an update based on an older version
- **THEN** the Explorer returns 409 `version_conflict` and preserves the newer definition.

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

The browser SHALL present a light GitLab-style workspace with a log search in the query toolbar beside the time range, lavender navigation and rounded white content panels. The Log volume chart SHALL fill the available width of the summary row in desktop and narrow layouts. The workspace SHALL serve its interface font from the deployment origin and keep the active query when navigation is resized.

The Log explorer title and workspace caption SHALL align with the left edge of the main content.

#### Scenario: Read the workspace heading

- **WHEN** a reader opens the explorer at a desktop or narrow viewport width
- **THEN** the Log explorer title and its caption start at the same left edge as the Workspace breadcrumb. The heading contains no decorative waveform icon.

#### Scenario: Open the desktop workspace

- **WHEN** a reader opens the explorer in a wide desktop viewport
- **THEN** the query toolbar search, active sidebar item, workspace breadcrumb and query results are visible, the Log volume chart is the only panel in the summary row, and the interface can load its GitLab Sans font with external network access blocked.

#### Scenario: Collapse and reopen navigation

- **WHEN** a desktop reader collapses the expanded navigation and opens it again while a query is active
- **THEN** the control exposes its current expanded state, navigation actions retain accessible names, and the applied filters and displayed results stay in place.

#### Scenario: Search with the keyboard

- **WHEN** a reader presses `/` outside an editable control or open dialog
- **THEN** the query toolbar search receives focus, and submitting a valid term updates the current investigation.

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

### Requirement: Select an absolute time range on the log volume chart

The browser SHALL let a reader select a fixed event-time interval by dragging horizontally across the log volume plot in either direction. The selection SHALL use the displayed axis and the Explorer's inclusive start and exclusive end.

#### Scenario: Inspect a spike

- **WHEN** a reader presses the primary mouse button inside the plot, drags across it and releases
- **THEN** the chart highlights the interval while dragging, clamps the endpoints to the visible axis, and applies the interval on release. The time filter identifies the selected interval in the reader’s display time zone.
- **AND** the chart updates its stacked series by severity and its event total for that interval. The current result mode returns to its first page with the same project, environment, search, severity, columns and ordering.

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

### Requirement: Read message text directly in log results

The explorer SHALL display each projected, populated message as legible text in its result row in both the server UI and the supplied interactive preview.

#### Scenario: Read rows in an embedded preview

- **WHEN** the light explorer is embedded in a dark host at a width of 711 CSS pixels and the reader scrolls to the results
- **THEN** each populated Message cell visibly shows text from its event with contrast against its row, and opening the row shows the full original message.

#### Scenario: Resize the result list

- **WHEN** the viewport changes from the desktop table to the compact phone layout
- **THEN** message text remains readable along with the row's timestamp, level and service.

### Requirement: Bound ordered reads across projects

For time-window queries across multiple readable projects without additional filters, the Explorer SHALL select an ordered page or field sample from a bounded number of candidates per project. Filtered queries SHALL retain the same global order, current grants and response limits for every match density.

#### Scenario: Continue a long cross-project query at a timestamp tie

- **WHEN** events in multiple projects share the cursor's timestamp and a reader continues a filtered 30-day query in either direction
- **THEN** the next page follows the global timestamp, project ID and event ID order, without omissions or duplicates, under the original range and current access.

#### Scenario: Discover fields in an uneven project distribution

- **WHEN** a reader requests fields across projects of different sizes
- **THEN** sample-derived fields come from the same globally ordered sample as the equivalent full sort, alongside the existing tag dictionary.

#### Scenario: Count a long interval across projects

- **WHEN** a reader requests a severity histogram for that window
- **THEN** the Explorer reports exact counts for matching authorized events in their epoch-aligned buckets, with the same ordering and truncation semantics as a single-project request.

#### Scenario: List environments in a broad window

- **WHEN** the reader pages through the environments found in multiple projects
- **THEN** each authorized project/environment pair appears once in project and environment order, including a missing environment where applicable.

### Requirement: Discover and apply log attribute values

The Explorer SHALL offer discoverable field and typed scalar value choices in the query toolbar. Suggestions SHALL respect current project access and event time, use a bounded recent sample, and identify sample counts. Readers SHALL be able to use a valid value outside the suggestions.

#### Scenario: Build and edit a filter

- **WHEN** a reader chooses a field and selects several values
- **THEN** the browser shows an editable filter, matches any selected value for that field, and combines it with other fields, scope and free text. Removing a filter updates the investigation. Saving and reopening the view restores its filters.

#### Scenario: Open value suggestions in a long window

- **WHEN** the reader opens a field in a multi-project window
- **THEN** value discovery considers at most the 500 most recent events in the permitted project/time scope and applies the other active filters to those events. The response distinguishes an incomplete sample from a truncated value list.
- **AND** filtering the displayed suggestions by typing requires no new database request per keystroke.

#### Scenario: Switch scope or lose access

- **WHEN** the active query, field or workspace changes while suggestions are loading
- **THEN** a late response cannot replace choices for the new selection, and values from a previous credential are discarded.

#### Scenario: Discover attributes after ingestion

- **WHEN** new events introduce a field or value after a reader opens a workspace and the reader refreshes the investigation
- **THEN** the picker can show the newly discovered fields and values in the current scope. Repeated lookups within an unchanged scope may reuse recent results.

### Requirement: Lead log rows with a severity indicator

When `level` is selected in log mode, the Explorer SHALL display a compact, text-free severity indicator as the first cell of each event row in the server UI and interactive preview. The indicator SHALL identify the event's level on hover and to screen readers. The column header SHALL have an accessible name and be visually blank. Other selected fields SHALL retain their relative order.

#### Scenario: Read severity in the log table or on a phone

- **WHEN** a reader encounters a TRACE, DEBUG, LOG, WARN or ERROR event in the default table or compact phone list
- **THEN** its leading indicator represents that level and exposes the exact level name on hover and to assistive technology.
- **AND** the phone list continues to wrap the message and provides access to timestamp sorting and event details.

#### Scenario: Reopen a custom column selection

- **WHEN** the reader selects columns or reopens an existing or newly saved log view
- **THEN** a selected `level` appears once at the front regardless of its position in the saved column list, including when it is the only selected field.
- **AND** a selection that omits `level` begins with the first selected field and reserves no space for a severity indicator.

#### Scenario: Export the selected fields

- **WHEN** a reader exports a log view whose selected columns include `level` after another field
- **THEN** CSV retains the selected order, the `level` header and its textual values. JSON Lines continues to contain full events.
- **AND** saving or reopening that view preserves its selected column order.

### Requirement: Display Explorer in the reader's language and time zone

The Explorer SHALL support 18 interface languages and both Chinese writing systems. Language and time zone SHALL be independently configurable, default to the first supported browser language (English fallback) and local time zone, and allow returning to automatic selection. Both demo and connected workspaces SHALL respect preferences stored in the current browser origin.

#### Scenario: Choose an interface language

- **WHEN** a reader opens Display settings
- **THEN** the supported options include Arabic, Bengali, Chinese (Simplified and Traditional), Dutch, English, French, German, Hindi, Indonesian, Italian, Japanese, Korean, Portuguese, Russian, Spanish, Thai, Turkish and Vietnamese.

#### Scenario: Change the display during an investigation

- **WHEN** the reader selects a different language or time zone
- **THEN** the controls, accessible names, chart labels and tooltips, absolute range, row timestamps and event detail reflect the new preferences, including the offset at the event instant across daylight saving changes.
- **AND** the query range, active account, rows, export values, raw log content, field paths and saved view definition retain their meaning. Changing preferences alone does not issue a query.

#### Scenario: Reopen with stored preferences

- **WHEN** the reader reloads or reconnects on the same origin
- **THEN** any valid explicit language or time zone preference is applied independently of the current project or account.

#### Scenario: Browser storage is missing, invalid or inaccessible

- **WHEN** a setting cannot be restored
- **THEN** the affected setting uses its browser default, and the reader can still change the display for this session.

#### Scenario: Match the browser's regional or script preference

- **WHEN** the browser lists regional or script variants in preference order
- **THEN** the first supported language is used, including the appropriate Chinese writing system. Each explicit option is labeled in its own language.

#### Scenario: Explore with a right-to-left interface

- **WHEN** the reader uses Arabic
- **THEN** navigation, forms and tables follow right-to-left reading order. Technical data remains legible, and the chart ticks and range selection remain aligned with chronological order.

#### Scenario: Load language resources

- **WHEN** the reader opens the page or chooses another language
- **THEN** the page can load the selected catalog from the deployment origin without requesting every other catalog. If the initial catalog is unavailable the Explorer remains usable in English.
