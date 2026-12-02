# Design

## Bounded reads

The existing indexes lead with project ID. For a page of K records including its lookahead, a record below the first K matching records of its own project cannot appear in the global first K. Use that property for rows, paged exports and the 201-record field discovery probe when only the project and time range restrict the query. Apply the cursor before each project's limit. Preserve field discovery's mixed tie order and the existing direct single-project plan. Avoid building full event JSON for all project candidates.

When a predicate or environment filter is present, let PostgreSQL find the winning keys using its global plan and read their payloads afterward. On the 360,000-event fixture an absent substring forced a scan of about 309,000 heap/index blocks when probed separately per project. The global plan used about 36,000 blocks. Rare GIN-indexed tag values likewise benefit from a single bitmap scan.

## Exact counts

The chart groups by a finite set of severity values. Group on native scalar values and postpone response encoding until after aggregation. Bucket arithmetic must floor correctly on either side of the Unix epoch. Arbitrary JSON grouping, metric types, time bounds and response budgets retain their existing semantics.

## Environment discovery

Broad environment discovery has few distinct project/environment pairs in typical deployments. Isolate its deduplication from the outer sort and page limit so PostgreSQL can choose a parallel hash aggregate. Keep the planner's early-stop option for filtered requests and for small pages across many projects.

## Verification

Use an isolated PostgreSQL database and a frozen copy of the old queries. Compare repeated warm runs and execution plans against the same rows and grants. Include the 30-day window, a narrower project subset, a single project, a short window and selective predicates. Compare the results as well as latency. Keep the existing query timeout and schema unless the measurements establish a need to change them.
