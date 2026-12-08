# Pack 08: Inventory screen fixes, daily procedures for the one-pharmacist shop, and counter-computer screen

MIGRATION: yes

Items: 11 (M-sized: 3)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `prisma/migrations/<new>_backfill_pharmacist_cashier_sop_grants/migration.sql`
- `src/app/(app)/audit-logs/page.tsx`
- `src/app/(app)/hr/page.tsx`
- `src/app/(app)/pharmacy/inventory/page.tsx`
- `src/app/(app)/team/stats/page.tsx`
- `src/components/pharmacy/counter-computers.tsx`
- `src/components/ui/section-card.tsx`
- `src/lib/pharmacy/action-error-message.ts`
- `src/lib/pharmacy/inventory-lot-page.ts`
- `src/lib/vertical-catalog.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 08.01 Recalled stock still counted "Available"

- Source ids: stock.md S05
- Size: S
- Edits: `src/lib/pharmacy/inventory-lot-page.ts`, `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [S05] Recall: closing makes stock sellable again; recalled stock still counted "Available": Part 2 OPEN: src/lib/pharmacy/inventory-lot-page.ts:355-359 (sellable total is every AVAILABLE balance not past expiry, with no check of batch state) and src/app/(app)/pharmacy/inventory/page.tsx:541
- Fix (as written):
  - [S05] Leave recalled-batch units out of "Available units" and count them in "Held units" with a red status.
- Done when: inventory-lot-page test: units on a recalled batch are in "Held units" with a red status and not in "Available units".

## 08.02 Single-handed shop: the "Pharmacist and cashier" role has no daily Procedures

- Source ids: perm.md 17
- Size: S
- Edits: `src/lib/vertical-catalog.ts`, `prisma/migrations/<new>_backfill_pharmacist_cashier_sop_grants/migration.sql`
- Defect and evidence:
  - [17] "Pharmacist and cashier" role has no Procedures: src/lib/vertical-catalog.ts:1092-1100 (`PHARMACY_SOP_TEMPLATE_GRANTS` has no `pharmacist-cashier`)
- Fix (as written):
  - [17] Add `'pharmacist-cashier': ['sop:complete', 'sop:verify']`
- Note: MIGRATION: data backfill only (no schema change). Decision "which sop grants" is small; use the suggested pharmacist set written in the fix.
- Done when: vertical-catalog test: `PHARMACY_SOP_TEMPLATE_GRANTS["pharmacist-cashier"]` equals [sop:complete, sop:verify]; migration test: existing pharmacist-cashier roles gain the two grants once and are not duplicated.

## 08.03 Inventory page: write-off form shown to a person without stock rights

- Source ids: authcode.md S5
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [S5] Write-off form shown to a person without stock rights; refuses only after filling: src/app/(app)/pharmacy/inventory/page.tsx:1593-1596 (form shown on `hasWriteOffStock` and witnesses only); `hasInventoryAccess` (page.tsx:145) is used only after submit (761, 868)
- Fix (as written):
  - [S5] Check inventory access on render and show one plain line instead of the form
- Done when: inventory page test: a user without inventory access sees one plain line instead of the write-off form.

## 08.04 Inventory screen answers most refusals with the same two sentences

- Source ids: stock.md S13
- Size: M
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`, `src/lib/pharmacy/action-error-message.ts`
- Defect and evidence:
  - [S13] Inventory screen answers every refusal with the same two sentences: src/app/(app)/pharmacy/inventory/page.tsx:857 ("Inventory action completed.") and :865-880 (only release-batch, recall reach, ack-recall and release-quarantine have their own sentences; count co-authorize, transfer-off and issue-recall by a non-safety role fall to src/lib/pharmacy/action-error-message.ts:4 generic text)
- Fix (as written):
  - [S13] Map those three refusals to their own sentences, and hide or disable forms the role can never use.
- Done when: inventory page test: count co-authorize, transfer-off and issue-recall refusals each show their own sentence; forms the role can never use are hidden or disabled.

## 08.05 Count approver cannot see medicine, counter, expected/counted or the sign of the variance

- Source ids: stock.md S14
- Size: M
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [S14] Count approver cannot see medicine, counter, expected/counted, or the sign of the variance: src/app/(app)/pharmacy/inventory/page.tsx:1437-1441 (shows "N frozen line", date, and the sum of absolute variances)
- Fix (as written):
  - [S14] Show medicine, batch, shelf, who counted, expected and counted, and a signed variance on each count row.
- Done when: inventory page test: each count row shows medicine, batch, shelf, who counted, expected, counted and a signed variance.

## 08.06 Inventory shows a working "Allocate transfer" form while transfers are switched off

- Source ids: v2.md 8
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [8] Inventory shows a working "Allocate transfer" form while Transfers says transfers are off: `inventory/page.tsx:1760-1795` form shown when `hasAvailableStock && destinationLocations.length`; the switch is read only at `inventory/transfers/page.tsx:328,382`, never on the Inventory page
- Fix (as written):
  - [8] Read the branch-transfers switch on the Inventory page and show the same "switched off" notice instead of the form
- Note: inventory/transfers/page.tsx is read-only context.
- Done when: inventory page test: with the branch-transfers switch off, the "switched off" notice shows instead of the form.

## 08.07 Near-expiry heading squeezed to five lines on a phone

- Source ids: v2.md 5
- Size: S
- Edits: `src/components/ui/section-card.tsx`, `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [5] Inventory count and write-off forms overflow at 375px; Near-expiry heading squeezed: Open: `src/components/ui/section-card.tsx:70` actions slot is `shrink-0` in a non-wrapping row, used at `inventory/page.tsx:1978-1996`; `inventory/page.tsx:1999` grid has no `min-w-0`
- Fix (as written):
  - [5] Let the SectionCard actions wrap below the title on narrow screens (`flex-wrap`, drop `shrink-0` below `sm`)
- Done when: section-card test: the actions slot wraps below the title below `sm`; inventory grid has `min-w-0`.

## 08.08 Inventory controls are below 44 px (plain Input)

- Source ids: v2.md 12
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [12] Buttons and boxes 28-32px, below 44px; field shapes differ: `inventory/page.tsx:1399,1403,1725+` plain `<Input>` (the page's own `inputClass` at :100-101 is 44px but not used on these)
- Fix (as written):
  - [12] Use `size="touch"` and `min-h-11` on those controls (or raise the default for form contexts)
- Note: Shared button/input default change is excluded (design decision, see C-10). Expiry-board and regulatory parts of v2:12 are in packs 09 and 11.
- Done when: inventory page test: the listed inputs carry `min-h-11`.

## 08.09 Work between 00:00 and 05:00 shows yesterday's date on the Inventory screen

- Source ids: code-audit.md C-18
- Size: S
- Edits: `src/app/(app)/pharmacy/inventory/page.tsx`
- Defect and evidence:
  - [C-18] Work between 00:00 and 05:00 shows yesterday's date on stock and purchasing screens: `src/app/(app)/pharmacy/inventory/page.tsx:112-113` (`Intl.DateTimeFormat('en-PK', {dateStyle})` with no timeZone)
- Fix (as written):
  - [C-18] Pass the workspace time zone into those formatters
- Note: Other formatters/file names from C-18 are in pack 09.
- Done when: inventory page test: at 02:00 PKT the date formatter prints today in the workspace zone.

## 08.10 Auditor and non-owners are silently bounced to the dashboard (refusal panel only)

- Source ids: perm.md 7
- Size: S
- Edits: `src/app/(app)/audit-logs/page.tsx`, `src/app/(app)/hr/page.tsx`, `src/app/(app)/team/stats/page.tsx`
- Defect and evidence:
  - [7] Auditor has no audit log; silent bounce to dashboard (also /hr, /team/stats): src/app/(app)/audit-logs/page.tsx:15-17 (`role !== 'ADMIN'` then redirect); same silent redirect in hr/page.tsx:13 and team/stats/page.tsx:13
- Fix (as written):
  - [7] Replace the redirect with a plain refusal panel
- Note: Panel only. Whether the Auditor may read the log is an owner question. These are shared workspace pages: keep behaviour for non-pharmacy tenants unchanged.
- Done when: page tests: a non-owner sees a plain refusal panel on /audit-logs, /hr and /team/stats and is not redirected.

## 08.11 Counter computers screen: engineer wording and dates in the browser clock

- Source ids: v3.md V3-08, v3.md V3-12
- Size: M
- Edits: `src/components/pharmacy/counter-computers.tsx`
- Defect and evidence:
  - [V3-08] Counter computers and Printer settings in engineer's words: src/components/pharmacy/counter-computers.tsx:59 (`toLocaleString()` with seconds), :763-767 ("rotated from the computer that holds it", "Revoking from another computer: ..."). Printer part partly fixed: print-bridges.tsx:258,270-271 now plain help text
  - [V3-12] Dates written five ways: src/components/pharmacy/counter-computers.tsx:59 `date.toLocaleString()` (browser clock/style, not pharmacy zone)
- Fix (as written):
  - [V3-08] Short plain statements with the technical paragraph behind a "More detail" disclosure; format dates in the pharmacy zone
  - [V3-12] Shared pharmacy-timezone date formatter; apply to counter-computers, khata, day close, prescriptions register
- Note: Dates on khata, day close and the prescription register are handled only where their own pack lists them.
- Done when: counter-computers test: date shown with the pharmacy time zone; technical paragraph sits behind "More detail"; no "rotated from the computer that holds it" text.
