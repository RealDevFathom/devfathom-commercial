# Pack 06: Day close, Z-report, receipt and khata-payment figures

MIGRATION: no

Items: 12 (M-sized: 2)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/components/pharmacy/counter/cash-close-check-panel.tsx`
- `src/components/pharmacy/counter/counter-khata-payment-panel.tsx`
- `src/components/pharmacy/counter/day-close-console.tsx`
- `src/lib/pharmacy/cash-close-check-operations.ts`
- `src/lib/pharmacy/cash-close-check.ts`
- `src/lib/pharmacy/counter-receipt-presentation.ts`
- `src/lib/pharmacy/counter-receipt.ts`
- `src/lib/pharmacy/day-close.ts`
- `src/lib/pharmacy/settlement.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 06.01 Day close counts line edits as voided sales and raises URGENT

- Source ids: trade.md M1
- Size: S
- Edits: `src/lib/pharmacy/cash-close-check-operations.ts`, `src/lib/pharmacy/cash-close-check.ts`
- Defect and evidence:
  - [M1] Day close counts line edits as voided sales, raises URGENT: src/lib/pharmacy/cash-close-check-operations.ts:79 and :163-167 (every VOIDED event goes in `voids`; only `valueMinor` uses `lineChangeVoidMinor`); count and rate at src/lib/pharmacy/cash-close-check.ts:246-267. Shift report already separates them: src/lib/pharmacy/cash-shift-report.ts:26-33
- Fix (as written):
  - [M1] Filter events whose payload cause is LINE_CHANGED/LINE_REMOVED out of `voids` (use `lineChangeVoidMinor(payload) !== null`) before building facts; add a test
- Done when: cash-close-check test: LINE_CHANGED/LINE_REMOVED void events are excluded from `voids` count and rate; a day with only line edits raises no URGENT.

## 06.02 Loyalty points taken on a still-open bill counted in the day's payment lines

- Source ids: money.md S1
- Size: S
- Edits: `src/lib/pharmacy/day-close.ts`
- Defect and evidence:
  - [S1] Loyalty points taken on a still-open bill counted in the day's payment lines: `src/lib/pharmacy/day-close.ts:~68-71` (the tenders query filters only by org, branch and business date, not by the sale being COMPLETED, while sales use `status: 'COMPLETED'` at `:58`).
- Fix (as written):
  - [S1] Join tenders to `pharmacy_sales` and count only COMPLETED sales, or confirm the tender is only written at completion.
- Done when: day-close test: a tender on a non-COMPLETED sale is not counted.

## 06.03 Day close for an earlier date warns about today's unpaid bills

- Source ids: money.md 13
- Size: S
- Edits: `src/lib/pharmacy/day-close.ts`, `src/components/pharmacy/counter/day-close-console.tsx`
- Defect and evidence:
  - [13] Day close for an earlier date warns about today's unpaid bills: `src/lib/pharmacy/day-close.ts:72-81` (open bills are counted for the whole branch on purpose, DEV-623, whatever the date). The wording is at `components/pharmacy/counter/day-close-console.tsx:106-112`, and `:658-660` shows it on any date.
- Fix (as written):
  - [13] Keep the count but reword it for an old date ("N bills opened later are still unpaid"), or show it only on the current business day.
- Done when: day-close and console tests: for a past date the warning reads "N bills opened later are still unpaid" (or is hidden).

## 06.04 Empty bills left by a refused first line are counted as holding stock (day-close count)

- Source ids: trade.md C9
- Size: S
- Edits: `src/lib/pharmacy/day-close.ts`
- Defect and evidence:
  - [C9] Refused first line leaves an empty bill open, counted as holding stock: src/lib/pharmacy/day-close.ts:74-81 (counts every OPEN/HELD sale, no line filter)
- Fix (as written):
  - [C9] Count only bills with lines in the day-close warning
- Note: Voiding/skipping the empty bill on refusal is in pack 07.
- Done when: day-close test: an OPEN sale with no lines is not counted in the warning.

## 06.05 Day close "Expected cash" cannot be derived from the lines shown

- Source ids: trade.md C1
- Size: S-M
- Edits: `src/components/pharmacy/counter/day-close-console.tsx`
- Defect and evidence:
  - [C1] Day close "Expected cash" not derivable from lines shown: src/components/pharmacy/counter/day-close-console.tsx:465 (only Expected/Counted/Variance) and :502-512 tender rows; no float or khata-cash lines
- Fix (as written):
  - [C1] Add opening floats and khata cash received lines to the card (data is already in drawers/movements)
- Done when: day-close-console test: opening floats and khata cash received lines render so Expected = lines shown.

## 06.06 Payment types shown as database words on Day close and the Z-report

- Source ids: money.md 9, code-audit.md C-02, trade.md C15
- Size: S
- Edits: `src/components/pharmacy/counter/day-close-console.tsx`, `src/lib/pharmacy/counter-receipt-presentation.ts`
- Defect and evidence:
  - [9] Accounting screens show internal code names: `components/pharmacy/counter/day-close-console.tsx:492` and `:499` print `row.type` raw ("CREDIT"), while `:845` uses `tenderTypeLabel`.
  - [C-02] Payment types shown as DB words (CASH, CREDIT, BANK_TRANSFER, JAZZCASH); khata called CREDIT: day-close-console.tsx:492 and :499 (raw `row.type`; :845 on the same screen uses `tenderTypeLabel`) ... counter-receipt-presentation.ts:312 (Z-report prints `row.type`)
  - [C15] Words a shop worker would not understand: Day close tender rows print `row.type` raw (day-close-console.tsx:502-512)
- Fix (as written):
  - [9] Use `tenderTypeLabel` at day-close lines 492 and 499.
  - [C-02] Run `tenderTypeLabel` and a plain ledger-kind map at the 6 remaining places; "Khata" instead of CREDIT
  - [C15] map tender type codes to labels in Day close/Z-report
- Note: Other places named in C-02 are in packs 02 and 07.
- Done when: day-close-console and counter-receipt-presentation tests: CREDIT renders "Khata", BANK_TRANSFER renders its label.

## 06.07 Z-report hides a short drawer, has no per-drawer list, prints the internal id

- Source ids: trade.md C14
- Size: M
- Edits: `src/lib/pharmacy/counter-receipt-presentation.ts`
- Defect and evidence:
  - [C14] Z-report/Day close hide a short drawer, no per-drawer list, internal id printed: src/lib/pharmacy/counter-receipt-presentation.ts:247-259 (CounterZReport has no drawers), :306 (`#${sequence} · ${report.id}` prints internal id)
- Fix (as written):
  - [C14] Add per-drawer rows (cashier, expected, counted, difference) to the Z-report, drop the id from the print line
- Note: Threshold change (what shortfall raises a warning) is an owner question and not included.
- Done when: counter-receipt-presentation test: Z-report lists each drawer with cashier, expected, counted, difference; the print line has no internal report id.

## 06.08 Day-close figures and Z-report cannot be tied together (discounts, float, khata repayments, paid in/out missing)

- Source ids: code-audit.md C-38
- Size: M
- Edits: `src/lib/pharmacy/settlement.ts`, `src/lib/pharmacy/counter-receipt-presentation.ts`, `src/components/pharmacy/counter/day-close-console.tsx`
- Defect and evidence:
  - [C-38] Day-close figures and Z-report cannot be tied together: settlement.ts:1496-1517 (`grossSalesMinor` = sum of `totalMinor`; no discounts, opening float, khata repayment or paid-in/out figures); counter-receipt-presentation.ts:291-312 (Z-report prints only gross, refunds, net, expected, counted, variance, per-tender rows); day-close-console.tsx:464-470 and :488-495
- Fix (as written):
  - [C-38] Add discounts, opening cash, khata repayments and paid in/out lines; show payments on unfinished bills separately
- Done when: settlement/day-close tests: gross, discounts, opening cash, khata repayments and paid in/out lines sum to expected cash; payments on unfinished bills shown separately.

## 06.09 Day close and cash-check strings: "workspace administrator", policy code, "Nothing is posted, reopened or sent"

- Source ids: trade.md C15
- Size: S
- Edits: `src/components/pharmacy/counter/day-close-console.tsx`, `src/lib/pharmacy/cash-close-check.ts`, `src/components/pharmacy/counter/cash-close-check-panel.tsx`
- Defect and evidence:
  - [C15] Words a shop worker would not understand: "workspace administrator" day-close-console.tsx:125 ... "(policy CC01-2026-11-01)" cash-close-check.ts:13 and "Nothing is posted, reopened or sent" cash-close-check-panel.tsx:88
- Fix (as written):
  - [C15] Replace each string with shop words
- Done when: tests: the three strings appear in shop words; no policy code printed.

## 06.10 Day close uses plain browser dropdowns

- Source ids: v3.md V3-14
- Size: S
- Edits: `src/components/pharmacy/counter/day-close-console.tsx`
- Defect and evidence:
  - [V3-14] Day close uses plain browser dropdowns: src/components/pharmacy/counter/day-close-console.tsx:252 and :534 (`<select`)
- Fix (as written):
  - [V3-14] Swap for shared SelectField
- Done when: day-close-console test: both `<select>` replaced by the shared SelectField.

## 06.11 Khata payment dialog offers Raast/Easypaisa that are not set up

- Source ids: trade.md S3
- Size: S
- Edits: `src/components/pharmacy/counter/counter-khata-payment-panel.tsx`
- Defect and evidence:
  - [S3] Khata payment dialog offers Raast/Easypaisa not set up: src/components/pharmacy/counter/counter-khata-payment-panel.tsx:32 (hard-coded `TENDERS`)
- Fix (as written):
  - [S3] Filter by the branch's enabled tenders
- Done when: counter-khata-payment-panel test: only the branch's enabled tenders are offered.

## 06.12 Receipt amounts print without thousands separators

- Source ids: money.md 8
- Size: S
- Edits: `src/lib/pharmacy/counter-receipt.ts`
- Defect and evidence:
  - [8] Money is written six different ways (commas, currency, "Rs", "currency not confirmed"): `lib/pharmacy/counter-receipt.ts:304-312` (`formatMinor`)
- Fix (as written):
  - [8] Make one shared money formatter (en-PK, commas, two decimals, "PKR") and use it on every screen above.
- Note: Customer-facing print; keep the currency prefix exactly as today and change only grouping/decimals.
- Done when: counter-receipt test: 1234567.5 prints with commas and two decimals; existing receipt snapshots updated deliberately.
