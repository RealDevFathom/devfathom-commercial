# Lane `integrity`: does the data hang together? (deep pass, 8 Dec 2026, about 14:27 to 14:46 UTC)

Read-only audit of workspace `org_pharmacy_counter_e2e` by SQL (SELECT only, read-only transaction) and read-only page views as the Owner (session `integrity-owner`) and the Auditor (`integrity-auditor`). Other testers were changing data while I worked, so every figure below carries the time it was read. Each finding was checked twice: the query was run a second time some minutes later and each screen was loaded a second time from a fresh page.

Money is written the way the screens write it (PKR with two decimals). The database keeps paisa.

Counts by severity: BLOCKS A SALE OR A LEGAL DUTY 1 · WRONG MONEY OR STOCK 2 · CONFUSES 6 · COSMETIC 0.

---

## Findings

### I-01 An emergency supply of a controlled medicine can never be completed with its prescription, and the patient is then refused any later emergency supply
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Pharmacist / Owner, Controlled register (`/pharmacy/controlled-register`), Counter (controlled medicine panel, "Emergency supply, no prescription"), Day close "Shift handover" note. 1440x900 light.
- What the data shows (read 14:34 and again 14:41 UTC, same rows):
  ```sql
  select id, status, "createdAt", "saleLineId" from pharmacy_emergency_rx_follow_ups
  where "organizationId"='org_pharmacy_counter_e2e';
  -- cmx3x4cm800jw1b7dcb2nvxe5  OPEN  2026-11-30 23:47:36  (patient Ayesha Karim E2E, Fathomadol 1 tablet)
  -- cmx3x4l3t00ki1b7dpj1mnadm  OPEN  2026-11-30 23:47:47  (Synthetic Patient 0c421fbe, Fathomadol 1 tablet)
  select pg_get_constraintdef(oid) from pg_constraint
  where conrelid='pharmacy_emergency_rx_follow_ups'::regclass and contype='c';
  -- CHECK ((status = 'OPEN'::text))
  ```
  Both "prescription still to come" markers are eight days old. The database only allows the value OPEN, and no code anywhere changes it: the marker is created and read, never closed.
- What happens to staff:
  1. Counter: sell a controlled medicine as "Emergency supply, no prescription" (pharmacist PIN). The register gets a row "Emergency sale".
  2. The patient brings the prescription next day. There is no screen, button or register action to record it. The Controlled register only offers "Add correction" (a quantity correction).
  3. Shift handover keeps saying "Pending Rx: 2 emergency supplies awaiting their prescription", and the number can only grow.
  4. Any later emergency supply of the same medicine to the same patient is refused for ever with "This patient already has an emergency supply of this medicine. File the missing prescription before another supply." (the check treats an open marker as a block, and the marker cannot be closed).
- What should happen: the pharmacist can file the prescription against the emergency entry (prescriber, prescription number, date), the marker closes, the register shows it, and the patient is no longer blocked.
- Screenshot: screenshots/integrity-register-emergency-rows-1440-light.png (two "Emergency sale" rows, nothing says a prescription is outstanding and nothing lets you file one)
- Likely file and line: prisma/migrations/20261021140000_controlled_register_sellable_balance/migration.sql:82 (`CHECK ("status" IN ('OPEN'))`); src/server/routers/pharmacy-sales.ts:3678-3691 (open marker blocks the next supply) and :3732 (only place a marker is written); src/lib/pharmacy/controlled-register.ts:65-67 (the refusal text); src/lib/pharmacy/shift-handover-operations.ts:54 (the count). No `update` of this table exists in `src/`. (CONFIRMED by reading the code)
- Product fault or test artefact: product fault. The two rows were made by the repo's own counter test through the app.
- Reproduced twice: the rows and the database rule, yes (two reads). The refusal in step 4 was not exercised in the app because this lane is read-only; it is confirmed from the code.

### I-02 After the first stock transfer between branches, each branch's balance sheet and trial balance stop balancing
- Severity: WRONG MONEY OR STOCK
- Role, screen: Owner, Finance > Balance sheet (`/pharmacy/accounts/balance-sheet?branch=...&cutoff=2026-12-09`) and Trial-balance control (`/pharmacy/accounts/trial-balance-control?branch=...&from=2026-11-30&to=2026-12-09`). 1440x900 light.
- Steps: 1. Transfer stock from Johar Town to Gulberg and receive it (another tester did this at 14:31 to 14:33 UTC: transfer `...i4vneb7v` PKR 11,534.00 in, transfer `...cxt99os0` PKR 2,788.00 out). 2. Open Balance sheet for Gulberg with the cutoff set to tomorrow. 3. Open it for Johar Town.
- What happened: Gulberg shows the orange badge "POSTED EQUATION GAP", "Assets − liabilities − equity = PKR 8746.00", "Reconciliation gap PKR 8746.00". Johar Town shows the same with PKR -8746.00. Trial-balance control for Gulberg shows "CLOSING DIFFERENCE 8746.00" (Johar -8746.00). Before the transfers both branches read "POSTED EQUATION BALANCED".
- The query:
  ```sql
  select l."branchId", sum(case when side='DEBIT' then "amountMinor" else -"amountMinor" end)
  from finance_journal_lines l where l."organizationId"='org_pharmacy_counter_e2e' group by 1;
  -- branch_pharmacy_counter_e2e  +874600     branch_qa_second  -874600   (should be 0 and 0)
  ```
  Every single entry balances (121 of 121 at 14:44), but a transfer entry puts its credit in the sending branch and its debit in the receiving branch, with nothing in between: e.g. entry for line `...b3qu1ebt`: CREDIT Inventory 6,022.50 (Johar) / DEBIT Inventory in transit 6,022.50 (Gulberg). 8,746.00 = 11,534.00 in − 2,788.00 out.
- What should have happened: each branch's own books still balance after a transfer (an "owed to / owed by other branch" account on each side), or the per-branch balance sheet is not offered.
- Screenshots: screenshots/integrity-branch-balance-sheet-gap-gulberg-1440-light.png, integrity-branch-balance-sheet-gap-johar-1440-light.png, integrity-branch-trial-balance-difference-1440-light.png
- Likely file and line: src/lib/pharmacy/finance-postings.ts:596-625 (`postTransferDispatch`: debit line `branchId: line.transfer.toBranchId`, credit line `branchId: line.sourceBranchId`, no inter-branch account in `FinanceAccountCode`, prisma/schema.prisma:3426) (CONFIRMED by reading the code)
- Product fault. Reproduced twice: yes (two page loads, two query runs; the gap stayed 8,746.00).

### I-03 Controlled medicines brought in by the opening stock import never appear in the controlled register
- Severity: WRONG MONEY OR STOCK (a legal record is incomplete; an inspector cannot see where the stock came from)
- Role, screen: Owner, Controlled register (`/pharmacy/controlled-register`, branch "Johar Town QA Branch"). 1440x900 light.
- Steps: 1. Import opening stock that includes controlled medicines (done on 1 Dec for Johar Town: file opening-b2-a-2dp.csv). 2. Open the Controlled register and choose Johar Town.
- What happened: "No rows yet. A sale or purchase of a controlled medicine adds the first one." while the branch holds 857 units of controlled medicine:
  ```sql
  select md."productName", sum(b."onHandUnits") units,
   (select count(*) from pharmacy_controlled_register_entries r where r."medicineId"=md.id and r."branchId"=b."branchId") register_rows
  from pharmacy_stock_balances b join pharmacy_inventory_lots l on l.id=b."inventoryLotId"
  join pharmacy_manufacturing_batches mb on mb.id=l."manufacturingBatchId" join pharmacy_medicines md on md.id=mb."medicineId"
  where b."organizationId"='org_pharmacy_counter_e2e' and md.controlled group by md.id, md."productName", b."branchId";
  -- Hytra Drops 500mg   Johar  47   0 rows
  -- Vexor Capsule 25mg  Johar  810  0 rows
  -- Qavex Injection 5mg Gulberg 20  1 row (Purchase, balance 20)   <- goods-in does write the row
  -- Fathomadol E2E      Gulberg 98  2 rows (balance 98)
  ```
  The first sale will simply start the register at whatever the stock is, with no "brought forward" line.
- What should have happened: posting opening stock writes an opening ("brought forward") row per controlled batch, witnessed like a purchase.
- By reading the code only (no such rows exist to test, GUESS): a write-off or an approved stock count of a controlled medicine also writes no register row. The only writers of the register are sales, goods-in, supplier returns, corrections and voids. Transfers of controlled medicines are refused outright, which is consistent.
- Screenshot: screenshots/integrity-register-johar-empty-1440-light.png
- Likely file and line: src/lib/pharmacy/migration/opening-stock.ts (no register call anywhere in the file; compare src/lib/pharmacy/goods-receipt.ts:737 `appendControlledPurchaseEntries`); src/lib/pharmacy/controlled-register.ts:127-155 (first entry of a lot takes its balance from stock) (CONFIRMED by reading the code)
- Product fault (the Johar stock came through the app's own opening import). For Fathomadol at Gulberg the missing "purchase of 100" row is a test-seed artefact, not a fault.
- Reproduced twice: yes.

### I-04 A part payment is booked the moment it is taken, so Day close lists more money received than it reports as sales, and "Sales clearing" never returns to zero
- Severity: CONFUSES (this is the explanation of the PKR -1.00 on "Sales clearing" that the first pass could not explain)
- Role, screen: Owner, Day close (`/pharmacy/counter/close?branch=branch_pharmacy_counter_e2e&date=2026-12-01`), Finance > Balance sheet. 1440x900 light.
- What the data shows: bill `cmx3x1wpl00bj1b7dr5e217wi` (Fathomol, PKR 25.00, customer Ayesha Karim E2E) was opened on 1 Dec, 1 loyalty point (PKR 1.00) was redeemed on it, and it was then left unpaid. It is still OPEN today. The redemption was committed at once: tender `...z3gqn8hs` LOYALTY 1.00 with business date 1 Dec, a journal entry (Loyalty redemptions 1.00 / Sales clearing 1.00), and the customer's point taken away (`pharmacy_loyalty_points_entries` REDEEM -1).
  ```sql
  select s.status, t.type, t."amountMinor", t."businessDate" from pharmacy_tenders t join pharmacy_sales s on s.id=t."saleId"
  where t."organizationId"='org_pharmacy_counter_e2e' and s.status<>'COMPLETED';     -- OPEN | LOYALTY | 100 | 2026-12-01
  ```
- What staff see:
  1. Day close for 1 Dec: payment lines "CASH Received 1201.00 · CREDIT 85.00 · JAZZCASH 31.00 · LOYALTY 1.00" = 1,318.00, while the cash-close check on the same screen says "Gross sales PKR 1317.00 across 21 sales". The two cannot be tied together and nothing says why.
  2. Balance sheet: "SALES_CLEARING -1.00" every day until someone finds and voids or completes that one bill.
  3. Profit and loss for 1 Dec: "LOYALTY REDEMPTION 1.00" for a sale that never happened.
  4. The customer has lost a point for goods she never received (only a void gives it back).
  The same would happen with a cash or khata part payment: bill `...m3kh2sgs` shows two khata charges written 7 seconds apart (PKR 1.00 at 23:45:30, PKR 24.00 at 23:45:37), the first before the bill was complete.
- What should have happened: either part payments are only committed when the bill is fully paid, or Day close shows "payments taken on bills not yet finished: 1.00 (1 bill)" so the lines add up, and the open-bills warning names bills that already hold money or points.
- Screenshots: screenshots/integrity-dayclose-payments-exceed-sales-1440-light.png (payment lines), integrity-dayclose-gross-sales-line-1440-light.png (the "Gross sales PKR 1317.00" line)
- Likely file and line: src/lib/pharmacy/settlement.ts:893-954 (tender, journal entry and drawer movement are written before the bill is settled); src/lib/pharmacy/settlement.ts:1702-1736 (Day close takes sales by status COMPLETED but payments by date, whatever the bill's state) (CONFIRMED by reading the code)
- Product behaviour (the bill was left by the repo's own counter test, through the app). Possibly the root of C-38.
- Reproduced twice: yes.

### I-05 A transfer breakage is written off the sending branch's stock but charged to the receiving branch's profit and loss
- Severity: CONFUSES
- Role, screen: Owner, Finance > Profit and loss (`/pharmacy/accounts/profit-loss?branch=branch_qa_second&from=2026-12-08&to=2026-12-09`); Inventory stock history. 1440x900 light.
- Steps (done by another tester, 14:32 to 14:33 UTC): transfer 10 bottles Zentro Syrup 50mg Gulberg to Johar Town, receive 8 with the reason "two bottles broken in the van".
- What happened: the stock movement for the two lost bottles is a WRITE_OFF at Gulberg (`pharmacy_stock_movements` id `cmxesu87002pp707dsbdde2wz`, branch Gulberg, lot QB0010, -2 units, PKR 557.60 at cost). The expense is posted to Johar Town: Profit and loss for Johar Town shows "INVENTORY WRITE OFF 557.60 · NET LOSS -557.60", Gulberg's shows nothing for it. It is also filed under the transfer line, not as a stock write-off, so a search for write-off postings finds one posting for two write-off movements.
- What should have happened: stock and money agree on which branch lost the goods, and the write-off is findable as a write-off.
- Screenshot: screenshots/integrity-transfer-loss-on-receiving-branch-1440-light.png
- Likely file and line: src/lib/pharmacy/finance-postings.ts:723-785 (`postInterbranchTransferLossEntry`: requires the movement to be at the source branch, posts with `branchId: scope.branchId` = receiving branch, source kind PHARMACY_INTERBRANCH_TRANSFER_LINE) (CONFIRMED by reading the code)
- Product fault (or an unstated rule that the receiver bears transit loss; then the stock movement is on the wrong branch). Reproduced twice: yes.

### I-06 Medicines on an unpaid bill leave the stock list, and enter the controlled register, the moment they are rung up; the stock account only catches up when the bill is paid
- Severity: CONFUSES
- Role, screen: Owner, Inventory (stock value) against Finance > Balance sheet (Inventory); Controlled register.
- What the data shows (14:41 UTC; the figure moves as testers open and pay bills): 5 unpaid bills hold 116 units worth PKR 157.50 at cost. Those units are already taken out of `pharmacy_stock_balances` (a SALE stock movement is written when the line is added), but no cost-of-sale entry exists until payment. So "units x cost" is lower than the Inventory account by exactly the cost of everything sitting on open bills, for as long as the bills stay open (four of them since 1 Dec).
  ```sql
  select sum(a."canonicalUnits"), sum(a."canonicalUnits"*l."unitCostMinor"), count(distinct s.id)
  from pharmacy_sale_line_allocations a join pharmacy_sale_lines sl on sl.id=a."saleLineId" join pharmacy_sales s on s.id=sl."saleId"
  join pharmacy_inventory_lots l on l.id=a."inventoryLotId"
  where a."organizationId"='org_pharmacy_counter_e2e' and s.status in ('OPEN','HELD','QUOTATION');   -- 116 | 15750 | 5
  ```
  Same root for the controlled register: rows 1 and 2 ("Emergency sale", Fathomadol, 1 Dec 4:47 AM, balance 99 then 98) belong to bills `...scwj1o12` and `...rbswq5vf`, which were never paid and are still open. The register says two tablets were supplied; the till says they were not sold.
- What should have happened: stock on unpaid bills is shown as "reserved on open bills" (still in the shop, still in the stock value), and the register row is written when the supply is actually made.
- Screenshot: screenshots/integrity-register-emergency-rows-1440-light.png
- Likely file and line: src/lib/pharmacy/sales.ts (`addSaleLine` writes the SALE movement) and src/server/routers/pharmacy-sales.ts:3712 (register row written in the add-line step); src/lib/pharmacy/finance-postings.ts:168 (`postSaleLineEntry`, called only at completion) (GUESS for the exact add-line line; the timing is CONFIRMED by the data: 53 lines on unpaid or voided bills have stock movements and no posting)
- Product behaviour. Related to F-015 and F-019 (same old bills) but a different effect. Reproduced twice: yes.

### I-07 A day that was reopened and never locked again stays "Reopened for trading" for good, and a drawer left open at a branch stays open; nothing reminds the owner
- Severity: CONFUSES
- Role, screen: Owner, Day close for 4 Dec at Gulberg and for 1 Dec at Johar Town. 1440x900 light.
- What the data shows:
  - Gulberg, 4 Dec: closed at 20:02 PKT (close `...5p454zqu`, short PKR 44.00), reopened at 20:03 with a PIN, never closed again. On 8 Dec the screen still says "REOPENED FOR TRADING ... Close and lock the day again when trading ends", while the books keep the first close's PKR 44.00 "Cash over or short" entry and Reports treat it as final (see F-072). 8 Dec trading started without anyone being told that 4 Dec is still unlocked.
  - Johar Town, 1 Dec: drawer `...9g49wgst` opened 05:58 PKT on 1 Dec by "QA Cashier Branch Two" is still OPEN (`pharmacy_drawer_sessions.status='OPEN'`, business date 2026-12-01). No day close exists for Johar Town at all. Day close for that date says "OPEN DAY ... Drawer 1 · Open".
- What should have happened: the Dashboard / Day close for today says "4 Dec is still unlocked" and "a drawer from 1 Dec is still open at Johar Town", with a link to finish them.
- Screenshot: screenshots/integrity-dayclose-4dec-still-reopened-1440-light.png
- Likely file and line: src/lib/pharmacy/settlement.ts:1676-1701 (a close is only ever cut when someone opens that date; nothing looks back at earlier dates) (GUESS)
- Product behaviour; the state itself was left by first-pass testers. Reproduced twice: yes.

### I-08 A cash refund can be paid from a drawer that has no cash in it; the drawer's expected cash goes below zero
- Severity: CONFUSES
- Role, screen: Owner, Day close for 4 Dec (`/pharmacy/counter/close?branch=branch_pharmacy_counter_e2e&date=2026-12-04`).
- What the data shows: drawer `...ro511qmp` (QA Owner, 4 Dec) was opened with PKR 0.00, took no sale, and paid refund `...bvb4xksw` of PKR 6.00 in cash. The screen prints "Drawer 2 ... Expected: PKR -6.00 · Counted: PKR 0.00". The +6.00 "over" of that drawer is then added to the other drawer's -50.00 to give the day's -44.00 (the netting is F-020).
- What should have happened: the till refuses or warns ("this drawer has only PKR 0.00; take the cash from another drawer and record it"), so the drawer that really paid is the one that shows it.
- Screenshot: screenshots/integrity-drawer-expected-below-zero-1440-light.png
- Likely file and line: src/lib/pharmacy/settlement.ts:983-1216 (`refundPharmacyTender` writes the CASH_REFUND movement without looking at what the drawer holds); src/lib/pharmacy/settlement.ts:1268 (`foldExpectedCash`) (GUESS)
- Reproduced twice: yes (data and screen).

### I-09 The audit log has a row for every money and stock action, but approvals and payments do not say which bill they belong to
- Severity: CONFUSES
- Role, screen: Owner, "Audit log: who did what" (`/audit-logs`). (The Auditor has no such screen: F-097, confirmed again today: the Auditor's menu has no "Audit log" link.)
- What the data shows (14:40 UTC, `audit_logs` for this workspace):
  - PIN approvals are recorded with approver and requester, but against the approver's own user record, with no bill, line or amount: `pharmacy.counterApproval.DISCOUNT` 6 of 6, `pharmacy.counterApproval.KHATA_OVER_LIMIT` 1 of 1, `pharmacy.refund` 2 of 2, `pharmacySales.controlledAuthorization` 8 of 8 have no sale, line, tender or amount anywhere in the row. "Who approved the 10% off on which bill" can only be answered by matching clock times against the bill.
  - `pharmacySales.tender` (taking a payment): 39 rows, none names a bill as its subject, 4 have their details replaced by "[skipped]". `pharmacySales.create` (new bill): 47 rows, none carries the bill it created. `pharmacySales.openDrawer` 36 rows, no drawer.
  - 11,799 of 14,936 rows (79%) are page views ("Daily cycle count list", "Temperature zone statuses" ...); the 578 successful changes are buried unless the reader knows to filter. The category filter lists run-together code words ("Acknowledgerecall", "Allocatetransfer", "Dailycyclecountlist", "Financialstatements").
- What should have happened: each approval and payment row names the receipt number (or bill), the amount and what was approved.
- Likely file and line: the tRPC audit middleware that writes `input: "[skipped]"` and no `targetId` for these procedures; the approval writer that sets `targetType: 'User'` (not located in the time box) (GUESS)
- Reproduced twice: yes (two query runs).

---

## Seen once
- None kept. (One observation not turned into a finding: at 14:31:27 UTC the audit log shows `dispatchTransfer` failing with INTERNAL_SERVER_ERROR for transfer `...129ds220`, 7 units of a pack of 5; the transfer is stuck at APPROVED. That is C-40.)

## Notes on earlier findings
- First pass, "Gulberg inventory account is off by exactly the four seeded medicines": CONFIRMED and now fully explained after goods-in, counts, transfers and the write-off. Lot by lot (222 lots, both branches), `units x cost + cost on open bills − Inventory account − opening import value` is zero for 217 lots. The five that differ are the test-seed lots, each by exactly its seeded receipt, which was inserted with no goods receipt and no posting: Fathomol FTH-2201 625.00, Fathomcof FCF-3301 450.00, Fathomcillin FCL-4401 600.00, Fathomadol FMD-5501 750.00, and a fifth lot FCF-A4-... 90.00 that the repo's counter test received through an internal "receive lot" call. Total 2,515.00. Test-seed artefact, not a product fault. All 24 lots received by goods-in reconcile to the paisa.
- First pass, "Sales clearing sits at PKR -1.00": explained, see I-04 (a loyalty point redeemed on a bill that was never finished). It is still -1.00.
- F-017 (khata shown OVERDUE at once): CONFIRMED with cause. The due date is stored as the business date at 00:00 UTC, which is 5:00 AM in Karachi on the same day, so it is before or within minutes of the sale: charge `...v88hfo2c` made 2026-12-01 01:00:23 UTC has `dueAt` 2026-12-01 00:00:00. src/server/routers/pharmacy-sales.ts:2801 (`dueAt: input.businessDate`).
- F-037 (recall close puts stock back on sale): CONFIRMED from the ledger side. Recalls QA-HOLD-0001 and QA-HOLD-0002 were opened and closed on 1 Dec; no stock movement was ever written for either (the 85 and 39 units never left "Available"), and the batch rows keep no trace (state ACTIVE, no state reason, no state-changed time).
- F-066 (books differ from the supplier invoice): CONFIRMED still. DP-QA-0001 posted 228,178.68 against 228,190.74 worked from the invoice lines (12.06 lost); GRN-QA-0001 posted 14,717.00 against 14,717.42.
- F-072 / F-020: CONFIRMED, see I-07 and I-08 for what is new.
- F-097 (Auditor has no audit log): CONFIRMED; the Owner does have one at `/audit-logs`.
- F-006 (quantity changes counted as voids): CONFIRMED in data. 14 of the first 24 VOID bills were created already void with the reason "Line quantity or unit changed at the counter"; at 14:44 today it is 19 of 30.
- C-36 (two counts of one batch each take their shortage off): CONFIRMED live in the data today. Counts `...njs3iahe` and `...i4kx5xyr` were both taken at 300 expected / 299 counted on the same Dolvin Capsule lot and approved at 14:38:58 and 14:39:07 UTC; the lot went 300, 299, 298 and each posted PKR 4.31 of shrinkage. A third count (`...bc65ei4r`, expected 298, counted 299) then put one back. Separately, count `...gfmjnqn1` (Qavex Drops, expected 21, counted 19) has been "awaiting approval" since 1 Dec.
- C-38 (day close and Z-report cannot be tied): I-04 is one concrete cause.
- Brief said "one emergency supply on record with the prescription still to be filed": there are two (see I-01).

## What held
Row counts are as read at 14:44 UTC on 8 Dec (the last full re-run; every check below also passed on the earlier reads at 14:30 and 14:38).

Sales
- Paid bill total = lines after discounts = payments: 36 of 36 completed bills. No completed bill has zero lines; all 36 have a receipt number, a business date and a completion time.
- Unit price x quantity = line amount: 94 of 94 lines (no rounding needed; all prices are whole paisa). Base units = quantity x units per sale unit: 94 of 94.
- Cash received − change = cash amount: 32 of 32 cash payments. No non-cash payment carries cash figures.
- Receipt numbers: 36 numbers, no duplicate at a branch. Runs 401-412, 613-627, 828-836 are gap-free; the three gaps (1-400, 413-612, 628-827) are exactly four blocks of 200 reserved for offline counters (`pharmacy_receipt_number_leases`), none used yet. Three blocks were reserved by the repo's tests, one by a tester today.
- Voided bills: 30, none has a payment; all 48 of their lines had their stock put back by an equal and opposite movement (same pack / loose split).
- Every line's batch allocations sum to its quantity: 94 of 94. Every allocation has exactly one SALE stock movement of the same batch, place and size, and every SALE movement has an allocation: 94 and 94.
- Discounts: 6 discounted lines (read 14:40), all 6 record the approving manager (`approvalPolicy` MANAGER_PIN, `approvedByUserId`).

Returns and refunds
- 5 refunds, each tied to a return; refunded amount per bill = value of the returned lines (4 bills); nothing returned beyond what was sold (5 lines); every refund is cash against a cash payment and never more than that payment.
- Return value = line value x returned share: 5 of 5. Stock for returns went where the return said: 4 to Front store (available), 1 to Quarantine shelf.
- One return of 5 tablets with an unreadable batch (bill `...d0ti13ii`, 1 Dec) is held outside stock awaiting a pharmacist check; money was refunded and revenue reversed, stock and cost deliberately not. Consistent, and a test artefact.

Stock
- Balance row = sum of movements, for units, sealed packs and loose units: 227 of 227 (lot, place, state) rows; no movement without a balance row, no balance row without movements; no negative figure.
- Sealed packs x pack size + loose = units: 227 of 227 balances and all 401 movements.
- Held and quarantined units are not in "Available" (2 units in Quarantine; one hold of 100 and its release net to zero). Nothing is in transit now; the two received transfers net to zero in transit (60 out, 60 in; 10 out, 8 in, 2 written off).
- No batch has a state that disagrees with its stock today (all 219 batches ACTIVE; all three recalls are closed, the third opened and closed by a tester today).
- Batch expiry = lot expiry and precision, 222 of 222 lots. A printed date is stored as the end of that day in Karachi, a printed month as the end of that month (19 month-precision batches all end on a month end). The 190 opening lines agree with their batches. No expired lot has stock on sale today.
- Opening import at Johar Town: 189 lots, 187,650 units, PKR 3,129,564.78 = stored opening total = the one opening posting.
- Goods-in: 3 posted receipts, 24 lines, 16,175 units accepted = receipt movements; batch number, cost and precision on the lot match the receipt line, 24 of 24. The draft DP-QA-CTRL has no lot, movement or posting.

Money books
- Every journal entry balances: 121 of 121. No entry without lines, no line of zero or below.
- Exactly one posting of the right amount for: 41 of 41 lines of paid bills (revenue = line amount, discount = line discount, cost = units x batch cost), 0 postings for 53 lines on unpaid or voided bills, 42 of 42 payments, 5 of 5 refunds, 5 of 5 return lines, 4 of 4 khata repayments, 3 of 3 posted goods receipts, 1 opening import, 5 of 5 approved count variances (each = units x batch cost), 2 of 2 ordinary write-offs. None posted twice. (The transfer write-off is the exception, I-05.)
- Cash account: 1,173.75 at the end of 4 Dec = cash payments 1,232.75 − cash refunds 49.00 + khata cash 85.00 − recorded shortages 95.00, and equals cash counted at the closes less the one opening float.
- Khata (accounts receivable) account: 0.00 at the end of 4 Dec (charges 85.00 − repayments 85.00) and 20.00 at 14:44 today (155.00 − 135.00), equal to the khata ledger both times.
- Goods received but not yet billed: 243,792.68 = the three posted receipts. No supplier payment or accounts-payable entry exists yet.
- Day-close shortage postings: 1 Dec 51.00 (first close's 1.00 reversed when the second close was cut), 4 Dec 44.00; both equal the closes.
- Profit and loss uses Karachi days: for 1 Dec it shows revenue 1,279.50, which includes the 1,059.50 posted between 23:44 and 23:49 UTC on 30 Nov.

Khata
- Balance per account = charges − repayments: 2 accounts (Counter test family 0.00; QA Customer Three 20.00 after today's sales and repayment); every repayment row points at the charge it settles (5 payment rows, none unallocated). Each of the 4 repayments has a posting and a drawer "paid in" movement of the same amount.
- Credit limit never exceeded: the running balance peaked at exactly the limit on both accounts (Counter test family 25.00 of 25.00; QA Customer Three 70.00 of 70.00), and each time the limit was reached an owner's limit decision is recorded (3 decisions), with a PIN approval in the audit log for the two made by QA testers.

Day close and drawers
- For every drawer (36): cash-sale movements = cash payments, refund movements = refunds, float movement = opening float; for the 31 closed drawers the closing count movement = counted cash.
- Stored close figures = the day recomputed now: 1 Dec (second close: sales 1,317.00, refunds 43.00, expected 2,208.00, counted 2,157.00, short 51.00) and 4 Dec (31.75, 6.00, 60.75, 16.75, short 44.00). Nothing has gone stale: no sale, refund or payment was dated into either day after its last close.
- No bill was paid on a closed day.

Loyalty (5 rows), prepaid (0 rows)
- Points earned match the rule in force at the time (5% of spend, khata earns on repayment): 1, 1, 2 and 9 points. Balance = sum of entries: Ayesha Karim E2E 9, QA Customer Three 3. Three program versions, the right one stamped on each earning.

Controlled register (3 rows)
- Running balance = stock for both medicines that have rows (Fathomadol 98, Qavex Injection 20). The controlled goods receipt has its purchase row with a second pharmacist's PIN; the unposted draft has none. (Gaps: I-01, I-03, I-06.)

Audit trail
- Every one of 193 money or stock events checked has an audit row by the same real user within seconds: 42 payments, 5 refunds, 5 returns, 11 voids, 3 closes, 2 reopens, 4 khata repayments, 3 goods-in postings, 5 count approvals, 36 drawer openings, 31 drawer closings, 14 transfer movements, 3 write-offs, 13 manual stock adjustments, 2 pack breaks, 5 holds and releases, 3 recalls, 3 limit decisions, 1 opening import, and the 2 loyalty rule changes made in the app (the third rule is the test seed). No audit row names a user that does not exist. PIN approvals record approver and requester (see I-09 for what they omit).

Time
- Business date = Karachi calendar date of the event for 36 paid bills, 42 payments, 5 refunds and 36 drawers, including the 25 drawers and 14 bills made between 23:43 and 23:49 UTC on 30 Nov (correctly dated 1 Dec). No event sits on the wrong Karachi day. (Khata due time is the exception, F-017.)

## Could not test
- The refusal in I-01 step 4, and anything else needing a data change: this lane is read-only.
- Write-off or count variance of a controlled medicine (I-03, second half): no such rows exist; stated from the code only.
- Card, bank transfer, Raast, EasyPaisa and prepaid wallet payments and their refunds (C-33): no rows. Supplier payments, accounts payable, supplier returns and claims, cheques, journal vouchers: no rows.
- Offline sales using a reserved receipt block: no block has been used.
- Loyalty expiry and refunds of a loyalty payment: no rows.
- Johar Town sales and day close: the branch has never sold.
- The Z-report print-out and the customer khata statement were not opened (time box).
- Data kept moving: 22 more bills, 3 transfers, 3 write-offs, 4 count approvals, a recall and new khata sales appeared during the audit. The held list was re-read at 14:44 UTC; anything made later is not covered.

## What I ran
- About 45 read-only SQL scripts through `psql` with `default_transaction_read_only=on` (files `s1.sql` ... `s23.sql`, `final.sql` in the lane folder (tester working files) integrity). No INSERT, UPDATE, DELETE or ALTER.
- 5 browser scripts (`v1.js` ... `v5.js`), page views only, sessions `integrity-owner` and `integrity-auditor`: Day close (3 dates/branches), Profit and loss (3), Balance sheet (4), Trial-balance control (2), Controlled register (2 branches), Audit log. Nothing was clicked except the branch picker on the Controlled register.
- 10 screenshots saved under screenshots/ with the prefix `integrity-`.
- Code read: src/lib/pharmacy/settlement.ts, finance-postings.ts, controlled-register.ts, loyalty-void-release.ts, shift-handover-operations.ts, src/server/routers/pharmacy-sales.ts (emergency supply), pharmacy-offline.ts (receipt gaps), prisma/schema.prisma (enums), one migration.
- State left behind: none in the database. Two session files (`state-integrity-owner.json`, `state-integrity-auditor.json`) in the qa folder.
