## MODIFIED Requirements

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
