# Pack 10: Medicine and stock import screens, customer orders and refills

MIGRATION: no

Items: 11 (M-sized: 3)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/inventory/imports/page.tsx`
- `src/app/(app)/pharmacy/medicines/page.tsx`
- `src/components/pharmacy/customer-ordering-console.tsx`
- `src/components/pharmacy/customer-portal-panel.tsx`
- `src/components/pharmacy/medicine-import-template.tsx`
- `src/components/pharmacy/medicine-reference-workbench.tsx`
- `src/components/pharmacy/medicines/price-notices.tsx`
- `src/components/pharmacy/owner-import-wizard.tsx`
- `src/components/pharmacy/refill-program-console.tsx`
- `src/components/pharmacy/staged-medicine-catalogue.tsx`
- `src/components/pharmacy/staged-review-display.ts`
- `src/lib/pharmacy/migration/import-template.ts`
- `src/lib/pharmacy/migration/owner-import.ts`
- `src/server/routers/pharmacy-ordering.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 10.01 Opening import: message-only fixes (trading branch, per-column cost message, expired stock)

- Source ids: stock.md S01, stock.md S02, stock.md S03
- Size: M
- Edits: `src/lib/pharmacy/migration/owner-import.ts`, `src/components/pharmacy/owner-import-wizard.tsx`
- Defect and evidence:
  - [S01] Opening import closed for a branch that has already sold; the screen says so only after the dry run: src/lib/pharmacy/migration/owner-import.ts:133-147 (any non-OPENING movement beyond the import's own recall adjustments blocks the whole file); src/components/pharmacy/owner-import-wizard.tsx:214 (step 1 still shows only the general "Complete opening imports before sales..." advice)
  - [S02] Opening file refused when cost has more than 2 decimals; one message for MRP and cost: src/lib/pharmacy/migration/owner-import.ts:190-201 (regex `\d{1,2}` for both; one shared message)
  - [S03] Stock that has already expired cannot be recorded at opening: src/lib/pharmacy/migration/owner-import.ts:186-189 (`expiresAt <= now` is a row error; the message still says "leave it blank")
- Fix (as written):
  - [S01] or, on step 1, check the branch and say "this branch has started trading" with a link to Goods in. Making the "Use inventory receiving" text a link is the cheapest part.
  - [S02] Split the message per column.
  - [S03] or at least change the message to say where expired stock is recorded and stop suggesting a blank date
- Note: Messages only. Allowing a top-up on a trading branch, 4-decimal cost and booking expired stock at opening are owner questions (see INDEX).
- Done when: owner-import tests: step 1 says "this branch has started trading" with a link to Goods in; the MRP and cost errors have separate sentences; the expired-date error no longer says "leave it blank".

## 10.02 Medicine import promises opening stock it does not load

- Source ids: stock.md S08
- Size: S
- Edits: `src/components/pharmacy/medicine-import-template.tsx`, `src/lib/pharmacy/migration/import-template.ts`, `src/components/pharmacy/staged-medicine-catalogue.tsx`
- Defect and evidence:
  - [S08] Medicine import asks for opening quantity, batch and expiry, then none of it becomes stock: src/components/pharmacy/medicine-import-template.tsx:47 ("with prices, pack size and opening stock"); src/lib/pharmacy/migration/import-template.ts:135 (note does not say stock is not loaded); src/components/pharmacy/staged-medicine-catalogue.tsx:453 ("Staged quantity - not stock")
- Fix (as written):
  - [S08] Smallest fix: reword the template text and the note to "stock is loaded in a second step, Import opening stock" with a link.
- Note: Wording only; turning staged quantities into an opening file is an owner question.
- Done when: template and note tests: text says "stock is loaded in a second step, Import opening stock" with a link.

## 10.03 Staged medicine list still says "cannot be sold" after creation; file hash and mapping code shown

- Source ids: stock.md S09, v2.md 2
- Size: M
- Edits: `src/components/pharmacy/staged-review-display.ts`, `src/components/pharmacy/staged-medicine-catalogue.tsx`
- Defect and evidence:
  - [S09] Staged medicine list still says "waiting for review... cannot be sold" after creation; "Not supplied as text" five times: src/components/pharmacy/staged-review-display.ts:6-8 (intro does say "Stock is not added by this step", but still reads the same after creation); :36 and src/components/pharmacy/staged-medicine-catalogue.tsx:475 ("Not supplied as text"); :451 "Natural key preview"
  - [2] Import screen says "cannot be sold" next to "ALL MEDICINES CREATED"; file hash and mapping code shown: `src/components/pharmacy/staged-review-display.ts:6-16` (`STAGED_LIST_BASE` always says "cannot be sold"; the choice depends only on `canCreate`); `staged-medicine-catalogue.tsx:256` (intro), `:265` (`SHA256 {contentHash}` and profiler version shown), `:320` (heading "All open exceptions in this batch")
- Fix (as written):
  - [S09] After creation, replace the intro with "N medicines created; stock not added yet" plus a link to Import opening stock. Map the template's column names so values are shown instead of "Not supplied as text".
  - [2] Pick the intro from whether creation has finished; hide hash and profiler version behind the existing row-detail view; rename the heading
- Done when: staged-review-display test: after creation the intro reads "N medicines created; stock not added yet" with a link; hash and profiler version are behind row detail; "Not supplied as text" replaced by mapped values.

## 10.04 "Imported stock" page shows "Unknown" quantities and database ids

- Source ids: stock.md S10
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/imports/page.tsx`
- Defect and evidence:
  - [S10] "Imported stock" page shows "Unknown" for every quantity and prints database ids: src/app/(app)/pharmacy/inventory/imports/page.tsx:151, :154, :157 ("Unknown"), :160-163 (Source, Import batch, Row ID printed)
- Fix (as written):
  - [S10] Read the quantity from the template-named columns or from the staged value; remove the id lines.
- Done when: imports page test: quantity comes from the template-named columns or staged value; no Source, Import batch or Row ID lines.

## 10.05 Cashier "no access" messages on medicine and price screens are system language with no next step

- Source ids: v2.md 4
- Size: S
- Edits: `src/app/(app)/pharmacy/medicines/page.tsx`, `src/components/pharmacy/medicines/price-notices.tsx`, `src/components/pharmacy/staged-medicine-catalogue.tsx`
- Defect and evidence:
  - [4] Cashier "no access" messages are system language with no next step: `medicines/page.tsx:53-60` (title "Medicine reference connectors", no link) ... `medicines/price-notices.tsx:112` ("Price review permission required"); `staged-medicine-catalogue.tsx:143`
- Fix (as written):
  - [4] One shared "You cannot open X. Ask the owner." card with a link back to the Counter
- Note: Write the wording inline; the shared card component is created in pack 12. medicines/price-notices.tsx path as cited.
- Done when: component tests: each card reads "You cannot open X. Ask the owner." with a Counter link.

## 10.06 Table heading styles differ on price notices and staged list

- Source ids: v2.md 15
- Size: S
- Edits: `src/components/pharmacy/medicines/price-notices.tsx`, `src/components/pharmacy/staged-medicine-catalogue.tsx`
- Defect and evidence:
  - [15] Small layout slips against the Studio contract: table heading styles in `price-notices.tsx` and `staged-medicine-catalogue.tsx:~340`
- Fix (as written):
  - [15] use the muted table heading style
- Done when: component tests: both tables use the muted heading style.

## 10.07 Second-branch-only staff open Refill program and Customer orders on a branch they cannot use

- Source ids: perm.md 1, perm.md 2
- Size: S
- Edits: `src/server/routers/pharmacy-ordering.ts`, `src/components/pharmacy/refill-program-console.tsx`, `src/components/pharmacy/customer-ordering-console.tsx`
- Defect and evidence:
  - [1] Second-branch-only cashier cannot open Refill program: src/components/pharmacy/refill-program-console.tsx:106 (`branches[0]` default) and :148-154 (refusal replaces picker); src/server/routers/pharmacy-ordering.ts:303-320 (`branches` returns every active branch)
  - [2] Customer orders opens on another branch, shows its stock and prices: src/components/pharmacy/customer-ordering-console.tsx:228 (`selectedBranchId || branches[0]?.id`); same unfiltered query pharmacy-ordering.ts:303-320
- Fix (as written):
  - [1] Offer only the caller's assigned branches (server `branches` for staff, using the helper near pharmacy-ordering.ts:158, or filter in the console) and default to the first assigned one; keep the picker visible on a refusal
  - [2] Same fix as 1 (one shared change to the staff branch list); say "not assigned to this branch" if forced
- Done when: pharmacy-ordering router test: `branches` for staff returns only assigned branches; consoles default to the first assigned one and keep the picker visible on refusal.

## 10.08 Customer orders and refills say "nothing here" when the load failed

- Source ids: code-audit.md C-11
- Size: S
- Edits: `src/components/pharmacy/customer-ordering-console.tsx`, `src/components/pharmacy/refill-program-console.tsx`
- Defect and evidence:
  - [C-11] Customer orders and refills say "nothing here" when the load failed: Improved: customer-ordering-console.tsx:409-422 (catalogue error + retry), customer-portal-panel.tsx:206-209 and refill-program-console.tsx:236-239 (error text). Still open: customer-ordering-console.tsx:226 and :234-240 (`staffQueue` with `retry:false`; failure falls to `staff` false), :489-492 ("You have not placed an order yet."); no `branchesQuery.isError` handling at customer-ordering-console.tsx:226-228 or refill-program-console.tsx:230-243 (a failed branch list reads as "No refill subscriptions")
- Fix (as written):
  - [C-11] Branch on `isError` for branches, staffQueue and mine: "could not be loaded, nothing was changed" + Try again; keep the staff heading
- Done when: console tests: failed branches/staffQueue/mine queries show "could not be loaded, nothing was changed" plus Try again.

## 10.09 One-tap 28 px Reject / Confirm payment / Skip cycle with no "are you sure"

- Source ids: code-audit.md C-09
- Size: M
- Edits: `src/components/pharmacy/customer-portal-panel.tsx`, `src/components/pharmacy/refill-program-console.tsx`, `src/components/pharmacy/medicine-reference-workbench.tsx`
- Defect and evidence:
  - [C-09] 28px one-tap Reject / Confirm payment / Skip cycle with no "are you sure": customer-portal-panel.tsx:251-269 (size sm, `onClick={() => act(request,'REJECT')}`, no confirm); refill-program-console.tsx:348-441 (7 size sm buttons; :387 Skip cycle acts at once); medicine-reference-workbench.tsx:899-919 (Reject acts at once); button.tsx:27 (`sm: h-7`)
- Fix (as written):
  - [C-09] Add a confirm step for portal Reject; use `size="touch"` on these row actions
- Note: Shared button.tsx is read-only context. Paths as cited (locate by name).
- Done when: component tests: portal Reject needs a confirm step; the listed row actions use `size="touch"`.

## 10.10 Customer orders: "1 PACKS"

- Source ids: v3.md V3-15
- Size: S
- Edits: `src/components/pharmacy/customer-ordering-console.tsx`
- Defect and evidence:
  - [V3-15] Small layout and grammar slips: "1 PACKS": customer-ordering-console.tsx:442 (`${availablePacks} packs`, no singular). Fixed: "(1 events)" now pluralised, branch-comparison/page.tsx:171-172. Prescription register column crowding, controlled-register phone card omissions, Marketing branch name cut: need a running app
- Fix (as written):
  - [V3-15] Singularise the pack label; check the table gap at 375
- Done when: customer-ordering-console test: 1 pack reads "1 pack".

## 10.11 Customer-order refusals pass raw codes through

- Source ids: code-audit.md C-04
- Size: S
- Edits: `src/components/pharmacy/customer-ordering-console.tsx`
- Defect and evidence:
  - [C-04] Refusals shown as code words or barcode jargon: customer-ordering-console.tsx:26-38 (7 reasons mapped, others pass through)
- Fix (as written):
  - [C-04] give the 5 break-pack reasons and 6 order codes a sentence
- Done when: customer-ordering-console test: every order reason code has a sentence; unknown codes fall back to a plain generic line.
