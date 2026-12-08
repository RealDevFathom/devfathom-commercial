# OW6 visual QA: organisation-wide access screens

Captured with `tests/e2e/screens/org-wide-access.ow6.spec.ts` (config `playwright.ow6-screens.config.ts`)
on the disposable pharmacy seed plus `scripts/seed-ow6-qa.ts`, against a local PostgreSQL 16 cluster, in
Chromium. Two people, 7 screens x 2 sizes x 2 themes x 2 people = 56 captures, written as 74 PNG files:

- **owner** (`owner/`): system Owner role, role ADMIN. Works at both branches.
- **one-branch** (`one-branch/`): role ADMIN on a custom role with `admin:access`, assigned to the first branch only.

Sizes: 375 px wide at device scale factor 2 (750 px wide files), 1440 px wide at scale factor 1 (1440 px wide
files). Format: PNG only (the only image format used under `qa/`), written by the spec as palette PNG at maximum
compression.

**Crops.** A page up to 4x the viewport height is one full-page file, `<screen>-<width>-<theme>.png`. A taller page
is two files instead, because a 32,530 px full-page capture is mostly repeated content:

- `<screen>-<width>-<theme>-top.png`: the top of the page, one viewport high (812 px at 375, 900 px at 1440).
- `<screen>-<width>-<theme>-section.png`: a clip of just the section this work changed.

| Cropped screen                              | Section clip                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `owner-digest`                              | The "Daily owner digest" card: digest settings, or for a person who may not manage digests the owner-only refusal.            |
| `inventory-recalls`                         | The recall rows: "n/m branches acknowledged", "No branch to acknowledge", and the acknowledge and close controls.             |
| `team-converted-access` (375 only, 3x rule) | The "Administrators who now work at every branch" card (owner); the one-branch person has none, so the first card is clipped. |

`team-converted-access` at 375 (2,846 px) is the next-tallest page. With only the two very tall pages cropped the folder
was 5,015,172 bytes, just over 5,000,000, so this page got the same crop at a 3x threshold. Every other page, and
`team-converted-access` at 1440, stays one full-page file.

`report.json` holds, per capture, the measured facts (HTTP status, final path, H1, document horizontal overflow, console,
page or network errors, document height in CSS px) and `files`: each file's `kind` (`full`, `top` or `section`), `file`,
`format`, `pixelWidth`, `pixelHeight` and `bytes`. The last entry, `summary`, totals the captures, image files and image
bytes. **Final folder size: 4,974,776 bytes (was 11,247,477; target 5,000,000 or less).**

**Measured result on all 56: status 200, one H1, zero document horizontal overflow, zero console, page or network errors.**
The spec asserts these on every run.

| Screen (route)                                                          | State shown                                      | Owner                                                                                                                                                                       | One-branch person                                                                                                                                                                                                     | Defects seen                                                                                                                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branch assignments (`/pharmacy/settings/branches`)                      | "may assign" state                               | Both branches listed; Assign and Unassign enabled                                                                                                                           | Only the first branch; Assign and Unassign disabled, with the sentence that only the owner or an all-branch holder can change who works at a branch                                                                   | None. Disabled controls are low-contrast by design.                                                                                                                             |
| Team (`/team`)                                                          | Converted-access "Keep access" review            | "Administrators who now work at every branch" card with the PIN field, "Keep access" (disabled until a PIN is typed) and "What they can do" for the converted administrator | No review card (the server returns nothing to a non-owner)                                                                                                                                                            | None                                                                                                                                                                            |
| DRAP recall alerts (`/pharmacy/inventory/drap-recalls`)                 | Pills                                            | "Check by hand", "All acknowledged, still open"; the third recall shows its empty line                                                                                      | "Others still to acknowledge" (sees only the first branch, which acknowledged) and "All acknowledged, still open"                                                                                                     | At 375px the "Recent decisions" table clips the "Recall confirmed" pill inside its own bounded container (allowed by the contract, but the pill is cut off). Listed, not fixed. |
| Inventory (`/pharmacy/inventory`)                                       | Recall list count and "No branch to acknowledge" | Recalls list "n/2 branches acknowledged"; the recall with no stock reads "No branch to acknowledge"                                                                         | Same list; the recall that reaches a branch they do not work at shows "1/2 branches acknowledged" and a disabled "Close after reconciliation" with the sentence that only the owner or an all-branch holder can do it | None. The page is very tall; it is captured as a top-of-page file and a clip of the recall rows.                                                                                |
| Profit and loss (`/pharmacy/accounts/profit-loss`)                      | Branch picker                                    | Page loads with the picker (both branches reachable; the open list was not captured)                                                                                        | Picker shows the one reachable branch; the body reads "Report unavailable" because the person lacks the owner financial-report permission                                                                             | None                                                                                                                                                                            |
| Download account entries (`/pharmacy/accounts/journal-evidence-export`) | Branch picker                                    | "Choose a branch" picker, dates, page, "Read authorized page" (open list not captured)                                                                                      | Same form; picker closed in the capture                                                                                                                                                                               | None                                                                                                                                                                            |
| Reports (`/pharmacy/reports`)                                           | Owner digest settings, refusal / empty state     | Top of the reports page, and the digest settings card clipped (it sits far down the page)                                                                                   | Top of the reports page, and the owner-only refusal card clipped                                                                                                                                                      | The one-branch person sees an "Organization-wide safety queue" tile showing "—"; listed, not changed.                                                                           |

## Not fixed (bigger than a Studio violation)

- The 375px "Recent decisions" table on the recall screen squeezes its columns until the decision pill is clipped.
  A fix is a column or layout change on a shared table, not a token change.
- The seeded role label in the "Member" picker on Branch assignments shows the raw role key for the fixture's custom role
  (`ow6_role_one_branch`). That comes from the fixture's role name, not from product text.
- Member picker shows a raw role key. Seen on Branch assignments (`/pharmacy/settings/branches`), one-branch person's
  fixture role, at 375 and 1440 wide, light and dark. Listed, not fixed.

## Reproduce

The spec writes image files and `report.json` only with `OW6_CAPTURE=1`, which `playwright.ow6-screens.config.ts`
sets. Any other config that matches the spec (for example the default one with `PHARMACY_E2E=1`) still runs its
assertions and writes nothing, so the committed evidence cannot be overwritten by accident.

```bash
PHARMACY_E2E=1 PHARMACY_E2E_DATABASE_URL=... PHARMACY_E2E_ADMIN_EMAIL=... PHARMACY_E2E_ADMIN_PASSWORD=... \
  bunx tsx scripts/seed-pharmacy-e2e.ts && bunx tsx scripts/seed-ow6-qa.ts
bunx playwright test --config=playwright.ow6-screens.config.ts
```

Set `PLAYWRIGHT_CHROMIUM_PATH` when the installed Chromium is not the build the Playwright version expects.
