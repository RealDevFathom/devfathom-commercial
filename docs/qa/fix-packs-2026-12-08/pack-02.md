# Pack 02: Finance page: margin comparison, section order, and clearer labels

MIGRATION: no

Items: 10 (M-sized: 2)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/finance/financial-statements.tsx`
- `src/app/(app)/pharmacy/finance/ledger-reports.tsx`
- `src/app/(app)/pharmacy/finance/margin-comparison.tsx`
- `src/app/(app)/pharmacy/finance/page.tsx`
- `src/components/pharmacy/counter/day-end-hour-panel.tsx`
- `src/components/pharmacy/counter/manual-payment-settings-panel.tsx`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 02.01 Margin comparison shows all zeros and "-0.00" (period ends today, rest of page ends tomorrow)

- Source ids: v1.md 6, money.md 7
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/margin-comparison.tsx`
- Defect and evidence:
  - [6] Margin comparison shows all zeros (ends today, rest of page ends tomorrow); "-0.00": `src/app/(app)/pharmacy/finance/margin-comparison.tsx:167-168` (`toDate = pharmacyBusinessDay(clock)`) versus `src/app/(app)/pharmacy/finance/page.tsx:331` (`ledgerTo` = +1 day); `margin-comparison.tsx:24-25` and `:45-51` (`-report.discountDeltaMinor` gives `-0` and a "-0.00" string); `:75-85` still renders the table of zeros
  - [7] Some screens open with today left out (margin comparison, Balance sheet): `src/app/(app)/pharmacy/finance/margin-comparison.tsx:166-180` (`toDate` = today, `dayStart(toDate)` is exclusive, so today is excluded).
- Fix (as written):
  - [6] Default `toDate` to `pharmacyBusinessDayOffset(clock, 1)`; normalise `-0` to 0 in `money()`; replace the all-zero table with one "No sales in either period" line
- Done when: margin-comparison test: default `toDate` is the end of today; `-0` renders "0.00"; a period with no sales shows one "No sales in either period" line.

## 02.02 Finance screens write money without commas or with "(currency not confirmed)"

- Source ids: money.md 8
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/financial-statements.tsx`, `src/app/(app)/pharmacy/finance/margin-comparison.tsx`
- Defect and evidence:
  - [8] Money is written six different ways (commas, currency, "Rs", "currency not confirmed"): Separate formatters with no commas: `finance/financial-statements.tsx:18-22` ... `finance/margin-comparison.tsx:25`
- Fix (as written):
  - [8] Make one shared money formatter (en-PK, commas, two decimals, "PKR") and use it on every screen above.
- Note: Part of money:8 (M overall). Use the existing shared `formatMinor`; do not create a second formatter. Other screens in other packs.
- Done when: financial-statements and margin-comparison tests: 1234567.5 renders with commas and two decimals; "(currency not confirmed)" no longer appears.

## 02.03 No link from an opened journal row to the entry lookup

- Source ids: v1.md 5
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/financial-statements.tsx`
- Defect and evidence:
  - [5] Journal entry lookup shows paisa ("30000"), raw IDs, no link from journal row: no `journal-entry-lookup` link anywhere under `FIN` or `src/components`
- Fix (as written):
  - [5] add a "Look up this entry" link on the opened journal row in `src/app/(app)/pharmacy/finance/financial-statements.tsx`
- Done when: financial-statements test: an opened journal row renders a "Look up this entry" link to the lookup page with the entry id.

## 02.04 Finance is one very long page; branch switch is far down

- Source ids: v1.md 7
- Size: M
- Edits: `src/app/(app)/pharmacy/finance/page.tsx`
- Defect and evidence:
  - [7] Finance is one very long page; branch switch far down: `src/app/(app)/pharmacy/finance/page.tsx:347-421` (reports first), `:435` (Working branch card after them), `:465-469` (five settings panels), no tabs or anchors
- Fix (as written):
  - [7] Move the "Working branch" form directly under the `PageHeader` (or into its `actions`) and add a jump-link row to the sections; tabs would be the larger version
- Done when: finance page test: the "Working branch" form renders directly under the PageHeader and a jump-link row lists the sections.

## 02.05 Provider code, item id and "Enable RAAST" shown to staff on Finance

- Source ids: v1.md 10, code-audit.md C-02
- Size: M
- Edits: `src/app/(app)/pharmacy/finance/page.tsx`, `src/app/(app)/pharmacy/finance/ledger-reports.tsx`, `src/components/pharmacy/counter/manual-payment-settings-panel.tsx`
- Defect and evidence:
  - [10] Codes and internal IDs shown to staff: provider code `src/app/(app)/pharmacy/finance/page.tsx:527` (`tender.provider ?? 'Direct'` prints MANUAL_MERCHANT); item ID in table `src/app/(app)/pharmacy/finance/ledger-reports.tsx:663` (`${row.label} (${row.key})`) ... "Enable RAAST" `src/components/pharmacy/counter/manual-payment-settings-panel.tsx:81`
  - [C-02] Payment types shown as DB words (CASH, CREDIT, BANK_TRANSFER, JAZZCASH); khata called CREDIT: `src/app/(app)/pharmacy/finance/page.tsx:527` (raw provider)
- Fix (as written):
  - [10] Map provider through the existing tender label helper; drop `(${row.key})` ... "Enable {label(type)}"
- Note: Account-code and journal-lookup parts of v1:10 are items 4 and 6 of pack 01.
- Done when: finance page and ledger-reports tests: MANUAL_MERCHANT shows its tender label; no "(item-key)" suffix; settings panel reads "Enable Raast" via the label helper.

## 02.06 Tax profile asks for "Rate (0-1)"

- Source ids: v1.md 15
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/page.tsx`
- Defect and evidence:
  - [15] Tax profile asks for "Rate (0-1)": `src/app/(app)/pharmacy/finance/page.tsx:979-980` (label "Rate (0–1)", placeholder 0.18)
- Fix (as written):
  - [15] Relabel "Tax rate (%)", placeholder 18, divide by 100 in the `tax` action that builds `rules` (`src/app/(app)/pharmacy/finance/page.tsx:~290`); keep a test that 18 becomes 0.18
- Done when: finance page test: typing 18 in "Tax rate (%)" saves a rule with rate 0.18.

## 02.07 Finance buttons are 32 px, below 44 px

- Source ids: v1.md 16
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/page.tsx`
- Defect and evidence:
  - [16] Many controls shorter than 44 px: Finance inputs now `min-h-11` (`src/app/(app)/pharmacy/finance/page.tsx:481-996`), but buttons still default 32 px: `src/app/(app)/pharmacy/finance/page.tsx:460, 538, 651, 668, 704, 789, 857, 885, 934, 996` (no `size="touch"`).
- Fix (as written):
  - [16] Add `size="touch"` to those buttons and `className="min-h-11"` to those inputs (do not change shared defaults)
- Note: Accounts-page date boxes are item 9 of pack 01.
- Done when: finance page test: the listed buttons render with `size="touch"`.

## 02.08 Finance "Balance sheet" header action does not look like a button

- Source ids: v1.md 17
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/page.tsx`
- Defect and evidence:
  - [17] Finance "Balance sheet" header action does not look like a button: `src/app/(app)/pharmacy/finance/page.tsx:339-344` uses `variant: 'outline'`; `src/components/ui/button.tsx:13-14` uses `border-border`, and `--color-border` maps to `--border`, which is set to `--border-subtle` (`src/app/globals.css:69,702,826`), so the resting border is near invisible. Visual effect needs a browser to confirm, but the token chain is in the code
- Fix (as written):
  - [17] Use `border-border-default` in the `outline` variant (affects every outline button, so check Studio contract) or pass `variant: 'secondary'` for this one link
- Note: Use the per-link `secondary` variant only. Changing the shared `outline` variant affects every outline button and is not part of this pack. Evidence lines naming the shared button and CSS files are read-only context.
- Done when: finance page test: the header link renders with `variant: 'secondary'`.

## 02.09 Small look-and-feel breaks on Finance (native select, "Bill unavailable")

- Source ids: v1.md 20
- Size: S
- Edits: `src/components/pharmacy/counter/day-end-hour-panel.tsx`, `src/app/(app)/pharmacy/finance/financial-statements.tsx`
- Defect and evidence:
  - [20] Small look-and-feel breaks on Finance: Native `<select>`: `src/components/pharmacy/counter/day-end-hour-panel.tsx:130`; "Bill unavailable" for non-sale rows: `src/app/(app)/pharmacy/finance/financial-statements.tsx:254`; mixed table heading styles and wrapped label not re-checked in code (needs a running app)
- Fix (as written):
  - [20] Swap in `SelectField`; show the entry description instead of "Bill unavailable" when `billNumber == null`
- Done when: day-end-hour-panel test renders the shared SelectField; financial-statements test shows the entry description when `billNumber == null`.

## 02.10 Finance margin tables scroll sideways on a phone

- Source ids: v1.md 19
- Size: S
- Edits: `src/app/(app)/pharmacy/finance/margin-comparison.tsx`
- Defect and evidence:
  - [19] Money columns off-screen on a phone: Finance margin tables (`src/app/(app)/pharmacy/finance/margin-comparison.tsx:86-123`) still scroll
- Fix (as written):
  - [19] Hide "Normal side" below `sm` and show the amount directly under the name in the balance sheet (same card pattern as the trial balance)
- Note: Fix written for the balance sheet; apply the same card pattern to the margin tables.
- Done when: margin-comparison test at phone width: card layout renders below `sm`.
