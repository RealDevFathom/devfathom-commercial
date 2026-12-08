# Pack 01: Accounts reports open on the right day, show names instead of codes, and read well on a phone

MIGRATION: no

Items: 10 (M-sized: 2)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/accounts/account-activity-bridge/page.tsx`
- `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`
- `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx`
- `src/app/(app)/pharmacy/accounts/branch-picker.tsx`
- `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx`
- `src/app/(app)/pharmacy/accounts/journal-entry-lookup/page.tsx`
- `src/app/(app)/pharmacy/accounts/journal-evidence-export/page.tsx`
- `src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx`
- `src/app/(app)/pharmacy/accounts/profit-loss/page.tsx`
- `src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx`
- `src/lib/pharmacy/accounts/liquidity-kpi.ts`
- `src/server/routers/pharmacy-finance.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 01.01 Balance sheet opens empty on a day with sales (today left out)

- Source ids: v1.md 1, money.md 7
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx`, `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`
- Defect and evidence:
  - [1] Balance sheet opens empty on a day with sales (cutoff = today, exclusive): `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx:87-95` (default `today`); `balance-sheet-report.tsx:47` (cutoff = start of picked day)
  - [7] Some screens open with today left out (margin comparison, Balance sheet): `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx:77-85` (default cutoff = today). `balance-sheet-report.tsx:83` and `:91` say "exclusive cutoff / before".
- Fix (as written):
  - [1] Default the cutoff to tomorrow (`pharmacyCalendarDayOffset(tz, 1)`, as Finance and P&L do), or relabel the field "As at end of day" and add one day inside the report
  - [7] Default to tomorrow's start (the end of today), or label it "up to the end of yesterday".
- Note: The margin-comparison half of money:7 is item 1 of pack 02.
- Done when: balance-sheet page test: default cutoff is the start of tomorrow in the workspace zone, and a sale made today shows in the report; label no longer says "exclusive".

## 01.02 Balance sheet never names the branch and has no picker

- Source ids: v1.md 2
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`, `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx`, `src/app/(app)/pharmacy/accounts/branch-picker.tsx`
- Defect and evidence:
  - [2] Balance sheet never names the branch and has no picker: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:77` (hidden branch input only); `page.tsx:56-57` silently takes `branches[0]`
- Fix (as written):
  - [2] Put the branch name in the page header and use the shared `BranchSelect` plus `loadBranchOptions()` from `src/app/(app)/pharmacy/accounts/branch-picker.tsx` in the form
- Done when: balance-sheet page test: branch name appears in the header and the shared BranchSelect lists only the caller's branches.

## 01.03 Accounts screens write money without commas or in different styles (this pack's screens)

- Source ids: money.md 8, v1.md 18
- Size: M
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`, `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx`, `src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx`, `src/app/(app)/pharmacy/accounts/journal-entry-lookup/page.tsx`, `src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx`
- Defect and evidence:
  - [8] Money is written six different ways (commas, currency, "Rs", "currency not confirmed"): `accounts/cash-flow/page.tsx:25-28` ... `accounts/journal-entry-lookup/page.tsx:253`, `accounts/liquidity-kpi/page.tsx:193`
  - [18] No thousands separators; three currency styles; mixed date styles: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:19-25` own formatter, no separators; same pattern `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:26-29`, `src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx:75-78`. Lookup page does use `formatMinor` with "Rs" (`journal-entry-lookup/page.tsx:258`)
- Fix (as written):
  - [8] Make one shared money formatter (en-PK, commas, two decimals, "PKR") and use it on every screen above.
  - [18] Replace the local `money` helpers with the shared `formatMinor`
- Note: Scope: only the five screens in this pack (other packs convert their own screens). Use the existing shared `formatMinor`; the owner choice "Rs vs PKR" is small, so keep the prefix the shared formatter already prints and do not edit the formatter itself. The Inventory-page part of money:8 is left out because the Inventory topic belongs to PR 2412.
- Done when: one test per screen (or one shared snapshot) proving 3129564.78 renders with commas and two decimals via the shared formatter; no local `money` helper left in these five files.

## 01.04 Accounting screens show account codes and internal status words instead of plain names

- Source ids: money.md 9, v1.md 10
- Size: M
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`, `src/app/(app)/pharmacy/accounts/account-activity-bridge/page.tsx`, `src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx`, `src/app/(app)/pharmacy/accounts/journal-entry-lookup/page.tsx`, `src/server/routers/pharmacy-finance.ts`
- Defect and evidence:
  - [9] Accounting screens show internal code names: `pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:149-154` prints `account.accountCode` raw, although `src/lib/finance/account-labels.ts:5-26` has plain names (used only by general-journal and trial-balance-control). ... `server/routers/pharmacy-finance.ts:203` still returns `posted_entries_only`. `liquidity-kpi/page.tsx:159` still has the `NO_RECORDED_LIABILITIES` case.
  - [10] Codes and internal IDs shown to staff: account codes in capitals `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:148`, `journal-entry-lookup/page.tsx:319`, `account-activity-bridge/page.tsx:209,252`
- Fix (as written):
  - [9] Run `financeAccountLabel()` on balance sheet, account activity and cash coverage. ... Reword the status and source strings.
  - [10] reuse the trial balance's account-name map for balance sheet, lookup and activity
- Note: The Day close raw tender-type half of money:9 is in pack 06.
- Done when: test per screen: a CASH_ON_HAND-style account code renders as its plain name via `financeAccountLabel()`; `posted_entries_only` and `NO_RECORDED_LIABILITIES` never appear as raw words.

## 01.05 Cash coverage CSV is in paisa under technical column names

- Source ids: money.md 10
- Size: S
- Edits: `src/lib/pharmacy/accounts/liquidity-kpi.ts`
- Defect and evidence:
  - [10] Cash coverage CSV in paisa under technical column names: `src/lib/pharmacy/accounts/liquidity-kpi.ts:167-195` (`liquidityKpiCsv` writes `row.cashMinor` etc. under the `*_minor` headers `:160-164`).
- Fix (as written):
  - [10] Add rupee columns with plain headings, or convert the amounts.
- Done when: liquidity-kpi.ts unit test: the CSV has rupee columns with plain headings (or converted amounts) and no `*_minor` header.

## 01.06 Journal entry lookup shows raw branch, entry, line and source ids

- Source ids: v1.md 5, v1.md 10
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/journal-entry-lookup/page.tsx`
- Defect and evidence:
  - [5] Journal entry lookup shows paisa ("30000"), raw IDs, no link from journal row: Still open: `page.tsx:289` shows the raw branch ID, `:276` raw source kind and ID, `:319` raw line ID, `:271` raw entry ID
  - [10] Codes and internal IDs shown to staff: branch ID `journal-entry-lookup/page.tsx:289`
- Fix (as written):
  - [5] Show the branch name (look it up from `loadBranchOptions`), translate the source kind with `financeEntryDescription`
- Note: The "Look up this entry" link from the Finance side is item 3 of pack 02.
- Done when: journal-entry-lookup page test: branch name (not id) and translated source kind render; no raw id string in the DOM.

## 01.07 Statement date fields do not say the 92-day limit

- Source ids: v1.md 8
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/profit-loss/page.tsx`, `src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx`, `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx`, `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx`
- Defect and evidence:
  - [8] No statement can cover more than 92 days; limit not stated next to the date fields: Not stated beside the fields on P&L (`src/app/(app)/pharmacy/accounts/profit-loss/page.tsx:123-130`), trial balance (`src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx:102-115`), cash flow (`src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:165-172`); only stated after a failure (`profit-loss/page.tsx:83`, `cash-flow/page.tsx:119`)
- Fix (as written):
  - [8] Smallest: add "Up to 92 days" help text under the date fields on P&L, trial balance, cash flow, balance sheet.
- Note: Help text only. The yearly statement is an owner question (see INDEX).
- Done when: page tests: help text "Up to 92 days" is rendered under the date fields on each listed statement; the server limit is unchanged.

## 01.08 Journal evidence export says "Some entries are missing" on a normal second page

- Source ids: v1.md 12
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/journal-evidence-export/page.tsx`
- Defect and evidence:
  - [12] "Some entries are missing" when it only means a second page: `src/app/(app)/pharmacy/accounts/journal-evidence-export/page.tsx:247` (`partial` prints "Some entries are missing"); `:214-222` page-number box instead of Next
- Fix (as written):
  - [12] Say "Showing 1 to 25 of 47. Go to page 2 for the rest" using `coverage.rowsOnPage` and `totalEntryCount`; add Previous/Next links
- Done when: journal-evidence-export page test: page 1 of 2 reads "Showing 1 to 25 of 47. Go to page 2 for the rest" with Previous/Next links; "Some entries are missing" is gone.

## 01.09 Date boxes on Accounts pages are shorter than 44 px

- Source ids: v1.md 16
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`, `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx`, `src/app/(app)/pharmacy/accounts/account-activity-bridge/page.tsx`
- Defect and evidence:
  - [16] Many controls shorter than 44 px: Still 32 px: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:80` date box, `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:167,171` date boxes, `account-activity-bridge/page.tsx:214`
- Fix (as written):
  - [16] Add `size="touch"` to those buttons and `className="min-h-11"` to those inputs (do not change shared defaults)
- Note: Finance-page buttons are item 7 of pack 02.
- Done when: component tests assert `min-h-11` on the listed date inputs and `size="touch"` on the bridge button; shared defaults untouched.

## 01.10 Balance sheet amounts run off-screen on a phone

- Source ids: v1.md 19
- Size: S
- Edits: `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`
- Defect and evidence:
  - [19] Money columns off-screen on a phone: OPEN: balance sheet is still the 4-column table only (`balance-sheet-report.tsx:124-160`)
- Fix (as written):
  - [19] Hide "Normal side" below `sm` and show the amount directly under the name in the balance sheet (same card pattern as the trial balance)
- Note: Finance margin tables are item 10 of pack 02.
- Done when: balance-sheet-report test at a 375 px render path: "Normal side" hidden below `sm` and the amount shown under the name.
