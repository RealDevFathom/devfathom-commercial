# Pack 09: Expiry board, stock ledger and dashboard numbers

MIGRATION: no

Items: 12 (M-sized: 3)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `fbr-tier1-summary.tsx`
- `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx`
- `src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx`
- `src/app/(app)/pharmacy/inventory/break-pack-form.tsx`
- `src/app/api/pharmacy/data-export/route.ts`
- `src/components/pharmacy/inventory/expiry-board.tsx`
- `src/lib/pharmacy/inventory-operations.ts`
- `src/lib/pharmacy/owner-trading.ts`
- `src/lib/pharmacy/reports.ts`
- `src/server/routers/pharmacy-inventory.ts`
- `transfer-card.tsx`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 09.01 Expiry board pre-fills a return to an unrelated supplier when the lot is "OPENING"

- Source ids: v2.md 10
- Size: S
- Edits: `src/components/pharmacy/inventory/expiry-board.tsx`
- Defect and evidence:
  - [10] Expiry board treats "OPENING" as a distributor and pre-fills a return to an unrelated supplier: `expiry-board.tsx:486` (`defaultValue={row.suggestedSupplierId ?? props.suppliers[0]!.id}`); `:376` ("Supplier on the lot: {supplierName}"); `:629-633` (advice to add a supplier called OPENING); `src/lib/pharmacy/inspection-pack.ts:121,138` already treats `'OPENING'` as a placeholder, the board does not
- Fix (as written):
  - [10] Show opening lots as "Opening stock (no supplier recorded)", drop the advice, and default the supplier select to an empty "Choose a supplier"
- Done when: expiry-board test: an OPENING lot shows "Opening stock (no supplier recorded)" and the supplier select defaults to "Choose a supplier".

## 09.02 Counter and expiry board show different days-left for one batch

- Source ids: code-audit.md C-19
- Size: S
- Edits: `src/server/routers/pharmacy-inventory.ts`, `src/components/pharmacy/inventory/expiry-board.tsx`
- Defect and evidence:
  - [C-19] Counter says a batch expires one day sooner than the expiry board: Counter: counter-alerts.ts:275 and near-expiry-alerts.ts:31-42 (calendar days). Board still uses elapsed time: `src/server/routers/pharmacy-inventory.ts:2861` and :2888 (`Math.ceil((expiresAt - at)/DAY_MS)`), shown at expiry-board.tsx:109-112
- Fix (as written):
  - [C-19] Replace the two `Math.ceil` lines with `daysUntilExpiry(expiresAt, at, timeZone)`
- Done when: pharmacy-inventory router test: days-left uses `daysUntilExpiry(expiresAt, at, timeZone)` and equals the counter value.

## 09.03 Branch transfer dispatch fails with an unexplained error when quantity does not fit the sealed/loose split

- Source ids: code-audit.md C-40
- Size: M
- Edits: `src/lib/pharmacy/inventory-operations.ts`, `src/server/routers/pharmacy-inventory.ts`
- Defect and evidence:
  - [C-40] Branch transfer dispatch fails with an unexplained error when quantity does not fit the sealed/loose split: inventory-operations.ts:1205-1221 (`arrangementFor(quantityUnits, unitsPerPack)` ignores the real shelf split, writes negative loose or sealed deltas); `src/server/routers/pharmacy-inventory.ts:239` (passes `error.reason` through)
- Fix (as written):
  - [C-40] Use the shelf-aware split (as write-off does) or refuse at allocation with a plain message naming the lot
- Done when: inventory-operations test: dispatch uses the shelf-aware split (or allocation refuses with a plain message naming the lot); no negative sealed/loose deltas.

## 09.04 Break-pack refusals shown as code words and a "Reference: key" line

- Source ids: code-audit.md C-04
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/break-pack-form.tsx`, `src/server/routers/pharmacy-inventory.ts`
- Defect and evidence:
  - [C-04] Refusals shown as code words or barcode jargon: `src/app/(app)/pharmacy/inventory/break-pack-form.tsx:141` (prints server message) and :319 (`Reference: {idempotencyKey}`); `src/server/routers/pharmacy-inventory.ts:239` (`error.userMessage ?? error.reason`)
- Fix (as written):
  - [C-04] give the 5 break-pack reasons and 6 order codes a sentence; drop the key line
- Note: Other C-04 files are in packs 03, 05 and 10.
- Done when: break-pack-form test: each of the 5 reasons maps to one plain sentence; no idempotency key line.

## 09.05 Dates show yesterday for work between 00:00 and 05:00 on transfers, FBR summary, refunds, exports

- Source ids: code-audit.md C-18
- Size: M
- Edits: `transfer-card.tsx`, `fbr-tier1-summary.tsx`, `src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx`, `src/components/pharmacy/inventory/expiry-board.tsx`, `src/app/api/pharmacy/data-export/route.ts`
- Defect and evidence:
  - [C-18] Work between 00:00 and 05:00 shows yesterday's date on stock and purchasing screens: transfer-card.tsx:29-30 (same); fbr-tier1-summary.tsx:13; ... `src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx:41` (`toISOString().slice(0,10)`); expiry-board.tsx:254 (`near-expiry-${generatedAt.slice(0,10)}.csv`); `src/app/api/pharmacy/data-export/route.ts:362` (UTC date in file name)
- Fix (as written):
  - [C-18] Pass the workspace time zone into those formatters and the two file names
- Note: Inventory page date line is in pack 08. transfer-card.tsx and fbr-tier1-summary.tsx are cited without directory (locate by name).
- Done when: tests: each formatter prints the workspace-zone date at 02:00 PKT; the near-expiry CSV and data-export file names use the workspace date.

## 09.06 Expiry board has nested cards

- Source ids: v2.md 15
- Size: S
- Edits: `src/components/pharmacy/inventory/expiry-board.tsx`
- Defect and evidence:
  - [15] Small layout slips against the Studio contract: expiry board nested cards (`expiry-board.tsx:603-606` and lot cards)
- Fix (as written):
  - [15] flatten one card level on the expiry board
- Done when: expiry-board test: one card level fewer around the lot list.

## 09.07 Expiry board controls are below 44 px

- Source ids: v2.md 12
- Size: S
- Edits: `src/components/pharmacy/inventory/expiry-board.tsx`
- Defect and evidence:
  - [12] Buttons and boxes 28-32px, below 44px; field shapes differ: `expiry-board.tsx:444,518,555,623` `size="sm"`
- Fix (as written):
  - [12] Use `size="touch"` and `min-h-11` on those controls (or raise the default for form contexts)
- Done when: expiry-board test: the four controls use `size="touch"`.

## 09.08 After a day is reopened, Reports and Dashboard still show the old close's shortage as final

- Source ids: money.md 4
- Size: S
- Edits: `src/lib/pharmacy/reports.ts`, `src/lib/pharmacy/owner-trading.ts`
- Defect and evidence:
  - [4] After a day is reopened, Reports and Dashboard still show the old close's shortage as final: `src/lib/pharmacy/reports.ts:495` (variance takes the latest `isFinal` close and never looks at `pharmacy_day_reopens`). `src/lib/pharmacy/owner-trading.ts:164-169` has the same gap. The anomaly signals already exclude reopened closes: `anomaly-signals-operations.ts:260` and `:296`.
- Fix (as written):
  - [4] Add the same `NOT EXISTS (... pharmacy_day_reopens ...)` condition to both queries, so a reopened day shows "not final yet" instead of the old shortage.
- Note: anomaly-signals-operations.ts is the read-only reference that already excludes reopened closes.
- Done when: reports and owner-trading tests: a reopened day shows "not final yet" instead of the old shortage.

## 09.09 Report totals cast to a 32-bit integer (fail above PKR 21,474,836.47)

- Source ids: money.md S6
- Size: S
- Edits: `src/lib/pharmacy/reports.ts`
- Defect and evidence:
  - [S6] Report totals cast to a 32-bit integer (fails above PKR 21,474,836.47): `src/lib/pharmacy/reports.ts:492-495` (`::int` casts on `cashMinor`, `refundsMinor`, `cashVarianceMinor` and the sales sum).
- Fix (as written):
  - [S6] Cast to bigint and read it as a safe number, or alert above the limit.
- Done when: reports test: a total of 3_000_000_000 paisa sums correctly (bigint read as a safe number).

## 09.10 All-branches view says "Not calculated yet" for stock alerts although one branch has 286

- Source ids: money.md 14
- Size: M
- Edits: `src/lib/pharmacy/reports.ts`, `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx`
- Defect and evidence:
  - [14] All-branches view shows "Not calculated yet" for stock alerts although one branch has 286: `src/lib/pharmacy/reports.ts:604-605` and `:624-626` (`signalsCalculated` is false until every branch has been evaluated, then the totals are null). `dashboard/pharmacy-dashboard-content.tsx:61-74` prints "Not calculated yet". The dashboard now carries per-branch counts (`reports.ts:609-617`, `reorderByBranch`), but the Reports page and the dashboard tile total do not use them.
- Fix (as written):
  - [14] Return the known count plus a list of branches not yet calculated, and show "286 at Gulberg; Johar Town not calculated yet".
- Done when: reports and dashboard tests: the known count shows with the branches not yet calculated named ("286 at Gulberg; Johar Town not calculated yet").

## 09.11 Dashboard "As of" uses the browser's own date format and zone

- Source ids: money.md S2
- Size: S
- Edits: `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx`
- Defect and evidence:
  - [S2] Dashboard "As of" uses the browser's own date format and zone: `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx:567` (`new Date(...).toLocaleString()` with no zone).
- Fix (as written):
  - [S2] Use `formatWorkspaceDateTime` with the workspace zone.
- Note: Dashboard rebuild PRs 2390 and 2437 touch this file (not on the exclusion list): rebase risk.
- Done when: dashboard test: "As of" uses `formatWorkspaceDateTime` with the workspace zone.

## 09.12 Dashboard "Open report" link and "Edit dashboard" are below 44 px

- Source ids: perm.md 20
- Size: S
- Edits: `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx`
- Defect and evidence:
  - [20] Small touch targets in shell and dashboard at 375: pharmacy-dashboard-content.tsx:669-676 ("Open report" text link), :559 (Edit dashboard)
- Fix (as written):
  - [20] size the dashboard links with `size: 'touch'`
- Note: The bell half of perm:20 is in pack 12.
- Done when: dashboard test: both links render with `size: 'touch'`.
