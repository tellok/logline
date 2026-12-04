## MODIFIED Requirements

### Requirement: Navigate the GitLab-style log workspace

The browser SHALL present a light GitLab-style workspace with a log search in the query toolbar beside the time range, lavender navigation and rounded white content panels. The Log volume chart SHALL fill the available width of the summary row in desktop and narrow layouts. The workspace SHALL serve its interface font from the deployment origin and keep the active query when navigation is resized.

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

### Requirement: Select an absolute time range on the log volume chart

The browser SHALL let a reader select a fixed event-time interval by dragging horizontally across the log volume plot in either direction. The selection SHALL use the displayed axis and the Explorer's inclusive start and exclusive end.

#### Scenario: Inspect a spike

- **WHEN** a reader presses the primary mouse button inside the plot, drags across it and releases
- **THEN** the chart highlights the interval while dragging, clamps the endpoints to the visible axis, and applies the interval on release. The time filter identifies the selected UTC range.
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
