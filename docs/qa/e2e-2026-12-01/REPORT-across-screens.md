# Findings seen across many screens: the full parts

This file belongs to [REPORT.md](REPORT.md). Each heading below is one finding from that report; the parts under it are the write-ups of the testers who saw it, with steps, screenshots, file references and the re-check.

## F-076. Several money screens leave today out when they open, so they show nothing or zeros beside screens that show today's sales
- Severity: CONFUSES
- What this is: The default date on the Balance sheet, on Finance's gross-margin comparison and on Finance's stock value ends at last midnight, while the rest of the same pages include today. On a day with sales the owner sees "No posted balances" or 0.00 next to today's real figures. Partly a test-data effect here (all sales in this workspace are dated today); a shop with history would see yesterday's figures with today silently missing.

### Money: Some screens leave today out when they open and others include it, so the same page can show a profit of 523.00 and 0.00
- Role, screen: owner, Finance (/pharmacy/finance) and Accounts > Balance sheet (/pharmacy/accounts/balance-sheet). 1440x900, light
- Steps: 1. Open Finance without touching any date. 2. Read "Net P&L projection" and "Ledger gross margin" (both open on 1 Nov to 2 Dec, today included). 3. Scroll to "Gross-margin comparison" (opens on 1 Nov to 1 Dec, "not included", so today is left out). 4. Open Accounts > Balance sheet without touching the date.
- What happened: on one page: Gross profit 523.00 and LEDGER GROSS MARGIN PKR 523.00 (539.25 by 00:27), then "Gross-margin comparison: No matching sales entries in either period", Revenue 0.00, Gross margin 0.00. Balance sheet opens with "Posted journal balances before 1 Dec 2026, 12:00 AM PKT ... No posted balances" although the shop has cash, stock and bills owed today.
- What should have happened: every money screen should open on a period that includes today (as Reports, Compare branches, the statements and the ledger margin already do), or say in plain words "up to the end of yesterday".
- Screenshots: money-finance-margin-comparison-zero-1440-light.png, money-finance-ledger-margin-523-1440-light.png, money-balance-sheet-default-empty-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/finance/margin-comparison.tsx:159-160 (default "until" = today, exclusive); src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx:77-85 (default cutoff = today, exclusive) (CONFIRMED)
- Reproduced twice: yes (00:05 on the dev server, 00:25:53 to 00:25:58 probe, 00:27:33 screenshot run)
- Re-check by a second tester: Confirmed, with a correction. Fresh load of /pharmacy/finance with no dates, 00:55 UTC: "Gross profit 581.75" and "LEDGER GROSS MARGIN PKR 581.75" (period 1 Nov to 2 Dec), then "Gross-margin comparison" opens on From 11/01/2026, Until 12/01/2026 "(midnight, PKT, not included)" and says "No matching sales entries in either period. Ledger totals are zero for that period; this does not prove complete source data." with Gross margin "0.00 (currency not confirmed)". /pharmacy/accounts/balance-sheet with no date: "Posted journal balances before 1 Dec 2026, 12:00 AM PKT ... No posted balances". Lines right (margin-comparison.tsx:159-160; balance-sheet/page.tsx:77-85). Corrections: the figure is 581.75 now, not 523.00; and the "profit against 0.00" contrast is as stark as it is because this workspace has only ever traded today. In a shop with history the comparison and Balance sheet would show figures up to last night, which is still an inconsistent default but not an empty screen.

### Accounts and Finance screens: Balance sheet opens empty on a day that has sales ("No posted balances")
- Role, screen, size, theme: Owner, `/pharmacy/accounts/balance-sheet`, all sizes, both themes
- Steps: 1. Sign in as owner. 2. Open Finance > Balance sheet (or Accounts > Balance sheet). 3. Do not touch the date.
- What happened: the date is pre-filled with today (1 Dec 2026) and the card says "No posted balances. No matching postings is not proof of zero activity. Unposted operational activity and source-adapter coverage remain unknown." The branch had 43+ journal entries, all made today. The date is an "exclusive cutoff", so today is left out; the sheet only appears if the owner changes the date to tomorrow (2 Dec), when it shows assets of PKR 521.00 (later PKR 243,151.30).
- Should happen: the default should include today's trading (or the field should be "as at end of day"), so the first thing the owner sees is their balance sheet, not an empty card. Finance on the same page defaults its own period to end tomorrow, so the two disagree.
- Screenshot: `v1-balance-sheet-default-empty-1440-light.png`
- Likely file and line: `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx:77-85` and `balance-sheet-report.tsx:50` (CONFIRMED by reading the code: default = today, cutoff = start of that day)
- Reproduced twice: yes (three fresh loads)
- Re-check by a second tester: Confirmed, with a correction. Fresh load as owner shows date 12/01/2026 and the card "No posted balances / No matching postings is not proof of zero activity. Unposted operational activity and source-adapter coverage remain unknown." word for word. SELECT: Gulberg has 53 journal entries, earliest 2026-11-30 23:44 UTC = 1 Dec 04:44 PKT, none before the cutoff, so the empty card is correct arithmetic for an "exclusive" cutoff of today. Correction: the fully EMPTY card is partly a test-data effect (the workspace has no posting before today); in a shop with history the default would show balances up to last night and silently leave out today. The real fault is the default leaving out today, not the empty card. Cutoff 2 Dec now shows assets PKR 244048.30 (figures move as other testers post). File refs right (page.tsx:77-85 default today; balance-sheet-report.tsx:51 cutoff = start of day, cited as :50).

### Accounts and Finance screens: Finance: the "Gross-margin comparison" shows all zeros while the sections above it show sales
- Role, screen, size, theme: Owner, `/pharmacy/finance`, all sizes
- Steps: 1. Open Finance. 2. Scroll to "Ledger gross margin" (PKR 523.00 at 00:16 UTC) and then to "Gross-margin comparison" below it.
- What happened: the comparison says "No matching sales entries in either period" and fills a table with "0.00 (currency not confirmed)" twelve times, including "-0.00 (currency not confirmed)", then a sentence "Revenue delta 0.00 (currency not confirmed) minus discount delta 0.00 (currency not confirmed) minus COGS delta 0.00 (currency not confirmed) = 0.00 (currency not confirmed) gross-margin change." Cause: this one section ends its default period today (not included) while every other section on the page ends tomorrow, so today's sales are in one and not the other.
- Should happen: the same default period as the rest of the page; one plain "no sales in this period" line instead of a table of zeros; never "-0.00".
- Screenshot: `v1-finance-margin-comparison-zero-1440-light.png`
- Likely file and line: `src/app/(app)/pharmacy/finance/margin-comparison.tsx:159-160` (ends today) versus `finance/page.tsx:316` (ends tomorrow) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Fresh load of Finance: "Ledger gross margin" and "True profit" cover 1 Nov to 2 Dec (True profit PKR 581.75 = 1176.50 - 594.75, matches SELECT: revenue 1177.00, discount 0.50, COGS 594.75), while "Gross-margin comparison" has Until = 12/01/2026 and shows "No matching sales entries in either period. Ledger totals are zero for that period; this does not prove complete source data.", 12 cells of "0.00 (currency not confirmed)" (two of them "-0.00 (currency not confirmed)") and the "Revenue delta ... gross-margin change." sentence, all word for word. Corrections: (a) the all-zero table is partly a test-data effect (every sale in this workspace is dated today; a shop with history would see figures up to yesterday), the product fault is the default period ending a day earlier than the rest of the page plus the "-0.00"/"currency not confirmed" wording; (b) file ref for "ends tomorrow" is finance/page.tsx:320 (ledgerTo = today + 1), not :316; margin-comparison.tsx:159-160 is right.

## F-106. Words and codes a shop owner would not understand, on most screens
- Severity: CONFUSES
- What this is: Headings, help text, buttons and refusals are written in system, ledger and test-bench language, and several screens print permission keys (for example pharmacy:discount), internal code names (SALES_CLEARING, MANUAL_MERCHANT, GOODS_RECEIVED_ACCRUAL), database record numbers and a file fingerprint. One finding; the parts below list the exact words screen by screen.

### Stock: Words on the stock and purchasing screens that a shop owner would not understand (one finding, many screens)
- /pharmacy/inventory/import: "base units" (column labels "Exported base units", "Physically counted base units", "Cost per base unit (PKR)" while the help text says "single units" and the template says "Cost per tablet/unit": three names for one thing), "Run dry-run diff", "Review the opening-stock diff", "Commit opening stock", "Up to 1 MiB", "nonnegative", "The export is comparison evidence", "Session: owner_d2eb3d79f0bb1f78..." (64-character code on the success card), "independent sign-off of this opening session is not yet available in this screen".
- /pharmacy/inventory: "Ledger projection", "Organization-scoped", "Distinct co-author required", "Disposition", "Physical arrangement", "Stock count - frozen snapshot", "Freeze count scope", "Variance threshold", "AWAITING COAUTH", "Adjustments and write-off custody", "Co-authorizing witness", "Signals explain their evidence window", "exact confidence".
- /pharmacy/purchasing/receiving: "Ordered 20 canonical units; 15 received so far" (screenshot screenshots/stock-goods-in-canonical-units-768-dark.png), "Three-way match", "Input-tax hygiene", "post it into the batch ledger", "both dispositions ... in one transaction: all of it commits, or none of it does", "drafted with a recorded bypass", "Direct purchase approver PIN (existing drafts) - Required if this draft predates verified approval", "the surface itself is closed to your role", "procurement capability".
- /pharmacy/purchasing/orders: approval history line "APPROVED (SUBMITTED -> APPROVED) under PUR-02:SEGREGATION_OF_DUTIES" (an internal rule code; the approver's name is not shown). Screenshot screenshots/stock-po-approval-history-internal-code-1440-light.png . File: src/app/(app)/pharmacy/purchasing/orders/page.tsx:1301 (CONFIRMED).
- /pharmacy/purchasing/suppliers: chip "394D LEFT".
- /pharmacy/medicines: "Staged means unverified source evidence. A draft catalogue entry needs validated identity and pack metadata", "Natural key preview", "Lineage check".
- /pharmacy/inventory/expiry at Johar Town: imported lots are grouped under a supplier called "OPENING".
- Reproduced twice: yes (each seen on at least two loads)
- Re-check by a second tester: Confirmed, with a correction. Seen on screen myself: "Run dry-run diff", "Review the opening-stock diff", "Up to 1 MiB", "Exported base units", "Physically counted base units", "Cost per base unit (PKR)", "The export is comparison evidence", "Ledger projection", "Distinct co-author required", "Disposition", "Physical arrangement", "Stock count · frozen snapshot", "Freeze count scope", "Variance threshold", "AWAITING COAUTH", "Signals explain their evidence window", "exact confidence", "post it into the batch ledger", "both dispositions … all of it commits, or none of it does", "Direct purchase approver PIN (existing drafts)", "the surface itself is closed to your role", "procurement capability". By code: orders/page.tsx:1301 prints the internal policy code; the supplier chip is "{days}d left" at suppliers/page.tsx:656. Not found / not checked: "canonical units" (no such text in the purchasing or pharmacy component sources I searched; may come from elsewhere), "Commit opening stock", the 64-character session code, the medicines page phrases, the "OPENING" supplier group.

### Stock and buying screens: Words a shop owner would not understand, screen by screen
- Role, screen, size, theme: owner, 15 of the 19 screens, all sizes, both themes (text is the same at every size)
- Steps: open each screen and read it. Seen on the dev build (00:01-00:07 UTC) and again on the production build.
- Full list (exact text on screen):
  - /pharmacy/inventory: header "Lots sold earliest-expiry first, controlled stock movements, chain operations, and the ranked work queue"; "ORGANIZATION-SCOPED"; "Ledger projection" (under Available units); "Distinct co-author required" (under Counts awaiting approval); column headings "Disposition", "Physical arrangement", "Sell order"; "STOCK COUNT · FROZEN SNAPSHOT"; button "Freeze count scope"; "Variance threshold"; "Adjustments and write-off custody"; "Co-authorizing witness"; "Evidence reference"; "Excursion timeline", "No excursion has requested a camera still"; "Validated cold-chain zone"; "no reserved return claim"; "Stock action centre: Signals explain their evidence window and never create an order or movement"; "No actionable stock signals".
  - /pharmacy/inventory/expiry: "BRANCH-SCOPED"; "Cumulative units × landed cost"; "Positions with a draft"; "Quarantine is a real ledger movement"; "until a person advances them"; "4 stock positions".
  - /pharmacy/inventory/transfers: "ORGANIZATION-SCOPED"; "ALLOCATE → APPROVE → DISPATCH"; "RECEIVE WITH VARIANCE"; "Variance units"; "Allocate a transfer above".
  - /pharmacy/inventory/labels: "BRANCH-SCOPED"; "legacy packs"; "Posted goods receipt".
  - /pharmacy/inventory/import: "Up to 1 MiB ... XLSX: one populated worksheet with plain values ... CSV: UTF-8"; "review the physical opening position before posting"; step name "Review and commit".
  - /pharmacy/inventory/imports: three raw record ids on every one of 300 rows ("Source: cmx3xccc600137y7dwpfdknbt", "Import batch: cmx3xccca00147y7dqkxvn4y7", "Row ID: cmx3xcceu00157y7d58vzgkjg"); column headings "ORIGINAL PACKQTY", "ORIGINAL PACKUNITS", "Source row identity", "Record type"; "Original QTY is a valid positive decimal; all imports"; "not available-to-sell balances"; "retained for reconciliation". Screenshot v2-imports-raw-record-ids-1440-light.png
  - /pharmacy/medicines and /staged: eyebrow "PHARMACY / SOURCE REVIEW"; "Staged means unverified source evidence. A draft catalogue entry needs validated identity and pack metadata. Verified means an explicit review accepted the facts."; "Staging is workspace-wide; the chosen branch grants context, not ownership of source counts"; "staged product candidates"; "Name, legacy code or source key"; "Open verified price gaps"; "Name collisions"; "legacy class NARCOTICS"; "Medicine reference connectors"; "reference review workbench".
  - /pharmacy/medicines/prices: title "Price intelligence"; "batch printed MRP remains historical evidence"; "Current organization pack prices"; "including manual policies"; column headings "Policy / effective", "Selling policy", "Variance"; values "Other source", "Conversion unavailable", "Unknown"; "Needs mapping"; "Preserved branch overrides"; loading text "Loading presentation mappings and current pack policies…".
  - /pharmacy/purchasing (all 7 tabs): "posts into one branch's ledger"; "A medicine with an effective pack level"; "the pack → unit conversion has to exist"; "work the match-exception queue; or take a direct purchase with a recorded bypass"; "the ranked and explained comparison"; "Approval is refused to whoever raised it"; stat value "Unselected".
  - /pharmacy/purchasing/receiving: "The receiving bench"; "post it into the batch ledger"; "INVOICE MATCHING / Match exceptions"; "THREE-WAY MATCH"; "INPUT-TAX HYGIENE"; "Bills needing tax identity"; "creditable invoice lines".
  - /pharmacy/purchasing/returns: "Frozen at issue"; "Showing 0 of 0 qualifying loaded notes"; "No open issued debit notes in validated loaded records"; "Read-only priorities; reload for current records"; "recorded-but-unallocated credit"; "Controlled stock sent back to a supplier before the register recorded returns".
  - /pharmacy/purchasing/orders: "Demand becomes a requisition"; "LOST DEMAND · DRAFT ONLY"; "Raised when this branch's configured triggers fire on recorded lost requests"; "landed cost with freight allocated"; "ad-hoc order".
  - /pharmacy/purchasing/suppliers: "PHARMACY POLICY"; "licence evidence"; "authorization control".
  - /pharmacy/regulatory: "EFFECTIVE-DATED"; "Jurisdiction and premises"; "Coverage roster"; "the operating gate stays in place"; "not approve them for production use" (see finding 9).
- What should have happened: shop words ("In stock", "Counted by a second person", "Shelf", "Quantity", "Write off damaged stock", "Selling price", "Difference from printed price").
- Screenshot: v2-imports-raw-record-ids-1440-light.png, v2-medicines-file-hash-1440-light.png, v2-returns-utc-time-and-wording-1440-light.png
- Likely file and line (CONFIRMED by reading the code): src/app/(app)/pharmacy/inventory/page.tsx:695, 713, 722, 769-770, 1003, 1042, 1223, 1248, 1281, 1616-1619; src/components/pharmacy/inventory/expiry-board.tsx:226, 233, 673; src/app/(app)/pharmacy/inventory/expiry/page.tsx:274; src/app/(app)/pharmacy/inventory/labels/page.tsx:146; src/app/(app)/pharmacy/inventory/transfers/page.tsx:299; src/app/(app)/pharmacy/inventory/imports/page.tsx:132, 153-155; src/components/pharmacy/staged-medicine-catalogue.tsx:170-182, 292, 308-310, 360; src/app/(app)/pharmacy/medicines/prices/page.tsx:12-13; src/components/pharmacy/medicines/price-notices.tsx:33, 106, 202, 222; src/app/(app)/pharmacy/purchasing/page.tsx:66, 208, 221, 378, 390; src/app/(app)/pharmacy/purchasing/_components/branch-scope.tsx:133; src/app/(app)/pharmacy/purchasing/receiving/page.tsx:111
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Sampled 65 of the quoted phrases against the visible text of 16 screens (production build, owner). 64 are on screen exactly as quoted. Not seen now: "No actionable stock signals" (Gulberg has 50 open stock actions now, so the empty text is not shown; data changed, not a misquote). Correction: on /pharmacy/inventory/imports the three record ids appear on each of the 50 rows of a page (50 rows a page), not on 300 rows at once. Goods-in phrases ("THREE-WAY MATCH", "INPUT-TAX HYGIENE", "Bills needing tax identity") only appear after a branch is chosen. Which words count as too technical is partly opinion; the raw record ids, "ORGANIZATION-SCOPED" / "BRANCH-SCOPED", "Ledger projection" and "Distinct co-author required" are the clearest cases.

### Money: Accounting screens show internal code names and technical words instead of shop words
- Role, screens, 1440x900, light. One finding, list of places (seen in pass 3 and pass 4):
  - Accounts > Balance sheet: account names "GOODS_RECEIVED_ACCRUAL", "SALES_CLEARING", "COST_OF_GOODS_SOLD", "CASH_OVER_SHORT", "OPENING_BALANCE_EQUITY"; footer "Source: posted accounts; posted_entries_only". The Trial-balance screen names the same accounts in words ("Sales clearing", "Cash over or short").
  - Accounts > Account activity: the account picker lists "INVENTORY / PKR", "GOODS_RECEIVED_ACCRUAL / PKR", "LOYALTY_REDEMPTION / PKR".
  - Accounts > Posted cash coverage: status "UNAVAILABLE: NO LIABILITIES"; its CSV has "NO_RECORDED_LIABILITIES".
  - Reports > Supplier-credit follow-up: "Source: pharmacyPurchasing.purchaseReturns + pharmacyPurchasing.supplierCredits." and "Reads are not an atomic or historical snapshot".
  - Finance > True profit by item: "Fathomol E2E (medicine_pharmacy_counter_e2e_otc)": the internal record id is printed after the medicine name.
  - Day close: payment types in capitals as stored: "CASH", "CREDIT", "JAZZCASH", "LOYALTY". "CREDIT" here means khata; the rest of the product says Khata. (The printed close report further down the same file uses proper labels.)
  - Accounts > Posted cash coverage: "COVERAGE 0.0044" (it means cash covers 0.44 percent of the bills owed); the page path shows as "Liquidity-kpi" in the breadcrumb, and Supplier-credit follow-up shows as "Supplier-credit-follow-up", while the page titles use other words.
  - Finance, Profit and loss, Balance sheet: long caveats on every block ("This is not a statutory income statement or a claim of complete economic profit", "No matching postings is not proof of zero activity", "source-adapter coverage remain unknown", "COST COVERAGE: UNKNOWN"). A shop owner cannot tell from them whether the number can be trusted.
- What should have happened: plain names everywhere (the Trial-balance wording already exists), "Khata" for credit sales, no record ids.
- Screenshots: money-balance-sheet-gulberg-liabilities-1440-light.png, money-account-activity-codes-1440-light.png, money-supplier-credit-utc-times-1440-light.png, money-dayclose-reopened-cash-1440-light.png, money-finance-margin-comparison-zero-1440-light.png
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx:482 (`{row.type}` printed raw; line 830 uses `tenderTypeLabel`) (CONFIRMED); src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx (account code printed as stored) (GUESS for the line); src/app/(app)/pharmacy/reports/supplier-credit-follow-up/page.tsx:113-123 (CONFIRMED for the timestamp, see finding 11)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen: Balance sheet rows "GOODS_RECEIVED_ACCRUAL", "SALES_CLEARING", "COST_OF_GOODS_SOLD", "CASH_OVER_SHORT", (Johar) "OPENING_BALANCE_EQUITY", footer "Source: posted accounts; posted_entries_only."; Trial-balance control names the same accounts "Goods received accrual", "Sales clearing", "Cash over or short"; Account activity picker "INVENTORY / PKR", "GOODS_RECEIVED_ACCRUAL / PKR", "LOYALTY_REDEMPTION / PKR"; Supplier-credit follow-up "Source: pharmacyPurchasing.purchaseReturns + pharmacyPurchasing.supplierCredits." and "Reads are not an atomic or historical snapshot."; Finance true profit "Fathomol E2E (medicine_pharmacy_counter_e2e_otc)"; Day close "CASH", "CREDIT", "JAZZCASH", "LOYALTY" (day-close-console.tsx:482 prints row.type raw, confirmed); Posted cash coverage "COVERAGE 0.0048". Corrections: coverage reads 0.0048 now (0.0044 at the tester's time); "UNAVAILABLE: NO LIABILITIES" is not shown for Gulberg (status there is "CALCULATED"), I did not re-open the branch where it appears; the record id after the medicine name is a readable seed id here, on real data it would be a random string, which is worse. Not on the known list.

### Accounts and Finance screens: Codes and internal IDs are shown to staff on 9 of the 17 screens
- Role, screen, size, theme: Owner, all sizes
- What is shown (each seen on at least two fresh loads):
  - A permission key: Finance > Maximum discount: "give that role the permission “Give discounts without manager approval” (pharmacy:discount) in a custom role." `v1-finance-permission-key-shown-1440-light.png` · `src/components/pharmacy/counter/discount-maximum-panel.tsx:75` (CONFIRMED)
  - A system code as a heading label: Tax profile review card is labelled "PHARM-ACCOUNTS-TAX-PROFILE-REVIEW". `v1-tax-review-internal-code-1440-light.png` · `accounts/tax-profile-review/page.tsx:91` (CONFIRMED)
  - A provider code: Finance > Create POS settlement batch: "Receipt 409 · Jazzcash · MANUAL_MERCHANT · PKR 6.00 · Ali Raza E2E · Ref 4501" (also "Jazzcash" here, "JazzCash" elsewhere). `v1-finance-manual-merchant-code-1440-light.png` · `finance/page.tsx:511-512` (CONFIRMED)
  - Internal record IDs in a table: Finance > True profit: "Fathomol E2E (medicine_pharmacy_counter_e2e_otc)", "Fathomcof E2E (medicine_pharmacy_counter_e2e_syrup)". `v1-finance-internal-ids-in-table-1440-light.png` · `finance/ledger-reports.tsx:654` (CONFIRMED)
  - Account codes in capitals with underscores instead of names: Balance sheet rows (INVENTORY, GOODS_RECEIVED_ACCRUAL, SALES_CLEARING, COST_OF_GOODS_SOLD, CASH_OVER_SHORT, LOYALTY_REDEMPTION …) and its footer "Source: posted accounts; posted_entries_only."; Account activity's account list ("SALES_CLEARING / PKR"); Account code reference (all 20-odd codes, with "CREDIT"/"DEBIT"); Journal entry lookup; Cash flow "Details" lines ("CASH · DEBIT · PKR 300.00", "source PHARMACY_TENDER/cmx3…"). The trial balance on the very same data uses proper names ("Sales clearing", "Cost of goods sold"), so the names exist. `v1-balance-sheet-codes-1440-light.png`, `v1-account-codes-raw-1440-light.png` · `balance-sheet-report.tsx:147, 189`, `account-activity-bridge/page.tsx:202, 240`
  - Branch and entry IDs: Fiscal exceptions "Gulberg Counter E2E · branch_pharmacy_counter_e2e"; Journal entry lookup "Branch: branch_pharmacy_counter_e2e"; Finance journal rows when opened: "Entry cmx3ygefx02ulbv7dgxg6h9wv · source cmx3yfspt02qnbv7dqm4gzjwj · PHARMACY_SALE_LINE · user user_qa_cashier · Sale line cmx3yfspt02qnbv7dqm4gzjwj".
  - Capitals where a name is meant: "Enable RAAST", "Enable JAZZCASH", "Enable EASYPAISA" (Finance > wallet details).
- Should happen: names a person would say; IDs only inside a download.
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Seen on screen, word for word: "(pharmacy:discount)" sentence; eyebrow "PHARM-ACCOUNTS-TAX-PROFILE-REVIEW"; "Receipt 409 · Jazzcash · MANUAL_MERCHANT · PKR 6.00 · Ali Raza E2E · Ref 4501" (and "JazzCash" elsewhere on the page); True profit rows "Fathomol E2E (medicine_pharmacy_counter_e2e_otc)" etc.; Balance sheet account codes and footer "Source: posted accounts; posted_entries_only."; Account activity "SALES_CLEARING / PKR" and "0 + 24380168 − 92538 = 24287630 (smallest currency unit)"; Fiscal "Gulberg Counter E2E · branch_pharmacy_counter_e2e"; Journal lookup branch ID; "Enable RAAST / JAZZCASH / EASYPAISA". File refs checked: discount-maximum-panel.tsx:75, tax-profile-review/page.tsx:91, finance/page.tsx:511-512, ledger-reports.tsx:654 all right. Not re-checked: the opened Finance journal row ("Entry cmx3… user user_qa_cashier") and the count "9 of 17".

### Accounts and Finance screens: The wording on these screens is written for a ledger engineer
- Role, screen, size, theme: Owner, all 17 screens, all sizes
- A shop owner would not understand these (exact text, with the screen):
  - Accounts index link names and blurbs: "Classified cash-flow projection: Posted-ledger projection with transfer netting." · "Posted cash coverage" · "Trial-balance control: Opening, movement and closing controls per account code." · "General journal vouchers: Non-trade operating accrual vouchers for one branch." · "Account activity bridge: Isolate one posted account from statement totals." · "Fiscal exception evidence: Queued, rejected and dead fiscal documents." · "Balance sheet: Classified posted balances and accounting-equation gaps."
  - Under every branch box on 4 screens: "The branch selection narrows the request; it does not grant access to that branch."
  - Buttons: "Read bridge", "Read control", "Read coverage", "Read authorized page", "Apply evidence window", "Look up exact entry".
  - Empty and waiting states: "No financial source has been read." · "Select one branch and a half-open date window in your workspace timezone." · "No matching postings is not proof of zero activity. Unposted operational activity and source-adapter coverage remain unknown." · "This isolated read never combines branch cheque records." · "No recorded cheques in this read. … Other cheques may still be missing from this list." · "Missing evidence is unknown; this does not establish compliance." · "Page 1 of at most 20 · 0 rows · Total unknown."
  - Balance sheet: "The one-day reader window still includes every earlier posting in each closing balance; it is not a selected-window earnings calculation." · pills "POSTED EQUATION BALANCED", "POSTED-ONLY COVERAGE" · columns "Raw closing (Dr−Cr)", "Normal-side balance" · "Cumulative posted current result" (this is the profit so far) · "Reconciliation gap".
  - Trial balance: "Review every returned account code through per-currency opening, movement and supplied-closing controls." · columns "Bridge difference", "Supplied closing", "Row difference" · "Row and bridge differences are source-algebra consistency checks".
  - Profit and loss and Finance: "Net P&L projection" · "Revenue is credit minus debit; discounts, cost of goods sold, and expenses are debit minus credit. Reversals retain their signs." · "movements use [from,to)" · "Net P&L is projected only from canonical revenue, contra-revenue, and expense journal movements" · "COST COVERAGE: UNKNOWN" · "Perpetual valuation" · "Latest posting: unknown."
  - Fiscal exceptions: "Current-state local evidence only. OFF disables integration; SANDBOX is non-production. No FBR dispatch, retry, tax calculation or compliance assurance is provided." · "Schedule values are recorded metadata; they do not trigger work." · "dead fiscal documents".
  - Cash coverage: "This is a posted-ledger indicator, not a solvency, current or quick ratio" and a result shown as "0.0048" with no words.
  - Account code reference: "Canonical normal sides".
- The one screen done well: Supplier expense invoice aging explains what recording, paying and reversing do in ordinary words. "Cash flow: Cash coming in and going out, grouped by purpose" and "Cheques due: See when your recorded cheques are due" are also good; use that voice everywhere.
- Likely file and line: `accounts/page.tsx:17-108` (index), each `accounts/*/page.tsx`, `src/lib/pharmacy/plain-language.ts:500-640` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Not in my required sample, but the quotes I met in passing are exact: all seven index blurbs, "The branch selection narrows the request; it does not grant access to that branch." (on 4 screens: general journal, cash coverage, trial balance, supplier aging), the six button names, the balance sheet sentences and pills, "Net P&L projection", "movements use [from,to)", the fiscal exceptions paragraph, "Page 1 of at most 20 · 0 rows · Total unknown." The brief asks for words a shop owner would not understand, so this is a finding, not a style opinion. Cash coverage "0.0048" and Trial-balance column names not re-checked.

### Selling, dispensing and settings screens: Marketing reads like a test bench: "sandbox", "bounded batch", "captured campaigns", "adapter fault", "causal uplift"
- Role, screen, size, theme: owner, Marketing (/pharmacy/marketing), all sizes, both themes
- Steps to reproduce: 1. Sign in as the owner. 2. Open Sell > Marketing & growth. 3. Read the page top to bottom (it is about 10 phone screens long).
- What happened: wording an owner cannot act on, for example: "Local sandbox only. No customer messages are sent. Sandbox delivery is simulated."; card "Run due sandbox campaigns" with button "Run bounded sandbox batch" and "Explicitly process up to five due, approved and captured campaigns. Existing consent, quiet hours, caps and unknown-outcome guards apply. No scheduler or live delivery."; "Review hypotheses grounded in aggregate receipt counts, consented loyalty cohorts, posted Finance amounts and estimated stock valuation. Small cohorts are withheld. Evidence is observational; message cost and causal uplift are unknown. Live Meta outcomes exclude sandbox."; "Estimated receipt attribution"; "Prepared captures do not establish provider acceptance or delivery."; campaign rule "Churn score, 0–100 (nightly)"; "Maximum captures per customer"; "Rolling window (days)". (In the code there is also a "Sandbox outcome" choice with "Adapter fault — outcome unknown"; it appears once a campaign exists, I did not create one.) The page never says in plain words that messages are not really sent yet, or what the owner should do.
- Also: the page title is "Marketing" while the menu and the trail at the top say "Marketing & growth"; the voucher card prices in "Rs" while the rest of the product says "PKR".
- What should have happened: plain words ("Messages are not being sent to customers yet", "Send test", "Customers who have agreed to messages"). Note: WhatsApp sending is being replaced (known, PR 2405); that may remove the "sandbox" parts, but the insight, bundle and attribution wording is separate from it.
- Screenshot: v3-marketing-test-wording-1440-light.png, v3-marketing-test-wording-375-dark.png
- Likely file and line: src/app/(app)/pharmacy/marketing/page.tsx:184-199, 297-340, 367-368 and the "AI growth insights" card in the same folder (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Fresh load as owner, 1440 light. Every quoted sentence is on the page word for word ("Local sandbox only. No customer messages are sent. Sandbox delivery is simulated.", "Run bounded sandbox batch", "Explicitly process up to five due, approved and captured campaigns...", the AI growth insights paragraph, "Estimated receipt attribution", "Prepared captures do not establish provider acceptance or delivery.", "Churn score, 0–100 (nightly)", "Maximum captures per customer", "Rolling window (days)"). Title "Marketing" under trail "Pharmacy > Marketing & growth" and "Value per use (Rs)" / "Rs 1000.00" also seen. Corrections: (1) the claim that the page "never says in plain words that messages are not really sent" is too strong: the banner's second sentence is "No customer messages are sent."; (2) "Adapter fault" was not on screen (the tester says so too), so it should come out of the title; (3) the sandbox sending parts overlap the known WhatsApp replacement (PR 2405); what stands on its own is the insights, bundle, attribution and campaign-rule wording.

### Selling, dispensing and settings screens: Counter computers and Printer settings explain themselves in engineer's words
- Role, screen, size, theme: owner, Counter computers (/pharmacy/settings/counters) and Printer settings (/pharmacy/settings/printers), all sizes, both themes
- Steps to reproduce: 1. Sign in as the owner. 2. Open Settings > Counter computers and read below the list of counters. 3. Open Settings > Printer settings and read "Thermal print bridges".
- What happened:
  - Counter computers: "Credential valid until 12/30/2026, 11:48:54 PM; the counter renews it by itself when it opens online in its last 7 days."; "A counter's credential is rotated from the computer that holds it."; a nine-line paragraph starting "Revoking from another computer: from that moment the server refuses everything the revoked counter sends and its earmarked units go back to the branch. The next time it reaches the server it deletes its price lists, receipt numbers, unfinished bills and stored page ... once its signed price list ends (at most 8 hours) ..."; "200 receipt numbers reserved; no stock is set aside while offline cash selling is off · last seen not recorded yet". The dates here are also in the computer's own style with seconds (11/30/2026, 11:48:54 PM), unlike the rest of the product.
  - Printer settings: "Thermal ESC/POS jobs use the saved roll width"; "Printer address on the bridge computer: Use the same address as the bridge computer's allowed printer list: queue:///name for a USB printer installed on the computer, tcp://address:9100 for a network printer, or a /dev/ path."
- What should have happened: short plain statements ("This computer can sell until 30 Dec; it renews itself", "Remove this computer: it can no longer sell, its unfinished bills are kept for a manager"), with the technical detail behind a "More detail" line.
- Screenshot: v3-counter-computers-wording-375-dark.png
- Likely file and line: src/components/pharmacy/counter-computers.tsx (date at :59 `toLocaleString()`, wording in the counters list) ; src/components/pharmacy/printer-settings.tsx (GUESS for lines)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Fresh loads as owner, 1440 light. All quoted sentences are on the screens word for word, including "Credential valid until 12/30/2026, 11:48:54 PM; the counter renews it by itself when it opens online in its last 7 days.", "A counter's credential is rotated from the computer that holds it.", the long "Revoking from another computer..." paragraph, "200 receipt numbers reserved; no stock is set aside while offline cash selling is off · last seen not recorded yet", "Thermal ESC/POS jobs use the saved roll width (now 80 mm)" and the queue:///name, tcp://address:9100, /dev/ line. counter-computers.tsx:59 is `date.toLocaleString()` as cited. It is a wording judgement, but these are owner-facing sentences and the quotes are accurate.

### Selling, dispensing and settings screens: Several screens describe themselves in words a shop owner would not use
- Role, screen, size, theme: owner (and pharmacist where noted), all sizes
- Steps to reproduce: open each screen and read the line under the title and the helper texts.
- What happened, by screen:
  - Controlled register: "Append-only sales, purchases, supplier returns and corrections for this branch."; the "Entry to correct" list shows "1 · SALE · FMD-5501".
  - Customer orders: "One protected storefront for branch collection and staff-runner delivery. Every order remains a proposal until pharmacy staff accepts it."; cards "Branch fulfilment queue", "Order proposal"; "This is an intention only."
  - Prescriptions: "Single-frame JPEG, PNG or WebP; up to 5 MiB and 25 megapixels."; "Captures stay in the protected patient context and are never sent from this workspace."
  - Substitution (pharmacist): "Make prescribed-versus-supplied differences visible"; "The supplied presentation and evidence fields will appear here. No substitution can be saved silently."
  - Pharmacist queue (pharmacist): "Triage in request order, leave an explicit clinical decision, then sign to release."; "Review records link prescription lines to sale lines."
  - Day close: payment types shown as codes in capitals "CASH", "CREDIT", "JAZZCASH", "LOYALTY" (the khata line is called "CREDIT" here and "Khata" everywhere else); handover note says "signed variance PKR 0.00".
  - Provider refund account (/pharmacy/settings/provider-refunds): the whole page is "Liability account / Current liability / Card refunds payable (provider)", with no explanation of what it is for and nothing to do.
  - Supplier-credit follow-up: "Prepare a draft evidence pack"; "Balances use current recorded allocations, not historical closing balances. Each Prepare rereads the source records."
  - Repeat purchasing: "First-observed commercial customer cohorts in selected authorized branches."; "0 immature, excluded from denominator"; "Frozen cutoff"; "independent exclusion tests, not a reconciled net-revenue measure". (Reports are being redrawn in PR 2402; listed because a chart does not replace these sentences.)
  - Replenishment: "Inspect recorded consumption and supply, then compare explicit planning assumptions."
  - Download my data: "a ZIP of UTF-8 CSV files with a README".
  - Dashboard header (shell only): "Live operational signals with visible source, freshness and permission boundaries." and "As of 12/1/2026, 12:16:21 AM · transactional pharmacy ledgers" (the dashboard content is known, PR 2390/2437; this is the header line).
- What should have happened: one plain sentence a counter worker would say.
- Screenshot: v3-provider-refund-bare-1440-light.png, v3-day-close-payment-codes-1440-light.png
- Likely file and line: the PageHeader description of each page under src/app/(app)/pharmacy/ and src/components/pharmacy/dispensing/*.tsx, src/components/pharmacy/customer-ordering-console.tsx, src/components/pharmacy/counter/day-close-console.tsx (GUESS for lines)
- Reproduced twice: yes (text read from the page at 1440 and seen again in the 375 screenshots)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### Roles: Refusal messages use permission keys, role codes and system words
- Screens and exact wording (role that saw it):
  - /pharmacy/accounts/fiscal-exceptions (every non-owner): a field labelled "Active branch ID" with the hint "Use the branch ID from your workspace administrator", then "Evidence unavailable: Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required." Also "OFF disables integration; SANDBOX is non-production."
  - /pharmacy/finance (owner): "give that role the permission “Give discounts without manager approval” (pharmacy:discount) in a custom role". A permission key is printed, and the Role access panel calls the same thing "Give discounts" and lets the owner tick it on a ready-made role.
  - /pharmacy/reports/replenishment (manager, auditor): a status chip that says "REDACTED" above "Operational evidence is available. Planning requires financial report access; monetary results are withheld."
  - Purchasing tabs, Pharmacist queue, Prescriptions, Substitution, Controlled register (seven or more screens): "Nothing here failed to load — the surface itself is closed to your role." and "restricted to users with the procurement capability" / "users holding the dispensing permission".
  - /pharmacy/khata, /pharmacy/loyalty (non-owners): "An authorized owner and the Pharmacy counter package are required." / "…Pharmacy CRM package are required." with a link "Reset selection and retry" that leads back to the same refusal.
  - /pharmacy/pharmacist-queue (OWNER): "You do not have pharmacist review access … Ask a workspace administrator to add it to your role." The owner is the workspace administrator, and the Role access panel tells the owner "Another owner must edit this role because you hold it yourself."
  - /pharmacy/inventory/imports (any member): each row prints "Source: cmx3xccc600137y7dwpfdknbt | Import batch: cmx3xccca00147y7dqkxvn4y7 | Source row: 1 | Row ID: cmx3xcceu00157y7d58vzgkjg".
  - /pharmacy/medicines (cashier): "A workspace administrator must upload source files, inspect provenance, and publish reference assertions."
- Should be: one plain sentence: what you cannot open and who to ask.
- Screenshots: perm-cashier-fiscal-exceptions-technical-1440-light.png, perm-owner-finance-shows-permission-key-1440-light.png, perm-manager-replenishment-redacted-word-1440-light.png, perm-cashier-khata-refusal-dead-end-1440-light.png, perm-owner-pharmacist-queue-refused-for-owner-1440-light.png, perm-cashier-imported-stock-internal-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/accounts/fiscal-exceptions/query.ts:48 (CONFIRMED); src/app/(app)/pharmacy/khata/page.tsx:145-154 (CONFIRMED); src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx (the "surface" sentence) (CONFIRMED); the rest (GUESS: each page's own file)
- Reproduced twice: yes (sweep plus a second load of each)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## F-107. "You cannot open this" is said about thirty different ways; some refused screens show a normal form and say nothing; none offers a way back
- Severity: CONFUSES
- What this is: A member of staff who opens a screen they may not use gets a different sentence on almost every screen, often in system words, with eleven different names for who to ask. Five Accounts screens show an ordinary form with an empty branch list and never say access is refused. Khata, Loyalty and Marketing offer a retry link that can never work. No refused screen has a button back to the counter or the dashboard.

### Selling, dispensing and settings screens: The ten "you cannot open this" screens each say it a different way, two offer a "retry" that can never work, and none offers a way back
- Role, screen, size, theme: cashier; Khata, Loyalty points, Marketing, Reports, Cameras, Controlled register, Branch assignments, Counter computers, Download my data, Day close; 1440 light and 375 dark
- Steps to reproduce:
  1. Sign in as qa.cashier.
  2. Type each address in turn: /pharmacy/khata, /pharmacy/loyalty, /pharmacy/marketing, /pharmacy/reports, /pharmacy/cameras, /pharmacy/controlled-register, /pharmacy/settings/branches, /pharmacy/settings/counters, /pharmacy/settings/data-export, /pharmacy/counter/close.
- What happened (title, then message, exactly as shown):
  - Khata: "Khata access required" / "An authorized owner and the Pharmacy counter package are required." + link "Reset selection and retry"
  - Loyalty: "Loyalty access required" / "An authorized owner and Pharmacy CRM package are required." + link "Reset selection and retry"
  - Marketing: "Marketing access required" / "An owner account is required. Ask a workspace owner to open Marketing." + link "Reload marketing"
  - Reports: "Reports unavailable" / "You need the operational reports permission to view pharmacy reports. Ask your workspace administrator to grant it."
  - Cameras: "Cameras unavailable" / "Camera settings are available to pharmacy owners only." (and the page loses its one-line description)
  - Controlled register: "You do not have controlled-register access" / "The controlled register is restricted to users holding the pharmacy safety permission. Ask a workspace administrator to add it to your role. Nothing here failed to load — the surface itself is closed to your role."
  - Branch assignments: "This page is not available to you" / "A workspace administrator assigns cashiers and pharmacists to branches."
  - Counter computers: the card title just repeats "Counter computers" / "Only a workspace administrator can enrol, prepare or revoke counter computers. Ask the owner or a manager with administrator access."
  - Download my data: "Only the pharmacy owner can export all data" / "... Ask the owner to download it." (this one is clear)
  - Day close: "Day close unavailable" / "This day-close screen requires day-close permission. Ask your workspace administrator to review your day-close permission."
  Problems for a member of staff: "unavailable" reads like a breakdown, not "this is not for your role"; the person to ask has five names (workspace administrator, owner, workspace owner, pharmacy owner, "a manager with administrator access"); "package", "CRM", "permission", "surface" are not shop words; Khata and Loyalty tell a cashier a "package" is required, which sounds like something has not been paid for; the "Reset selection and retry" and "Reload marketing" links lead straight back to the same refusal; no screen has a "Back to counter" or "Go to dashboard" button. The same wording problem is shown to the owner on Pharmacist queue ("...the surface itself is closed to your role") and at the bottom of Prescriptions ("Dispensing permission required").
- What should have happened: one shared message, in the same card, on every screen: what this screen is, that it is not open to your role, who to ask (one name for that person), and one button back to where the person works (§7 "Explain what happened, what remains safe, and the next available action").
- Screenshot: v3-no-permission-khata-1440-light.png, v3-no-permission-controlled-register-375-dark.png, v3-no-permission-cameras-1440-light.png, v3-no-permission-counter-computers-1440-light.png, v3-pharmacist-queue-owner-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/khata/page.tsx:144-156; loyalty/page.tsx:128-140; marketing/page.tsx:118-134; reports/page.tsx:115-131; src/components/pharmacy/cameras/pharmacy-cameras-console.tsx:271; src/components/pharmacy/dispensing/controlled-register-console.tsx:97-110; src/app/(app)/pharmacy/settings/branches/page.tsx:35; src/components/pharmacy/counter-computers.tsx:921; src/components/pharmacy/counter/day-close-console.tsx:122,177 (CONFIRMED by reading the code)
- Reproduced twice: yes (1440 light and 375 dark, separate page loads)
- Re-check by a second tester: Confirmed, with a correction. Fresh loads as qa.cashier at 1440 light, all ten addresses. Every title and message matches the quotes word for word. Three screens have a link that points at the same address (Khata and Loyalty "Reset selection and retry", Marketing "Reload marketing"), so "two offer a retry" should read three links on three screens (the finding lists all three in its own bullet list). Cited lines checked and correct (khata/page.tsx:144-156, loyalty/page.tsx:128-140, marketing/page.tsx:118-134, reports/page.tsx:115-131, cameras console :271, controlled-register-console.tsx:97-110, settings/branches/page.tsx:35, counter-computers.tsx:921, day-close-console.tsx:122 and :177). Corrections: (1) the cashier's own menu shows only Dashboard, Counter, Procedures, Settings, Team, so a cashier reaches these screens only by a typed address, bookmark or shared link; (2) "none offers a way back" is true of the card, but the normal top menu (Dashboard, Counter) stays on screen above it. I did not re-check the 375 dark pass or the owner's Pharmacist queue wording.

### Accounts and Finance screens: A cashier who lands on these screens often gets a normal-looking form and no word that they have no access
- Role, screen, size, theme: Cashier (QA Cashier), 1440 light and 375 dark
- Steps: 1. Sign in as cashier. 2. Open `/pharmacy/accounts` (not in the cashier's menu; reached by a shared link or typed address). 3. Open each link.
- What happened:
  - The Accounts index shows the cashier all 15 links with no hint that every one will refuse.
  - Five screens show the full filter form with an EMPTY branch list ("Choose a branch" is the only entry) and the prompt "Choose a branch", and never say "you do not have access": Supplier expense invoice aging, General journal vouchers, Journal entry lookup, Posted cash coverage, Trial-balance control. The cashier cannot choose anything and is not told why.
  - Cash flow, Profit and loss, Card provider refunds and Fiscal exceptions show the form (Cash flow lists both branches, including Johar Town where this cashier does not work) and refuse underneath; on a phone the refusal is below the fold.
  - Where a refusal is shown, there are more than a dozen different sentences for the same thing, none says what to do next (for example "ask the owner"), and most are written in system terms: "Your authenticated tenant, active branch, Pharmacy Finance licence and owner finance permissions must all allow this read." · "Owner financial-report capability, Pharmacy Reports, and existing Finance workspace authorization are required. No cheque evidence was read." · "Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required." · "Administrator, operational report, financial report, Pharmacy Finance, and Pharmacy Reports access are all required. Export is disabled." · "Owner Pharmacy Reports access and operational plus financial report capabilities are required." · "An organization administrator must perform financial postings and approve tax versions." (Finance) · "Administrator financial-report access is required." (Balance sheet) · "Organization administrator access is required." (Account activity).
- Should happen (contract section 7: "Explain what happened, what remains safe, and the next available action"): one plain message on every screen, shown instead of the form: "Only the owner can open the accounts. Ask the owner if you need this."
- Good: Finance and Balance sheet do replace the whole page with one short card; no figures leak to the cashier on any of the 17 screens.
- Screenshots: `v1-cashier-aging-no-refusal-empty-branch-list-1440-light.png` (and `-375-dark`), `v1-cashier-trial-balance-no-refusal-1440-light.png`, `v1-cashier-fiscal-admin-role-wording-1440-light.png`, `v1-cashier-cash-flow-refusal-1440-light.png`, `v1-cashier-finance-permission-required-1440-light.png` (and `-375-dark`), `v1-cashier-accounts-index-all-links-1440-light.png`
- Likely file and line: `accounts/branch-picker.tsx` (returns no branches to non-owners, page still draws the form) (GUESS); messages in each `accounts/*/page.tsx`, for example `balance-sheet/page.tsx:37-41`, `finance/page.tsx:97-101`, `balance-sheet-report.tsx:69`
- Reproduced twice: yes (1440 light and 375 dark runs)
- Finance role being shut out of these screens: known, PR 2413.
- Re-check by a second tester: Confirmed. As QA Cashier: index lists all 15 links; Supplier aging, Trial-balance control and General journal show the form with only "Choose a branch" in the list and no refusal; Cash flow lists both branches including Johar Town; Finance and Balance sheet show the short "Permission required" cards with the quoted sentences. The GUESS on the cause is right: accounts/branch-picker.tsx:27 returns no branches to non-ADMIN users and the page still draws the form. Other refusal sentences and the 375 dark run not re-checked.

### Stock and buying screens: "No access" messages for a cashier are written in system language and offer no next step
- Role, screen, size, theme: cashier, /pharmacy/purchasing, /pharmacy/purchasing/receiving (and suppliers, price-lists), /pharmacy/inventory/transfers, /pharmacy/medicines, /pharmacy/medicines/prices, /pharmacy/medicines/staged, /pharmacy/regulatory; 1440 light and 375 dark
- Steps: 1. Sign in as qa.cashier. 2. Open each address directly.
- What happened (each screen does show a calm card in the normal layout, no blank page, no permission key, no error code; that part is good). The words:
  - Purchasing, all tabs: "Purchasing and receiving are restricted to users with the procurement capability ... Nothing on this page has been hidden because of missing data — the surface itself is closed to your role."
  - Medicines: the page title changes to "Medicine reference connectors" with "Normalize reference sources into reviewable medicine candidates", then "Catalog administration permission required ... A workspace administrator must upload source files, inspect provenance, and publish reference assertions. No connector data has been exposed or changed."
  - Price intelligence: "Price review permission required. Ask your administrator for pharmacy safety access." (a price screen asking for "safety" access).
  - Staged medicines: "Review permission required. An active workspace administrator with pharmacy access must select a valid branch, source and batch. No candidates have been changed." plus a "Reset selection" link that leads back to the same message.
  - Transfers, labels: "Permission required. Ask a workspace administrator for pharmacy inventory access." (short and clear; the best of the set).
  - Regulatory: "This page is not available to you. Your workspace administrator maintains the regulatory profile. If you are the administrator and this workspace has no pharmacy licence, your DevFathom account manager assigns it."
  - None of them has a button or link back to somewhere the cashier can work (0 links or buttons inside the message area on 5 of 6 screens).
- What should have happened: one plain sentence ("You cannot open Purchasing. Ask the owner if you need it.") and a link back to the Counter (contract section 7: "Explain what happened, what remains safe, and the next available action").
- Screenshot: v2-cashier-no-access-medicines-1440-light.png, v2-cashier-no-access-purchasing-375-dark.png, v2-cashier-no-access-prices-1440-light.png, v2-cashier-no-access-staged-1440-light.png
- Likely file and line (CONFIRMED by reading the code): src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx:113-133; src/app/(app)/pharmacy/medicines/page.tsx:47-62; src/app/(app)/pharmacy/regulatory/page.tsx:35-50 (this one also shows "not available to you" for ANY loading failure, because the catch has no condition)
- Reproduced twice: yes (three separate loads)
- Note for the permissions lane: the same cashier CAN open /pharmacy/inventory (full page with all forms), /pharmacy/inventory/expiry and /pharmacy/inventory/imports by typing the address. Seen, not investigated here.
- Re-check by a second tester: Confirmed. As qa.cashier at 1440 light, direct address. Every quoted sentence is exact. Buttons/links inside the message area: 0 on Purchasing, Medicines, Price intelligence, Transfers, Regulatory; 1 on Staged ("Reset selection"). Medicines card also begins "Your role cannot review proposed medicines. Ask a pharmacist with catalogue review permission to review this import." regulatory/page.tsx:34 is a bare `catch {` as stated. The note is also true: the cashier opens /pharmacy/inventory in full (all forms, 226 links and buttons) by typing the address; one 403 appears in the browser console on that page.

### Roles: Accounts pages opened by address show a working form instead of "no access"
- Role, screen: every non-owner role; /pharmacy/accounts and the pages under it; 1440x900 light
- What happened: /pharmacy/accounts lists 15 report links to a cashier ("Each page checks your access when it opens"); every one then refuses or shows an empty form. Supplier expense invoice aging, General journal vouchers, Journal entry lookup, Posted cash coverage and Trial-balance control draw their full form with an empty "Choose a branch" picker and the line "The branch selection narrows the request; it does not grant access to that branch." Nothing says the person has no access. Cash flow lists both branch names ("Gulberg Counter E2E", "Johar Town QA Branch") to a cashier assigned to one. Card provider refunds shows a bare branch picker to inventory, finance, auditor, manager and owner-operator.
- Should be: one refusal panel, the same as Balance sheet shows ("Permission required").
- Screenshots: perm-cashier-accounts-hub-links-all-refuse-1440-light.png, perm-cashier-journal-lookup-form-no-refusal-1440-light.png, perm-cashier-cash-flow-lists-other-branch-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:60 (branch names read before the access check; from the code-reading note) (GUESS for the others)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### Roles: The no-permission state is worded about thirty different ways
- Titles seen on refusal panels: "Permission required" (9 screens, with 8 different sentences under it); "You do not have purchasing access" (7 screens, also used for the financial-access refusal in finding 4); "You do not have controlled-register / pharmacist review / prescription / substitution access"; "This page is not available to you" (3); "Financial report access required" (2); "Reports unavailable"; "Report unavailable"; "Repeat report unavailable"; "Replenishment reports unavailable"; "Comparison unavailable"; "Projection unavailable"; "Evidence unavailable"; "Cameras unavailable"; "Day close unavailable"; "Counter unavailable"; "Prepaid console unavailable"; "Khata access required"; "Loyalty access required"; "Marketing access required"; "Owner access required"; "Recall review permission required"; "Price review permission required"; "Review permission required"; "Catalog administration permission required"; "Only the pharmacy owner can export all data"; "Only the pharmacy owner can open this"; "Procedures are not available to you"; "Access unavailable" (/organization); and three screens with a sentence and no title (Counter computers, Refill program, Provider refund account).
- Who to ask, as written: "a workspace administrator", "your workspace administrator", "your administrator", "an organization administrator", "the owner", "a workspace owner", "pharmacy owners", "a pharmacy administrator", "the owner or a manager with administrator access", "a pharmacist with catalogue review permission", "your DevFathom account manager". The owner is shown as "Workspace role: Admin" in the top bar and "ROLE Admin" / "Employee" on profile pages, while staff are "Staff" in the top bar.
- "Unavailable" is used both for "you are not allowed" and for "it failed to load" (for example "Replenishment reports unavailable: Report access, your session or source data is unavailable. Retry…" with a "Retry report access" button shown to a cashier who will never get in).
- Good examples already in the product to copy: Printer settings ("Only a workspace administrator can change printer settings. You can still print a test page."), Download my data ("Only the pharmacy owner can export all data… Ask the owner to download it.").
- Screenshot: the refusals above; no extra file.
- Likely file and line: each page's own file; shared wording lives in src/lib/pharmacy/plain-language.ts (GUESS)
- Reproduced twice: yes (text captured from all 670 loads)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## F-112. Times are shown in UTC on two screens, five hours off the shop's clock
- Severity: CONFUSES
- What this is: Supplier-credit follow-up and Purchasing > Returns & claims print times in UTC computer format while every other screen uses Karachi time.

### Money: Supplier-credit follow-up prints times in UTC computer format on a screen that otherwise speaks Karachi time
- Role, screen: owner, Reports > Supplier-credit follow-up (/pharmacy/reports/supplier-credit-follow-up), 1440x900, light
- Steps: 1. Open the screen, choose Gulberg, press "Prepare draft".
- What happened: "0 records on this page. Page limit: 50. Observed: 2026-12-01T00:24:10.516Z." twice, next to "Prepared at: 1 Dec 2026, 5:24 AM PKT" on the same page. Between midnight and 05:00 Karachi time the UTC stamp shows the previous day's date.
- What should have happened: the same "1 Dec 2026, 5:24 AM PKT" style as the rest of the page.
- Screenshot: money-supplier-credit-utc-times-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/supplier-credit-follow-up/page.tsx:113 and :123 (CONFIRMED)
- Reproduced twice: yes (pass 3 00:24:12, pass 4 00:28:45, screenshot 00:27:42)
- Re-check by a second tester: Confirmed. /pharmacy/reports/supplier-credit-follow-up?branch=Gulberg&from=2026-11-02&to=2026-12-01 at 00:55 UTC: "0 records on this page. Page limit: 50. Observed: 2026-12-01T00:55:33.722Z." twice, and "Prepared at: 1 Dec 2026, 5:55 AM PKT" on the same page. Lines right (page.tsx:113 and :123).

### Stock and buying screens: Returns & claims shows the time in UTC, five hours off the shop's clock
- Role, screen, size, theme: owner, /pharmacy/purchasing/returns after choosing a branch, all sizes
- Steps: 1. Purchasing > Returns & claims. 2. Choose Gulberg. 3. Read "Supplier-credit follow-up".
- What happened: "As of 1 Dec 2026, 12:30 AM UTC." The workspace is set to Asia/Karachi, where it was 5:30 AM. Other screens in this lane use Karachi time ("Times are in Asia/Karachi" on the regulatory screen).
- What should have happened: shop time.
- Screenshot: v2-returns-utc-time-and-wording-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/returns/follow-up-queue.tsx:24 (CONFIRMED for the place; the formatter `date()` not read)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Purchasing > Returns & claims > Gulberg at 00:47 UTC: "As of 1 Dec 2026, 12:47 AM UTC. Age measures time since issue, not a contractual overdue deadline. Read-only priorities; reload for current records." Karachi time was 5:47 AM. follow-up-queue.tsx:24 is the line.

## F-113. Money, dates and quantities are written differently from screen to screen
- Severity: COSMETIC
- What this is: At least six ways of writing money (PKR, Rs, bare numbers, with and without thousands separators, "(currency not confirmed)"), five ways of writing dates and times, and three ways of writing stock quantities in one table. Large amounts such as 3129564.78 are hard to read.

### Money: Money is written in at least six different ways, several of them hard to read for large amounts
- Role, screens, 1440x900, light. One finding, list of places (all seen in pass 3 and again in pass 4):
  - "PKR 1,089.50" (Reports, Compare branches, Khata, Purchasing): the clear one.
  - "PKR 1,090" whole rupees (Dashboard, Inventory): see finding 3.
  - "1059.50" with no currency and no thousands separator (Finance statements, Profit and loss, Day close tiles "1053.00", Trial balance, Cash flow, Posted cash coverage). At Johar Town the Balance sheet and Trial balance read "3129564.78": three million rupees with no commas.
  - "PKR 1059.00" with currency but no thousands separator (Finance ledger margin, true profit, "Cash PKR 1052.00"; Balance sheet totals "PKR 228178.68"; Finance journal "Debits PKR 3129564.78").
  - "1,059.50 (currency not confirmed)" (Finance > Gross-margin comparison). Every amount in that table carries "(currency not confirmed)" although the workspace currency is PKR and the section above it on the same page says "Amounts in PKR".
  - "CASH · Received 1058.50 · Refunds 30.50 · Net 1028.00 PKR" currency at the end (Day close).
  - "Rs" instead of "PKR": Finance field label "Minimum balance to remind (Rs)" (seen on screen); the medicine pack screens also format prices as "Rs" (src/components/pharmacy/medicine-pack-setup.tsx:20, read in code, not opened by me).
  - Units: Inventory tile "187,650" with commas, but for the owner "8060 units at risk", "20832 units at risk" without, on the same page (the auditor's version of the same card writes "8,060 units").
- What should have happened: one money format for the whole product (the design contract asks for tabular numbers in ledgers, section 4, and one component for figures, section 6 "KPI or ledger figure: stat.tsx"); thousands separators always.
- Screenshots: money-finance-statement-formats-1440-light.png, money-balance-sheet-johar-inventory-1440-light.png, money-balance-sheet-gulberg-liabilities-1440-light.png, money-finance-margin-comparison-zero-1440-light.png, money-inventory-johar-expiry-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-receipt.ts:298 `formatMinor` (no separators; Reports adds commas by hand at src/app/(app)/pharmacy/reports/page.tsx:180); src/app/(app)/pharmacy/finance/financial-statements.tsx:18-22; src/app/(app)/pharmacy/finance/page.tsx:56; src/app/(app)/pharmacy/finance/margin-comparison.tsx:25; src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:25 (CONFIRMED: each screen has its own formatter)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen 00:53 to 00:55 UTC: "PKR 1,207.00" (Reports); "PKR 1,207" (Dashboard); "1177.00" (Profit and loss, Day close tiles "1170.50"); "3129564.78" (Johar Balance sheet row); "PKR 1169.50", "PKR 244050.80", "Debits PKR 3129564.78" (Finance, Balance sheet totals, journal); "1,177.00 (currency not confirmed)" (Gross-margin comparison, every cell); "CASH · Received 1176.00 · ... Net 1145.50 PKR" (Day close); label "Minimum balance to remind (Rs)" (Finance, from khata-reminder-settings-panel.tsx:94); owner Inventory "8060 units at risk", "20832 units at risk" beside tile "187,650", auditor "8,060 units". Design contract section 4 ("Numeric ledgers use tabular numbers") and section 6 (stat.tsx for KPI or ledger figures) exist as cited. Correction to the file list: src/app/(app)/pharmacy/finance/page.tsx:56 is a formatter that does add separators (en-PK locale); the Finance amounts without separators come from financial-statements.tsx:18-22 and the ledger report components. medicine-pack-setup.tsx:20 does format as "Rs" (read in code only, as the tester said).

### Accounts and Finance screens: Money is hard to read: no thousands separators, three ways of writing the currency
- Role, screen, size, theme: Owner, all money screens
- What happened: "3129564.78", "242895.68", "228178.68" with no commas (Balance sheet, Trial balance, Finance); the same page mixes bare numbers (profit and loss "1059.50"), "PKR 1052.00" and "(Rs)" (khata reminder field); "-0.00" in the margin comparison; dates are "1 Dec 2026" in most places but "2026-12-01" in Supplier aging ("As of the end of 2026-12-01 (PKT)"), Fiscal exceptions and Finance's True profit line.
- Should happen: Rs 3,129,564.78 everywhere, one date style.
- Screenshot: `v1-money-no-thousands-separators-1440-light.png`
- Likely file and line: `balance-sheet/balance-sheet-report.tsx:20-26` (own money formatter), similar local formatters per screen (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Seen: "PKR 244048.30", "242878.80" (Balance sheet), "PKR 1176.50" and bare "1177.00" on Finance, "Minimum balance to remind (Rs)", "-0.00 (currency not confirmed)", "As of the end of 2026-12-01 (PKT)" on Supplier aging, "from 2026-11-01 up to (not including) 2026-12-02" in True profit, next to "1 Dec 2026" elsewhere. balance-sheet-report.tsx:20-26 is indeed a local formatter with no grouping.

### Stock and buying screens: Dates, money and quantities are written differently from screen to screen
- Role, screen, size, theme: owner, all sizes
- What happened:
  - Dates: "30-Jun-2028" and "30-Sept-2027" (four-letter month only for September) on Inventory and Expiry; "Sep 1, 2026" on Regulatory; "2026-12-01" on Price intelligence; "1 Dec 2026" on Returns.
  - Money: "PKR 1,329" on Inventory and "PKR 1,328.60" for the same 60-day figure on the Expiry board (the two screens agree once rounded: 0 / 1,328.60 / 10,162.73 checked side by side); "Rs 77.00" on Price intelligence and the FBR check.
  - Quantities: "1060 units at risk", "2250 units" without a comma next to "20,832" and "PKR 10,163" with one.
  - Stock on hand reads three ways in one column: "700 units · 7 sealed + 0 loose", "39 boxes (780 units) · 39 sealed + 0 loose", and "3 boxes (240 caps) · 1 sealed + 160 loose" (says 3 boxes while only 1 is sealed).
  - The same medicine has two names on Inventory: "Fathomol" in the stock table and "Fathomol E2E" in the daily count table and every dropdown.
  - At 1440 the last column heading of the stock table is cut ("PACK ACTIC") because the table is a little wider than its card.
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:781 (brand name used in the table, product name elsewhere), :812-820 (quantity text) (CONFIRMED by reading the code for those two; the rest GUESS)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen: "30-Sept-2027" (Inventory), "Sep 1, 2026" (Regulatory), "2026-12-01" (Price intelligence), "1 Dec 2026" (Returns); "PKR 1,329" (Inventory) against "PKR 1,328.60" (Expiry board) and "PKR 9,841" against "PKR 9,841.10": same figures, rounding only, no disagreement; "1870 units at risk" on Inventory against "1,870" on the Expiry board; "Rs 77.00" on Price intelligence and "Rs 1,200,000" on the FBR check against "PKR" elsewhere; last column heading cut to "PACK AC" at 1440 (table 1,331px in a 1,288px box; it scrolls inside its own box, which the contract allows). Corrections: (a) the Fathomcillin row now reads "2 boxes + 7 strips + 9 caps (239 caps) · 1 sealed + 159 loose" (one capsule sold since). SQL for batch FCL-4401: on hand 239, sealed packs 1, loose 159, 80 per box, so the stock figure is RIGHT; "2 boxes" is the total written in box-sized amounts, not a count of sealed boxes. It is wording, and it may belong with the loose-unit selling work (PR 2392, 2424). (b) "Fathomol" against "Fathomol E2E" is partly seed data: that one medicine is the only one with a brand name different from its product name; page.tsx:781 does prefer the brand name in the stock table only.

### Selling, dispensing and settings screens: Dates and times are written five different ways across these screens
- Role, screen: owner
- What happened: Controlled register and Loyalty "1 Dec 2026, 4:47 AM PKT"; Khata "Last payment 2026-12-01"; Day close "for 2026-12-01", "Opened 04:43", "Reopened for trading at 05:03"; Prescriptions register "01/09/2026–01/09/2027" (day or month first is not clear); Counter computers "11/30/2026, 11:48:54 PM" (the computer's own clock and style, not Pakistan time: the same moment is 1 Dec 04:48 in Karachi); Counter "01 Dec 2026".
- What should have happened: one style, in the pharmacy's own time zone, everywhere.
- Screenshot: v3-counter-computers-wording-375-dark.png, v3-day-close-payment-codes-1440-light.png
- Likely file and line: src/components/pharmacy/counter-computers.tsx:59 (`date.toLocaleString()`); src/app/(app)/pharmacy/khata/page.tsx:263-265; day-close-console.tsx (GUESS for lines)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen on fresh loads as owner: Controlled register "1 Dec 2026, 4:47 AM PKT"; Loyalty "1 Dec 2026, 4:45 AM PKT" and "1 Sept 2026"; Khata last payment "2026-12-01"; Day close "for 2026-12-01", "Opened 04:43", "Reopened for trading at 05:03"; Prescriptions "01/09/2026–01/09/2027"; Counter computers "11/30/2026, 11:48:54 PM"; Counter "01 Dec 2026". Correction: the Counter computers time is written by the browser in the computer's own language and time zone (counter-computers.tsx:59). The test browser runs in US English on UTC, so "not Pakistan time" is partly an artefact of the test machine; on a shop computer set to Pakistan it would show Pakistan time, still in a different style and with seconds. The real point (several styles, one of them left to the computer) stands.

### Stock: Stock quantities are written three different ways in the same table
- Role, screen: any, /pharmacy/inventory "Lots by earliest expiry"
- What happened: "700 units - 7 sealed + 0 loose" (box of 100 tablets), "39 boxes (780 units) - 39 sealed + 0 loose" (box of 20 sachets), "3 boxes (240 caps) - 1 sealed + 160 loose" (says 3 boxes, 1 sealed), "2 tabs - 0 sealed + 2 loose". Boxes of strips are never shown as boxes.
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen: "700 units · 7 sealed + 0 loose", "39 boxes (780 units) · 39 sealed + 0 loose", "4 boxes (20 units) · 4 sealed + 0 loose", "30 units · 30 sealed + 0 loose". The example "3 boxes (240 caps) · 1 sealed + 160 loose" was not on the page text I searched (stock may have moved), so that one line is unverified.

## F-114. The same screen has different names in the menu, the path line and the page title; some path lines show raw address words
- Severity: COSMETIC
- What this is: For example "Liquidity-kpi", "Provider-refunds", "Drap-recalls" and "Fbr-tier-1" appear in the path line at the top, and Cameras sits under the Reports menu while its path says Settings.

### Accounts and Finance screens: The same screen has up to three different names
- Role, screen, size, theme: Owner, all sizes
- What happened (link on the Accounts index → breadcrumb at the top → page title):
  - "Classified cash-flow projection" → "Classified cash-flow projection" → "Cash flow"
  - "Recorded cheque maturity" → "Recorded cheque maturity" → "Cheques due"
  - "Journal evidence export" → "Journal evidence export" → "Download account entries"
  - "Account activity bridge" → "Account activity bridge" → "Account activity"
  - "Posted cash coverage" → "Liquidity-kpi" (the raw web address) → "Posted cash coverage"
  - "Card provider refunds" → "Provider-refunds" (raw web address) → "Card provider refunds"
  - "Supplier expense invoice aging" is the screen where bills are recorded and paid, not only aged.
  - The small label above the title is "PHARMACY ACCOUNTS" on 15 screens, "PHARMACY / ACCOUNTS" on one, "PHARMACY OPERATIONS" on Finance.
- Should happen: one name per screen (the plain page titles are the good ones).
- Screenshot: `v1-breadcrumb-raw-slug-1440-light.png`
- Likely file and line: `src/components/layout/topbar-breadcrumbs.tsx:35-47` (two routes missing, four out of date; the comment says they "use their page headings") and `accounts/page.tsx:17-108` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. All six index → breadcrumb → title rows reproduced, including the raw "Liquidity-kpi" and "Provider-refunds" breadcrumbs; eyebrow "PHARMACY / ACCOUNTS" on Download account entries only, "PHARMACY OPERATIONS" on Finance. topbar-breadcrumbs.tsx:35-47 right (liquidity-kpi and provider-refunds missing from the map).

### Stock and buying screens: The path line at the top shows raw address words and names that differ from the page title
- Role, screen, size, theme: owner, 1440 (the path line is not shown at 1024 and below), both themes
- What happened: "Pharmacy > Inventory > Drap-recalls" (page title "DRAP recall alerts"); "Regulatory profile > Fbr-tier-1" ("Am I Tier-1?"); "Medicine catalog" (title "Medicine catalogue", two spellings on one screen); "Purchasing > Receiving" ("Goods in"); "Orders" ("Requisitions & orders"); "Returns" ("Returns & claims"); "Imports" ("Imported stock"); "Prices" ("Price intelligence"); "Labels" ("Shelf and price labels").
- Screenshot: v2-breadcrumb-raw-address-1440-light.png
- Likely file and line: src/components/layout/topbar-breadcrumbs.tsx:54-75 (no entries for the sub-pages, so line 107 falls back to the address word) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Read the path line on 15 screens at 1440 light: "Pharmacy > Inventory > Drap-recalls" (h1 "DRAP recall alerts"), "Pharmacy > Regulatory profile > Fbr-tier-1" (h1 "Am I Tier-1?"), "Medicine catalog" vs h1 "Medicine catalogue", "Purchasing > Receiving" (h1 "Goods in"), "Orders", "Returns", "Imports", "Prices", "Labels", also "Staged" and "Transfers", "Expiry". All as written.

### Selling, dispensing and settings screens: The trail at the top shows pieces of the web address instead of the screen's name
- Role, screen, size, theme: owner, 1024 and 1440 (the trail is hidden on phone and tablet)
- Steps: open each screen and read the trail next to the user name.
- What happened: "Pharmacy > Settings > Data-export" (screen is "Download my data"), "Pharmacy > Settings > Pharmacist-check", "Pharmacy > Settings > Provider-refunds", "Pharmacy > Reports & Insights > Branch-comparison", "> Repeat-purchasing", "> Supplier-credit-follow-up", and on the not-found screen "Pharmacy > Does-not-exist". Other screens have proper names ("Branch assignments", "Your PIN").
- What should have happened: the screen's own title.
- Screenshot: v3-breadcrumb-raw-address-1440-light.png
- Likely file and line: src/components/layout/topbar-breadcrumbs.tsx:99-108 (falls back to the address piece with a capital letter) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Fresh loads as owner, 1440 light: "Pharmacy > Settings > Data-export", "> Pharmacist-check", "> Provider-refunds", "Pharmacy > Reports & Insights > Branch-comparison", "> Repeat-purchasing", "> Supplier-credit-follow-up", "Pharmacy > Does-not-exist"; proper names on Counter computers, Printer settings, Day close. topbar-breadcrumbs.tsx:99-108 is the fallback that capitalises the address piece, as cited. 1024 not re-checked.

### Selling, dispensing and settings screens: Names do not match between the menu, the trail and the page title; the small label above titles is written three ways; the browser tab of Prepaid tiers has no name
- Role, screen: owner, several
- What happened: menu "Marketing & growth" / title "Marketing"; menu "Reports & Insights" / title "Reports"; trail "Orders" / title "Customer orders"; trail "Refills" / title "Refill program". The small label above the title is "PHARMACY / CUSTOMERS" (slash), "PHARMACY · PKR", "PHARMACY · SUBSTITUTIONS" (dot), "PHARMACY SETTINGS", "PHARMACY DEVICES", "PHARMACY OPERATIONS", "CAMERA SETTINGS", "OWNER ONLY" (no separator). The top-left says "Company workspace" on every screen but "Pharmacy workspace" on the Counter, and the phone search button is named "Search company hub". The browser tab for /pharmacy/loyalty/prepaid reads "DevFathom Hub" while every other screen has its own tab name.
- What should have happened: one name per screen everywhere (§6 Page header; §6 Navigation).
- Screenshot: v3-marketing-test-wording-1440-light.png (title "Marketing" under trail "Marketing & growth")
- Likely file and line: src/components/layout/sidebar.tsx:410,444 against the PageHeader headings; src/app/(app)/pharmacy/loyalty/prepaid/page.tsx (no page title set) (CONFIRMED for prepaid by reading the code; others by looking)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## F-115. Many buttons and boxes are smaller than the 44 px the Studio contract asks for (section 6)
- Severity: COSMETIC
- What this is: Controls of 28 to 36 px on Finance, Inventory, Expiry, Transfers, Regulatory and several settings screens, including main action buttons, and small touch targets in the top bar at phone width.

### Accounts and Finance screens: Many controls are shorter than the 44 px the contract requires
- Role, screen, size, theme: Owner, all four sizes (heights do not change with size)
- Measured:
  - Finance: the main action of five forms is 32 px tall: "Post transaction", "Close period", "Add statement line", "Publish approved version", "Create settlement batch"; also "Compare periods" 32, "Switch branch" 32, "Reload merchant details" 32, "Reload reminder schedule" 32, "Balance sheet" 36, both statement date boxes 32.
  - Balance sheet date box 32; Cash flow both date boxes 32; Account activity both date boxes 32, "Read bridge" 36, "Download CSV" 36.
  - "Back to finance" / "Back to reports" links are 18 px tall (Journal entry lookup, Profit and loss).
  - 12 of 96 controls on Finance are under 44 px at phone width.
- Screenshot: `v1-finance-short-buttons-375-light.png`
- Likely file and line: shared defaults `src/components/ui/input.tsx:12` (32 px) and `src/components/ui/button.tsx:25` (32 px); the screens that look right pass `min-h-11` themselves, e.g. `ap-aging/page.tsx:113`; missing in `finance/page.tsx` and `cash-flow/page.tsx:160-166` (CONFIRMED)
- Reproduced twice: yes (sweep and a separate measuring run)
- Re-check by a second tester: Confirmed. Measured at 1440: on Finance "Post transaction", "Close period", "Add statement line", "Publish approved version", "Create settlement batch", "Compare periods", "Switch branch", "Reload merchant details", "Reload reminder schedule" are 32 px, "Balance sheet" 36, the two top statement date boxes 32; Balance sheet date box 32; Cash flow date boxes 32; Account activity date boxes 32, "Read bridge" 36, "Download CSV" 36. Contract line 270 quoted exactly. button.tsx:25 (h-8) and input.tsx:12 (h-8) right. The "12 of 96 at phone width" count and the 18 px back links were not re-measured.

### Stock and buying screens: Many buttons and boxes are 28-32px tall, below the 44px the contract asks for; field shapes differ between sister screens
- Role, screen, size, theme: owner, measured at 375 light; same at every size
- What happened (contract section 6: "Controls should be at least 44px tall for primary forms and touch-heavy contexts"):
  - /pharmacy/inventory: 29 text boxes at 32px (location name, code, temperatures, counted packs, units, witness PIN, reason ...) next to dropdowns that are 44px in the same row; 7 action buttons at 32px ("Open branch", "Create location", "Freeze count scope", "Submit counted stock", "Record write-off", "Allocate transfer", "Issue recall and block stock"); 23+ "Print labels" links at 28px; "Refresh signals" 28px; header links "Import opening stock", "Imported stock references", "Shelf labels" 32px.
  - /pharmacy/inventory/expiry: 9+ rounded "pill" buttons at 28px ("Draft return claim", "Draft supplier return", "Quarantine units") and 16+ boxes at 32px.
  - /pharmacy/inventory/transfers: "Open branch", "Switch on" 32px. /pharmacy/inventory/imports: "Previous", "Next" 32px. /pharmacy/inventory/import and /pharmacy/purchasing/price-lists: "Download CSV template" 32px. /pharmacy/medicines/prices: "Export CSV" 32px.
  - /pharmacy/regulatory: "Save this version", the main button of the whole form, is 32px while "Save province", "Add window" and "Save coverage hours" on the same page are 44px.
  - Purchasing (all 7 tabs), Labels, Medicines and the FBR check are all 44px: these are right.
  - Corner shapes of text boxes differ inside the same family: 3px on "Add medicine", 12px on all Purchasing forms and Labels, 16px (pill-like at 32px height) on Inventory, Expiry, Imports, Regulatory.
- Screenshot: v2-inventory-small-controls-1440-light.png, v2-expiry-small-pill-buttons-nested-cards-375-dark.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:59 (`inputClass`) and the plain `<Input>` / `<Button>` uses at :1042, :1420; src/components/pharmacy/inventory/expiry-board.tsx:429, 503, 539, 601 (`size="sm"`); src/components/pharmacy/regulatory-profile-form.tsx:921 (CONFIRMED by reading the code)
- Reproduced twice: yes (sweep metrics and a separate measuring run)
- Re-check by a second tester: Confirmed, with a correction. Measured at 375 light on /pharmacy/inventory: "Open branch", "Create location", "Freeze count scope", "Record write-off", "Allocate transfer", "Issue recall and block stock" 32px; text boxes 32px with 16px corners beside 44px dropdowns with 12px corners; "Print labels" 28px; header links 32px. /pharmacy/regulatory: "Save this version" 32px, "Save province" / "Add window" / "Save coverage hours" 44px. Contract line 270 quoted exactly. Correction to the file reference: inventory/page.tsx:59 `inputClass` is itself 44px (`min-h-11`) and is what the dropdowns use; the 32px boxes and buttons are the plain `<Input>` / `<Button>` uses.

### Selling, dispensing and settings screens: Some buttons and boxes are smaller than the 44 px the design contract asks for on forms and touch screens
- Role, screen, size: owner, 375 (same sizes at every width)
- What happened (measured height): Controlled register correction form: "Reason", "Corrected quantity" and "Pharmacist PIN" boxes 36 px, "Add correction" 36 px, "Print register" 36 px (the two dropdowns next to them are 44 px). Customer orders: "Add" 49x36, search box 32 px, "Refill program" link 32 px. Refill program: "Open due cycles now" 32 px, "Customer orders" 32 px. Reports header: "Print / Save as PDF", "Export CSV" and the four report links 36 px, "Review campaigns" and "Refresh signals" 32 px. Onboarding step links ("Open organization" and others) 20 px. Dashboard "Edit dashboard" 32 px.
- What should have happened: at least 44 px (§6 Buttons and controls; Select and SelectField).
- Screenshot: v3-controlled-register-phone-375-dark.png
- Likely file and line: src/components/pharmacy/dispensing/controlled-register-console.tsx (correction form); src/components/pharmacy/customer-ordering-console.tsx; src/components/pharmacy/refill-program-console.tsx; src/app/(app)/pharmacy/reports/page.tsx (GUESS for lines)
- Reproduced twice: yes (same numbers at 1440 and 375)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### Roles: Small touch targets in the shell and on the dashboard at phone width
- Role, screen: owner and cashier, /dashboard, 375x812 light
- What happened: shell: Notifications 36x36, logo link 40x40 (the other top-bar buttons are 44x44). Owner dashboard: eight "Open report" links 79x20, "Edit dashboard" 142x32, "Draft POs per distributor" 204x32. The dashboard is being rebuilt (PR 2390, 2437); listed only so the sizes are carried over.
- Screenshot: perm-owner-dashboard-small-targets-375-light.png
- Likely file and line: src/components/layout/topbar.tsx (bell `h-9 w-9`) (CONFIRMED for the bell); dashboard cards (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## F-116. Small layout slips against the Studio contract
- Severity: COSMETIC
- What this is: Minor look-and-feel breaks collected screen by screen.

### Accounts and Finance screens: Small look-and-feel breaks on Finance
- Role, screen, size, theme: Owner, `/pharmacy/finance`
- What happened:
  - "The business day ends at" is the browser's own plain drop-down (square, system arrow) while every other choice on the page is the Studio drop-down (contract section 6, Select and SelectField). `v1-finance-native-select-1440-light.png` · `src/components/pharmacy/counter/day-end-hour-panel.tsx:130` (CONFIRMED)
  - Table headings are inconsistent inside one card: "Trial balance" uses the small capital mono labels the contract asks for (section 6, Tables); "Cash flow · posted cash and bank movements" right under it uses bold sentence-case headings.
  - "Ledger reports" filter row at 1440, and "Download account entries" at 1024: the label "… (midnight, PKT, not included)" wraps to two lines and pushes its box about 20 px lower than its neighbours.
  - Journal rows that are not sales say "Bill unavailable" ("Daily close · Bill unavailable", "Goods received · Bill unavailable", "Opening stock · Bill unavailable"); the journal's only pager is a bare "Next" link with no "page 1 of 2".
  - Fiscal exceptions: a paragraph of warning text sits loose between the page header and the first card.
- Likely file and line: `finance/financial-statements.tsx:244` ("Bill unavailable") (CONFIRMED); others as noted
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. First bullet (native drop-down for "The business day ends at", day-end-hour-panel.tsx:130) is ALREADY KNOWN: native selects to Studio selects, PR 2417; drop it. "Bill unavailable" on Goods received / Inventory count / Daily close rows and the bare "Next" pager are confirmed (financial-statements.tsx:244). Loose warning paragraph on Fiscal exceptions confirmed. Table-heading inconsistency and the wrapping label were not re-checked and are closer to style opinion.

### Stock and buying screens: Small layout slips against the Studio contract
- Role, screen, size, theme: owner
- What happened:
  - /pharmacy/inventory/expiry at 375: cards sit four deep (board card > distributor card > lot card > "Mark down" / "Return to supplier" / "Quarantine" cards), leaving about 220px of 375 for the text; lot titles wrap to three lines (contract section 6: "Cards should represent a real content group, not wrap every sentence or field"). Screenshot v2-expiry-small-pill-buttons-nested-cards-375-dark.png
  - /pharmacy/regulatory/fbr-tier-1: the "Not tax advice" card has about 8px inner padding while every other card on the page has about 20px.
  - /pharmacy/purchasing: two of the four headline figures show the word "Unselected" in headline size ("OPEN MATCH EXCEPTIONS: Unselected", "CREDIT OUTSTANDING: Unselected").
  - /pharmacy/medicines/prices and the medicines import table use strong dark column headings; the other tables in this lane use muted ones (contract section 6, tables: one style).
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Expiry board at 375 dark: board card > distributor card > lot card > action cards, about 209px left for a field label, lot title on three lines. FBR check: "Not tax advice" card has 8px padding, the other cards 20px. Purchasing overview: "OPEN MATCH EXCEPTIONS Unselected" and "CREDIT OUTSTANDING Unselected". Table column headings: rgb(17,17,16) on Price intelligence and the medicines import table, rgb(108,108,104) on Inventory, Imported stock and Regulatory.

### Selling, dispensing and settings screens: Small layout and grammar slips
- What happened:
  - Prescriptions register table on a phone: the Prescriber and Validity columns touch, reading "Dr Imran Shah01/09/2026–"; at 1440 the headings "REMAINING" and "ORIGINAL PRESCRIPTION" also touch (§6 Tables). Screenshot: v3-prescription-register-cramped-375-dark.png. File: src/components/pharmacy/dispensing/prescriptions-console.tsx (GUESS).
  - Controlled register on a phone shows each entry as a short card (number, date, medicine, batch, quantity, patient, pharmacist, balance) and leaves out the prescriber, the manufacturer, the patient's ID and address, "Emergency sale" and "PIN witnessed" that the desktop table shows. Screenshot: v3-controlled-register-phone-375-dark.png. File: src/components/pharmacy/dispensing/controlled-register-console.tsx (GUESS).
  - Customer orders: "1 PACKS". File: src/components/pharmacy/customer-ordering-console.tsx:430 (CONFIRMED).
  - Branch comparison: "— (1 events)". File: src/app/(app)/pharmacy/reports/branch-comparison/page.tsx:156 (CONFIRMED).
  - Marketing at 375: the branch name in the dropdown is cut ("Gulberg Counter E2").
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

