# Stock lane findings (tester: stock)

## TOP NOTICE (read first)
- OPENING STOCK COULD NOT BE IMPORTED AT GULBERG. The screen /pharmacy/inventory/import refuses every file for "Gulberg Counter E2E" with: "Opening imports must finish before sales, receiving, or other stock operations begin. Use inventory receiving or counts for an operating branch." Gulberg already has sales (49 sale movements from earlier automated tests), so an owner cannot fix this. The 300 QA medicines therefore have NO opening stock at Gulberg from the import.
- The prepared files were also refused row by row, for two more reasons: (a) "Cost per tablet/unit" with more than 2 decimals (all 475 rows, e.g. 0.5313) and (b) 9 rows whose batch has already expired.
- Johar Town: file opening-b2-a.csv was imported after I rounded the cost column to 2 decimals (copy: scratchpad/stock/opening-b2-a-2dp.csv). See stock ledger.
- GULBERG NOW HAS STOCK FOR 19 QA MEDICINES (posted 00:22 UTC through Purchasing > Goods in > Direct purchase DP-QA-0001, 14,600 units, all in Front store): Qavex Tablet 10mg, Qavex Capsule 25mg, Qavex Syrup 50mg, Qavex Sachet 100mg, Qavex Cream 250mg, Qavex Drops 500mg, Zentro Tablet 10mg, Zentro Capsule 25mg, Zentro Syrup 50mg, Zentro Sachet 100mg, Zentro Cream 250mg, Zentro Drops 500mg, Zentro Injection 5mg, Mirola Tablet 10mg, Mirola Capsule 25mg, Mirola Syrup 50mg, Mirola Sachet 100mg, Mirola Cream 250mg, Mirola Injection 5mg. Added later: Kestra Tablet 10mg, Kestra Syrup 50mg, Kestra Sachet 100mg, Dolvin Capsule 25mg (receipt GRN-QA-0001, 00:26) and the controlled Qavex Injection 5mg, 20 units (DP-QA-CTRL2, 00:42). All other QA medicines have ZERO stock at Gulberg.
- JOHAR TOWN HAS OPENING STOCK for 189 QA medicines (QA-0101..QA-0300 range, names from 'Ardex Syrup 50mg' on), 187,650 units, imported 00:15 UTC.

- State I left behind (all through the app's own screens): supplier "QA South Distributors" (licensed, authorized); purchase order PO-QA-0001 (status Receiving, 5 Kestra Syrup still outstanding); receipts DP-QA-0001, GRN-QA-0001, DP-QA-CTRL2 posted; DP-QA-CTRL left as a DRAFT that cannot be posted (see finding); 2 open goods-in exceptions (one shortage, one overage) left unresolved on purpose; 2 stock counts left waiting (Qavex Drops QB0006 short by 2 awaiting a second person, Qavex Cream QB0005 no difference, open); recalls QA-HOLD-0001 and QA-HOLD-0002 raised and closed; one supplier price list imported with 1 price draft awaiting owner approval (Qavex Tablet 10mg MRP 77.00 -> 80.00, NOT approved); "Branch transfers" owner setting switched on for a test and switched back off; 285 stock signals now listed in the Stock action centre at Gulberg after I pressed "Refresh signals".

## Findings

### Opening stock cannot be imported for a branch that has already made even one sale, and the screen only says so after the whole file has been uploaded and mapped
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the owner has medicines in the catalogue but no way to load their stock in bulk; the only route left is typing goods-in receipts 20 lines at a time with an approver PIN each time)
- Role, screen: owner, /pharmacy/inventory/import, 1440x900, light
- Steps: 1. Sign in as owner. 2. Stock > Import opening stock. 3. Branch "Gulberg Counter E2E", Stock location "Front store". 4. Choose opening-b1-a.csv (228 rows). 5. Check mapping (all nine columns are matched automatically). 6. Click "Run dry-run diff".
- What happened: red pill "COMMIT BLOCKED", "0 of 228 valid rows", and the first bullet: "Opening imports must finish before sales, receiving, or other stock operations begin. Use inventory receiving or counts for an operating branch." The confirmation tick box and "Commit opening stock" are disabled. There is nothing the owner can do: the sales cannot be undone. Nothing on step 1 (before uploading) says "this branch has already started trading, so this screen is closed for it"; the branch is still offered in the Branch list. The small print on step 1 does say "Complete opening imports before sales or receiving begin", but as general advice, not as "Gulberg is already past this point".
- What should have happened: either allow an opening/top-up import on a trading branch (the medicines in the file had never been stocked or sold), or say on step 1, next to the Branch box, that this branch can no longer use the import, and offer a bulk goods-in route. In this workspace the order of events that a new owner naturally follows (seed/demo sale first, or: import medicines, sell the four items you typed in by hand, then import the rest) locks the import for good.
- Also: "Use inventory receiving or counts" is not a link, and a count cannot add a medicine that has no lot yet (the count form only lists lots that already exist).
- Screenshot: screenshots/stock-opening-import-blocked-gulberg-1440-light.png
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:66-69 (CONFIRMED by reading the code: any stock movement at the branch whose kind is not OPENING blocks the whole file)
- Reproduced twice: yes (00:01 and 00:04 UTC, fresh page load each time)

### The opening stock file is refused if "Cost per tablet/unit" has more than 2 decimal places, although a tablet's cost almost always does
- Severity: WRONG MONEY OR STOCK (the owner must round every unit cost to whole paisa; a box of 100 tablets bought for Rs 53.13 becomes 0.53 x 100 = Rs 53.00) and CONFUSES
- Role, screen: owner, /pharmacy/inventory/import, 1440x900, light
- Steps: as above with any of the three prepared files (cost values like 0.5313, 2.6600). Every row gets the red message "MRP and cost must be nonnegative PKR amounts with at most two decimals, within the supported range."
- What happened: all 228 / 57 / 190 rows rejected. The same message is used for MRP and for cost, so the owner cannot tell which of the two columns is wrong. "nonnegative" and "within the supported range" are not shop words.
- What should have happened: accept at least 4 decimals for the cost of one tablet (the screen itself asks for cost per tablet, not per pack), or let the owner give cost per pack. Say which column is wrong.
- Measured effect of rounding (my 2-decimal copies of the three files): Johar Town file value PKR 3,129,564.78 after rounding vs 3,129,492.70 before (difference PKR 72.08 on 190 rows); Gulberg file A 3,730,695.41 vs 3,730,565.84 (PKR 129.57).
- Screenshot: screenshots/stock-opening-import-blocked-gulberg-1440-light.png (same run; row messages are in the table below the fold)
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:98 and :104 (CONFIRMED: pattern allows only 1-2 decimals; one message for both columns)
- Reproduced twice: yes

### Stock that has already expired cannot be recorded at opening at all
- Severity: WRONG MONEY OR STOCK (expired packs physically on the shelf are left out of the books, so they never appear on the expiry list for return or destruction)
- Role, screen: owner, /pharmacy/inventory/import
- Steps: dry-run opening-b1-a.csv; rows with Expiry 2026-11-10 (7 rows in file A, 2 in file B) show "Supply a future expiry as YYYY-MM or YYYY-MM-DD, or leave it blank if it is not recorded."
- What happened: the row is rejected and blocks the whole file. The message invites the owner to blank the date, which would bring expired stock in as sellable with "expiry not recorded".
- What should have happened: accept the row and put it straight into held / expired stock (not sellable), or tell the owner where expired stock is to be recorded instead.
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:97 (CONFIRMED)
- Reproduced twice: yes

### A controlled medicine cannot be put into stock by Procurement or a Manager: the screen says no qualified person exists when five do, and a draft filed without one can never be posted
- Severity: BLOCKS A SALE OR A LEGAL DUTY (controlled stock sits in a draft, not in stock and not in the controlled register, until the owner personally posts it)
- Role, screen: procurement and manager, /pharmacy/purchasing/receiving?branch=branch_pharmacy_counter_e2e, 1440x900, light
- Steps: 1. As procurement open Purchasing > Goods in > Gulberg. 2. Direct purchase: reference DP-QA-CTRL, supplier QA South Distributors, invoice INV-QA-S-0006, warranty text, reason, approver QA Manager + PIN, line 1 "Qavex Injection 5mg - BOX", batch QB0007, expiry 2027-08-28, exact day, MRP 299.00, 4 packs, 224.25, Receive into Front store. Leave "Qualified person" on "Not a controlled medicine". 3. "File direct purchase (draft)". 4. "View saved record", then "Post into stock".
- What happened: step 3 is accepted ("drafted with a recorded bypass") although the line is a controlled medicine and no qualified person was chosen. At step 4 the panel shows "Qualified person PIN: No other active user with a dispensing PIN can witness this receipt." with a bare PIN box. Posting answers "PIN is required."; with the pharmacist's PIN it answers "A different qualified person must enter their PIN." The draft has no edit or delete action, so it stays in "Draft receipts 1" for ever.
- Second part: I filed it again as DP-QA-CTRL2 with "Qualified person" = QA Pharmacist. As procurement and as manager the posting panel still says "No other active user with a dispensing PIN can witness this receipt." and refuses the pharmacist's PIN. Only when the OWNER opens the same draft does a "Qualified person PIN" list appear (QA Pharmacist); the owner then posted it with the pharmacist's PIN (stock +20, one controlled register entry written).
- What should have happened: refuse the draft at step 3 with "choose the qualified person"; let whoever receives goods pick the qualified person at posting; if the list cannot be loaded say so instead of "no other active user"; allow a draft to be corrected or cancelled.
- Screenshot: screenshots/stock-controlled-receipt-draft-cannot-be-posted-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:281-291 (the list of witnesses fails to load for these roles and is silently replaced by an empty list) and :1850 (empty-list wording) (CONFIRMED by reading the code); src/lib/pharmacy/goods-receipt.ts:153-158 (CONFIRMED)
- Reproduced twice: yes (DP-QA-CTRL and DP-QA-CTRL2; procurement and manager)

### "Close after reconciliation" on a recall puts the recalled stock straight back on sale; while recalled, the stock is still shown and counted as "Available"
- Severity: WRONG MONEY OR STOCK (and a legal risk: recalled packs become sellable again with one click)
- Role, screen: owner, /pharmacy/inventory?branch=branch_pharmacy_counter_e2e, section "Recalls and quarantine", 1440x900, light
- Steps: 1. Manufacturing batch "Mirola Injection 5mg - batch QB0021", reference QA-HOLD-0001, a reason, "Issue recall and block stock". 2. Look at the lot in "Lots by earliest expiry" and at the four figures at the top. 3. "Acknowledge branch". 4. "Close after reconciliation".
- What happened: after step 1 the lot still carries the grey "AVAILABLE" pill and "17 boxes (85 units)"; the only sign is the small grey text "Batch is recalled." under a greyed "Break pack" button. "Available units" still includes the 85 units and "Held units" stays 0 (SQL: the 85 units stay AVAILABLE in Front store; the batch is marked RECALLED, which is what stops the counter by code: src/lib/pharmacy/counter.ts:460, not checked at the counter because I may not open a shift). After step 4 (with only "1/2 branches acknowledged") the batch is ACTIVE again and all 85 units are sellable. Nothing asked what happened to the recalled packs (returned, destroyed, written off).
- What should have happened: recalled units should leave "Available" (show under Held units, red status), and closing a recall should not make the remaining stock sellable without a recorded decision for those units.
- Screenshot: screenshots/stock-recalled-batch-still-available-1440-light.png
- Likely file and line: src/lib/pharmacy/inventory-operations.ts:1493-1498 (closing sets the batch back to ACTIVE) (CONFIRMED); the lot row wording in src/app/(app)/pharmacy/inventory/page.tsx (GUESS)
- Reproduced twice: yes (QB0021, then QA-HOLD-0002 on Mirola Cream QB0019: RECALLED/AVAILABLE 39, then ACTIVE/AVAILABLE 39 after close)

### Goods-in: the expiry box asks for a full date but defaults to "Month printed", so a pack printed "08-Dec-2026" is kept on sale until 31-Dec-2026, while the receipt still reads "expires 08-Dec-2026 (month precision)"
- Severity: WRONG MONEY OR STOCK (medicine stays sellable up to 30 days past the printed date; the 30-day expiry list misses it)
- Role, screen: procurement, /pharmacy/purchasing/receiving (direct purchase and purchase-order receipt), 1440x900, light
- Steps: 1. In a goods-in line type Printed expiry 08-12-2026 and leave "Expiry precision" on its default "Month printed (e.g. 06/2027)". 2. File and post. 3. Read the receipt panel, then Stock > Inventory, then Stock > Expiry.
- What happened: receipt panel: "Batch QB0001 - expires 08-Dec-2026 (month precision)". Inventory and the expiry board: "Expires 31-Dec-2026 ... Within 60 days - 31 days left"; "Expires within 30 days: 0 units". SQL: batch expiry stored as end of December. Two screens give two different expiry dates for the same batch, and the pack that really expires in 7 days is not in the 30-day list.
- What should have happened: when "Month printed" is chosen ask for month and year only; if a day is typed, keep the day; show one expiry everywhere.
- Screenshot: screenshots/stock-goods-in-month-precision-shows-day-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1773 (display) and the "Expiry precision" default near :1551 (CONFIRMED by reading the code)
- Reproduced twice: yes (19 lines of DP-QA-0001; again on reload of the receipt and on the expiry board)

### Goods-in rounds the cost of one tablet to whole paisa, so stock value no longer equals the supplier's invoice
- Severity: WRONG MONEY OR STOCK (small: PKR 12.06 on an invoice of PKR 228,190.74; it grows with tablet lines)
- Role, screen: procurement, /pharmacy/purchasing/receiving and /pharmacy/purchasing/orders
- Steps: 1. Receive 7 boxes of 100 at PKR 53.13 a box. 2. Read the receipt line.
- What happened: "PKR 0.53 / unit landed" (true cost 0.5313). 700 units x 0.53 = PKR 371.00 against PKR 371.91 invoiced. For the whole receipt DP-QA-0001: packs x price = PKR 228,190.74; stock value posted (SQL, journal "Goods receipt DP-QA-0001": Inventory debit / Goods received accrual credit) = PKR 228,178.68. The purchase order screen shows the same cost to four decimals ("PKR 3.0525 / unit") but the lot keeps "PKR 3.05".
- What should have happened: keep the pack cost exactly (or 4 decimals per unit) so stock value and the amount owed to the supplier agree with the bill.
- Screenshot: screenshots/stock-goods-in-month-precision-shows-day-1440-light.png (shows "PKR 0.53 / unit landed")
- Likely file and line: src/lib/pharmacy/goods-receipt.ts:511-555 (unit cost held in whole paisa) (GUESS)
- Reproduced twice: yes (DP-QA-0001 19 lines; GRN-QA-0001: 3.0525 -> 3.05, 20.1355 -> 20.14, 4.3067 -> 4.31)

### The medicine import asks for opening quantity, batch, expiry and purchase price, then uses none of them for stock: the owner must type the same things again in a second file, in different units
- Severity: CONFUSES (made to do the same work twice; and for a branch that has already sold, the second file is refused, see first finding)
- Role, screen: owner, /pharmacy/medicines (Medicine import template) then /pharmacy/inventory/import
- What I checked for one row, "Qavex Injection 5mg" (file row 7: 5 per pack, Box, MRP 299.00, purchase price 224.25, class NARCOTICS, supplier QA South Distributors, barcode 8964000055433, opening quantity 27, batch QB0007, expiry 2027-08-28, shelf B-8, reorder level 10):
  - Staged row detail on screen: "Catalogue medicine: Created - MRP Rs 299.00 - purchase price Rs 224.25 - units per pack 5", "Barcode 8964000055433 added to the pack", "Supplier: QA South Distributors - not one of your suppliers, so it was not linked", "Reorder level 10 packs - set as the branch's safety stock", "Controlled medicine: Yes - set from legacy class NARCOTICS", "Staged quantity - not stock: 27 packs x 5 = 135 units", "Batch number QB0007", "Expiry date 2027-08-28", "Sellable stock: Not established".
  - Stored (SQL): medicine controlled = yes, saleable = yes; pack BOX of 5 with the barcode; pack price MRP 299.00 (source "import"); safety stock 50 units at Gulberg only (nothing for Johar Town). NOT stored anywhere usable: opening quantity, batch, expiry, shelf, supplier. 296 of the 300 medicines came in with no sale class at all (neither over-the-counter nor prescription).
  - Zero stock was created. No screen turns the staged quantity into stock.
- Plain answer: YES. To get sellable stock the owner must build a second file for /pharmacy/inventory/import repeating barcode, batch, expiry and MRP, and re-express the purchase price per tablet instead of per pack (and rounded to 2 decimals) and the quantity in single tablets instead of packs. The template text ("one row per medicine, with prices, pack size and opening stock"; "Shelf or rack ... the shelf is chosen when the opening stock is added") suggests the first file is enough.
- Likely file and line: src/components/pharmacy/medicine-import-template.tsx (wording) and no caller of the staged quantities outside src/lib/pharmacy/migration/ (GUESS)
- Reproduced twice: yes (lead's run; my re-read of row 7 and row 1 plus SQL)

### After the imported medicines were created, the Medicine catalogue page still says they are "waiting for review ... not in the medicine catalogue ... cannot be sold", every row says "Not reviewed yet", and five columns say "Not supplied as text"
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/medicines?branchId=branch_pharmacy_counter_e2e&sourceId=cmx3xccc600137y7dwpfdknbt&batchId=cmx3xccca00147y7dqkxvn4y7 , 1440x900, light
- Steps: open the page after the batch was approved (300 medicines exist and are sellable by SQL; I received and posted stock for 24 of them).
- What happened: heading text "These rows come from your old system and are waiting for review. They are not in the medicine catalogue or in stock yet, so they cannot be sold."; pill "Ready to review"; each row: "Not supplied as text" five times (Quantity in old system, MRP, Purchase price, Price per unit, Units per pack) then "7 packs x 100 = 700 units" and "Not reviewed yet". Opening a row shows "Original status: Staged - unverified", "Catalogue: Identity / pack review required", "Verified: Not established" right above "Catalogue medicine: Created - MRP Rs 77.00 ...". The block "Original source references" lists twelve names from some other system's export (Name, aliasname, active, saleprice, purprice, PackUnits, QTY, name, classname, Category, UnitPrice, PackQty, StockValue), all "Not supplied as text": the table is looking for those column names, and the product's own template calls the columns MRP, Purchase price, Units per pack, Opening quantity. Also shown to the owner: "medicines-a.csv - SHA256 affa8505... - manual-columns/3;barcode=9,batch=12,cost=6,expiry=13,mrp=5,pack=2,product=0,quantity=11", "Source key sha256:...:row:7", "Natural key preview - never applied: med.product:qavex injection 5mg".
- What should have happened: show the values from the file under the template's own column names; after creation say "300 medicines created; stock not added yet: next step Import opening stock" with a link.
- Screenshot: screenshots/F-import-not-supplied-as-text-1440-light.png (lead's)
- Likely file and line: src/components/pharmacy/staged-medicine-catalogue.tsx:475 and src/components/pharmacy/staged-review-display.ts:7 and :36 (CONFIRMED the strings; cause is a GUESS)
- Reproduced twice: yes

### "Imported stock" page says "Unknown" for every quantity the owner supplied and prints database IDs
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/inventory/imports (Stock > Inventory > "Imported stock references"), 1440x900, light
- What happened: "Imported medicine rows 300", "Rows with reported stock 0"; every row: Original QTY Unknown, Original PackQty Unknown, Original PackUnits Unknown, although the file had an opening quantity on 285 rows (SQL: the staged row holds 700 units for row 1). Column "Source row identity" prints "Source: cmx3xccc600137y7dwpfdknbt / Import batch: cmx3xccca00147y7dqkxvn4y7 / Source row: 1 / Row ID: cmx3xcceu00157y7d58vzgkjg". Help text: "no quantities here are multiplied or rounded into units", "valid decimals keep their original precision".
- What should have happened: show the quantity from the file; leave internal IDs out.
- Screenshot: screenshots/stock-imported-stock-unknown-and-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/imports/page.tsx:68, :124, :155 (CONFIRMED strings)
- Reproduced twice: yes

### Direct purchase: leaving "Receive into" empty gives "Stock location id: Too small: expected string to have >=1 characters"
- Severity: CONFUSES (technical message; does not say which line or which box)
- Role, screen: procurement, /pharmacy/purchasing/receiving, "Direct purchase - no purchase order", 1440x900, light
- Steps: fill the header, choose a medicine on line 1, batch, expiry, MRP, packs, price; do not touch "Receive into" (it starts on "Choose..." although the branch has only one receiving shelf); "File direct purchase (draft)".
- What happened: red text under the button exactly as in the title. No box is marked. Values are kept. When receiving against a purchase order the same box is already filled with "Front store", so the two forms behave differently.
- What should have happened: pre-select the only shelf (as the order form does) or say "Line 1: choose where to receive into".
- Screenshot: screenshots/stock-goods-in-receive-into-raw-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1655-1665 ("Receive into" default) (GUESS)
- Reproduced twice: yes

### Direct purchase with a blank batch number or a blank expiry answers "Could not confirm the outcome. Reload this page and check the record before retrying."
- Severity: CONFUSES (reads like a lost connection; the real reason is never given; nothing was saved)
- Role, screen: procurement, /pharmacy/purchasing/receiving, direct purchase, 1440x900, light
- Steps: as above but leave "Batch number" empty (second try: batch filled, "Printed expiry" empty). File.
- What happened: the message in the title each time. SQL: no receipt created. (An expiry in the past IS refused clearly: "This pack is already expired. Reject the units into quarantine, or do not receive it.")
- What should have happened: "Line 1 needs a batch number" / "Line 1 needs an expiry date".
- Screenshot: screenshots/stock-goods-in-blank-batch-could-not-confirm-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_components/action-outcomes.tsx:138-142 (GUESS for why the refusal is treated as "uncertain")
- Reproduced twice: yes (blank batch twice, blank expiry twice)

### The Inventory screen answers every action with the same two sentences, so staff never learn why something was refused
- Severity: CONFUSES
- Role, screen: inventory, manager, owner; /pharmacy/inventory , 1440x900, light
- Success is always "Inventory action completed." Refusal is always "The inventory action could not be completed. Review the fields and try again." Cases I hit, each twice:
  1. The person who counted presses "Co-authorize variance" on their own count (real reason: a second person must approve).
  2. "Allocate transfer" while the owner setting "Branch transfers" is Off (the form is still offered on this screen; the separate Stock transfers page says "Branch transfers are switched off").
  3. Inventory role or Manager presses "Issue recall and block stock" (real reason: only someone with pharmacy safety access may; the form is shown to them anyway). Only the owner succeeded.
- What should have happened: say the reason, and do not show a form to someone who can never use it.
- Screenshots: screenshots/stock-count-self-approve-refused-1440-light.png , screenshots/stock-transfer-off-generic-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:636-655 (all errors deliberately made generic) (CONFIRMED)
- Reproduced twice: yes

### The person approving a stock count cannot see which medicine it is, who counted, or whether stock is short or over
- Severity: CONFUSES (an approval of a stock change made blind)
- Role, screen: manager, /pharmacy/inventory , section "Physical count", 1440x900, light
- Steps: 1. As inventory: "Lot and location" Qavex Syrup 50mg batch QB0003, Counted sealed packs 30, loose 0, "Freeze count scope". 2. As manager open the same section.
- What happened: the entry reads "AWAITING COAUTH - 1 frozen line - 01-Dec-2026 - variance 3 units", a "Variance reason" box and "Co-authorize variance". No medicine, batch, shelf, counter's name, expected or counted figure, and "variance 3" for a shortage of 3 (no minus sign). A manager needs no PIN to approve.
- Screenshot: screenshots/stock-count-approval-no-medicine-name-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:1066-1077 (CONFIRMED)
- Reproduced twice: yes (counts on QB0003 and QB0006)

### There is no way to put a suspect lot on hold unless it is close to expiry or the owner issues a formal recall
- Severity: CONFUSES (a stock controller holding a carton with a broken seal has no button for it)
- Role, screen: inventory; /pharmacy/inventory and /pharmacy/inventory/expiry
- What happened: the Inventory screen has "Held stock" with "Release manual hold" but no "hold" or "quarantine" action. The only "Quarantine units" button is on the Expiry board, which lists only lots expiring within 30/60/90/180 days. Lots with a later expiry (for example Mirola Injection QB0021, Feb 2028) can only be blocked by "Issue recall and block stock", which only the owner could use. Held units stay in "Front store" with status Quarantine; nothing moves to the "Quarantine shelf" location.
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx (no quarantine action in the list at :500-620) (CONFIRMED by reading the code)
- Reproduced twice: yes (looked for the action as inventory and as owner)

### Purchasing > Reorder says "Nothing to reorder - No medicine is running short" while 277 medicines with a reorder level have no stock at all
- Severity: CONFUSES (two screens disagree; the reorder level the owner imported is ignored by the screen named Reorder)
- Role, screen: procurement /pharmacy/purchasing/reorder?branch=branch_pharmacy_counter_e2e ; inventory /pharmacy/inventory "Stock action centre"; 1440x900, light
- What happened: Reorder: "Distributor drafts 0, Lines to review 0, No distributor on record 1", "Nothing to reorder", and one item "Fathomol E2E - Short 153 units". It only looks at medicines that were sold in the last 28 days. Stock action centre (after pressing "Refresh signals"): 277 "Stockout" and 4 "Low stock" entries, e.g. "Nurex Capsule 25mg - Nothing saleable is on hand against an approved safety stock of 900 units". SQL agrees with the action centre: 300 reorder levels at Gulberg, 277 with zero stock, 4 below level, 19 at or above.
- /pharmacy/reports/replenishment is a one-medicine-at-a-time forecasting form ("Planning / forecast horizon", "Forecast method", "user-supplied scenario"); it is not a list of what to reorder.
- Screenshots: screenshots/stock-reorder-says-nothing-while-277-out-of-stock-1440-light.png , screenshots/stock-action-centre-stockouts-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/reorder/page.tsx:304 (GUESS for the rule)
- Reproduced twice: yes

### Roles are stopped in places their job needs
- Severity: CONFUSES
- Each seen on two page loads:
  1. Inventory role cannot open Purchasing > Goods in at all ("You do not have purchasing access ... restricted to users with the procurement capability ... the surface itself is closed to your role"), although the Inventory screen's own empty state links there ("Receive stock"). Screenshot: screenshots/stock-goods-in-closed-to-inventory-role-1440-light.png
  2. Procurement can draft and submit an order but cannot send the approved order to the supplier ("Sending an order to the supplier needs the purchase-order approval permission, which a Manager or the Owner holds"). The manager must approve and then also send.
  3. Procurement sees the tab "Returns & claims" but it opens "You do not have purchasing access ... need both the procurement capability and financial report access". Screenshot: screenshots/stock-returns-tab-closed-to-procurement-1440-light.png
  4. Procurement (assigned to Gulberg only, checked in SQL) is offered "Johar Town QA Branch" in Goods in; choosing it shows "This surface could not load - Receipts for this branch could not be read. This read failure does not confirm or undo earlier changes ... Try again" instead of "you are not assigned to this branch". Screenshot: screenshots/stock-goods-in-unassigned-branch-could-not-load-1440-light.png
  5. Inventory role opens "Review DRAP recall alerts" from the Inventory screen and gets "Recall review permission required" (clear message, but the link is offered).
- Likely file and line: src/app/(app)/pharmacy/purchasing/_lib/console.ts:31 (tabs), src/app/(app)/pharmacy/purchasing/receiving/page.tsx (branch list) (GUESS)

### Stock transfer between branches is refused because Johar Town has no licence recorded, and the message does not say which branch or where to fix it
- Severity: CONFUSES (information as asked: this blocked the whole transfer test)
- Role, screen: inventory, /pharmacy/inventory/transfers?branch=branch_pharmacy_counter_e2e , 1440x900, light
- Steps: owner switches "Branch transfers" on; inventory chooses Zentro Syrup 50mg QB0010, 10 units, to "Johar Town QA Branch - Front store", "Allocate transfer".
- What happened: "Both branches need a current premises licence on their regulatory profile before stock can move between them." Stock unchanged (SQL 45 before and after). No branch name, no link to Settings > Branch regulatory profile (/pharmacy/regulatory).
- Screenshot: screenshots/stock-transfer-blocked-premises-licence-1440-light.png
- Likely file and line: src/components/pharmacy/inventory/transfers/transfer-presentation.ts:125 (CONFIRMED string)
- Reproduced twice: yes

### Price screen says "Conversion unavailable" and "Not set / UNIT" for every boxed medicine
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/medicines/prices ("Price intelligence"), 1440x900, light
- What happened: rows for box packs (Qavex Tablet 10mg box of 100, Mirola Sachet box of 20, Rosta Injection box of 5) show Pack "BOX - Conversion unavailable", Confirmed MRP "Rs 77.00 - Not set / UNIT", Selling policy "Not set", Variance "Unknown". Single-unit packs show "1 UNIT" and "Rs 607.00 / UNIT". The pack sizes exist (goods-in shows "1 BOX = 10 STRIPs = 100 units" for the same medicine). Column words: "Policy / effective", "Other source", "Selling policy", "Variance".
- Screenshot: screenshots/stock-price-intelligence-conversion-unavailable-1440-light.png
- Likely file and line: src/components/pharmacy/medicines/price-notices.tsx:202 (CONFIRMED string)
- Reproduced twice: yes

### Words on the stock and purchasing screens that a shop owner would not understand (one finding, many screens)
- Severity: CONFUSES
- /pharmacy/inventory/import: "base units" (column labels "Exported base units", "Physically counted base units", "Cost per base unit (PKR)" while the help text says "single units" and the template says "Cost per tablet/unit": three names for one thing), "Run dry-run diff", "Review the opening-stock diff", "Commit opening stock", "Up to 1 MiB", "nonnegative", "The export is comparison evidence", "Session: owner_d2eb3d79f0bb1f78..." (64-character code on the success card), "independent sign-off of this opening session is not yet available in this screen".
- /pharmacy/inventory: "Ledger projection", "Organization-scoped", "Distinct co-author required", "Disposition", "Physical arrangement", "Stock count - frozen snapshot", "Freeze count scope", "Variance threshold", "AWAITING COAUTH", "Adjustments and write-off custody", "Co-authorizing witness", "Signals explain their evidence window", "exact confidence".
- /pharmacy/purchasing/receiving: "Ordered 20 canonical units; 15 received so far" (screenshot screenshots/stock-goods-in-canonical-units-768-dark.png), "Three-way match", "Input-tax hygiene", "post it into the batch ledger", "both dispositions ... in one transaction: all of it commits, or none of it does", "drafted with a recorded bypass", "Direct purchase approver PIN (existing drafts) - Required if this draft predates verified approval", "the surface itself is closed to your role", "procurement capability".
- /pharmacy/purchasing/orders: approval history line "APPROVED (SUBMITTED -> APPROVED) under PUR-02:SEGREGATION_OF_DUTIES" (an internal rule code; the approver's name is not shown). Screenshot screenshots/stock-po-approval-history-internal-code-1440-light.png . File: src/app/(app)/pharmacy/purchasing/orders/page.tsx:1301 (CONFIRMED).
- /pharmacy/purchasing/suppliers: chip "394D LEFT".
- /pharmacy/medicines: "Staged means unverified source evidence. A draft catalogue entry needs validated identity and pack metadata", "Natural key preview", "Lineage check".
- /pharmacy/inventory/expiry at Johar Town: imported lots are grouped under a supplier called "OPENING".
- Reproduced twice: yes (each seen on at least two loads)

### Stock quantities are written three different ways in the same table
- Severity: COSMETIC
- Role, screen: any, /pharmacy/inventory "Lots by earliest expiry"
- What happened: "700 units - 7 sealed + 0 loose" (box of 100 tablets), "39 boxes (780 units) - 39 sealed + 0 loose" (box of 20 sachets), "3 boxes (240 caps) - 1 sealed + 160 loose" (says 3 boxes, 1 sealed), "2 tabs - 0 sealed + 2 loose". Boxes of strips are never shown as boxes.
- Reproduced twice: yes

### Purchasing forms use the browser's plain dropdowns
- Severity: COSMETIC (design contract section 6 "Select and SelectField": single-select fields use the shared SelectField)
- Screens: /pharmacy/purchasing/receiving (Supplier, Approved by, line medicine, Expiry precision, Receive into, Quarantine into, Qualified person), /pharmacy/purchasing/orders (Supplier, Branch, line medicine). The Branch switcher at the top of the same pages uses the Studio control. The medicine dropdown holds 398 entries with no type-to-filter.
- Screenshot: screenshots/stock-goods-in-receive-into-raw-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx:175-189 (CONFIRMED)
- Reproduced twice: yes

## Seen once
- Stock action centre showed "No actionable stock signals" at 00:27 UTC although 277 medicines with a reorder level had no stock; the 285 entries appeared only after I pressed "Refresh signals". I did not wait to see whether it refreshes by itself.
- Purchasing > Returns & claims (owner): "As of 1 Dec 2026, 12:37 AM UTC" while every other time on the purchasing screens is in PKT ("1 Dec 2026, 5:24 AM PKT").
- Suppliers: after a colleague verified the licence the list read "Licence evidence (2)" with the same licence twice ("SUPERSEDED UNVERIFIED" and "VERIFIED").
- After "File direct purchase (draft)" succeeds, the whole form (19 lines and the approver PIN) is still filled in under the success message until "View saved record" is pressed; a second press of the button looks possible (not tried).
- Opening import commit during a server restart showed only "Failed to fetch" above the helpful recovery text (server was crashing: environment, not counted).

## Code-read only (not reproduced in the browser)
- Opening import refuses a file whose total value is above PKR 21,474,836.47: "The total exceeds the supported stock or journal amount range. Arrange the handover with staff assistance." (src/lib/pharmacy/migration/owner-import.ts:187). A shop with more stock than that must split files by value, which the screen does not explain.
- Counter search and sale skip batches that are not ACTIVE (src/lib/pharmacy/counter.ts:460, src/lib/pharmacy/sales.ts:1874), which is what keeps recalled stock off the counter.

## Step 0 notes (what an owner meets on /pharmacy/inventory/import)
- Sales have begun: not stated on step 1; found out only at the dry run (first finding).
- "base units": see wording finding. The preview table writes "1 single units per pack" and "Cost PKR 618.93 per tablet/unit" for a bottle of syrup.
- 250-row limit: a 251-row file is refused at upload with "Use at most 250 data rows per file." and "No inventory has changed." Clear. A shop with 5,000 stock lines needs 20 files; the screen says "Large stock files may use several files".
- Rows with a variance explanation: accepted. The preview shows Exported 61, Counted / added 59, Variance -2 and "Variance note: Two units damaged and set aside"; the counted figure (59) is what goes into stock. The success card says "Variance explanations were recorded with each row; independent sign-off of this opening session is not yet available in this screen": nobody is asked to approve the differences.
- A row counted as 0 is accepted and creates no stock (190 rows, 189 stock movements).
- Expired batches: refused (third finding).
- Same file twice: refused, first bullet "This file has already been committed for this branch." plus two long bullets per row ("This branch already holds a lot ... Use inventory counts to reconcile it; it cannot be imported twice." and "This source reference was already used ..."). Clear enough. Screenshot: screenshots/stock-opening-import-same-file-twice-1440-light.png
- Column mapping: all nine columns matched by themselves, sample value shown under each.
- Johar Town has no regulatory profile; the opening import did not mind.
- Time: dry run about 3 s, commit about 9 s for 190 rows on the production build.

## Stops and double steps that are by design (for the owner to judge)
- First supplier: Procurement adds it and files the licence; a different person must press "Verify licence"; a Manager or Owner must press "Authorize this supplier". Three presses by at least two people before the first order.
- Purchase order: Procurement drafts and submits; Manager approves (no PIN asked) and must also send.
- Every direct purchase needs a typed reason, a named approver and that approver's PIN, plus "Direct purchase warranty evidence"; 20 lines at most. A purchase order holds 5 lines at most.
- Receiving more than ordered (12 boxes against 10) is accepted into sellable stock and raises an "OVERAGE" exception for later.

## Stock ledger for cross-checking
All SQL figures are sum of on-hand units from pharmacy_stock_balances; value = units x lot unit cost. Times UTC, 1 Dec 2026. Another tester was selling the four seeded medicines at Gulberg during this pass, so Gulberg totals move for reasons that are not mine; my own changes are listed line by line.

| When | Operation (screen) | Screen figure | SQL before | SQL after |
|---|---|---|---|---|
| 00:01 | Start, Gulberg | - | 680 units in 5 lots (Fathomol 114, Fathomcof 231 + 0, Fathomcillin 240, Fathomadol 98) | - |
| 00:01 | Start, Johar Town | - | 0 | - |
| 00:15 | Opening import, Johar Town, file opening-b2-a (cost rounded to 2 decimals) | "187650 single units posted - Opening valuation PKR 3129564.78" | 0 | 187,650 units in 189 lots, value PKR 3,129,564.78; journal: Inventory debit 3,129,564.78 / Opening balance equity credit 3,129,564.78 |
| 00:22 | Direct purchase DP-QA-0001 posted, Gulberg, 19 lines | receipt lines total 14,600 units | Gulberg 680 | Gulberg 15,280 (+14,600); lot value PKR 228,178.68 (invoice PKR 228,190.74); journal: Inventory debit 228,178.68 / Goods received accrual credit 228,178.68 |
| 00:26 | Receipt GRN-QA-0001 against PO-QA-0001 posted | "Accepted 1,000 / 15 / 240 / 300 units into Front store" | Kestra Tablet 0, Kestra Syrup 0, Kestra Sachet 0, Dolvin Capsule 0 | 1,000 / 15 / 240 / 300 (+1,555). PO payable on screen PKR 15,758.80 for the ordered quantities; received value at lot cost: 1000x3.05 + 15x369.36 + 240x20.14 + 300x4.31 = PKR 14,717.00 |
| 00:27 | Inventory screen read | "Available units 16,716", Held 0 | - | 16,716 (matches) |
| 00:29 | Count approved: Qavex Syrup 50mg QB0003 counted 30 | entry "variance 3 units", then lot "30 units" | 33 | 30 (-3 exactly) |
| 00:30 | Counts left open: Qavex Cream QB0005 (45 = 45), Qavex Drops QB0006 counted 19 against 21 (awaiting second person) | "Counts awaiting approval 1" | 45 / 21 | 45 / 21 (no change until approved) |
| 00:31 | Transfer attempt Zentro Syrup QB0010, 10 units, to Johar Town | refused | 45 | 45 |
| 00:32 | Recall QA-HOLD-0001 on Mirola Injection QB0021, then closed | lot stays "Available 17 boxes (85 units)" | 85 AVAILABLE | 85 AVAILABLE throughout (batch RECALLED, then ACTIVE) |
| 00:34 | Recall QA-HOLD-0002 on Mirola Cream QB0019, then closed | same | 39 | 39 |
| 00:35 | Expiry board: "Quarantine units" 100 of Qavex Sachet QB0004 | "Quarantined 100 units"; Units at risk 1,870 -> 1,770; Inventory "Held units 100", "Available units 16,692" | 780 AVAILABLE | 680 AVAILABLE + 100 QUARANTINE |
| 00:36 | "Release manual hold" 100 units | "Inventory action completed." | 680 + 100 | 780 AVAILABLE + 0 QUARANTINE |
| 00:42 | DP-QA-CTRL2 posted by owner: Qavex Injection 5mg QB0007, 4 boxes | "Accepted 20 units into Front store" | 0 | 20 units, cost 44.85 each = PKR 897.00; 1 controlled register entry |
| 00:44 | End, Gulberg | - | - | 16,812 units AVAILABLE in 29 lots, 0 in quarantine, value at lot cost PKR 245,237.55 |
| 00:44 | End, Johar Town | - | - | 187,650 units, PKR 3,129,564.78 (unchanged since import) |

Gulberg lots I created (units at 00:44, unit cost in PKR): Qavex Tablet QB0001 700 @0.53; Qavex Capsule QB0002 360 @2.66; Qavex Syrup QB0003 30 @107.21; Qavex Sachet QB0004 780 @6.79; Qavex Cream QB0005 45 @164.25; Qavex Drops QB0006 21 @193.88; Zentro Tablet QB0008 3,300 @2.56; Zentro Capsule QB0009 1,170 @9.57; Zentro Syrup QB0010 45 @278.80; Zentro Sachet QB0011 1,020 @15.42; Zentro Cream QB0012 27 @339.15; Zentro Drops QB0013 33 @369.91; Zentro Injection QB0014 195 @80.35; Mirola Tablet QB0015 4,500 @4.34; Mirola Capsule QB0016 1,530 @15.60; Mirola Syrup QB0017 57 @501.75; Mirola Sachet QB0018 660 @26.83; Mirola Cream QB0019 39 @572.11; Mirola Injection QB0021 85 @112.75; Kestra Tablet KT-PO-01 1,000 @3.05; Kestra Syrup KS-PO-01 15 @369.36; Kestra Sachet KH-PO-01 240 @20.14; Dolvin Capsule DC-PO-01 300 @4.31; Qavex Injection QB0007 20 @44.85. If the counter tester sold any of these after 00:44 the figures will be lower.

Expiry cross-check (SQL against the Expiry board, 00:35): Gulberg within 90 days = 4 lots, 1,870 units (screen "Units at risk 1,870"; within 60 days 1,060; within 30 days 0); Johar Town within 90 days = 22 lots, 20,832 units (screen "Units at risk 20,832", "22 stock positions"); expired on the shelf 0 at both (the import refuses expired rows). Stock signals after refresh, Gulberg: Stockout 277, Low stock 4, Near expiry 4, Count variance 1 (SQL counts the same).

Inventory value wording: known, PR 2412.

## What worked
- Opening import at a branch with no trading yet (Johar Town): mapping, dry run, variance notes, commit, value and units exact; same file twice refused; 251 rows refused clearly.
- Supplier register: add, file licence, second-person verification, authorization; unlicensed supplier cannot be ordered from.
- Purchase order: draft (4 lines), submit, approve by a different person, send; status Draft -> Submitted -> Approved -> Sent -> Receiving.
- Goods-in against the order with batch, expiry, MRP and cost; stock rose by exactly the received units; short and over lines raised "SHORTAGE" and "OVERAGE" exceptions with the right figures; order left as "Receiving" with the balance outstanding.
- Direct purchase with 19 lines, approver PIN, posting; expiry in the past refused in plain words.
- Stock count: stock changed by exactly the variance (-3) after a second person approved; the counter could not approve their own count.
- Quarantine from the Expiry board and release from Held stock: units moved out of and back into Available exactly; "Held units" and "Units at risk" followed.
- Expiry board lists and totals match the data at both branches (given the month-end rule in the expiry finding).
- Stock action centre counts match SQL after refresh.
- Shelf labels: loading receipt GRN-QA-0001 offers 47 labels (10 + 15 + 12 + 10), one per received pack, three label sizes (print not sent).
- Supplier price list import (3 rows): 2 matched by barcode, 1 "NOT IN CATALOGUE", trade price change worked out against the imported purchase price (+PKR 1.87, +3.52%), MRP change left as a draft "AWAITING OWNER APPROVAL"; no price changed.
- DRAP recall alerts and official price changes: clear empty states ("No DRAP recall alerts are waiting. New alerts appear here after the daily check.").
- No sideways page scroll at 375, 768 (dark) and 1024 on: import, inventory, expiry, transfers, labels, goods in, orders, prices, imported stock (one h1 each).

## Could not test
- Opening stock import at Gulberg (files opening-b1-a and opening-b1-b): refused because the branch has sales. Not resolvable by an owner.
- Transfer Gulberg -> Johar Town (send, receive, receive less than sent): refused at the first step because Johar Town has no regulatory profile. I did not record one, so other testers still see the branch as the brief describes it.
- Whether the counter refuses a recalled or quarantined lot: the counter shows no search box until a drawer is opened, and I was told not to open shifts. Checked by code reading and by the "Available" figures only.
- Purchasing returns: opened as owner (empty states read well); no return raised. Debit notes and supplier credit not exercised.
- Resolving the two goods-in exceptions, reversing a posted receipt, write-off with witness, daily cycle count, break pack: not done (time).
- Printing labels to a printer; approving the price-list draft (left for the owner).
- Goods-in and counts at 375 px were only checked for overflow, not worked through by hand.

## What I ran
- Browser scripts (Playwright through qa/run.mjs, sessions stock-owner, stock-procurement, stock-manager, stock-inventory, stock-cashier): about 95 runs; scripts in scratchpad/stock/ (imp.js, dp.js, post.js, porecv.js, poact.js, inv.js, click.js, quar.js, ctrlpost.js, pl.js, vp.js, look.js, look2.js, shotat.js, counter.js).
- Files I made (synthetic): scratchpad/stock/opening-b2-a-2dp.csv (also copied to scratchpad/qa/stock-opening-b2-a-2dp.csv), opening-b1-a-2dp.csv, opening-b1-b-2dp.csv, opening-251.csv, pricelist.csv, dp*.json, gr-po1.json.
- Read-only SQL: about 45 SELECT statements through scratchpad/stock/q.sh and stk.sh (no writes).
- Viewport check: 9 routes x 3 sizes (375x812 light, 768x1024 dark, 1024x768 light) = 27 loads, 0 with sideways overflow.
- Screenshots saved for findings: 20 files named stock-*.png in screenshots/.
- Not run: no product code, tests, git, dev server or database writes.
