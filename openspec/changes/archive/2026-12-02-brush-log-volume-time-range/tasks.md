# Tasks

## 1. Implement the selected time range

- [x] 1.1 Support fixed UTC bounds in query creation, bucket sizing and saved-view restoration. Test compatibility with rolling presets and invalid bounds.
- [x] 1.2 Implement the visible bidirectional chart selection, precision time labels, pointer cancellation and short-click behavior.
- [x] 1.3 Connect chart selection to the time selector, rows, groups, pagination and Live. Update the in-product guide and both Explorer reference guides.

## 2. Verify delivery

- [x] 2.1 Exercise real browser drags against the demo, PostgreSQL and the standalone preview, including repeated selections, preserved filters, cancellation, export and reset.
- [x] 2.2 Run the workspace and OpenSpec checks and verify the completed change against the main specification before archive.

### Acceptance evidence

- In Chrome, brushed the running demo and PostgreSQL-backed explorer in both directions. Compared the actual row and series request ranges with the pointer positions on the displayed plot. Repeated the selection, released beyond the edge, and held a drag across a Live poll.
- Verified that clicking, making a sub-threshold gesture, pressing Escape and losing pointer capture preserve the applied query. Tested empty ranges, millisecond bounds, pagination reset, grouped counts and fixed-range view restoration.
- Inserted events at both selected endpoints and one millisecond before each endpoint in PostgreSQL. Refresh and JSON Lines export included the start and the millisecond before the end. The standalone preview supported the same drag flow with the browser offline.
- Checked the model, server, guides and packages with `pnpm run verify` against a disposable PostgreSQL database. All 216 tests passed without skips.
