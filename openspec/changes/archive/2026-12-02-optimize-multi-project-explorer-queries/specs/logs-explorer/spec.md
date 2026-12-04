## ADDED Requirements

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
