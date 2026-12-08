# P29 card refund review: visual QA captures

Eight screenshots of the screens this change touches, at 375px and 1440px, light and dark:

- `counter-late-review.*`: the counter's Take payment sheet with a card payment waiting for
  review. The verified-amount field is in rupees (PKR) with a plain hint.
- `refund-review.*`: Accounts, Card provider refunds, "Payments awaiting review" with two
  payments: one the terminal approved for a different amount, one approved late.

They come from a seeded local database and the running app. No card terminal provider is bound
in the product, so for the counter shots only the terminal's two answers (availability and
latest attempt) are replaced in the browser; the refund screen is real data.

## Re-capture (opt-in)

`capture.mjs` does nothing unless `P29_CAPTURE=1` is set, and no test run touches this folder.

```bash
P29_CAPTURE=1 P29_BASE_URL=http://127.0.0.1:4331 P29_OUT=qa/pack4/p29 \
PHARMACY_E2E_ADMIN_EMAIL=... PHARMACY_E2E_ADMIN_PASSWORD=... node qa/pack4/p29/capture.mjs
```

Needs the pharmacy e2e seed (`scripts/seed-pharmacy-e2e.ts`), the owner granted `finance:read`
and `finance:manage`, a branch assignment for the owner, and a payment awaiting review.
Set `P29_CHROMIUM` to a Chromium binary if Playwright's own is not installed.

## Checked

No horizontal overflow and no console errors in all eight captures. Fixed from the first pass:
the amount field had no gap under its label and was shorter than the other 44px fields, the
"Terminal approved" line was unstyled, and several reviews on one screen ran together without a
divider.
