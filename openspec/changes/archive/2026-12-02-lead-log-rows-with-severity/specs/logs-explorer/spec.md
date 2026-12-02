## ADDED Requirements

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
