## ADDED Requirements

### Requirement: Read message text directly in log results

The explorer SHALL display each projected, populated message as legible text in its result row in both the server UI and the supplied interactive preview.

#### Scenario: Read rows in an embedded preview

- **WHEN** the light explorer is embedded in a dark host at a width of 711 CSS pixels and the reader scrolls to the results
- **THEN** each populated Message cell visibly shows text from its event with contrast against its row, and opening the row shows the full original message.

#### Scenario: Resize the result list

- **WHEN** the viewport changes from the desktop table to the compact phone layout
- **THEN** message text remains readable along with the row's timestamp, level and service.
