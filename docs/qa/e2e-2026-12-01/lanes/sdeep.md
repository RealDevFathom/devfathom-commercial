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
- What happened: Gulberg shows the red pill "POSTED EQUATION GAP", "Assets − liabilities − equity = PKR 8746.00" and "Reconciliation gap PKR 8746.00". Johar Town shows the same with "PKR -8746.00". 8,746 is exactly 11,534 received minus 2,788 sent. Before the transfers the same screen said "POSTED EQUATION BALANCED ... PKR 0.00". The stock itself is right (see Stock ledger); what is missing is any "owed to / owed by the other branch" line, so every transfer leaves both branches' statements out of balance for good, and there is no all-branches balance sheet where the two would cancel.
- What should have happened: a transfer should leave each branch's balance sheet balanced (an inter-branch account), or the balance sheet should be offered for the whole pharmacy.
- Screenshot: screenshots/sdeep-balance-sheet-gap-after-transfer-gulberg-1440-light.png , screenshots/sdeep-balance-sheet-gap-after-transfer-johar-1440-light.png
- Likely file and line: src/lib/pharmacy/finance-postings.ts (transfer dispatch and receipt postings: stock leaves one branch's INVENTORY and enters the other's with nothing on the other side in the same branch) (GUESS from the journal lines read in the database)
- Reproduced twice: yes (Gulberg read twice, Johar Town once; journal lines checked by SQL)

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
- Reproduced twice: no (one transfer; the database row shows allocatedById = dispatchedById = receivedById = user_qa_inventory). Listed here because the record is unambiguous.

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

