## MODIFIED Requirements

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
