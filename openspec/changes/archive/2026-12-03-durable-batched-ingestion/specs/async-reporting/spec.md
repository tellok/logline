## ADDED Requirements

### Requirement: Bound optional client admission and lifecycle flush

Reporting SHALL allow bounded rate limiting, duplicate suppression within a time window, selection of oldest or newest queued events to drop on overflow, and best-effort lifecycle flushing. Capture SHALL return without waiting for network delivery and local drops SHALL be observable.

#### Scenario: Burst exceeds the configured client limits

- **WHEN** a burst contains repeated events or exceeds configured rate or queue capacity
- **THEN** the configured policy accounts for local drops and protects in-flight events.

#### Scenario: Application exits with buffered events

- **WHEN** lifecycle flushing is enabled and the browser hides the page or Node signals beforeExit
- **THEN** the reporter attempts a bounded drain and disposal removes its listeners.
