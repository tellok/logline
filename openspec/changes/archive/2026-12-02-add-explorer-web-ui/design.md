# Design

## Context

Logline Server already exposes project discovery, bounded event-time queries, grouped series, event context, saved definitions and export. Those endpoints check current grants in the database. The Sentry Logs investigation flow informed the progression from a volume spike to a group, an individual event and its related logs. The subsequent visual revision used the GitLab application open in Chrome and the supplied GitLab Home screenshot. [Sentry Logs documentation](https://docs.sentry.io/product/logs/)

## Decisions

- Ship the HTML, CSS and browser modules with the server image. Serve a fixed asset list under `/ui/`, link assets relative to the deployment prefix and apply a same-origin content security policy. The dependency-free client uses the existing HTTP service.
- Match the measured desktop GitLab workspace. A 48 px header centers a 456 × 32 px search field. The expanded 240 px sidebar has a purple active marker. Use a lavender shell (`#efebf2`), deep plum text (`#3f3546`), purple navigation (`#483698`) and a white workspace with 12 px corners. Keep the Logline mark and distinct colors for log levels. Serve GitLab Sans and its SIL Open Font License with the application, independently of a font CDN. [GitLab fonts v1.3.1](https://www.npmjs.com/package/@gitlab/fonts/v/1.3.1)
- Reserve the collapsible sidebar for wide screens. On phones, show compact navigation and give the message its own wrapping line in default rows. Keep a scrollable table for user-selected columns and aggregates. The row's detail control opens a modal drawer and supports keyboard focus through asynchronous loading and dismissal.
- Deliver the in-chat preview with its synthetic events, font and interactions embedded. Allow inspection of export text inside the sandbox. The served explorer handles reader connections and file downloads.
- A reader enters a personal access token when connecting. The browser sends it in the authorization header and retains it in module memory. Disconnecting or reloading clears access. The demo supplies equivalent response shapes from synthetic events generated in the browser.
- Use the row or group response's evaluated time bounds for the volume chart. The newest page and its chart are small enough to re-query together while Live is active. Each asynchronous request belongs to a particular query and workspace so a late response cannot replace a newer result.
- Store private saved queries on the existing views endpoint. Restore only definitions the available controls can express. Downloads use the server's export operation so row and byte budgets apply to the whole matching query.

## Risks and trade-offs

- Reissuing the newest-page query costs read capacity. Polling is restricted to the newest-first first page and stops after an error.
- Retention and late events can change results between requests. The chart uses the same event-time bounds as the table, while each API call still reads its own database snapshot.
- Demo volumes are synthetic. Labels distinguish the demo from a connected server, and its data and saved views live only in the page.
