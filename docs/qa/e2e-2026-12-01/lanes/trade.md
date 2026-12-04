# Trade lane: a full trading day at Gulberg Counter E2E

Tester lane `trade`. Trading day tested: 1 December 2026, 05:00 to 06:20 Karachi time, at "Gulberg Counter E2E", playing cashier, pharmacist, pharmacist-and-cashier, owner/operator, manager and owner. Sizes: 1440x900 light for everything, 375x812 light for one keyboard-only sale. Screenshots are in screenshots/ and start with `trade-`.
(A second session on 4 December is written up at the end of this file, under "4 December: the shop was left for three days".)

Severity counts are in the summary at the very end.

---

## Findings: things that stop a sale or a legal duty

### A shop with one Pharmacist and one Cashier cannot sell a prescription medicine at all
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: Cashier, Pharmacist, Pharmacist and cashier; Counter (/pharmacy/counter) and Pharmacist queue (/pharmacy/pharmacist-queue); 1440x900; light
- Steps:
  1. Sign in as the Cashier, open the drawer, type "fathomcillin" in the scan box and press Enter.
  2. Sign in as the Pharmacist, open Counter, choose patient "Ayesha Karim E2E" (Patient chip), then add Fathomcillin E2E.
  3. Sign in as a second pharmacist (Pharmacist and cashier), open Pharmacist queue, press Sign, then Confirm sign.
  4. Sign in as the Cashier again, Open bills, Resume the pharmacist's bill, choose the patient again, press F9, type cash, press Take payment.
- What happened: Step 1: the line is refused: "Only a pharmacist can sell a prescription-only or restricted medicine. Someone with the "Owner / Operator" or "Pharmacist and cashier" role can complete this sale." Step 2: the Pharmacist can build the bill but the Take payment button is grey: "Payments are taken by counter staff." Step 4: the Cashier's payment is refused with the same "Only a pharmacist can sell..." message even though a pharmacist has signed the line. The sale only went through when the "Pharmacist and cashier" user took the payment on their own drawer (receipt 617).
- What should have happened: once a pharmacist has checked and signed the prescription line, the cashier should be able to take the money. That is how a pharmacy with a pharmacist and a till operator works. At the very least the first message should tell the cashier what to do next ("ask the pharmacist to start this bill") instead of naming two role titles.
- Screenshot: screenshots/trade-cashier-refused-payment-on-signed-rx-1440-light.png and trade-cashier-rx-refused-leaves-empty-bill-1440-light.png
- Likely file and line: src/lib/vertical-catalog.ts:1006-1056 (Pharmacist has no counter/payment right, Cashier has no dispensing right; the comment at 1045-1050 says this is on purpose) (CONFIRMED by reading the code); the payment gate in src/server/routers/pharmacy-sales.ts (GUESS for the exact line)
- Reproduced twice: yes (payment refused on two separate attempts; first-line refusal seen twice)

### The pharmacist who rings up a prescription cannot sign it, and cannot reach the "sign it myself" option either
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: Pharmacist; Pharmacist queue and Counter; 1440x900; light
- Steps:
  1. As the Pharmacist, choose the patient, add Fathomcillin E2E at the Counter.
  2. Open Dispense, Pharmacist queue and select the waiting line.
  3. Go back to the Counter and press F9.
- What happened: the queue shows the line with no buttons and the sentence "Segregation of duties: the cashier who requested this review cannot approve or sign it." The person reading it is the pharmacist, not a cashier. On the Counter F9 does nothing because the Pharmacist cannot open payment, and the option for a lone pharmacist to sign their own line is only shown inside the payment sheet. A second person with the dispensing right must be found for every prescription.
- What should have happened: the screen should say in plain words who can sign ("another pharmacist must sign this; you added it yourself") and name them. Where the owner allows one pharmacist per shift, the pharmacist must be able to reach the sign-off.
- Screenshot: screenshots/trade-pharmacist-cannot-sign-own-rx-line-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-rx-self-sign.tsx:13-24 (self sign-off is only offered at payment) (CONFIRMED by reading the code); the queue message is in the pharmacist queue page (GUESS)
- Reproduced twice: yes

### A patient added today can never be given a controlled medicine: nothing in the product records "dispensing consent"
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: Pharmacist and cashier; Prescriptions (/pharmacy/prescriptions) and Counter; 1440x900; light
- Steps:
  1. Dispense, Prescriptions: add patient "QA Patient Four", phone 0300-0000004.
  2. Counter: type "fathomadol", Enter, Find the patient, choose QA Patient Four.
- What happened: the patient panel shows "NO CONSENT ON FILE". There is no button anywhere on the Counter, the Prescriptions page or the patient panel to record the patient's consent. The server refuses a controlled sale without it ("Patient dispensing consent is required."). The only patient who has consent is the one the test data created directly in the database.
- What should have happened: a way to record the patient's consent at the counter (a tick box with the patient's name and time is enough), next to where the patient is chosen.
- Screenshot: screenshots/trade-new-patient-no-consent-on-file-1440-light.png
- Likely file and line: src/server/routers/pharmacy-prescriptions.ts:361 (`recordConsent` exists on the server; a search of src/components and src/app finds no screen that calls it) (CONFIRMED by reading the code); consent checks at src/server/routers/pharmacy-sales.ts:3695-3705 and 3789-3798 (CONFIRMED)
- Reproduced twice: yes (the "no consent" state and the missing control, on two visits; the consent refusal itself was not reached because the next finding stopped the sale first)

### Controlled medicine is refused with one catch-all sentence that hides the real reason (missing CNIC, wrong PIN, wrong prescription)
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: Pharmacist and cashier; Counter, "Authorise Fathomadol E2E" panel; 1440x900; light
- Steps:
  1. Counter: type "fathomadol", Enter. Find the patient, choose "QA Patient Four" (added with name and phone only; the form says "CNIC (optional)").
  2. Type a patient address, tick "Emergency supply, no prescription", type a prescriber name, choose approving pharmacist "QA Pharmacist", type PIN 4444. The footer says "Ready."
  3. Press Authorise line.
  4. Separately, with patient Ayesha Karim E2E: type a wrong PIN (0000) and press Authorise line; and choose the prescription line offered in the list, which is for a different medicine (Fathomcillin E2E), and press Authorise line.
- What happened: all three are refused with the same sentence: "Controlled medicine requires the patient address, an independent pharmacist PIN, and either a valid prescription or an emergency supply with the prescriber name." In step 3 every one of those things had been supplied. The real reason is that the patient has no CNIC on file, which the message never mentions and the patient form calls optional. In step 4 the message does not say the PIN was wrong, and the list offered a prescription for another medicine and said "Ready."
- What should have happened: say exactly what is missing ("This patient has no CNIC on file", "That PIN is not right", "This prescription is for a different medicine"). Do not offer prescriptions for other medicines. Ask for the CNIC on this panel.
- Screenshot: screenshots/trade-controlled-generic-refusal-1440-light.png and trade-controlled-offers-other-medicine-prescription-1440-light.png
- Likely file and line: src/server/routers/pharmacy-sales.ts:3483 (the one message) and 3632 (`if (!patient?.cnic?.trim() || !authorization.prescriberName) return blocked;`) (CONFIRMED by reading the code)
- Reproduced twice: yes (three refusals with the same sentence for three different causes)

### A signed prescription bill tells the cashier "requires a prescription" again after it is resumed or the page is reloaded
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: Cashier, Pharmacist and cashier; Counter; 1440x900; light
- Steps:
  1. Have a pharmacist add Fathomcillin E2E for patient Ayesha Karim E2E and have a second pharmacist sign it.
  2. On another counter: Open bills, Resume that bill (or simply reload the page on the same counter).
- What happened: the patient chip is empty again ("Patient + prescription"), the customer card says "Walk-in customer", and the line shows a red block "Fathomcillin E2E requires a prescription before it can be dispensed. Attach a captured prescription and have a pharmacist verify it." Payment is locked. Nothing says what to do. If the same patient is searched and chosen again, the block disappears and the panel shows "PHARMACIST SIGNED".
- What should have happened: the bill should remember its patient and show the line as signed. Staff should not have to find the patient twice, and the screen should not state something untrue about a prescription that is attached and signed.
- Screenshot: screenshots/trade-signed-rx-bill-still-blocked-for-cashier-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx (the chosen patient is kept only in the page, not on the bill) (GUESS); message text at src/lib/pharmacy/counter-alerts.ts:185 (CONFIRMED)
- Reproduced twice: yes (three times: Cashier resume, Cashier reload, Pharmacist and cashier resume)

---

## Findings: wrong money or stock figures

### Day close reports ordinary quantity changes as "voided sales" and raises an URGENT warning about staff
- Severity: WRONG MONEY OR STOCK
- Role, screen, size, theme: Owner; Day close (/pharmacy/counter/close), "Cash-close check" card; 1440x900; light
- Steps:
  1. During the day, on any bill, change a line's quantity or unit (for example Pack to Strip), or remove a line and add it again.
  2. Close the day and read the "Cash-close check" card at the bottom of Day close.
- What happened: the card said "10 voids (PKR 937.50)" and, marked URGENT, "10 sales worth PKR 937.50 were voided against 21 completed (32.26% of sale attempts)." The database shows only 4 bills were really voided that day (2 by the earlier automated tests, 2 by me, one of them an empty bill). The other 6 are line edits: 3 "Line quantity or unit changed at the counter" and 3 "Line removed from the bill at the counter". One of them, changing a box of 100 to strips, was counted as Rs 225 "voided".
- What should have happened: only bills that staff voided should be counted. A cashier correcting a quantity is not a void, and the owner should not be shown an urgent warning that a third of sales were voided.
- Screenshot: screenshots/trade-close-check-counts-quantity-edits-as-voids-1440-light.png
- Likely file and line: src/lib/pharmacy/cash-close-check-operations.ts:163-167 (every VOIDED event is passed in, whatever its cause) and src/lib/pharmacy/cash-close-check.ts:244-266 (GUESS for the query, CONFIRMED for the wording at line 266)
- Reproduced twice: yes (same figures on two loads of the page; cause checked against the database)

### Day close shows an "Expected cash" figure that cannot be worked out from the lines on the screen
- Severity: CONFUSES
- Role, screen, size, theme: Owner; Day close; 1440x900; light
- Steps:
  1. Open a drawer with a float of Rs 1,000. Take a khata repayment of Rs 25 in cash. Make some cash sales.
  2. Open Day close.
- What happened: the top of the card said "Expected cash 2208.00" while the only cash line under it said "CASH · Received 1201.00 · Refunds 43.00 · Net 1158.00". The difference (Rs 1,050) is the opening float of 1,000 plus two khata repayments of 25 each, and neither is shown anywhere on the card. The figures are correct (checked against the database) but an owner cannot see why.
- What should have happened: show the opening floats and the khata repayments received in cash as their own lines, so that floats + cash sales - refunds + khata cash = expected cash can be read off the screen.
- Screenshot: screenshots/trade-day-close-short-50-needs-note-1440-light.png (bottom of the same card)
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx (GUESS)
- Reproduced twice: yes

---

## Findings: things that stop, slow or confuse staff

### "Take payment" goes grey after about 30 seconds if the bill is left untouched
- Severity: CONFUSES
- Role, screen, size, theme: any role that can take payment; Counter; 1440x900 and 375x812; light
- Steps:
  1. Add any item to a bill.
  2. Wait a little more than 30 seconds without touching the screen (the customer is finding money).
- What happened: the black Take payment button turns grey and the line under it changes to "Refresh the bill to check the balance before taking payment." A new button "Review payment status" appears. Pressing it (or F9) opens the payment sheet, which shows "Refresh this bill to verify the balance before taking payment." and a "Refresh bill" button; the amounts and the Cash received box are locked and Balance due reads "Unavailable". Only after pressing Refresh bill can money be taken. This happened on fresh bills and on resumed bills, five times in the day, including in the middle of taking a payment.
- What should have happened: the till should refresh the bill by itself when the cashier presses Take payment. A cashier should never have to press two extra buttons because a customer was slow.
- Screenshot: screenshots/trade-pay-greyed-after-30s-1440-light.png and trade-bill-stuck-refresh-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:1187-1190 (bill data is treated as out of date after 30,000 ms) and 1552-1558 (out-of-date data switches payment off) (CONFIRMED by reading the code)
- Reproduced twice: yes (five times)

### The Pack / Strip / Unit switch on a bill line disappears when the search box is cleared or the page is reloaded
- Severity: CONFUSES (may be part of the known new-counter work, PR 2392 / 2424; listed because the exact behaviour is easy to check)
- Role, screen, size, theme: Cashier; Counter; 1440x900; light
- Steps:
  1. Add Fathomol E2E to a bill. The line shows Pack / Strip / Unit and a quantity box.
  2. Reload the page (or resume the bill from Open bills).
  3. Type "fathomol" in the scan box, then clear the box.
- What happened: after step 2 the line has only the quantity box; the unit switch is gone. While "fathomol" is typed in the search box the switch comes back on the line; when the box is cleared it goes again. Typing the barcode does not bring it back.
- What should have happened: a line on the bill should always offer the units that medicine can be sold in.
- Screenshot: screenshots/trade-unit-switch-missing-after-reload-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-cart.tsx / counter-console.tsx (line units are taken from the current search results) (GUESS)
- Reproduced twice: yes (three times)

### A cashier cannot open the drawer with any cash in it, and the "manager" the screen sends them to cannot do it either
- Severity: CONFUSES
- Role, screen, size, theme: Cashier, Manager, Owner; Counter, "Open the cash drawer to start the shift"; 1440x900; light
- Steps:
  1. As the Cashier on a new counter computer, type 500 in "Opening cash" and press Open drawer.
  2. As the Manager, open Counter.
  3. As the Owner, open Counter.
- What happened: Step 1: "Only a manager or owner can open with a float. Open with 0 if the drawer is empty, or ask a manager." There is no place on the cashier's screen for a manager to type a PIN (as there is for a discount). Step 2: the Manager's Counter has no drawer step at all, so the Manager cannot declare the float. Step 3: only the Owner (and the Owner / Operator) gets the float buttons and a "Who runs this till" list, and to use them must sign the cashier out of that computer and sign in themselves. In practice every drawer in the shop starts the day at 0 on the system while it holds change in real life, so the first count of the day is wrong.
- What should have happened: let a manager or owner approve the float with their PIN on the cashier's screen, the same way a discount is approved, and make sure the role called "Manager" can do what the message says.
- Screenshot: screenshots/trade-cashier-float-refused-1440-light.png and trade-manager-counter-no-drawer-step-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-messages.ts:463-479 (message) and src/components/pharmacy/counter/counter-console.tsx:1212 (the drawer step is hidden from anyone who cannot take payments) (CONFIRMED by reading the code); Manager rights at src/lib/vertical-catalog.ts:1012-1031 (CONFIRMED)
- Reproduced twice: yes (Manager screen on three loads; cashier refusal once by hand and it is also what the repo's own test expects)

### The Manager is shown a working-looking Counter and a "Returns & refunds" button, and is refused on both
- Severity: CONFUSES
- Role, screen, size, theme: Manager and Cashier; Counter and Returns; 1440x900; light
- Steps:
  1. As the Cashier: Returns, type receipt 615, Find receipt, choose it.
  2. As the Manager: open Counter, type "fathomol" in the scan box.
  3. As the Manager: press Returns & refunds, type 616, Find receipt.
- What happened: Step 1: "Ask a manager or owner to record this return ... Who can: Managers and the owner". Step 2: the whole selling screen is drawn as if usable, then a red "DANGER: You do not have permission for this action." with "Retry search" and "Capture as unfulfilled demand". Step 3: "You do not have permission for this action. Retry lookup". So the person the cashier is told to fetch cannot record the return. Only the Owner could (it worked with the Owner's PIN).
- What should have happened: either the Manager can record returns and refunds, as the cashier's screen promises, or the cashier's screen should say "the owner". A person with no right to sell should get a plain "you cannot sell from this screen; you can approve discounts with your PIN on the cashier's till" panel, not a selling screen that fails.
- Screenshot: screenshots/trade-manager-refused-on-returns-1440-light.png and trade-manager-counter-looks-usable-but-refuses-1440-light.png
- Likely file and line: src/lib/vertical-catalog.ts:1012-1031 (Manager has no counter right) (CONFIRMED); the return lookup gate in src/server/routers/pharmacy-sales.ts (GUESS)
- Reproduced twice: yes

### A cashier cannot end their own shift; Day close turns them away with words about "workspace administrator"
- Severity: CONFUSES
- Role, screen, size, theme: Cashier; Counter (More menu) and Day close; 1440x900; light
- Steps:
  1. As the Cashier with an open drawer, look through the Counter and its More menu for a way to count and close the drawer.
  2. Open /pharmacy/counter/close.
- What happened: the More menu has Pack check, Customer asked for it, Khata payment and Shortcuts; nothing closes a drawer. Day close says "Day close unavailable. This day-close screen requires day-close permission. Ask your workspace administrator to review your day-close permission." The drawer stays open until an owner or pharmacist counts every drawer on Day close.
- What should have happened: a cashier should be able to count their own drawer and hand it over at the end of the shift (the owner can still approve differences). The refusal should say who to ask in shop words ("ask the owner or the pharmacist to close the day").
- Screenshot: screenshots/trade-cashier-day-close-unavailable-1440-light.png
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx (GUESS); a per-shift panel exists at src/components/pharmacy/counter/counter-cash-shift-panel.tsx but is not shown at this branch (GUESS)
- Reproduced twice: yes (1 December and 4 December)

### Pharmacist queue: six buttons with no guidance, "Sign" works with nothing checked, and a signed line stays under "Waiting"
- Severity: CONFUSES
- Role, screen, size, theme: Pharmacist and cashier; Pharmacist queue; 1440x900; light
- Steps:
  1. Open the queue with one prescription line waiting and select it.
  2. Press Sign, then Confirm sign, without pressing Verify first.
  3. Press Verify, Confirm verify. Press Sign, Confirm sign again.
- What happened: the line offers Verify, Clarify, Refuse, Override, Counsel and Sign with no words about which are needed or in what order; the heading says "leave an explicit clinical decision, then sign to release" but Sign alone is accepted, with no PIN and no "signed" message. The status changes to SIGNED but the line stays in the "Waiting" list with all six buttons still live, and more decisions can be stacked on it (it now shows SIGN, VERIFY, SIGN). The card does not show the quantity, the bill, the strength or who rang it up.
- What should have happened: show what was asked for (medicine, strength, quantity, who rang it up), make the needed step obvious, confirm the signature, and move the line out of "Waiting".
- Screenshot: screenshots/trade-queue-six-buttons-1440-light.png and trade-queue-signed-line-still-waiting-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/pharmacist-queue (page component) and src/server/routers/pharmacy-dispensing.ts:257-270 `decideReview` (GUESS)
- Reproduced twice: yes

### If the medicine is added before the patient is chosen, the prescription block never clears
- Severity: CONFUSES
- Role, screen, size, theme: Pharmacist; Counter; 1440x900; light
- Steps:
  1. Add Fathomcillin E2E to a bill.
  2. Open Patient, find and choose Ayesha Karim E2E (her prescription for this medicine is listed, "AWAITING PHARMACIST").
- What happened: the line keeps the block "requires a prescription before it can be dispensed. Attach a captured prescription and have a pharmacist verify it." There is no button to attach the listed prescription to the line, and nothing reaches the Pharmacist queue ("Queue clear"). Removing the line and adding it again after choosing the patient links it. A line added that way has no quantity box, so the quantity has to be right before it is added.
- What should have happened: choosing the patient should link her matching prescription to the line already on the bill, or the panel should offer "Use this prescription for the line".
- Screenshot: screenshots/trade-rx-line-added-before-patient-stays-blocked-1440-light.png
- Likely file and line: src/server/routers/pharmacy-sales.ts:3387 (`if (!prescription) return addSaleLine(...)`: the link and the queue entry are only made when the patient is known at the moment the line is added) (CONFIRMED by reading the code)
- Reproduced twice: yes

### A refused prescription or controlled line leaves an empty bill open, and Day close counts it as "unpaid and holding stock"
- Severity: CONFUSES
- Role, screen, size, theme: Cashier, Pharmacist and cashier; Counter, Open bills, Day close; 1440x900; light
- Steps:
  1. With no bill open, try to add Fathomcillin E2E (Cashier) or Fathomadol E2E (Cashier, or anyone whose authorisation is refused).
  2. Look at the status strip, Open bills and Day close.
- What happened: the strip says "BILL OPEN · 0 LINES", the total panel says "Refresh the bill to check the balance before taking payment" with a "Review payment status" button for a bill with nothing on it, and the bill stays in "Open and held bills" as "0 lines · 0 units held · 0.00". Day close then said "7 open bills are still unpaid and holding stock". Another cashier cannot void it ("Another cashier opened this bill. Only that cashier or a manager or owner can void it.").
- What should have happened: no bill should be created when the first line is refused; empty bills should not be counted as holding stock.
- Screenshot: screenshots/trade-cashier-rx-refused-leaves-empty-bill-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx (the bill is created before the line is accepted) (GUESS)
- Reproduced twice: yes (Cashier with a prescription line, Cashier with a controlled line, Pharmacist and cashier with a controlled line)

### "Open and held bills" does not say what is on each bill
- Severity: CONFUSES
- Role, screen, size, theme: Cashier, Pharmacist and cashier; Counter, Open bills; 1440x900; light
- Steps: 1. Press Open bills when several bills are open.
- What happened: each row reads like "Opened 30 Nov, 23:47 by Counter Gate Admin · 1 line · 1 unit held · 15.00". Two rows were identical. No medicine name, no patient or customer, no counter name. The cashier has to resume bills one by one to find the pharmacist's bill. The times are in the computer's own time zone (the test browser showed 23:47 on 30 Nov for a bill opened at 04:47 on 1 Dec Karachi time), while receipts and Day close use Karachi time.
- What should have happened: show the first medicine names and the patient or customer on each row, and use the shop's time everywhere.
- Screenshot: screenshots/trade-open-bills-no-medicine-names-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx (open bills dialog) (GUESS)
- Reproduced twice: yes

### A khata sale made a minute ago is already shown as "OVERDUE"
- Severity: CONFUSES
- Role, screen, size, theme: Owner; Khata (/pharmacy/khata); Cashier, Counter payment sheet; 1440x900; light
- Steps:
  1. At the Counter sell Rs 60 on khata to a new customer "QA Customer Three" (06:00).
  2. Take a Rs 25 repayment (06:02).
  3. As the Owner open Khata.
- What happened: the balance is right (PKR 35.00, limit 60.00, same as the counter slip), but the status reads "OVERDUE SINCE 2026-12-01" and the tile says "Overdue accounts 1", two minutes after the sale. The payment sheet had said "Due on this bill's business date."
- What should have happened: credit given today is not overdue today. Either a due date the owner sets (7, 15, 30 days) or no "overdue" until one is set.
- Screenshot: screenshots/trade-khata-new-credit-shown-overdue-same-day-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/khata (page) and the khata due-date rule (GUESS)
- Reproduced twice: yes (two loads)

### A wrong approval PIN is never called wrong
- Severity: CONFUSES
- Role, screen, size, theme: Cashier with a manager or owner approving; Counter discount sheet and Returns & refunds; 1440x900; light
- Steps:
  1. Discount, Bill line, 10%, choose "QA Manager" (or "QA Owner") as approver, type PIN 9999, press Apply to selected line.
  2. Returns & refunds as the Owner: fill a return, type PIN 9999, press Confirm return & refund.
- What happened: discount: "A discount needs a manager to approve it with their PIN." and the PIN box is emptied. Return: "Return not recorded. Enter your manager or owner PIN." Neither says the PIN that was typed is wrong, so the approver cannot tell a mistyped PIN from a missing right. (The controlled-medicine panel does the same; see the finding above.)
- What should have happened: "That PIN is not right for QA Manager. Try again."
- Screenshot: screenshots/trade-discount-wrong-pin-message-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-messages.ts (GUESS)
- Reproduced twice: yes (discount on 1 and 4 December; return on 1 and 4 December)

### The Owner cannot void an abandoned bill that holds a controlled medicine, and is not told who can
- Severity: CONFUSES
- Role, screen, size, theme: Owner; Counter, Open bills; 1440x900; light (4 December)
- Steps:
  1. Open bills. Two bills opened on 1 December each hold 1 capsule of Fathomadol E2E (15.00) and were never paid.
  2. Press Void on one, choose "Customer left without paying", press Void bill.
- What happened: "WARNING: Permission to change controlled stock is required." The bill stays open. The Owner is the highest role in the shop; the message does not say who has that permission or what to do. Three days later the two capsules are still held on unpaid bills, the Controlled register lists both as "Emergency sale" to a named patient (rows 1 and 2), and Day close keeps saying "6 open bills are still unpaid and holding stock".
- What should have happened: name who can void it ("a pharmacist must void this bill and sign the register correction") and offer that step, or let the owner do it with a pharmacist's PIN.
- Screenshot: screenshots/trade-4dec-owner-cannot-void-controlled-bill-1440-light.png
- Likely file and line: void procedure in src/server/routers/pharmacy-sales.ts (GUESS)
- Reproduced twice: yes (both bills)

### A cash refund can be paid from a drawer the system believes is empty, leaving "Expected: PKR -6.00"
- Severity: WRONG MONEY OR STOCK
- Role, screen, size, theme: Owner; Counter Returns & refunds, then Day close; 1440x900; light (4 December)
- Steps:
  1. As the Owner open the drawer with "Empty (0)".
  2. Returns & refunds: receipt 616, return 2 units of Fathomcof E2E, refund to CASH, owner PIN, Keep aside.
  3. Open Day close.
- What happened: the refund of PKR 6.00 was accepted with no warning. Day close lists "Drawer 2 · Opened 19:58 by QA Owner · Expected: PKR -6.00". A drawer cannot hold minus six rupees; the count box refuses a negative number ("Enter an amount of 0 or more."), so the drawer can only be closed with a difference and a note. In the shop the six rupees must have come out of another drawer, which will then be short. (Without any open drawer the refund is refused, correctly, but with the words "an unknown outcome must use the saved retry", which nobody at a counter will understand.)
- What should have happened: warn before paying out more cash than the drawer holds, or ask which drawer the cash is leaving.
- Screenshot: screenshots/trade-4dec-drawer-expected-minus-6-1440-light.png
- Likely file and line: refund procedure in src/server/routers/pharmacy-sales.ts (no check of drawer cash before a cash refund) (GUESS)
- Reproduced twice: no for the refund itself (done once, on purpose not repeated because it moves money); the minus figure was seen on three loads of Day close

### The Z-report and Day close show one net cash difference, so a short drawer is hidden by another drawer, and a drawer Rs 50 short raises no flag
- Severity: CONFUSES
- Role, screen, size, theme: Owner; Day close and printed Z-report; 1440x900; light
- Steps:
  1. 4 December: count the Cashier's drawer as 16.75 against 66.75 expected (Rs 50 short) and the Owner's drawer as 0 against -6.00.
  2. Close and lock the day, print the Z-report, read the Cash-close check.
- What happened: the screen and the Z-report show only "Variance: -44.00". Neither lists the drawers, who ran them, or that one of them is Rs 50 short. The Cash-close check says "NO FLAGS ... No rule flagged this close" for a drawer missing three quarters of its cash. On 1 December the same: Z-report "Variance: -51.00" with no drawer named. The Z-report also prints an internal code next to the report number ("#1 · cmx94465q0074627d5p454zqu").
- What should have happened: the Z-report should list each drawer with the cashier's name, expected, counted and difference; a drawer that is short by a large share of its cash should be pointed out.
- Screenshot: screenshots/trade-z-report-1440-light.png and trade-4dec-drawer-expected-minus-6-1440-light.png
- Likely file and line: Z-report in src/components/pharmacy/counter/day-close-console.tsx (GUESS); thresholds in src/lib/pharmacy/cash-close-check.ts:16 and following (GUESS)
- Reproduced twice: yes (1 December and 4 December)

### Words on the counter that a shop worker would not understand, and code words shown to staff
- Severity: CONFUSES
- Role, screen, size, theme: all counter roles; listed screens; 1440x900; light
- Where (each seen on screen):
  - Receipt and Day close and Z-report call khata "CREDIT", and print "CASH", "JAZZCASH", "LOYALTY" in capitals as codes (receipt 619: "Payments · CREDIT 60.00").
  - Returns history: "CUSTOMER_CHANGED_MIND: 5 units · RESTOCK: Inspected at the counter: Customer changed mind" and "CASH refund".
  - Search with no match: button "Capture as unfulfilled demand" (the More menu calls the same thing "Customer asked for it").
  - Discount sheet: "Use my own discount right".
  - Wallet payment: "or use the allowed reference skip" (there is no such control on the screen).
  - Pharmacist queue: "Segregation of duties", "Triage in request order", "Review records link prescription lines to sale lines".
  - Receipt preview: "Shared browser receipt preview (not queued)", "Load a settled receipt and sourced Rx directions before printing labels."
  - Manager refusal: a tag reading "DANGER" in front of "You do not have permission for this action."
  - Day close refusal: "Ask your workspace administrator to review your day-close permission."
  - Cash-close check: "(policy CC01-2026-11-01)", "Nothing is posted, reopened or sent."
  - Controlled panel: "Register serial written on the prescription", "Earlier register serial" with no explanation.
- What should have happened: shop words ("Khata", "Customer changed mind, put back on shelf", "Customer asked for it").
- Screenshot: screenshots/trade-return-history-code-words-1440-light.png and trade-khata-receipt-says-credit-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-return-panel.tsx, counter-receipt-view.tsx, counter-search-results.tsx, counter-discount.tsx, counter-tender-panel.tsx (GUESS)
- Reproduced twice: yes (each seen on at least two visits except the wallet and discount wording, seen once)

### Keyboard and touch notes on the counter (design contract sections 6 and 9)
- Severity: COSMETIC
- Role, screen, size, theme: Owner / Operator at 1440x900, Cashier at 375x812; Counter; light
- What was checked: one cash sale at each size with the keyboard only (F2, type the name, Enter, F9, Enter). Both sales completed (receipts 620 and 621). Every control reached with Tab showed a focus ring. No input without a label and no button without a name was found on the counter, the payment sheet or the open-drawer step. No sideways scrolling of the page at 375.
- What is off:
  1. Payment sheet: when it opens, focus sits on the whole sheet (a ring is drawn round the entire panel), not on "Cash received". Enter does take the payment, but to type the cash received the cashier must press Tab 7 times.
  2. The "Cart" area is a Tab stop although nothing can be done on it.
  3. After payment the Receipt preview slides in over a dimmed page, but focus stays in the scan box behind it and Tab walks through the dimmed page; the preview's own buttons are not in reach without the mouse (F10 prints). Section 9 says drawers take and give back focus.
  4. The tick box "Automatically open print dialog after payment" is 16 x 16 px (section 6 asks for 44 px touch targets); the "Skip to content" link is 36 px tall.
- Screenshot: screenshots/trade-payment-sheet-focus-on-container-1440-light.png and trade-payment-sheet-375-light.png
- Likely file and line: src/components/pharmacy/counter/counter-tender-panel.tsx and counter-receipt-view.tsx (GUESS)
- Reproduced twice: yes (1440 and 375)

### Small wording and layout slips
- Severity: COSMETIC
- Role, screen, size, theme: Cashier; Counter; 1440x900; light
- What happened (each seen at least twice): "Rack STORE-1 1 units" and "1 notes to pass on" (should be "1 unit", "1 note"); line text "Tablet · tablet · 1 tablet @ 2.50" repeats the form; the receipt says "unit: 3 × 2.50" for tablets and prints "Tendered 100.00" and "Cash received 100.00" as two lines while the bill panel beside it says "Tendered 32.50"; every receipt line, also for over-the-counter medicine on a paid receipt, carries a greyed "Print Rx labels · 50 × 30 mm" button and a hint; the field labels "Opening cash" and "Find account" sit on top of the field's border.
- Screenshot: screenshots/trade-receipt-preview-rx-label-hint-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-receipt-view.tsx, counter-cart.tsx, counter-open-drawer-step.tsx (GUESS)
- Reproduced twice: yes

---

## Known issues met (one line each, not findings)
- New counter and loose-unit selling (PR 2392, 2424): met; loose-unit prices were right every time (see "What worked"); the disappearing unit switch above may belong here.
- Single-pharmacist controlled sales / second-pharmacist rule (PR 2395): the approving-pharmacist list leaves out the person signed in; not explored further.
- "Reopen today" PIN (PR 2442): on 1 Dec the Owner's PIN 1111 was accepted first time and the day reopened at 05:03.
- Receipt designer (PR 2375): receipt layout itself not judged.

## Seen once
- After opening a khata account on a bill and reloading the page, the customer card went back to "Walk-in customer / No customer on this bill" although the khata account was still chosen in the payment sheet. Receipt 619 does not print the customer's name.
- Owner's "Who runs this till" list offers people who cannot take payments (QA Auditor, QA Finance, QA Inventory, QA Procurement, QA Manager, QA Pharmacist), and tells the Owner "An opening cash above 0 needs a manager or owner." (trade-who-runs-this-till-list-1440-light.png)
- Khata payment dialog offers tenders Raast and Easypaisa although only JazzCash is set up for sales at this branch; the More menu stays visible behind the dialog. (trade-khata-payment-dialog-1440-light.png)
- "CLINICAL ADVICE ... Confirm each is intended, then acknowledge." After a reload there was nothing to press to acknowledge; the sale went through anyway (the text does say the sale is not blocked).
- A second scan of the same barcode when stock is short: "SHORT BY 98 UNITS. Only 0 boxes on hand. Reduce the quantity or record the shortage." Correct, but there was nothing on the screen to "record the shortage" with.
- Discount sheet opens on "Next item" even when the bill already has the item on it; the cashier must switch to "Bill line".
- The first reload after opening the drawer on the development build showed the open-drawer form again for several seconds with "Checking the cash drawer. Please wait." (server was under load; not repeated on the production build).

## Sales ledger for cross-checking
Business date 1 December 2026, branch Gulberg Counter E2E. Times are Karachi time. All figures checked against the database after each step.

| # | Time | Receipt | Who / counter | Items | Total (PKR) | Tender split | Notes |
|---|---|---|---|---|---|---|---|
| 1 | 05:24 | 615 | QA Cashier, Counter C3F1 | Fathomol E2E 3 tablets (7.50) + 1 strip (25.00) | 32.50 | Cash 32.50 (received 100.00, change 67.50) | name search; walk-in |
| 2 | 05:28 | 616 | QA Cashier, C3F1 | Fathomol E2E 2 strips (50.00) + Fathomcof E2E 10 loose units (30.00) | 80.00 | Cash 80.00 (exact) | barcode 8964000111222 + name search |
| 3 | 05:46 | 617 | QA Pharmacist and cashier, Counter CC1D (rung up by QA Pharmacist, signed by QA Pharmacist and cashier) | Fathomcillin E2E 1 capsule, patient Ayesha Karim E2E | 5.00 | Cash 5.00 (received 10.00, change 5.00) | prescription sale |
| 4 | 05:58 | 618 | QA Cashier, C3F1 | Fathomol E2E 2 strips, gross 50.00, 10% line discount 5.00 approved by QA Manager PIN | 45.00 | Cash 20.00 + JazzCash 25.00 (payer QA Payer Seven, ref 123456) | discount + split |
| 5 | 06:00 | 619 | QA Cashier, C3F1 | Fathomcof E2E 20 loose units, new khata customer QA Customer Three, 0300-0000003 | 60.00 | Khata (shown as CREDIT) 60.00; limit raised 0 to 60 by QA Owner PIN | khata sale |
| K1 | 06:02 | KP-4A84ED5F81 | QA Cashier, C3F1 | Khata repayment from QA Customer Three | 25.00 received | Cash 25.00 into drawer C3F1 | balance after 35.00 on the slip and on /pharmacy/khata |
| R1 | 06:06 | refund on 615 | QA Owner, Counter 5B83 (opened with float 1,000.00) | 5 loose tablets Fathomol E2E returned from the strip line, restocked, "Customer changed mind" | -12.50 | Cash refund 12.50 from drawer 5B83 | owner PIN 1111 |
| V1 | 06:05 | (no receipt) | QA Cashier, C3F1 | Open bill with 1 Fathomol tablet (2.50) voided, reason "Duplicate bill" | 0 | none | plus one empty bill voided at 06:06 |
| 6 | 06:09 | 620 | QA Owner / Operator, Counter 4B3B (opened with 0) | Fathomol E2E 1 tablet | 2.50 | Cash 2.50 | keyboard-only sale, 1440 |
| 7 | 06:17 | 621 | QA Cashier, C3F1 | Fathomol E2E 1 tablet | 2.50 | Cash 2.50 | keyboard-only sale, 375 |

Totals for my part of 1 December: sales 227.50 (cash 142.50, JazzCash 25.00, khata 60.00); khata cash received 25.00; cash refund 12.50; discount given 5.00.
Day close #2 for 1 December (recorded 06:18 by QA Owner, includes the earlier automated tests): gross sales 1317.00, refunds 43.00, net 1274.00, expected cash 2208.00, counted 2157.00, variance -51.00 (drawer 26, QA Cashier, counted 110.00 against 160.00 on purpose, plus -1.00 from the earlier close). Drawers that day: 26 QA Cashier expected 160.00; 27 QA Pharmacist and cashier 5.00; 28 QA Owner 987.50; 29 QA Owner / Operator 2.50.
Stock after my sales (database): Fathomol E2E 65 tablets expected (115 - 13 - 20 - 20 + 5 - 1 - 1), Fathomcof E2E 201, Fathomcillin E2E 239, Fathomadol E2E 98 (no controlled sale completed).

## 4 December: the shop was left for three days
What the database says first: the business day of 1 December at Gulberg WAS closed and locked (close #2, 06:18 on 1 December, by QA Owner) and all four Gulberg drawers of that day are closed. The only drawer still open from 1 December belongs to the Johar Town cashier (cashier2), which is not this lane's branch. So at Gulberg the real case on 4 December is "nobody traded or closed on 2 and 3 December, and bills left open on 1 December are still there".

What each person saw and had to do on 4 December (20:00 Karachi time):
- Everyone had been signed out and had to sign in again; each landed on the Dashboard, not on the Counter.
- Cashier: the Counter showed "Open the cash drawer to start the shift", Business day 04 Dec 2026, "Open bills (7)". Nothing mentioned 2 or 3 December. The cashier typed 0, pressed Enter and could sell at once, alone. (Screenshot trade-4dec-cashier-first-screen-1440-light.png.)
- Owner: same open-drawer step with float buttons. A cash refund before opening a drawer was refused ("The cash drawer for this counter is not open...").
- Day close for 2 December (opened by changing the Business date): "OPEN DAY ... No drawers were opened for this date. You can record and lock an empty day." Nothing forces this. Day close for 1 December: "DAY CLOSED", Z-report can be printed again, "Only today's business day can be reopened for trading. Record anything late on an open business day."
- Dates: a bill opened on 1 December (04:48) and paid on 4 December became receipt 623 dated 2026-12-04 19:56, business date 4 December, cashier "QA Cashier" (database: sale and payment both on 2026-12-04). A return on 4 December of goods sold on 1 December (receipt 616) was recorded as a refund on 4 December. Both landed on the day the money moved, which is right. Nothing warned the cashier that the resumed bill was three days old.
- The Manager was not re-tested on 4 December (told to skip other roles).

Additions to the sales ledger, business date 4 December 2026:

| # | Time | Receipt | Who / counter | Items | Total (PKR) | Tender split | Notes |
|---|---|---|---|---|---|---|---|
| 8 | 19:56 | 622 | QA Cashier, Counter C3F1 (opened with 0) | Fathomol E2E 1 tablet | 2.50 | Cash 2.50 | keyboard-only sale, 1440 |
| 9 | 19:56 | 623 | QA Cashier, C3F1 | Fathomol E2E 1 tablet, 10% discount 0.25 (bill opened 1 Dec by Counter Gate Cashier, resumed) | 2.25 | Cash 2.25 | stale bill paid three days later |
| R2 | 19:58 | refund on 616 | QA Owner, Counter 5B83 (opened with 0) | 2 units Fathomcof E2E returned as Damaged, kept aside on QUAR-1 | -6.00 | Cash refund 6.00 from drawer 5B83 | owner PIN 1111; drawer expected became -6.00 |
| 10 | 19:59 | 624 | QA Cashier, C3F1 | Fathomcof E2E 10 loose units, gross 30.00, 10% line discount 3.00 approved by QA Owner PIN | 27.00 | Cash 27.00 | |
| K2 | 19:59 | KP-925E6D4E49 | QA Cashier, C3F1 | Khata repayment from QA Customer Three | 35.00 received | Cash 35.00 | balance after 0.00 on the slip and on /pharmacy/khata ("CLEAR", last payment 2026-12-04) |

Day close #1 for 4 December (20:02, QA Owner): gross sales 31.75, refunds 6.00, net 25.75, expected cash 60.75 (cashier drawer 66.75 = 2.50 + 2.25 + 27.00 + 35.00 khata; owner drawer -6.00), counted 16.75 (cashier 16.75 on purpose Rs 50 short, owner 0.00), variance -44.00. The Z-report printed the same figures. The day was then reopened for trading by QA Owner at 20:03 (PIN 1111) and left reopened; both drawers stay closed, so the next seller must open a drawer again.
Stock after 4 December (database): Fathomol E2E 64 on STORE-1; Fathomcof E2E 201 on STORE-1 and 2 in quarantine on QUAR-1; Fathomadol E2E 98 (matches the Controlled register balance of 98).

## What worked
- Reopening a closed day by the Owner with a reason and PIN (1 December and 4 December), and the cashier's "day is closed" notice with a "Check again" button.
- Name search, the Urdu-sound alias "bukhar goli", and barcode 8964000111222 + Enter; a second scan beyond stock was stopped with the right shortage figure.
- Loose-unit prices: Fathomol 2.50 a tablet and 25.00 a strip from a 250.00 box of 100; Fathomcof 3.00 a unit from 180.00 for 60; Fathomcillin 5.00 a capsule from 400.00 for 80; Fathomadol 15.00 from 300.00 for 20. Line totals, bill totals and receipts all agreed.
- Stock moved correctly after every sale, return and void (checked in the database each time), including returned stock going back on the shelf or to the quarantine shelf.
- Cash with change, exact cash, split cash + JazzCash with payer and reference (saved with who confirmed it), discount approved by a manager's or owner's PIN on the cashier's till.
- Khata: opening an account for a new customer inside the payment sheet, the credit-limit check with owner approval and reason, repayment with a slip, and the same balance on the counter slip and on /pharmacy/khata (35.00, then 0.00).
- Part return with refund by the Owner, with stock outcome and history; voiding an open bill with a reason; a cashier being stopped from voiding another cashier's bill.
- The paracetamol double-dose advice when two medicines with the same ingredient are on one bill.
- Day close: clear list of what is still needed before the button works; a count that differs demands a note; figures matched my ledger to the rupee on both days; Z-report prints; earlier days stay locked.
- Sales, refunds and payments were dated on the day the money moved, including a three-day-old bill.
- Controlled register page loads for the Owner and its balance matches stock.
- Keyboard-only cash sale at 1440 (twice) and 375; focus rings on every control; no unlabelled inputs or unnamed buttons found; no sideways page scroll at 375.

## Could not test
- A completed controlled-medicine sale (Fathomadol E2E). The only patient with consent and a CNIC (Ayesha Karim E2E) already has an emergency supply on record ("File the missing prescription before another supply", a clear and correct refusal); a new patient cannot be given consent (see finding) and was refused for a missing CNIC behind a catch-all message. A prescription for Fathomadol was not captured for lack of time. The register was checked as it stood (3 rows, balance 98).
- What is printed on paper for receipts, khata slips and reprints: the print window opens and closes by itself in the test browser, so only the on-screen preview and the Z-report text were read. Thermal printer and WhatsApp receipt not tried.
- Closing a single cashier's shift: there is no such control for the cashier at this branch (see finding); only the whole-day close was done.
- "The shop forgot to close for three days" as described: 1 December had in fact been closed at Gulberg, so the forgotten-close path (drawers left open across days) was not seen at this branch.
- The other roles on 4 December, 1024 and 768 widths, and dark theme: not done (time).
- Card, bank transfer, voucher, loyalty redemption, held bills (F7/F8), pack check, and Urdu receipts: not reached.
- The Manager approving a return on the cashier's till: not possible, there is no such control.

## What I ran
- 62 browser scripts through `run.mjs` (plus re-runs after the server crash and two container restarts), sessions trade-cashier, trade-pharmacist, trade-pharmacist-cashier, trade-owner, trade-owner-operator, trade-manager; 1440x900 light throughout and one run at 375x812 light. Scripts are in the scratchpad folder `trade` (01.js to 91.js with pre.js and run.sh).
- About 45 read-only SELECT queries on devfathom_qa_e2e (sales, tenders, refunds, drawers, daily closes, reopens, stock balances, sale events, khata, controlled register). No writes to the database.
- Code read (not changed): counter-console.tsx, counter-tender-panel.tsx, counter-open-drawer-step.tsx, counter-rx-self-sign.tsx, counter-messages.ts, vertical-catalog.ts, pharmacy-sales.ts (controlled and prescription lines), pharmacy-dispensing.ts, pharmacy-prescriptions.ts, cash-close-check.ts, cash-close-check-operations.ts.
- Through the app's own screens: 10 sales (receipts 615 to 624), 2 khata repayments, 2 part returns with refunds, 3 voided bills, 1 new khata customer (QA Customer Three), 1 new patient (QA Patient Four), 5 drawers opened on 1 December and 2 on 4 December, 2 day closes (1 December #2, 4 December #1) and 2 reopens. The business day of 4 December at Gulberg is left reopened for trading.
- 36 screenshots saved as screenshots/trade-*.png.
- Environment trouble met (not findings): development server ran out of memory at 00:08 UTC on 1 December, production build from 00:15, container restarts at 01:19 on 1 December and on 4 December.

## Summary
- BLOCKS A SALE OR A LEGAL DUTY: 5
- WRONG MONEY OR STOCK: 2
- CONFUSES: 15
- COSMETIC: 2
- Seen once: 7 notes
