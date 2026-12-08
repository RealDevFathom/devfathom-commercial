# Pack 03: Goods in and purchasing forms stop giving confusing errors and lost entries

MIGRATION: no

Items: 12 (M-sized: 2)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `gs1-datamatrix.ts`
- `src/app/(app)/pharmacy/purchasing/_components/action-form.tsx`
- `src/app/(app)/pharmacy/purchasing/_components/branch-scope.tsx`
- `src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx`
- `src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx`
- `src/app/(app)/pharmacy/purchasing/_lib/console.ts`
- `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- `src/lib/pharmacy/receiving.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 03.01 Goods-in expiry precision defaults to "Month printed", so a typed day is pushed to month-end

- Source ids: stock.md S06
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [S06] Goods-in expiry precision defaults to "Month printed", so a typed day is pushed to month-end: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1641 (default MONTH), :2137 (anything not DAY becomes MONTH), :1874 (receipt says "expires 08-Dec-2026 (month precision)")
- Fix (as written):
  - [S06] If a day is typed, store DAY precision (or default the box to DAY); show one expiry everywhere.
- Done when: receiving page test: typing a day stores DAY precision and the receipt shows the same expiry everywhere.

## 03.02 Direct purchase with "Receive into" untouched shows "Stock location id: Too small..."

- Source ids: stock.md S11
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`, `src/app/(app)/pharmacy/purchasing/_lib/console.ts`
- Defect and evidence:
  - [S11] Direct purchase with "Receive into" untouched shows "Stock location id: Too small: expected string to have >=1 characters": src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1375-1379 (the direct-purchase CaptureFieldset is not passed `defaultLocationId`, unlike :1120 and :1169); src/app/(app)/pharmacy/purchasing/_lib/console.ts:~290 (zodFailure prints the raw field label)
- Fix (as written):
  - [S11] Pass `defaultLocationId` at :1375 and add a "Line N: choose where to receive into" check in the line builder.
- Done when: receiving page test: the direct-purchase fieldset gets `defaultLocationId`, and an empty location gives "Line N: choose where to receive into".

## 03.03 Blank batch or blank expiry on a direct purchase answers "Could not confirm the outcome"

- Source ids: stock.md S12
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/_lib/console.ts`
- Defect and evidence:
  - [S12] Blank batch or blank expiry on a direct purchase answers "Could not confirm the outcome": src/lib/pharmacy/receiving.ts:166-170 throws MISSING_BATCH / MISSING_EXPIRY; src/app/(app)/pharmacy/purchasing/_lib/console.ts:87-120 (DOMAIN_MESSAGES) and :209-224 (KNOWN_REJECTIONS) contain neither code, so the outcome is "unknown" and the page shows src/app/(app)/pharmacy/purchasing/_components/action-outcomes.tsx:~138 text
- Fix (as written):
  - [S12] Add MISSING_BATCH and MISSING_EXPIRY to DOMAIN_MESSAGES (with field names) and to KNOWN_REJECTIONS.
- Note: receiving.ts and action-outcomes.tsx are read-only context here; the edit is in console.ts.
- Done when: console.ts unit test: MISSING_BATCH and MISSING_EXPIRY map to named-field sentences and are KNOWN_REJECTIONS.

## 03.04 Approver code is asked mid-form so it expires; refusal text is far below

- Source ids: authcode.md 8
- Size: S-M
- Edits: `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`, `src/app/(app)/pharmacy/purchasing/_components/action-form.tsx`
- Defect and evidence:
  - [8] Approver code asked mid-form so it expires; refusal text far below: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1331-1349 (Approved by and code fields sit before the line capture at 1352+, submit at ~1426); message rendered below the form by src/app/(app)/pharmacy/purchasing/_components/action-form.tsx:176-186 while focus jumps up to the field (action-form.tsx:80-96)
- Fix (as written):
  - [8] Move "Approved by" and code to just above the submit button; clear the code field on rejection; message "That code has expired, ask for the current one"
- Done when: receiving page and action-form tests: "Approved by" and code sit above the submit button; code field clears on rejection; expired-code message shown next to the field.

## 03.05 After a direct purchase is saved the form stays filled, approver code included

- Source ids: authcode.md 11
- Size: S-M
- Edits: `src/app/(app)/pharmacy/purchasing/_components/action-form.tsx`
- Defect and evidence:
  - [11] After a direct purchase is saved the form stays filled, code included: src/app/(app)/pharmacy/purchasing/_components/action-form.tsx:155-171 (on commit only `store.commit` and `router.refresh`; "do not reset entered values" is deliberate, pinned by action-form.test.tsx "preserves sibling drafts"); fieldset is then disabled for that operation, so a second press does not refile, but boxes keep values
- Fix (as written):
  - [11] On committed success of a create form, reset that form (`formRef.current?.reset()`) and clear the code field; keep sibling drafts as the test requires
- Done when: action-form test: on committed create, the form resets and the code field clears while the existing "preserves sibling drafts" test still passes.

## 03.06 Approved direct purchase does not name the approver

- Source ids: authcode.md S3
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [S3] Approved direct purchase does not name the approver: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1850-1852 ("Bypass approved <date>. Recorded permanently."); the column `bypassApprovedByUserId` exists (prisma/schema.prisma:14434)
- Fix (as written):
  - [S3] Include approver name in the receipt detail query and the line
- Note: prisma/schema.prisma is read-only context (column already exists); no schema change.
- Done when: receiving page test: the receipt line reads "Bypass approved <date> by <name>".

## 03.07 Jargon in purchasing ("canonical units", "Bypass approved", "predates verified approval")

- Source ids: authcode.md S6
- Size: S
- Edits: `src/lib/pharmacy/receiving.ts`, `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [S6] Jargon in purchasing ("canonical units", "Bypass approved", "predates verified approval"): src/lib/pharmacy/receiving.ts:615 and 624 ("Ordered N canonical units"); receiving/page.tsx:1851, 1988, 1993
- Fix (as written):
  - [S6] Replace with plain words ("units", "Approved without an order", etc.)
- Done when: receiving tests: "Ordered N units" and "Approved without an order" strings; none of the old phrases remain.

## 03.08 Goods in offers an unassigned branch then shows a load failure

- Source ids: perm.md 9
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [9] Goods in offers an unassigned branch then shows a load failure: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:187 (`resolveBranch(workspace.branches, ...)` unfiltered); the fixed pattern is in returns/page.tsx:146-160 and reorder/page.tsx:123 (`reachableBranchIds`, `UnassignedBranchState`)
- Fix (as written):
  - [9] Copy the `reachableBranchIds` filter and unassigned state from returns/page.tsx
- Done when: receiving page test: a user assigned only to branch B sees only B; an unassigned branch shows the UnassignedBranchState.

## 03.09 Purchasing asks "Choose a branch" again on every tab

- Source ids: v2.md 7
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/_lib/console.ts`, `src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx`, `src/app/(app)/pharmacy/purchasing/_components/branch-scope.tsx`
- Defect and evidence:
  - [7] Purchasing asks "Choose a branch" again on every tab; four different branch pickers: `purchasing/_lib/console.ts:30-40` (`PURCHASING_TABS` hrefs are fixed paths with no `?branch=`); `purchasing/_components/console-chrome.tsx:53-66` renders them as-is; `purchasing/_components/branch-scope.tsx:125-146` shows the tiles
- Fix (as written):
  - [7] Build tab hrefs with the active `branch` query value (pass `branchId` to `PurchasingTabs`); optionally unify the picker
- Done when: console-chrome test: tab hrefs carry the active `branch` query value.

## 03.10 Purchasing "Returns & claims" tab shown to roles it refuses; no-access card in system language

- Source ids: perm.md 4, v2.md 4
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/_lib/console.ts`, `src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx`
- Defect and evidence:
  - [4] Purchasing tab "Returns & claims" shown but refuses Manager and Procurement; wrong title: src/app/(app)/pharmacy/purchasing/_lib/console.ts:36 (tab for all; only brand-mix is filtered, `onlyWith`); title src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx:127 ("You do not have purchasing access") with "surface" sentence :140; gate returns/page.tsx:111-133
  - [4] Cashier "no access" messages are system language with no next step: `purchasing/_components/console-chrome.tsx:119-145` (card text "restricted to users with the procurement capability", "surface itself is closed to your role", no link)
- Fix (as written):
  - [4] Add an `onlyWith: 'returns'` tab filter (same pattern as brand mix) and give the financial-access refusal its own title
  - [4] One shared "You cannot open X. Ask the owner." card with a link back to the Counter
- Note: perm:4 names PR 2413 only as "if it widens reports:financial"; this fix does not widen it. Write the wording inline; the shared card component is created in pack 12.
- Done when: console tests: Returns tab is filtered with `onlyWith: 'returns'`; the financial-access refusal has its own title; the card reads "You cannot open Purchasing. Ask the owner." with a Counter link.

## 03.11 Scan refusals show barcode jargon on Goods in

- Source ids: code-audit.md C-04
- Size: M
- Edits: `gs1-datamatrix.ts`, `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [C-04] Refusals shown as code words or barcode jargon: gs1-datamatrix.ts:152,292,318 ... `src/app/(app)/pharmacy/purchasing/receiving/page.tsx:2225` (`({scan.reason})`)
- Fix (as written):
  - [C-04] reword the 11 scan sentences
- Note: Other files named in C-04 (break-pack, customer ordering, pharmacist queue) are in packs 09, 10 and 05.
- Done when: gs1-datamatrix test: each scan failure maps to one plain sentence; receiving page no longer prints `scan.reason`.

## 03.12 Purchasing forms use the browser's plain dropdowns; the medicine/pack list is a 398-option select

- Source ids: stock.md S22, v2.md 6
- Size: M
- Edits: `src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx`, `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`
- Defect and evidence:
  - [S22] Purchasing forms use the browser's plain dropdowns: src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx:180 (`<select>`); src/app/(app)/pharmacy/purchasing/receiving/page.tsx:985 (raw `<option>`)
  - [6] Very long lists and dropdowns with no search or pages: Open: `purchasing/_components/form-controls.tsx:141-171` plain `<select>` of all medicine-and-pack options, documented as DEV-1001 native exception
- Fix (as written):
  - [S22] Swap the SelectField internals for the shared Studio select; give the medicine list type-to-filter.
  - [6] Replace the orders-page medicine/pack `<select>` with a searchable picker that keeps the scanner/OCR contract noted at form-controls.tsx:141-143
- Note: Make the change inside form-controls.tsx (shared SelectField); do not edit the purchasing orders page (pack 05 owns it).
- Done when: form-controls test: SelectField renders the shared Studio select and the medicine/pack list filters on typing while scanner/OCR input still selects.
