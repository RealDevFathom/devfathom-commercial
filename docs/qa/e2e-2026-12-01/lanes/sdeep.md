# Lane sdeep: stock and purchasing, deep pass (8 Dec 2026)

Tester lane `sdeep`. Area: stock and purchasing at both branches, the Johar Town licence profile, the Johar Town counter. All data changes were made through the app's own screens. Database was read only.

## Findings

### After one transfer between branches, each branch's Balance sheet stops balancing ("POSTED EQUATION GAP")
- Severity: WRONG MONEY OR STOCK
- Role, screen, size, theme: owner, /pharmacy/accounts/balance-sheet (As of 9 Dec 2026), 1440x900 light
- Steps:
  1. Owner switches "Branch transfers" on (Stock transfers screen).
  2. Send 50 Imexa Injection + 10 Javro Drops from Johar Town to Gulberg (cost PKR 11,534.00) and receive them at Gulberg.
  3. Send 10 Zentro Syrup from Gulberg to Johar Town (cost PKR 2,788.00), receive 8, 2 written off.
  4. Open Accounts > Balance sheet, set "As of" to 9 Dec 2026, press "Read balance sheet". Do the same with the address ending `?branch=branch_qa_second&cutoff=2026-12-09` for Johar Town (the screen has no branch box, F-076).
- What happened: Gulberg shows the amber pill "POSTED EQUATION GAP", "Assets − liabilities − equity = PKR 8746.00" and "Reconciliation gap PKR 8746.00". Johar Town shows the same with "PKR -8746.00". 8,746 is exactly 11,534 received minus 2,788 sent. Before the transfers the same screen said "POSTED EQUATION BALANCED ... PKR 0.00". The stock itself is right (see Stock ledger); what is missing is any "owed to / owed by the other branch" line, so every transfer leaves both branches' statements out of balance for good, and there is no all-branches balance sheet where the two would cancel.
- What should have happened: a transfer should leave each branch's balance sheet balanced (an inter-branch account), or the balance sheet should be offered for the whole pharmacy.
- Screenshot: screenshots/sdeep-balance-sheet-gap-after-transfer-gulberg-1440-light.png , screenshots/sdeep-balance-sheet-gap-after-transfer-johar-1440-light.png
- Likely file and line: src/lib/pharmacy/finance-postings.ts (transfer dispatch and receipt postings: stock leaves one branch's INVENTORY and enters the other's with nothing on the other side in the same branch) (GUESS from the journal lines read in the database)
- Reproduced twice: yes (Gulberg read twice, Johar Town twice; journal lines checked by SQL; after two more transfers the gap read PKR 10,843.61, again exactly the net cost moved)

### Dispatching a transfer whose quantity is not whole packs shows staff a raw database error, and the transfer can never be removed
- Severity: CONFUSES (confirms code-audit item C-40 live, and adds that nothing can cancel it)
- Role, screen, size, theme: inventory user and manager, /pharmacy/inventory/transfers?branch=branch_qa_second , 1440x900 light
- Steps:
  1. As inventory at Johar Town, "Send stock": Imexa Injection 5mg batch QC0175 (boxes of 5, all 35 boxes sealed), Units 7, "Allocate transfer". It is accepted; the card shows "7 · 1 sealed + 2 loose" although the shelf has no loose units.
  2. As manager press "Approve TR-129DS220". Accepted: "Transfer approved. Print the packing slip and dispatch it."
  3. Press "Dispatch TR-129DS220" (tried as inventory, then again as manager).
- What happened: a red box with: "Invalid `prisma.pharmacyStockMovement.create()` invocation: Database error. Code: `23514`. Message: `new row for relation "pharmacy_stock_balances" violates check constraint "pharmacy_stock_balances_non_negative_check"`". No stock moved (checked by SQL). The card stays "READY TO DISPATCH" with a working-looking Dispatch button. There is no Cancel, Edit or Reject button on a transfer at any stage (awaiting approval, approved, in transit), so this card and its count in the "READY TO DISPATCH" tile stay for ever.
- What should have happened: refuse the odd quantity when it is typed ("Imexa Injection comes in boxes of 5 and no box is open: send 5 or 10, or break a pack first"), never show a database message, and give the sender a way to cancel a transfer that has not left.
- Screenshot: screenshots/sdeep-transfer-dispatch-odd-quantity-1440-light.png , screenshots/sdeep-transfer-no-cancel-and-sender-received-1440-light.png
- Likely file and line: src/components/pharmacy/inventory/transfers/transfer-presentation.ts:101-134 (unknown messages are passed through as they are); src/components/pharmacy/inventory/transfers/transfer-card.tsx:136-207 (no cancel action); prisma/schema.prisma:1054-1066 (the transfer status list has no "cancelled") (CONFIRMED by reading the code)
- Reproduced twice: yes

### The person who sent a transfer can also receive it at the other branch, alone
- Severity: WRONG MONEY OR STOCK (a control that the screen promises is missing at the receiving end)
- Role, screen, size, theme: inventory user (assigned to both branches), /pharmacy/inventory/transfers , 1440x900 light
- Steps:
  1. As inventory at Johar Town allocate TR-I4VNEB7V (50 Imexa Injection, 10 Javro Drops). Manager approves. Inventory presses "Dispatch".
  2. Still as inventory, change the working branch to Gulberg and press "Receive TR-I4VNEB7V" with the pre-filled quantities.
- What happened: "Transfer received and closed." The card reads "Allocated by QA Inventory · approved by QA Manager · dispatched · closed 08-Dec-2026 by QA Inventory". The same person packed, sent and confirmed arrival of PKR 11,534 of stock. Approval by a second person is enforced before dispatch, and a short receipt needs a witness, but a full receipt by the sender needs nobody else.
- What should have happened: the person who allocated or dispatched a transfer should not be the one who confirms it arrived (or the owner should be told this is allowed).
- Screenshot: screenshots/sdeep-transfer-no-cancel-and-sender-received-1440-light.png (card TR-I4VNEB7V)
- Likely file and line: src/lib/pharmacy/stock-ledger.ts (receiveTransfer: no check of the receiver against allocatedById / dispatchedById) (GUESS)
- Reproduced twice: yes (TR-I4VNEB7V, then TR-48QEWPSW with 3 Vexor Cream: allocated, dispatched and received by QA Inventory; the database rows show allocatedById = dispatchedById = receivedById = user_qa_inventory)

### Recording Johar Town's licence turns "Premises and licences" back to "NEEDS YOU" for the whole pharmacy and tells the owner to do what was just done
- Severity: CONFUSES (the first pass predicted this from the code; now seen live)
- Role, screen, size, theme: owner, /pharmacy/regulatory?branch=branch_qa_second then /pharmacy (Onboarding), 1440x900 light
- Steps: 1. Regulatory profile, branch Johar Town: fill the form, attach a PNG as licence evidence, "Save this version". 2. Read the message. 3. Open Settings > Onboarding.
- What happened: the save works ("Version 1 saved. Premises and licences is still outstanding — the reason is on your setup steps."). The pill changes from "NO PROFILE" to "NOT IN FORCE" and the line under it says "Version 1 is not in force. Dispensing and activation are refused until a valid version is recorded." Onboarding now shows Step 4 "Premises and licences: NEEDS YOU. Add a branch regulatory profile with a valid licence and a qualified person whose cover is in date." and "4/12 done" (it was "DONE" before, on the strength of Gulberg). Gulberg's licence did not change and Gulberg kept selling (sales by the counter testers continued after the save). Nothing an owner can record is "a valid version" for a Punjab branch (known, PR 1920), so both sentences send the owner round in a circle.
- What should have happened: the step should say which branch is covered and which is not ("Gulberg: in force. Johar Town: recorded, waiting for DevFathom to confirm Punjab rules"), and not ask for a profile that already exists.
- Screenshot: screenshots/sdeep-onboarding-step4-needs-you-after-johar-licence-1440-light.png
- Likely file and line: src/lib/pharmacy/onboarding.ts:272-283 and :303-305 (looks only at the branch with the newest profile) (CONFIRMED by reading the code)
- Reproduced twice: yes (onboarding page read twice)

### Two counts of the same batch take the shortage off twice, and leave an impossible box/loose split (298 units as "8 sealed + 58 loose" in boxes of 30)
- Severity: WRONG MONEY OR STOCK (confirms code-audit item C-36 live; the wrong sealed/loose split is new)
- Role, screen, size, theme: inventory user counts, manager approves, /pharmacy/inventory?branch=branch_pharmacy_counter_e2e , "Physical count", 1440x900 light
- Steps:
  1. Dolvin Capsule 25mg batch DC-PO-01 holds 300 capsules (10 sealed boxes of 30). The shelf "really" has 299.
  2. As inventory: "Physical count", choose the lot, Counted sealed packs 9, Counted loose units 29, "Freeze count scope".
  3. Do step 2 again (for example a colleague counts the same shelf, or the first count looked lost: the two cards are identical, "AWAITING COAUTH · 1 frozen line · 08-Dec-2026 · variance 1 units", and neither names the medicine, F-049).
  4. As manager: type a reason and press "Co-authorize variance" on the first card, then on the second.
- What happened: after the first approval the lot is 299 (9 sealed + 29 loose): correct. After the second it is 298 units, shown as "298 units · 8 sealed + 58 loose". Both counts said "299 on the shelf"; the second one was applied as "one more missing". The books took Rs 4.31 shrinkage twice. Nothing warned that another count of the same lot was open, and a count cannot be cancelled (no button; "Approve" is the only action).
- What should have happened: approving a count should set the stock to what was counted (299, 9 + 29), or refuse a count whose "expected" figure is out of date, and an unwanted count should be cancellable.
- Put right afterwards with a third count (9 sealed, 29 loose, approved by the manager): 299, 9 + 29.
- Screenshot: screenshots/sdeep-two-counts-shortage-taken-twice-1440-light.png
- Likely file and line: src/lib/pharmacy/inventory-operations.ts (approve count applies the frozen difference as an adjustment instead of comparing with the stock at approval time) (GUESS; movements read in the database: two ADJUSTMENT rows of -1 unit, -1 sealed, +29 loose)
- Reproduced twice: yes (the second approval is the reproduction; SQL after each step)

### A purchase order can never be finished: fully received, it stays "RECEIVING", is still counted under "Orders to receive", and its old shortage note still says "short by 5"
- Severity: CONFUSES
- Role, screen, size, theme: procurement, /pharmacy/purchasing/receiving and /pharmacy/purchasing/orders (Gulberg), 1440x900 light
- Steps:
  1. PO-QA-0001 had 5 Kestra Syrup outstanding and an open "SHORTAGE" exception.
  2. Goods in > "Receive against a purchase order" > PO-QA-0001 > fill the Kestra Syrup line (5 packs are pre-filled) > "File receipt (draft)" > open GRN-QA-0002 > "Post into stock".
  3. Reload Goods in and Requisitions & orders.
- What happened: the 5 bottles are in stock, every line of the order is now received in full, but: the tile "ORDERS TO RECEIVE" still says 1, the order still carries the pill "RECEIVING" and the button "Receive against this order", and the exception card still reads "Ordered 20 canonical units; 15 received so far, short by 5." The order has no "close" or "complete" action. The list of order states in the product has no "received" or "closed" state at all, so a shop's order list can only grow.
- What should have happened: an order whose lines are all received should move to "Received" and drop out of "Orders to receive"; a shortage note should show the present position (or say "since received on GRN-QA-0002").
- Screenshot: screenshots/sdeep-shortage-exception-stale-after-balance-received-1440-light.png
- Likely file and line: prisma/schema.prisma:13378-13385 (order states: DRAFT, SUBMITTED, APPROVED, SENT, RECEIVING, CANCELLED) (CONFIRMED by reading the code); exception text is the stored text from the day it was raised (GUESS)
- Reproduced twice: yes (two reloads of each screen; order status RECEIVING in the database after the posting)
- Note: I then reversed GRN-QA-0002 (see "What worked"), so the order is back to 5 outstanding, and resolved the shortage exception with a note.

### A supplier's credit note never reaches the books: Returns says PKR 250.00 received and PKR 55.25 still owed, Finance still says the supplier owes PKR 305.00
- Severity: WRONG MONEY OR STOCK
- Role, screen, size, theme: owner and owner/operator, /pharmacy/purchasing/returns (Gulberg) and /pharmacy/finance, 1440x900 light
- Steps:
  1. Owner: Returns & claims > "Raise a return or expiry claim": PR-QA-0001, QA South Distributors, Purchase return, Kestra Tablet 10mg batch KT-PO-01, 100 units, expected credit 305.25 > "Draft return" > open it > "Submit and reserve the stock" > "Dispatch to supplier" > Debit note reference DN-QA-0001 > "Issue debit note".
  2. Owner: "Supplier credit": CN-QA-0001, Amount 250 > "Record credit".
  3. Owner/Operator (the owner is refused, see next finding): "Allocate to" DN-QA-0001, Amount 250 > "Allocate".
  4. Open Finance (branch Gulberg) and read "Supplier claims receivable".
- What happened: Returns & claims shows "EXPECTED CREDIT PKR 305.25 · RECEIVED CREDIT PKR 250.00 · VARIANCE PKR 55.25". Finance shows "Supplier claims receivable PKR 305.00" before and after the credit (trial balance: debits 305.00, credits 0.00). Recording and allocating the credit note made no entry in the books at all (checked in the database: the only entry is the one made at "Submit": claim receivable 305.00 against stock). So the books say the supplier still owes the full claim, and by a different figure (305.00) from the debit note (305.25, cost is rounded to whole paisa per tablet as in F-066). The stock side is right: 100 tablets left "Available" at dispatch (1,000 to 900, with 100 under "return to supplier").
- What should have happened: an allocated credit note should reduce the supplier claim (or what is owed to that supplier) in the books, and both screens should show the same expected amount.
- Screenshot: screenshots/sdeep-supplier-credit-received-not-in-books-1440-light.png (Returns & claims) , screenshots/sdeep-finance-supplier-claim-still-305-1440-light.png
- Likely file and line: src/lib/pharmacy/supplier-returns-operations.ts (record credit / allocate credit: no finance posting) (GUESS)
- Reproduced twice: yes (Finance read before and after allocation; journal checked by SQL twice)
- After the rest (CN-QA-0002, PKR 55.25) was allocated the return shows "SETTLED" and variance PKR 0.00, and the books still hold "Supplier claims receivable PKR 305.00".

### The owner who raised a supplier return is refused at the very last step with words about "demand" and "order", and only an Owner / Operator can finish it
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/purchasing/returns (Gulberg), 1440x900 light
- Steps: as above; the owner drafts, submits, dispatches, issues the debit note and records the credit note alone, then chooses DN-QA-0001 under "Allocate to", types 250 and presses "Allocate".
- What happened: "Whoever raised the demand or drafted the order cannot approve it. Ask a second person to decide." Nothing on the screen is called a demand, an order or an approval. The "second person" must be able to open this tab; Manager, Procurement and Finance cannot (F-094), so in this workspace only the Owner / Operator could finish it. A shop with one owner cannot settle a supplier credit at all.
- Also: typing 300 (more than the PKR 250.00 credit note holds, less than the PKR 305.25 the debit note is owed) answers "That would allocate more credit than the debit note is owed." The true reason is the other way round.
- Also: after "Return dispatched. The stock has left and the reservation is released." the return card still says "Reserved: this quantity cannot be sold or claimed a second time."; "WINDOW 22D LEFT" for a window ending 31 Dec read on 8 Dec (23 days; same family as C-15/C-19).
- What should have happened: say at the start who may do which step; use the words on the screen ("You raised this return, so someone else must allocate the credit"); name the real limit.
- Screenshot: screenshots/sdeep-supplier-credit-owner-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_lib/console.ts:127 (wording of the limit) and the shared "segregation of duties" message used for orders (CONFIRMED for :127; GUESS for the other)
- Reproduced twice: yes (owner refused with 300 and with 250)

### While a supplier return is "submitted", the screen says the stock "can no longer be sold" but Inventory and the counter search still show all of it as available
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/purchasing/returns , /pharmacy/inventory , counter search (read only), 1440x900 light
- Steps: submit PR-QA-0001 (100 of 1,000 Kestra Tablet), do not dispatch yet; open Inventory and search "Kestra Tablet" as the counter does.
- What happened: Returns says "Return submitted. The quantity is reserved and can no longer be sold." Inventory row: "AVAILABLE 1,000 units · 10 sealed + 0 loose". Counter search: 1,000 on hand. Only a hidden reservation record holds the 100 back (the sale itself would be refused for the last 100, by the code; not sold here). Until dispatch, staff see 100 tablets that are not theirs to sell. The same pattern as recalled stock (F-037).
- What should have happened: reserved units should come off "Available" (or be shown as "reserved for return") wherever stock is shown.
- Screenshot: none taken (text and SQL only)
- Likely file and line: src/lib/pharmacy/supplier-returns-operations.ts:208-250 (reservation is a claim record; the stock balance and the search do not subtract it) (CONFIRMED by reading the code for the reservation; GUESS for the screens)
- Reproduced twice: yes (Inventory row and counter search read after submit; stock balance row 1,000 AVAILABLE in SQL)

### Approving a new shelf price changes the Prices screen but not what the counter charges
- Severity: CONFUSES (possibly WRONG MONEY: the owner believes the price went up)
- Role, screen, size, theme: owner, /pharmacy/purchasing/price-lists , /pharmacy/medicines/prices , counter search (read only), 1440x900 light
- Steps: 1. Purchasing > Price lists > "Review" on pricelist.csv. Row 2, Qavex Tablet 10mg BOX: "LIST MRP PKR 80.00 (+PKR 3.00)", "DRAFT SHELF PRICE MRP PKR 80.00 · Sell at MRP". Press "Approve". 2. Open Medicines > Prices. 3. Search "Qavex Tablet" as the counter does.
- What happened: "Shelf price approved and saved." Prices shows Qavex Tablet BOX "Rs 80.00" dated 2026-12-08. The counter search still returns the box at PKR 77.00 (700 tablets of batch QB0001), before and after. By the code the counter takes its price only from the MRP typed when each delivery was received; the approved shelf price is read only by the label printer and the price-list comparison. So the approval changes nothing at the till, now or for stock already on the shelf, and no screen says so. (Old deliveries keeping their printed price is right; the surprise is that "Approve shelf price" has no selling effect at all and the two screens show two prices.)
- What should have happened: either the approved price applies from its date (with a clear rule for old packs printed at the old MRP), or the approval screen says "applies to new deliveries only; stock on the shelf stays at PKR 77.00".
- Screenshot: screenshots/sdeep-price-approved-80-prices-screen-1440-light.png
- Likely file and line: src/lib/pharmacy/counter.ts:718, :852 (price from the lot's printed MRP); src/lib/pharmacy/pricing.ts:48-59 (shelf price is read only by src/server/routers/pharmacy-pack-label.ts:221-228 and the price-list comparison) (CONFIRMED by reading the code)
- Reproduced twice: yes (counter search read before approval and twice after; price rows read in the database: 77.00 from 30 Nov, 80.00 from 8 Dec)

### Medicines bought by direct purchase never get a reorder draft: "NO DISTRIBUTOR" although every unit came from the same distributor
- Severity: CONFUSES (explains part of F-051)
- Role, screen, size, theme: procurement, /pharmacy/purchasing/reorder?branch=branch_pharmacy_counter_e2e , 1440x900 light
- Steps: 1. Open Purchasing > Reorder. 2. Set "Days of sales history" 7 and "Days of cover after delivery" 90, "Recalculate".
- What happened: one draft appears for QA South Distributors with Kestra Syrup 50mg (bought on purchase order PO-QA-0001), with a clear sentence: "Sold 3 units in 7 days. Lead time 7 days (default; no lead time on record) plus 90 days of cover needs 42 units. Available 14, on order 5: short 23 units". Zentro Cream 250mg, which is also short and was received from the same QA South Distributors on direct purchase DP-QA-0001, is listed under "NEEDS A DISTRIBUTOR · NO DISTRIBUTOR" with "Draft an ad-hoc order for them once", and so are the seeded Fathom medicines. So what puts a medicine on the Reorder list is: (a) it was sold at this branch inside the chosen days, (b) sales ÷ days × (lead time + cover) is more than stock plus open orders, and (c) it was on an approved purchase order to an active distributor. A reorder level, zero stock (F-051) or a direct purchase do not count. A small shop that buys by phone or WhatsApp ("direct purchase", which the Goods in screen itself describes) will never see a draft.
- Also: "Days of cover" accepts 90 at most; typing 365 and pressing "Recalculate" does nothing and shows no message (the browser blocks it silently).
- What should have happened: the distributor a medicine was last received from (order or direct purchase) should count as "on record"; medicines below their reorder level should be listed even without recent sales.
- Screenshot: none (text read twice from the screen; quoted above)
- Likely file and line: src/lib/pharmacy/purchasing-console.ts (reorder suggestions use only approved order lines for the distributor and price) (GUESS)
- Reproduced twice: yes (two loads with days=7, cover=90; with the default 28/14 the list is empty)

### "Draft requisition" in the Stock action centre fails for the owner and for the inventory user with "The inventory action could not be completed"
- Severity: CONFUSES
- Role, screen, size, theme: owner, inventory user, /pharmacy/inventory?branch=branch_pharmacy_counter_e2e , "Stock action centre", 1440x900 light
- Steps: 1. Find the signal "Imexa Injection 5mg" (a stock-out signal from 1 Dec; the button "Draft requisition" is offered on it because the medicine now has a lot at this branch; the other stock-out signals have no such button). 2. Press "Draft requisition".
- What happened: "The inventory action could not be completed. Review the fields and try again." There are no fields: the form is one button. No requisition was created (0 rows). The other signals offer only Acknowledge / Snooze / Dismiss, so nobody can raise a requisition from the stock-out signals.
- What should have happened: create the draft requisition, or say why not (for example "this signal is out of date: Imexa Injection now has 55 units").
- Screenshot: none
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:623-650 (every refusal becomes the same sentence, F-048), :1664-1690 (button shown only when a lot exists); src/lib/pharmacy/stock-signals-operations.ts:977-978 (assertDraftEligible) (GUESS for the cause)
- Reproduced twice: yes (inventory user, then owner)

## Seen once (or small; not full findings)
- Stock transfers, phone (375x812 dark): the "Send stock" boxes run off the right edge of their card and the screen can be dragged sideways. Same fault as F-054 on a third form. Screenshot: screenshots/sdeep-transfers-send-form-off-screen-375-dark.png . No sideways scroll at 375, 768 and 1024 on Returns & claims, Reorder and the regulatory profile.
- Each transfer received at a branch makes a new lot row for the same batch: Gulberg now lists "Imexa Injection 5mg · batch QC0175" twice (50 units and 5 units).
- Stock in transit is counted in the tile "HELD UNITS ... Quarantine, damage, transit" at the sending branch but is not listed anywhere in "Lots by earliest expiry"; only the Stock transfers screen shows it.
- Transfer card for an odd quantity shows "7 · 1 sealed + 2 loose" while the shelf had 35 sealed boxes and nothing loose: the split is worked out from the number, not from the shelf.
- After breaking one box of 25 the lot row reads "25 boxes (125 units) · 24 sealed + 5 loose".
- Stock count cards: "5 frozen line"; a surplus and a shortage both read "variance 1 units" with no sign (adds to F-049).
- Expiry board hold: the reason I typed ("QA: seal looks tampered, hold for check") is not shown under "Held stock"; it shows "Inventory hold · 5 units · QA Inventory, 2026-12-08 (expiry check)". The same person who placed the hold released it alone.
- Write-off form has no choice of kind (damaged / expired / theft): only a free "Reason" box. A wrong witness PIN gives "The inventory action could not be completed. Review the fields and try again." (F-018, F-048).
- Goods in: exceptions say "Ordered 20 canonical units". Returns & claims: "As of 8 Dec 2026, 2:53 PM UTC" (shop time was 7:53 PM; adds a screen to F-111). Purchase order: "APPROVED (SUBMITTED → APPROVED) under PUR-02:SEGREGATION_OF_DUTIES" (C-07).
- Returns & claims has two boxes with the same internal id "field-supplierId" (the return form and the credit form): a screen reader's "Supplier" label may point at the wrong one (design contract section 9).
- Kestra Syrup batch KS-PO-01 (pack of 1) at Gulberg now reads "14 units · 12 sealed + 2 loose" after someone else's sale and return today: a returned bottle comes back as "loose" (same family as C-39). Not my action.
- Gulberg's Inventory screen offered a "Dispatch" button for transfer TR-129DS220 whose sender is Johar Town (the old transfer block on Inventory, F-057). Not pressed.

## Notes on earlier findings
- F-037 (recall): CONFIRMED live again, with the counter read. Recall QA-RECALL-0003 on Kestra Sachet 100mg batch KH-PO-01 (240 units) at Gulberg. While open: lot pill still "AVAILABLE", "12 boxes (240 units)", small grey "Batch is recalled." under a greyed "Break pack"; top figures unchanged by the recall (Available units 16,606 before, 16,601 after with other testers selling; Held units 2 and 2; Counts awaiting approval 1; Open stock actions 50); SQL: batch RECALLED, stock balance 240 AVAILABLE. The counter search does stop offering it: "blocked: RECALLED", 0 on hand, no batch. After "Acknowledge branch" (1/2 branches) and "Close after reconciliation": batch ACTIVE, the counter search offers 220 units of KH-PO-01 again (220 because I wrote one box off in between), no question asked about the recalled packs. Screenshots: screenshots/sdeep-recalled-lot-still-available-pill-1440-light.png , sdeep-recall-closed-stock-back-on-sale-1440-light.png
  What a pharmacist has to do to keep recalled packs off the shelf: nothing in the product does it for them. A Pharmacist cannot write stock off ("You don't have inventory access — ask an owner.", although the form is shown). Someone with inventory access (Inventory role, Manager, Owner) must, BEFORE anyone presses "Close after reconciliation", either write off every recalled unit (Inventory > "Adjustments and write-off custody": lot, units, a witness with their own PIN, evidence reference, reason; I did 20 units this way and it worked on a recalled lot) or raise a supplier return for them (Purchasing > Returns & claims, owner or owner/operator only). There is no "move to quarantine shelf" for a recalled lot (the Quarantine button lives on the Expiry board and only lists stock near expiry, F-050). If the recall is closed first, every remaining pack is on sale again.
- F-052 (transfer refused, no licence): RESOLVED by saving the Johar Town profile. With a saved profile (licence number, evidence, dates) transfers work in both directions while selling at Johar Town stays blocked. The first pass's code reading was right.
- F-060: unchanged. Selling at Johar Town stays blocked after the licence was recorded: the counter now says "The province rules for this branch are still provisional, so sales stay blocked until they are confirmed." (known, PR 1920).
- F-061: STILL THERE with uploads working. "Save this version" with no file: the only message, "Upload a scan or photograph of the licence as evidence.", sits 92 px above the top of the window; the cursor goes nowhere.
- F-062: cannot be reproduced now (the upload succeeds: /api/upload answers 200 and the box says "Licence evidence attached."). The old message does clear on success. New small point: the box never names the file or lets the owner open it to check it is the right scan.
- F-063: wording changed, problem unchanged. The cashier at Johar Town is still told "Ask your owner or manager to set this up", which neither can do.
- F-064: the disagreement is now different and worse: the regulatory screen says "NOT IN FORCE ... Dispensing and activation are refused until a valid version is recorded" (as if the owner should record another one), Onboarding says "It can sell now" and Step 4 "NEEDS YOU: Add a branch regulatory profile" (see the finding above), the counter says the province rules are provisional, Inventory and the Dashboard say nothing.
- F-065: unchanged; the saved version cannot be edited, so "Provisional — awaiting DevFathom rule review" is now Johar Town's recorded licence category and the retention years 5 / 6 / 10 were saved as offered.
- F-051: explained in the finding on Reorder above (a medicine must have been sold here, be short on the sales formula, and have been on an approved purchase order).
- F-049: adds: the approver also cannot tell two counts of the same lot apart (see the two-counts finding).
- F-054: same fault on the Stock transfers "Send stock" form (see Seen once).
- F-094: confirmed: Manager and Procurement get "You do not have purchasing access ... need both the procurement capability and financial report access"; Finance gets "restricted to users with the procurement capability". Only Owner and Owner / Operator could use Returns & claims.
- C-36: CONFIRMED live (finding above). A count cannot be cancelled: there is no such button and "Approve" is the only action on an open count.
- C-40: CONFIRMED live (finding above); the message is the raw database error, not only "unexplained". Breaking one box at the sending branch (Inventory > "Break pack": 24 sealed + 5 loose) made the same transfer dispatch at once.
- Code-reading note in the first pass ("recording the next version for Gulberg could stop it selling"): NOT tried, as instructed. Recording Johar Town's first version did not affect Gulberg: 24 sales were completed there after the save.

## Stock ledger
Units are single tablets/bottles ("units"). GB = Gulberg Counter E2E, JT = Johar Town QA Branch. "Screen" is the Inventory or transfer screen; "SQL" is the stock balance table. Other testers were selling Fathom*/Qavex (and a little Kestra/Zentro) at Gulberg all the time, so Gulberg totals also move for that reason; lot rows below are exact.

| UTC | Step | Screen | SQL before | SQL after |
| --- | --- | --- | --- | --- |
| 14:26 | Start | JT "Available units" 187,650, held 0 | GB available 16,764 (29 lots), quarantine 2; JT available 187,650 (189 lots) | - |
| 14:28 | Johar Town licence version 1 saved | "Version 1 saved"; pill NOT IN FORCE | 1 profile (Gulberg) | 2 profiles; no stock change |
| 14:31 | Transfers switched ON (was OFF) | "Branch transfers switched on." | setting false | true |
| 14:31 | TR-I4VNEB7V JT to GB: Imexa Injection QC0175 50 + Javro Drops QC0125 10; allocated (inventory), approved (manager), dispatched (inventory) | "IN TRANSIT"; JT available 187,590, held 60 | JT Imexa 175 avail; Javro 45 avail | JT Imexa 125 avail + 50 in transit; Javro 35 avail + 10 in transit; JT total avail 187,590, in transit 60 (cost 11,534.00) |
| 14:32 | Same transfer received in full at GB by the sender (inventory) | "RECEIVED", closed by QA Inventory | in transit 60 | JT in transit 0; GB new lots Imexa 50, Javro 10 |
| 14:32 | TR-129DS220 JT to GB: Imexa 7 (odd quantity): allocated, approved, dispatch refused twice (database error) | "READY TO DISPATCH" | JT Imexa 125 | unchanged |
| 14:32 | TR-CXT99OS0 GB to JT: Zentro Syrup QB0010 10: allocated, approved, dispatched | "IN TRANSIT" | GB QB0010 45 avail | GB 35 avail + 10 in transit |
| 14:33 | Short receipt at JT by manager: 8 of 10, witness owner PIN, reason, evidence (first try with no witness refused with a clear message) | "RECEIVED WITH VARIANCE ... −2 written off"; tile "Variance units 2" | GB in transit 10 | GB in transit 0; JT new lot QB0010 8 avail; 2 written off (PKR 557.60 charged to JT) |
| 14:36 | Recall QA-RECALL-0003 on Kestra Sachet KH-PO-01 (GB) | lot pill AVAILABLE 240, "Batch is recalled." | 240 AVAILABLE, batch ACTIVE | 240 AVAILABLE, batch RECALLED; counter search 0, blocked |
| 14:37 | Write-off 20 Kestra Sachet (inventory; witness manager PIN); pharmacist refused | "Inventory action completed."; 11 boxes (220 units) | 240 | 220 (PKR 402.80 to "stock written off") |
| 14:37 | Recall acknowledged, then closed | "CLOSED"; lot AVAILABLE 220 | RECALLED | ACTIVE; counter search offers 220 |
| 14:38 | Count 1 and count 2 of Dolvin Capsule DC-PO-01 (each 9 sealed + 29 loose = 299), both approved by manager | 299 (9 + 29), then "298 units · 8 sealed + 58 loose" | 300 (10 + 0) | 299, then 298 (8 sealed, 58 loose) |
| 14:39 | Count 3, surplus (9 + 29), approved | 299 · 9 sealed + 29 loose | 298 | 299 (9 + 29) |
| 14:40 | Daily cycle count at JT (5 lots, Bensa Injection QC0154 one box short), approved by manager | "AWAITING COAUTH · 5 frozen line · variance 5 units"; JT available 187,593 | Bensa Injection 345 | 340 |
| 14:41 | Hold 5 Bensa Syrup QC0150 from the Expiry board (JT), then released on Inventory | "Quarantined 5 units — the ledger now holds them out of sale."; units at risk 20,772 to 20,767; held 5; then held 0 | 45 avail | 40 avail + 5 quarantine; then 45 avail |
| 14:43 | Write-off 5 Javro Drops QC0125 at JT (wrong witness PIN refused, right PIN accepted) | JT available 187,588; expiry board 30 units, units at risk 20,767 | 35 | 30; Finance JT: Inventory 3,119,585.83 to 3,116,574.58, Stock written off 557.60 to 3,568.85 |
| 14:44 | Break pack: 1 box of Imexa Injection at JT | "24 sealed + 5 loose · 125 total units" | 25 sealed + 0 loose | 24 sealed + 5 loose (125) |
| 14:44 | TR-129DS220 dispatched after the break | "Transfer dispatched." | JT Imexa 125 | 118 avail (23 + 3) + 7 in transit (1 + 2) |
| 14:45 | Received at GB by manager: 5 of 7, witness pharmacist PIN (procurement and pharmacist have no access: "Permission required") | "RECEIVED WITH VARIANCE ... −2 written off" | in transit 7 | JT in transit 0; GB second Imexa lot 5; 2 written off |
| 14:46 | Overage exception resolved (procurement) | Open exceptions 2 to 1 | OPEN | RESOLVED |
| 14:48 | GRN-QA-0002: 5 Kestra Syrup batch KS-PO-02 against PO-QA-0001, drafted and posted (procurement) | "Receipt posted. The accepted units are in stock and saleable." | no lot | 5 avail; accrual +1,846.80 |
| 14:49 | GRN-QA-0002 reversed (procurement, reason typed); GRN-QA-0001 reversal refused | "REVERSED"; refusal text quoted under What worked | 5 | 0; accrual −1,846.80 (back to 243,792.68) |
| 14:50 | Shortage exception resolved | Open exceptions 0 | OPEN | RESOLVED |
| 14:51-14:57 | Supplier return PR-QA-0001: 100 Kestra Tablet KT-PO-01: draft, submit, dispatch, debit note DN-QA-0001, credits CN-QA-0001 (250.00) and CN-QA-0002 (55.25) allocated by owner/operator | "SETTLED"; received credit PKR 305.25 | 1,000 avail | at submit: 1,000 avail + hidden reservation 100; at dispatch: 900 avail + 100 "return to supplier" |
| 15:00 | Price draft approved: Qavex Tablet BOX MRP 77.00 to 80.00 | Prices: Rs 80.00; counter search: 77.00 | price row 77.00 | second price row 80.00 from 8 Dec; lot printed MRP unchanged 77.00 |
| 15:02 | Reorder draft order RO-202612081502-1 (5 Kestra Syrup) | "Order ... drafted" | 1 order | 2 orders (new one DRAFT) |
| 15:04 | Transfers switched OFF | "OFF" | true | false |
| 15:08 | Transfers ON again; TR-48QEWPSW JT to GB: 3 Vexor Cream QC0250 allocated and dispatched by inventory, approved by manager, received at GB by inventory (second run of "sender receives"); transfers OFF again | "RECEIVED ... closed by QA Inventory"; setting "OFF" | JT Vexor Cream 45 | JT 42; GB new lot 3 |
| 15:09 | End | - | - | GB quarantine 63 (61 not mine), return to supplier 100; JT available 187,578 (190 lots), in transit 0 |

Check of Johar Town: 187,650 − 60 − 7 − 3 (sent) + 8 (received) − 5 (cycle count) − 5 (write-off) = 187,578. Matches screen and SQL.
Stock in transit was never sellable (it sits under "in transit" at the sending branch and the counter only sells "available") and never lost: every unit sent is either received or written off with a witness.

## What worked
- Johar Town licence profile saved on the first try with a PNG as evidence; the transfer card then prints "Licence SYNTHETIC-QA-2 → SYNTHETIC-E2E-ONLY".
- Transfers: allocate, second-person approval (the allocator sees "Waiting for a colleague to approve — you allocated this transfer."), dispatch, receive, short receipt with witness. The short-receipt refusal is clear: "A short receipt needs a reason, an evidence reference and a witness assigned to this branch who confirms with their own PIN." The witness list leaves out the person receiving. Stock and the books' stock lines agree at every step.
- Recall: while open, the counter search refuses the batch ("RECALLED").
- Write-off with a witness and PIN; the stock value in Finance and the units on the Expiry board follow at once.
- Break pack: review step ("Open 1 sealed packs? Result: 24 sealed + 5 loose. Total stays 125 units."), then a clear confirmation.
- Hold from the Expiry board and release from Inventory: clear messages, stock back as before.
- Daily cycle count: blind count of 5 lots, every box required, saved as a draft, posted only after the manager's approval with a reason; a fresh list of 5 lots is offered straight away.
- Goods-in exceptions: "How was this settled? is required." when empty; resolved with a note and the resolver's name.
- Receiving the balance of an order: the outstanding 5 packs and the order price are pre-filled.
- Reversing a receipt: a reason is required; a receipt whose stock has moved is refused with a useful message: "Some of the stock this receipt brought in has since been sold, transferred, quarantined or written off. Only a full receipt can be reversed. To send stock back, open Purchasing, then Returns & claims, and create a supplier return." A clean reversal takes the stock and the amount owed back out exactly. (The person who posted can also reverse, alone.)
- Supplier return: draft, submit, dispatch, debit note, credit note, allocation; stock leaves "Available" at dispatch; the tiles Expected / Received / Variance add up.
- Reorder: the sentence explaining each suggested line; "Confirm draft order" creates a draft order and counts it under "on order".

## Could not test
- A sale at Johar Town, and whether a real sale is refused for recalled stock or for the last 100 units reserved for a supplier return: Johar Town cannot sell (known, PR 1920) and I was told not to sell at Gulberg. Read from the counter search and the code instead.
- "Cancel a transfer before dispatch": there is nothing to press at any stage (reported above).
- "Cancel a count": no such action (reported above).
- F-062 (failed upload message): uploads work now, so the failure path could not be produced.
- Recording a new licence version for Gulberg: not done, as instructed.
- Why "Draft requisition" on a stock signal fails: the screen hides the reason; not traced further in the code.
- Shelf label price after the price approval (labels read the approved shelf price by the code, the counter reads the delivery's printed MRP): not printed.
- Expiry claim (as opposed to purchase return) and a supplier return for opening stock at Johar Town (F-058): not run for lack of time.
- Required sizes: the new flows were worked at 1440x900 light; Stock transfers, Returns & claims, Reorder and the regulatory profile were also loaded at 375x812 dark, 768x1024 light and 1024x768 dark for overflow only. Reduced motion and keyboard order were not checked.

## State I left behind
- Johar Town QA Branch: regulatory profile version 1 recorded (licence SYNTHETIC-QA-2, 2026-01-01 to 2030-12-31, qualified person SYNTHETIC-QP-2, evidence synthetic-licence-qa2.png, effective 8 Dec 2026). It cannot be edited or deleted. Screen status "NOT IN FORCE"; selling still blocked (PR 1920). Onboarding Step 4 now reads "NEEDS YOU" for the whole pharmacy.
- Owner setting "Branch transfers": OFF, as found.
- Transfers: 4, all closed (TR-I4VNEB7V and TR-48QEWPSW received in full; TR-129DS220 and TR-CXT99OS0 received with 2 units written off each).
- Gulberg stock I changed: + Imexa Injection QC0175 55 units in two lots (50 and 5) and Javro Drops QC0125 10 units and Vexor Cream QC0250 3 units (all from Johar Town, on sale at Gulberg); Zentro Syrup QB0010 −10; Kestra Sachet KH-PO-01 −20 (write-off; recall QA-RECALL-0003 closed, batch active); Dolvin Capsule DC-PO-01 299 (9 sealed + 29 loose) after three approved counts; Kestra Tablet KT-PO-01 900 available + 100 "return to supplier"; Kestra Syrup batch KS-PO-02 lot with 0 units (reversed receipt).
- Johar Town stock I changed: Imexa Injection QC0175 118 (23 sealed + 3 loose); Javro Drops QC0125 30; Bensa Injection QC0154 340; Zentro Syrup QB0010 8 (new lot); Bensa Syrup QC0150 back to 45; Vexor Cream QC0250 42.
- Purchasing: PO-QA-0001 still "RECEIVING" with 5 Kestra Syrup outstanding; both goods-in exceptions resolved; GRN-QA-0002 reversed; supplier return PR-QA-0001 settled (debit note DN-QA-0001, credit notes CN-QA-0001 and CN-QA-0002); price draft approved (Qavex Tablet BOX shelf price PKR 80.00 from 8 Dec; the counter still charges 77.00); new draft purchase order RO-202612081502-1 (5 Kestra Syrup, not submitted).
- Counts: 4 new counts, all approved. The two older counts from the first pass (Qavex) are untouched.
- Books: each branch's balance sheet now shows a gap of PKR 10,843.61 (plus at Gulberg, minus at Johar Town; it was 8,746.00 when the finding was written, and grew by 771.61 and 1,326.00 with the two later transfers) from the transfers; "Supplier claims receivable PKR 305.00" stays although the credit was received.
- Not touched: Fathom* and Qavex stock, the Gulberg counter and drawer, Gulberg's licence profile.

## What I ran
- 38 browser scripts in scratchpad/sdeep, about 120 runs through run.mjs, with lane sessions sdeep-owner, sdeep-owner-operator, sdeep-manager, sdeep-pharmacist, sdeep-inventory, sdeep-procurement, sdeep-finance, sdeep-cashier2; sizes 1440x900 light (all flows), 375x812 dark, 768x1024 light, 1024x768 dark (four screens).
- Read-only counter search through the app's own endpoint as the signed-in owner (pharmacySales.counterSearch), 9 calls.
- About 60 read-only SELECTs (stock balances, lots, batches, movements, transfers, counts, recalls, receipts, exceptions, returns, claims, credits, price rows, journal entries and lines, regulatory profiles, sales since the licence save). No write to the database.
- Code read: branch-transfer-policy.ts, transfer screen components, onboarding.ts (licence step), regulatory.ts (sale gate), sales.ts (createSale gate), supplier-returns*.ts (reservation), pricing.ts and its callers, inventory page action handler, stock-signals-operations.ts (draft action), prisma schema (transfer and order states).
- 15 screenshots named sdeep-*.png in docs/qa/e2e-2026-12-01/screenshots.
