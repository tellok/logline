## MODIFIED Requirements

### Requirement: Navigate the GitLab-style log workspace

The browser SHALL present a light GitLab-style workspace with a log search in the query toolbar beside the time range, lavender navigation and rounded white content panels. The workspace SHALL serve its interface font from the deployment origin and keep the active query when navigation is resized.

#### Scenario: Open the desktop workspace

- **WHEN** a reader opens the explorer in a wide desktop viewport
- **THEN** the query toolbar search, active sidebar item, workspace breadcrumb, log volume, severity breakdown and query results are visible, and the interface can load its GitLab Sans font with external network access blocked.

#### Scenario: Collapse and reopen navigation

- **WHEN** a desktop reader collapses the expanded navigation and opens it again while a query is active
- **THEN** the control exposes its current expanded state, navigation actions retain accessible names, and the applied filters and displayed results stay in place.

#### Scenario: Search with the keyboard

- **WHEN** a reader presses `/` outside an editable control or open dialog
- **THEN** the query toolbar search receives focus, and submitting a valid term updates the current investigation.

#### Scenario: Inspect a log with the keyboard

- **WHEN** a reader activates a row's details button using the keyboard
- **THEN** focus stays inside the details dialog when the event finishes loading, and pressing Escape returns focus to the invoking control if it is still present.

## ADDED Requirements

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
