# Verification

## Attribute suggestions over 30 days

A local PostgreSQL 17.6 fixture contained 360,000 synthetic events in 24 projects. The test reader could read 20 projects with 300,000 events. The following measurements cover the authenticated Explorer handler, including its database transaction. Each value is the median of nine warm runs after two warm-ups, excluding HTTP and rendering.

| Scope and field | Median | Values returned |
| --- | ---: | ---: |
| One project, 30 days, service tag | 8.03 ms | 4 |
| All readable projects, one hour, service tag | 4.79 ms | 4 |
| All readable projects, 30 days, service tag | 7.62 ms | 4 |
| All readable projects, 30 days, production and severity filters, duration | 8.00 ms | 50 |
| All readable projects, 30 days, unmatched message filter, trace ID | 7.89 ms | 0 |
| All readable projects, 30 days, trace ID | 6.99 ms | 50 |

For the all-project, 30-day request, PostgreSQL used the existing time index for at most 501 keys per project and fetched 500 event records by primary key after merging the keys. The filtered and empty-result cases used the same bounded access pattern. No database migration is required.

## Correctness and interaction

- PostgreSQL and demo cases cover sample boundaries, grants, cross-project timestamp ties, JSON types, high cardinality and value limits. A separate saved-view round trip verified typed filters with free text, severity, drilldown and exports.
- Browser checks covered keyboard navigation, single and multiple values, manual entry, editing and removing filters. Connected-mode checks counted requests during typing and reopening, changed the query during loading, delivered a stale response and simulated loss of access.
- A simulated connected workspace started empty and then received new fields, values and an environment. Explicit refresh exposed the new choices immediately. Live reused metadata within a minute and refreshed it on the next tick after expiry. A browser fixture with 6,001 field names verified the 50-choice rendering limit, exact and suffix matches at the end of the catalog, and manual field entry.
- The local explorer and network-disabled demo were checked at viewport widths of 320, 390, 600, 736, 1,024 and 1,440 pixels. The toolbar reflowed and the open picker stayed within the viewport.
- The workspace verification passed with PostgreSQL enabled, including 51 server tests. All 223 tests across the workspace suites passed with zero skips.
