# A7 keyboard and visual QA

Local Chromium exercised the real `/pharmacy/cameras` and `/pharmacy/inventory` route components with Studio styles and synthetic camera and stock fixtures. The matrix passed at 375, 768, 1024, and 1440 pixels in light and dark, with both normal and reduced motion (32 route, viewport, theme, and motion combinations).

- Cameras: the second camera enters the evidence region in keyboard order. Tab reaches Refresh, then Close. Close and Escape both restore focus to the second camera's opener. Loading, denied, read-error, empty, and disabled states were checked.
- Inventory: opening keeps focus on Break pack. Tab reaches the count and Review, then advances from the review summary to Confirm and Back. Back focuses the count. Escape returns to the selected lot's opener. Disabled, empty, and unavailable states were checked.
- Both routes had visible keyboard focus and no document-level horizontal overflow. The Inventory table retained its own horizontal scroll. No browser errors appeared in the production-mode fixture bundle. The development fixture emitted the existing `SelectField` list-key warning on both unchanged develop and the fix.

The screenshots show the open states at each width and theme. This fixture does not exercise authenticated server requests, real camera hardware, or inventory writes.
