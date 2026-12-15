# T3: a sale unit that would be free

Synthetic data only (sample tablets, sample cashier). Light and dark, 375px and 1440px wide.

- `counter-not-sellable-unit-*`: the real `CounterUnitToggle` with a pack that can be sold and a
  tablet unit marked not sellable (disabled, with its reason).
- `offline-bill-problem-line-*`: the real `CounterOfflineSale` with a saved bill holding the
  not-sellable unit; the bill names the problem and offers "Take these off the bill".

These are the real components rendered on their own in a headless browser, without the app server,
a database or a sign-in. The full counter console and the Playwright specs were not run for this
follow-up. No document-level horizontal overflow at either width; no console errors.
