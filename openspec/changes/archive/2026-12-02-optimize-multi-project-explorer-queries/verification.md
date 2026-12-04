# Explorer performance comparison

PostgreSQL 17.6 (Debian 17.6-2.pgdg12+1). The synthetic fixture contains 360,000 events in 24 projects, interleaved across 30 days, with 20 readable projects and 300,000 authorized events. It includes five levels, three environments, nested fields and repeated timestamps. The event heap occupies 283 MB and its indexes bring the total to 505 MB. PostgreSQL shared_buffers is 128MB.

Measurements use the production Explorer HTTP route handler and a real database connection. Each pair executes the baseline and candidate with identical input, alternating their order. Two pairs warm the caches and nine more pairs provide median wall-clock timings. The timer includes authorization, the read-only transaction, SQL, response construction and commit. Browser rendering and socket transfer are outside the timer. All 21 returned responses matched, excluding their time-dependent signed cursor strings. No database configuration, index or server schema changed.

| Scope | Rows, ms | Fields, ms | Selectors, ms | Severity series, ms |
| --- | ---: | ---: | ---: | ---: |
| 20 projects, 30 days | 180.23 → 3.37 | 59.83 → 6.29 | 359.39 → 59.37 | 208.35 → 85.32 |
| 4 projects, 30 days | 75.15 → 3.94 | 50.50 → 4.80 | 90.46 → 78.47 | 58.40 → 47.29 |
| 1 project, 30 days | 2.75 → 2.43 | 2.84 → 2.94 | 15.78 → 20.03 | 22.43 → 15.63 |
| 20 projects, 1 hour | 4.10 → 4.38 | 5.50 → 4.38 | 1.60 → 1.65 | 2.35 → 2.40 |
| 4 projects, sparse 30-day filter | 35.64 → 40.72 | 38.77 → 37.75 | 39.97 → 40.03 | 46.20 → 53.71 |
| 20 projects, no matching message | 84.88 → 73.55 | — | — | — |

The sparse case combines the production environment, a message substring and a numeric field predicate. It did not show a consistent speedup in repeat trials. The short-window requests stayed in the low single-digit milliseconds. The baseline and final single-project selectors used identical SQL and bind values.

| 20-project, 30-day SQL | Shared blocks accessed before | Shared blocks accessed after | Temporary blocks written before → after |
| --- | ---: | ---: | ---: |
| rows | 36268 | 165 | 0 → 0 |
| fields | 36266 | 905 | 0 → 0 |
| selectors | 302647 | 36194 | 0 → 0 |
| series | 36266 | 36202 | 1138 → 0 |

Buffer counts come from separate EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) executions of the exact statements and bindings produced by the handler. They count PostgreSQL buffer accesses, not unique physical reads.

## Workload

The comparison used the Explorer SQL at commit `25c5e2142e56` as its baseline. Both versions ran on the same database and grants. Generate 15,000 events per project over the half-open UTC interval from 2026-11-01 12:00 through 2026-12-01 12:00. Interleave the project IDs and assign the same timestamp to consecutive groups of four events. Use a 25-row descending projection of timestamp, level, message and service tag, a 100-item page for fields and selectors, and a count series grouped by level with 43,200-second epoch-aligned buckets and a 500-result limit. For the one-hour case use 60-second buckets. Compare ordered responses including their ranges, limit flags and identities. To inspect the data access, capture the SQL and bound parameters from each handler and run `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` separately.

A separate pagination check traversed 494 authorized records over 40 pages in each direction, alternating the old and new signers. Signed continuations and full responses matched, including ties across projects with repeated event IDs.

## High-match filters over 20 projects and 30 days

The same alternating nine-pair method covered projected rows (25 items), full-event rows (25 items), and field discovery for each filter. All nine response checksums matched.

| Filter | Matching events | Projected rows, ms | Full rows, ms | Fields, ms |
| --- | ---: | ---: | ---: | ---: |
| Production environment | 100,000 | 134.07 → 73.55 | 135.81 → 55.78 | 60.80 → 66.97 |
| LOG severity | 150,000 | 109.09 → 42.95 | 175.99 → 40.30 | 60.57 → 47.77 |
| Message contains “request completed” | 276,920 | 234.63 → 87.40 | 302.63 → 72.89 | 80.91 → 76.38 |
