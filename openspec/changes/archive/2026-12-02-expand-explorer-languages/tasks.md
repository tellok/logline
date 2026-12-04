## Implementation and verification

- [x] 1.1 Supply complete local catalogs for all supported languages and both Chinese scripts.
- [x] 1.2 Negotiate browser preferences, load selected catalogs, expose native names and apply the correct reading direction.
- [x] 1.3 Update the walkthroughs and verify catalog parity, argument preservation, switching, persistence, RTL layout and project checks.

## Verification

Chrome and WebKit exercised all 19 language choices on a connected workspace, verified the current page and raw log data when switching, and opened settings at a 320-pixel viewport. Both engines loaded only the active catalog on initial navigation, retained the explicit choice on reload, matched a regional browser preference, and displayed English when the startup catalog was unavailable. Right-to-left chart dragging submitted the correct UTC bounds. All localized catalogs matched the 216 source keys and their interpolation arguments. The complete workspace verification passed with 242 tests.
