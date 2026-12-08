# OW6 visual QA: organisation-wide access screens

Captured with `tests/e2e/screens/org-wide-access.ow6.spec.ts` (config `playwright.ow6-screens.config.ts`)
on the disposable pharmacy seed plus `scripts/seed-ow6-qa.ts`, against a local PostgreSQL 16 cluster, in
Chromium at device scale factor 2. Full-page shots, 375x812 and 1440x900, light and dark, two people:

- **owner** (`owner/`): system Owner role, role ADMIN. Works at both branches.
- **one-branch** (`one-branch/`): role ADMIN on a custom role with `admin:access`, assigned to the first branch only.

File names: `<screen>-<width>-<theme>.png`. 56 captures (7 screens x 2 sizes x 2 themes x 2 people).
`report.json` holds the measured facts per capture: HTTP status, final path, H1, document horizontal
overflow, and console / page / network errors.

**Measured result on all 56: status 200, one H1, zero document horizontal overflow, zero console, page or network errors.**
Format: PNG only (the only image format used under `qa/`). Captured at device scale factor 2, then re-encoded
(palette, maximum compression) and the 1440-wide captures reduced to 1x (1440 px wide) to keep the folder small; the
375-wide captures stay at 2x (750 px wide) so text stays readable. `report.json` lists each capture's `file`, `format`,
`pixelWidth`, `pixelHeight` and `bytes`. **Final folder size: 11,247,477 bytes (was 18,725,340).** This is above the
5 MB target: the two very tall pages (Reports 375px is 750x32,530 and Inventory) are already near the PNG floor
and further reduction needs a lossy format or 1x at 375, neither of which sibling folders use.

| Screen (route)                                                          | State shown                                      | Owner                                                                                                                                                                       | One-branch person                                                                                                                                                                                                     | Defects seen                                                                                                                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branch assignments (`/pharmacy/settings/branches`)                      | "may assign" state                               | Both branches listed; Assign and Unassign enabled                                                                                                                           | Only the first branch; Assign and Unassign disabled, with the sentence that only the owner or an all-branch holder can change who works at a branch                                                                   | None. Disabled controls are low-contrast by design.                                                                                                                             |
| Team (`/team`)                                                          | Converted-access "Keep access" review            | "Administrators who now work at every branch" card with the PIN field, "Keep access" (disabled until a PIN is typed) and "What they can do" for the converted administrator | No review card (the server returns nothing to a non-owner)                                                                                                                                                            | None                                                                                                                                                                            |
| DRAP recall alerts (`/pharmacy/inventory/drap-recalls`)                 | Pills                                            | "Check by hand", "All acknowledged, still open"; the third recall shows its empty line                                                                                      | "Others still to acknowledge" (sees only the first branch, which acknowledged) and "All acknowledged, still open"                                                                                                     | At 375px the "Recent decisions" table clips the "Recall confirmed" pill inside its own bounded container (allowed by the contract, but the pill is cut off). Listed, not fixed. |
| Inventory (`/pharmacy/inventory`)                                       | Recall list count and "No branch to acknowledge" | Recalls list "n/2 branches acknowledged"; the recall with no stock reads "No branch to acknowledge"                                                                         | Same list; the recall that reaches a branch they do not work at shows "1/2 branches acknowledged" and a disabled "Close after reconciliation" with the sentence that only the owner or an all-branch holder can do it | None. The page is very tall (11,000px at 1440); it was captured whole.                                                                                                          |
| Profit and loss (`/pharmacy/accounts/profit-loss`)                      | Branch picker                                    | Page loads with the picker (both branches reachable; the open list was not captured)                                                                                        | Picker shows the one reachable branch; the body reads "Report unavailable" because the person lacks the owner financial-report permission                                                                             | None                                                                                                                                                                            |
| Download account entries (`/pharmacy/accounts/journal-evidence-export`) | Branch picker                                    | "Choose a branch" picker, dates, page, "Read authorized page" (open list not captured)                                                                                      | Same form; picker closed in the capture                                                                                                                                                                               | None                                                                                                                                                                            |
| Reports (`/pharmacy/reports`)                                           | Owner digest settings, refusal / empty state     | Full reports page; the digest card sits far down the page                                                                                                                   | Full reports page; the digest card was not individually inspected (page measured clean)                                                                                                                               | The one-branch person sees an "Organization-wide safety queue" tile showing "—"; listed, not changed.                                                                           |

## Not fixed (bigger than a Studio violation)

- The 375px "Recent decisions" table on the recall screen squeezes its columns until the decision pill is clipped.
  A fix is a column or layout change on a shared table, not a token change.
- The seeded role label in the "Member" picker on Branch assignments shows the raw role key for the fixture's custom role
  (`ow6_role_one_branch`). That comes from the fixture's role name, not from product text.
- Member picker shows a raw role key. Seen on Branch assignments (`/pharmacy/settings/branches`), one-branch person's
  fixture role, at 375 and 1440 wide, light and dark. Listed, not fixed.

## Reproduce

```bash
PHARMACY_E2E=1 PHARMACY_E2E_DATABASE_URL=... PHARMACY_E2E_ADMIN_EMAIL=... PHARMACY_E2E_ADMIN_PASSWORD=... \
  bunx tsx scripts/seed-pharmacy-e2e.ts && bunx tsx scripts/seed-ow6-qa.ts
bunx playwright test --config=playwright.ow6-screens.config.ts
```

Set `PLAYWRIGHT_CHROMIUM_PATH` when the installed Chromium is not the build the Playwright version expects.
