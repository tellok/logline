# Tasks

## 1. Host and connect the explorer

- [x] 1.1 Serve the browser entry points and allowlisted assets. Verify GET, HEAD, relative redirects, unsupported methods and missing assets with the server route tests.
- [x] 1.2 Implement the in-memory synthetic workspace and same-origin PAT connection. Check demo rows, context, counts, pagination, exports and view isolation.

## 2. Explore and share query results

- [x] 2.1 Connect filters, typed search, time series, pagination, columns, details and related events to the Explorer API. Test search and view restoration with the model tests.
- [x] 2.2 Implement newest-first live refresh, grouped counts, private views, and bounded CSV and JSON Lines downloads. Exercise these workflows in Chrome against an isolated server backed by PostgreSQL, including displaying a newly ingested event.
- [x] 2.3 Add scalar attribute actions for column selection and grouping. Verify that choosing a group opens matching rows while retaining the original scope, predicates and scalar value type.

## 3. Verify delivery

- [x] 3.1 Exercise the UI behind a path-prefix proxy, verify a narrow viewport and verify reload clears the reader credential.
- [x] 3.2 Update the English and Simplified Chinese guides and bundled Skills, and build the documentation site to verify both languages.

## 4. Reconcile and verify the GitLab workspace revision

The visual revision was implemented in the working tree before its scenarios were recorded. The following tasks capture that follow-up and the discrepancies found during acceptance.

- [x] 4.1 Compare the running desktop UI with the GitLab reference. Verify shell dimensions and colors, same-origin typography, centered search, sidebar collapse, keyboard search and event detail focus through loading and dismissal.
- [x] 4.2 Exercise the default list at 320, 390 and 600 CSS pixels, confirm long messages wrap and verify timestamp sorting, detail access, custom columns and aggregates. Check that the page itself never needs horizontal scrolling.
- [x] 4.3 Test saved views that specify an empty environment name, Boolean comparison errors, and group drill-downs at the predicate limit. Preserve existing queries on failure and match the server's comparison rules.
- [x] 4.4 Verify the portable preview with external networking blocked, then exercise the served UI against PostgreSQL through a path prefix and run the repository verification suite.

### Acceptance evidence

- Compared the desktop header, rail, search dimensions and palette with the GitLab application in Chrome. Opened a log by keyboard in both workspaces, followed related logs, and dismissed the drawer during a pending detail request. Focus returned to the original row.
- Checked default rows at 320, 390 and 600 CSS pixels, including an unbroken 600-character message. At 601 pixels the default table returned. Custom columns and grouped results remained accessible on phones.
- Created a private saved view with `environments: [""]` through the PostgreSQL-backed API and opened it in Chrome. The browser reported the unsupported scope and preserved the prior results without fetching replacement rows, groups or series. Submitting a Boolean ordering comparison likewise preserved the applied query. The query-model tests cover these boundaries and reuse of an existing equality at the 16-condition limit.
- Opened the bundled preview offline and exercised a synthetic arrival, search, field drill-downs and export inspection. Against PostgreSQL through a URL prefix, verified saved views, CSV and JSON Lines downloads, a newly ingested live event, and credential reset on reload. With `TEST_DATABASE_URL` pointing to a disposable PostgreSQL database, `pnpm run verify` passed all 214 tests without skips, as well as the build and package checks.
