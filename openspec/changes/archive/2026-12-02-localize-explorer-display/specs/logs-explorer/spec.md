## ADDED Requirements

### Requirement: Display Explorer in the reader's language and time zone

The Web UI SHALL offer English and Simplified Chinese interface text and allow the reader to configure the display language and time zone independently. On first use, it SHALL follow a supported browser language, falling back to English, and the browser's local time zone. The controls SHALL allow returning each setting to its automatic default. Overrides SHALL be remembered on that browser origin and applied to the demo and connected workspaces.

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

## MODIFIED Requirements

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
