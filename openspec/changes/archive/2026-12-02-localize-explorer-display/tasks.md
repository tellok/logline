## 1. Preferences and display

- [x] 1.1 Implement browser defaults, preference validation and storage, and reusable localized time and number formatters.
- [x] 1.2 Translate the static and dynamic Explorer interface and expose language and time zone settings.
- [x] 1.3 Apply consistent formatting to tables, details, chart labels, tooltips and fixed ranges while preserving query and export semantics.

## 2. Verification

- [x] 2.1 Update the English and Chinese Explorer walkthroughs and exercise both locales, time zone changes, persistence, daylight saving transitions and default handling.
- [x] 2.2 Verify in the browser that the display can change mid-investigation without new log requests or a changed selected range. Run the project checks.

## Verification

Chrome and WebKit exercised demo and connected workspaces in English and Simplified Chinese. Switching preferences on page two or within a brushed range preserved the rows and issued no query. Export reused the exact UTC bounds. Checks also covered a daylight-saving overlap, a quarter-hour offset, local midnight, unchanged raw event content, reload, resetting each preference, and the settings dialog at a 320-pixel viewport. The complete workspace verification passed with 240 tests.
