# Lane `growth`: customer orders, refills, prescriptions, loyalty, prepaid, vouchers, marketing, khata, procedures

Deep pass, 8 Dec 2026 (server clock 14:26 UTC onwards = 19:26 Karachi). Production build at http://pharmacy-counter-e2e.localhost:3100, workspace "Fathom Pharmacy E2E", branch Gulberg Counter E2E unless stated. Size 1440x900, light theme unless stated.

## Findings

### G-01 A cash-on-delivery order can only be finished by typing a 44-character internal "device ID" that no screen shows; the delivery form also asks for an "operation key" and a "quarantine location ID", and answers in code words
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Owner and Cashier, Customer orders (/pharmacy/orders) > an order card > "Delivery custody and reconciliation", 1440x900 light
- Steps to reproduce:
  1. As Owner place an order for "QA Customer Three", Deliver, address "House 3, Street 3, QA Block", city Lahore, "Cash at fulfilment". Accept proposal, Start packing, choose runner "QA Cashier", Send with runner, Start counter sale.
  2. Open "Delivery custody and reconciliation". The form has: "Evidence action" (Runner collected COD / Cashier received remittance / Record current cash variance / Customer refused / Delivery failed / Runner returned cash to customer / Branch received physical goods), "Actual amount", "Evidence reference", "Operation key (reuse for retry)" and, for two of the actions, "Open drawer device ID (required for cash refunds)" and "Quarantine location ID (sold goods)".
  3. As Owner choose "Runner collected COD", 180.00, fill the two text boxes, press "Record custody evidence". Answer on screen: `RUNNER_REQUIRED`.
  4. Sign in as the runner (QA Cashier), record the same: "Recorded; collected PKR 180.00, remitted PKR 0.00, cash still with runner PKR 180.00."
  5. Still as the runner choose "Cashier received remittance": answer `INDEPENDENT_RECEIVER_REQUIRED`.
  6. As Owner choose "Cashier received remittance", 180.00, and in "Open drawer device ID" type what the counter calls itself, "06F5" (the till header says "Counter 06F5"): answer `DRAWER_NOT_OPEN`.
  7. Only the internal identifier read out of the database, `counter-d4d870c2-4f3d-4b29-9801-5db141d506f5`, is accepted: "Recorded; collected PKR 180.00, remitted PKR 180.00, cash still with runner PKR 0.00." Then "Complete order" works.
- What happened: the order cannot be completed, and the cash cannot be booked into a drawer, unless someone knows an identifier that the Counter, Settings > Counter computers and the order screen never display. The "operation key" is a programmer's retry token that staff must invent. Every refusal is a code word (`RUNNER_REQUIRED`, `INDEPENDENT_RECEIVER_REQUIRED`, `DRAWER_NOT_OPEN`).
- What should have happened: the form should offer the open drawers by their counter name ("Counter 06F5, QA Cashier"), the quarantine shelf by name ("Quarantine shelf QUAR-1"), need no "operation key", and say in words who must record each step ("Only the runner, QA Cashier, can record cash collected").
- Screenshot: screenshots/growth-delivery-cash-form-1440-light.png
- Likely file and line: src/components/pharmacy/delivery-evidence-form.tsx:139-212 (free-text boxes for requestKey, deviceId, quarantineLocationId; error.message shown raw at line 108) (CONFIRMED by reading the code)
- Reproduced twice: yes (steps 3, 5, 6 each on a fresh page load; the full path repeated on a second order, see G-04)

### G-02 Customer orders can only ever sell the two demo medicines: every medicine the owner adds or imports is left out, and no screen can change that
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Owner, Customer orders (/pharmacy/orders) "Orderable pharmacy catalogue"
- Steps to reproduce:
  1. Open Customer orders, branch Gulberg. The catalogue lists "Fathomcof E2E" and "Fathomol" only.
  2. Type "Kestra" in "Search OTC products" (Kestra Tablet 10mg has 1,000 tablets in stock at Gulberg, is not prescription-only and not controlled).
  3. Result: "No non-prescription, saleable item with available stock matches this branch and search."
- What happened: 300 of the 302 saleable medicines can never be put in a customer order, although 24 of them are in stock. In the database only the two seeded medicines carry the "over the counter" mark; the 296 ordinary imported medicines are marked neither prescription-only nor over-the-counter. Nothing in the product ever sets that mark: the Add medicine form, the medicine import and the catalogue edit do not have the field (search of the code finds no place that writes it; the column defaults to "no"). The same mark is used by voucher rules and by "suggested add-ons".
- What should have happened: a medicine that is not prescription-only, restricted or controlled should be orderable, or the medicine form/import should ask "Can be sold without a prescription?".
- Screenshot: screenshots/growth-orders-storefront-kestra-1440-light.png
- Likely file and line: src/lib/pharmacy/customer-ordering.ts:79-93 and :158 (requires medicine.otc), prisma/schema.prisma:667 (otc default false, no writer anywhere in src) (CONFIRMED by reading the code)
- Reproduced twice: yes

### G-03 Refill program: an ordinary medicine can be subscribed and its stock is held, but "Send to counter" always fails with "Something went wrong on our side"
- Severity: BLOCKS A SALE OR A LEGAL DUTY (and the held stock is taken away from the counter: WRONG MONEY OR STOCK)
- Role, screen: Owner, Refill program (/pharmacy/orders/refills), 1440x900 light
- Steps to reproduce:
  1. New refill subscription: customer "QA Customer Three", find "Kestra Tab", item "Kestra Tablet 10mg · 100 · BOX", 1 pack, first due 08-Dec-2026, every 30 days, Customer collects, Prepay at the counter. "Create subscription": "Refill subscription created."
  2. Press "Open due cycles now": the row shows "STOCK HELD, Due 08-Dec-2026" (database: 100 tablets reserved for this cycle).
  3. Press "Send to counter".
- What happened: red line "Something went wrong on our side. Please try again." every time (3 tries, the server answers with an internal error; its log says BLOCKED_STOCK). No counter bill is made. The 100 tablets stay held, so the counter and customer orders have 100 fewer Kestra tablets to sell until someone presses "Skip cycle".
- Why: the step that turns a held cycle into a counter bill only accepts medicines carrying the "over the counter" mark (or a pharmacist-approved prescription medicine). 296 of the 302 medicines here carry neither mark (see G-02), yet the subscription form offers all of them.
- What should have happened: the bill should be opened at the counter; or, if the medicine truly cannot be on a refill, the form should not offer it and the message should say why.
- Screenshot: screenshots/growth-refill-send-to-counter-fails-1440-light.png
- Likely file and line: src/lib/pharmacy/stock-ledger.ts:709-716 (reserved line requires medicine.otc or an approved Rx; no matching row then raises BLOCKED_STOCK at :753-762), reached from src/lib/pharmacy/refill-subscriptions.ts:832; the error is not translated so the screen shows the catch-all (CONFIRMED by reading the code and the server log)
- Reproduced twice: yes

### G-04 A bill made from a customer order tells the cashier "Walk-in customer, No customer on this bill" although the records tie it to the customer
- Severity: CONFUSES
- Role, screen: Cashier, Counter opened from "Open linked counter sale" on an order (/pharmacy/counter?orderSaleId=...), 1440x900 light
- Steps: 1. Owner places a collection order for "Ayesha Karim E2E" (1 x Fathomcof E2E, PKR 180.00), Accept, Start packing, Mark ready, Start counter sale. 2. Cashier opens "Open linked counter sale".
- What happened: the bill shows "Walk-in customer / No customer on this bill / Link customer" and "Loyalty and khata · not linked". After cash payment (receipt 625) the database has the sale against Ayesha Karim and gives her 9 loyalty points (5% of 180). So the till says nobody, the books say Ayesha: the cashier cannot see or redeem her points, cannot tell whose order it is (the bill does not show the order number either), and may link a different customer on top. Same on the second order (QA Customer Three, receipt 829: 9 points earned, screen said walk-in).
- What should have happened: the bill should open with the order's customer shown and say "Customer order 2BZ21NHH".
- Screenshot: none kept (text captured from the screen in both runs)
- Likely file and line: src/lib/pharmacy/customer-ordering.ts:857-861 (sets sale.customerId directly; the counter's customer panel reads a different link) (GUESS)
- Reproduced twice: yes (orders 2BZ21NHH and NCU2TK1V)

### G-05 The Pharmacist cannot open the Refill program, so a prescription refill waits for a signature that the Pharmacist role can never give
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Pharmacist, Refill program (/pharmacy/orders/refills)
- Steps: 1. Owner creates a refill for "Fathomcillin E2E · Capsule · BOX · prescription only" and presses "Open due cycles now": row says "HELD FOR PHARMACIST" with a "Pharmacist sign-off" button. 2. Sign in as QA Pharmacist and open the Refill program.
- What happened: "Your role cannot manage refill subscriptions at this branch. Ask the owner for the customer orders permission and a branch assignment." (the Pharmacist is assigned to this branch). The Owner, Manager and Cashier all see the "Pharmacist sign-off" button; when the Owner presses it the dialog says "Only a pharmacist can read and sign prescriptions for refill cycles." and everything is greyed out. Only the "Pharmacist and cashier" and "Owner / Operator" roles can open the page and sign. A shop with an Owner, a Pharmacist and a Cashier cannot release any prescription refill; the stock stays held.
- What should have happened: the Pharmacist should reach the sign-off (from the Refill program or from the Pharmacist queue); people who cannot sign should not be shown the button.
- Screenshot: none (text captured)
- Likely file and line: src/components/pharmacy/refill-program-console.tsx:868-904 (sign-off dialog), page gate on the customer-orders permission in the pharmacyOrdering router (GUESS)
- Reproduced twice: yes

### G-06 In the Pharmacist queue "Refuse" refuses nothing: the refused line stays "In review", the same pharmacist can press "Sign" a minute later and the medicine is sold; "Clarify" notes never reach the counter
- Severity: BLOCKS A SALE OR A LEGAL DUTY (a refusal on the record that does not stop the sale)
- Role, screen: Pharmacist, Pharmacist queue (/pharmacy/pharmacist-queue); Pharmacist and cashier, Counter
- Steps:
  1. Pharmacist captures a prescription for new patient "QA Patient Growth Six" (Fathomcillin E2E, 30 capsules, image attached). "Pharmacist and cashier" rings up 1 capsule for that patient: bill is blocked, item #4 appears in the queue.
  2. Pharmacist, on item #4: Clarify with note "QA: please confirm the patient's weight with the customer", then Verify, Counsel (3 ticks), Override (reason), Refuse with reason "QA refusal: prescription looks altered, do not dispense". No message confirms any of them; each just adds a line to the card.
  3. After Refuse the card still says "IN REVIEW" and still offers all six buttons. At the counter the patient panel shows "AWAITING SIGN · REFUSE" and the block text "The prescription ... has not been verified by a pharmacist" (it was verified, then refused). The refusal reason and the Clarify note are not shown anywhere on the counter; the strip above the cart says "0 notes to pass on".
  4. Pharmacist presses Sign, Confirm sign: card says "SIGNED". Counter: "No safety blocks", payment taken, receipt 841, one capsule recorded as dispensed against the prescription.
- What each button records (database): every button only adds one row (kind, who, reason, time). Only "Sign" has any effect on the bill. Verify, Counsel and Override change nothing, are not needed before Sign, and Override's "second authorized signature" line is only text. Refuse does not close the item, does not stop a later Sign by anyone, does not tell the counter, and does not remove the line from the bill (F-015).
- What should have happened: Refuse should end the review (no Sign after it without a fresh request), remove or lock the line and show the reason at the counter; a Clarify note should appear on the counter bill.
- Screenshots: screenshots/growth-queue-refused-still-open-1440-light.png, growth-queue-signed-after-refuse-1440-light.png
- Likely file and line: src/server/routers/pharmacy-dispensing.ts:255-300 (decideReview only inserts a row; no state check), every reader filters on kind 'SIGN' only (src/lib/pharmacy/dispensing.ts:17, counter-prescriptions.ts:211) (CONFIRMED by reading the code)
- Reproduced twice: yes for "decision changes nothing and no message" (5 decisions, each on a fresh page load); the refuse-then-sign-then-sell path was run once end to end

### G-07 "Add patient" accepts anything as a phone number or CNIC and makes a second patient with the same name without a word
- Severity: CONFUSES
- Role, screen: Pharmacist, Prescriptions (/pharmacy/prescriptions) "New patient"
- Steps: 1. Name "QA Patient Growth Six", phone "abc", CNIC "123", Add patient: "QA Patient Growth Six added and selected for capture." 2. Same name again with phone 0300-0000006, CNIC 35202-0000006-1: added again.
- What happened: two patients called "QA Patient Growth Six" now exist; one has phone "abc" (shown unmasked in every patient list and to the cashier at the counter as "QA Patient Growth Six · abc") and CNIC "123". The counter search for "Growth Six" lists both and the cashier picked the wrong one, which has no prescription. There is no screen to correct or remove a patient. Phone numbers are stored as typed (one patient "+923000000003", another "0300-0000006"), so the same person typed two ways is two records.
- What should have happened: check the CNIC is 13 digits and the phone is a phone number, warn when the name/phone/CNIC already exists, and allow a correction.
- Screenshot: none (text captured)
- Likely file and line: src/server/routers/pharmacy-prescriptions.ts (createPatient input schema) (GUESS)
- Reproduced twice: duplicate name yes; the bad phone/CNIC was entered once only (not repeated, to avoid making more junk patients); the database confirms phone "abc" and CNIC "123" were stored

### G-08 A substitution can never be recorded: the only "Supplied presentation" the form offers is the one that was prescribed, and saving it answers "Something went wrong on our side"
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the substitution record cannot be made)
- Role, screen: Pharmacist, Substitution (/pharmacy/substitution), 1440x900 light
- Steps: 1. "Prescription line": choose "QA Patient Growth Six · Fathomcillin E2E · Capsule". 2. "Prescribed presentation" shows "Capsule"; "Supplied presentation" offers exactly one choice, "Capsule". Choose it. 3. Fill "Equivalence basis", "Governing rule reference" (QA-RULE-1), "Patient communication", tick "Patient communication was acknowledged". 4. Press "Record substitution".
- What happened: "Something went wrong on our side. Please try again." Nothing is saved (database: no substitution rows). The form lists only other forms of the same medicine, every medicine in this workspace has one form, and the database refuses a record whose supplied form equals the prescribed one. So a pharmacist who hands over a different brand (the usual meaning of a substitution) has no way to choose it, and the one thing the form does offer always fails.
- Also on this screen: three entries read "Ayesha Karim E2E · Fathomcillin E2E · Capsule" with nothing to tell them apart (no date, bill or quantity); "Governing rule reference" is a required box with no hint of what to type. (Carried-over evidence text is DEV-1069: known.)
- What should have happened: let the pharmacist pick the medicine actually supplied (another brand with the same ingredient), and explain a refusal in words.
- Screenshot: screenshots/growth-substitution-same-item-only-1440-light.png
- Likely file and line: src/server/routers/pharmacy-dispensing.ts:218-232 (options are the prescribed medicine's own presentations) and :463-482 (no check before insert; database constraint pharmacy_substitution_records_check then fails as an internal error) (CONFIRMED by reading the code and the server log)
- Reproduced twice: yes

### G-09 An order that is packed and "ready for collection" can no longer be sold 30 minutes after it was placed, cannot be cancelled either, and keeps its stock locked for good
- Severity: BLOCKS A SALE OR A LEGAL DUTY (and WRONG MONEY OR STOCK: stock locked with no way to free it)
- Role, screen: Owner, Customer orders (/pharmacy/orders), 1440x900 light
- Steps:
  1. 7:27 pm: place a collection order for "QA Customer Three", 1 x Fathomcof E2E (order VIY9HXZU). The card says "Reservation expires 8 Dec 2026, 7:57 pm".
  2. 7:28-7:29 pm: Accept proposal, Start packing, Mark ready. The "Reservation expires" line disappears from the card; status READY_FOR_COLLECTION; the only button is "Start counter sale".
  3. 7:57 pm or later (the customer arrives): press "Start counter sale".
- What happened: red text `RESERVATION_UNAVAILABLE`. No bill is made. The card has no Cancel and no "Expire if due" button in this state, so the order sits in the queue for ever. In the database the 60 units are still reserved for it; the storefront now shows no Fathomcof at all. Nothing on the ready card warned that a clock was running. The same 30 minutes, counted from when the order was placed and never extended, also applies to "Mark ready", "Send with runner" and to "Start counter sale" on a delivery that is already out with the runner.
- What should have happened: accepting or packing an order should keep its stock until it is collected, delivered or cancelled; a ready order must always be cancellable; the message should be in words.
- Screenshots: screenshots/growth-order-ready-cannot-sell-after-30min-1440-light.png, growth-order-ready-stuck-card-1440-light.png
- Likely file and line: src/lib/pharmacy/customer-ordering.ts:388-390 (30-minute expiry set once), :799-805 and :850-854 (refusal after expiry), :752-757 (cancel/expire only allowed while PROPOSED/ACCEPTED/PACKING); src/components/pharmacy/customer-ordering-console.tsx:30-37 (no wording for RESERVATION_UNAVAILABLE) (CONFIRMED by reading the code)
- Reproduced twice: yes (two fresh page loads after 7:57 pm, one order)

### G-10 A Cashier cannot let a customer spend loyalty points: "Redeem" answers "Only a pharmacist can sell a prescription-only or restricted medicine" on a bill of paracetamol
- Severity: CONFUSES (the customer cannot use points unless a pharmacist rings up the sale)
- Role, screen: Cashier, Counter > "Link customer" panel (Customer loyalty and khata), 1440x900 light
- Steps: 1. New bill, add 20 tablets of Fathomol E2E (over the counter), total 50.00. 2. Link customer, type loyalty card code of Ayesha Karim E2E, "Link card": "Loyalty card: Ayesha Karim E2E linked to this bill.", 21 points shown. 3. "Points to redeem" 5, press "Redeem".
- What happened: yellow WARNING "Only a pharmacist can sell a prescription-only or restricted medicine. Someone with the “Owner / Operator” or “Pharmacist and cashier” role can complete this sale." No points are taken. There is no prescription medicine on the bill. The same steps as "Pharmacist and cashier" work ("2 points added as a loyalty tender").
- What should have happened: the cashier, who is the person at the till, should be able to redeem; if the owner really wants a pharmacist for it, the box should not be offered and the message should say so.
- Screenshot: none (text captured in both runs)
- Likely file and line: src/server/routers/pharmacy-sales.ts:2133-2135 (redeemPoints requires the dispensing permission) (CONFIRMED by reading the code)
- Reproduced twice: yes

### G-11 The counter tells the cashier a customer owes khata they have already paid: "Khata 25.00 / 0.00, Available credit 0.00" while the Khata page says balance PKR 0.00, limit PKR 25.00
- Severity: WRONG MONEY OR STOCK (two screens disagree about what a customer owes)
- Role, screen: Cashier, Counter > "Link customer" panel; Owner, Khata (/pharmacy/khata)
- Steps: 1. On a counter bill link Ayesha Karim E2E by loyalty card. The panel reads "21 points · Khata 25.00 / 0.00" and "Available credit 0.00". 2. Open Khata as Owner: account "Counter test family, Payer: Ayesha Karim E2E", Balance PKR 0.00, Limit PKR 25.00, status CLEAR.
- Ground truth (database): khata charges 24.00 + 1.00, payments 24.00 + 1.00, balance 0.00; account limit 25.00.
- What happened: the counter adds up the customer's last ten khata sales and never takes off what they paid, and it shows the limit stored on the customer (0.00) instead of the limit on the khata account (25.00). So a customer who has cleared their khata is shown as owing, with no credit left.
- What should have happened: the same balance and limit as the Khata page.
- Screenshot: none (text captured, seen on three bills)
- Likely file and line: src/lib/pharmacy/customer-loyalty.ts:508-531 (creditBalanceMinor = sum of CREDIT tenders of the last 10 sales, payments not deducted; limit from customer.creditLimitMinor) (CONFIRMED by reading the code)
- Reproduced twice: yes

### G-12 No new customer can join loyalty or khata at the counter: "Loyalty consent is required" and nothing in the product records it
- Severity: BLOCKS A SALE OR A LEGAL DUTY (same root as F-003, now for loyalty)
- Role, screen: Cashier, Counter > Link customer
- Steps: 1. New bill, Patient (Shift+F2), find "0300-0000006", choose "QA Patient Growth Six" (panel: "NO CONSENT ON FILE"). 2. Link customer > "Link selected patient".
- What happened: WARNING "Loyalty consent is required before linking this customer or redeeming loyalty points." There is no button, tick box or screen to record that consent (the Loyalty page has no "add customer" either; its list holds only the two seeded customers). So the loyalty program, loyalty cards, refills, customer orders and khata can only ever be used with the two customers that came with the demo data.
- What should have happened: a "Customer agrees to join" step at the counter that records the consent.
- Screenshot: screenshots/growth-counter-loyalty-consent-required-1440-light.png
- Likely file and line: the only writer of consent is src/server/routers/pharmacy-prescriptions.ts:361 (recordConsent), which no screen calls (CONFIRMED by searching src/components and src/app)
- Reproduced twice: yes

### G-13 A prescription refill is signed twice and the patient is chosen twice; after it is paid the refill row still says "AT THE COUNTER"
- Severity: CONFUSES (staff made to do the same thing twice)
- Role, screen: Pharmacist and cashier + Pharmacist, Refill program, Counter and Pharmacist queue
- Steps: 1. Refill for Ayesha Karim E2E, Fathomcillin E2E BOX; "Open due cycles now" (HELD FOR PHARMACIST). 2. "Pharmacist sign-off": choose the covering prescription (Dr QA Growth Six, 480 units), signing pharmacist QA Pharmacist, PIN: "Cycle signed by the pharmacist. It can now go to the counter." 3. "Send to counter": Owner and Cashier are refused ("Selling a prescription-only or restricted medicine needs the pharmacist dispensing permission."); as "Pharmacist and cashier" it works: "Cycle sent to the counter as an open bill. Go to the counter". 4. The link opens the plain counter, not the bill; the bill has to be found under "Open bills". 5. The bill shows "Walk-in customer", no patient, and "SAFETY BLOCK: Fathomcillin E2E requires a prescription before it can be dispensed. Attach a captured prescription and have a pharmacist verify it." 6. Choose the patient again (Shift+F2): block changes to "has not been verified by a pharmacist". 7. A pharmacist must open the Pharmacist queue and Sign the same medicine a second time. 8. Reload the counter, choose the patient a third time (F-005), take payment: receipt 848, PKR 400.00.
- What happened: one refill needed two pharmacist signatures (one with a PIN on the refill, one in the queue), three patient look-ups, and a hunt for the bill. After payment the Refill program still shows the cycle as "AT THE COUNTER" (database status CHECKOUT_STARTED, bill COMPLETED) and offers "Open next cycle"; nothing ever says the cycle was collected.
- Records were right: 80 capsules taken off the prescription (480 authorised), 20 loyalty points for PKR 400 (5%), stock hold consumed.
- What should have happened: the signature given on the refill should carry to the bill; the bill should open with the customer and patient on it; the row should say "Collected, receipt 848".
- Screenshot: none (text captured)
- Likely file and line: src/lib/pharmacy/refill-subscriptions.ts:855-865 (a new review item is created for the sale line after the cycle was already signed); src/components/pharmacy/refill-program-console.tsx:64-69 (no "collected" state), :208 (link goes to /pharmacy/counter) (CONFIRMED by reading the code)
- Reproduced twice: no (one full run; each step's message captured)

### G-14 Refill "Open next cycle" opens next month's cycle today and holds the stock for a month; a skipped cycle cannot be reopened
- Severity: WRONG MONEY OR STOCK
- Role, screen: Owner, Refill program
- Steps: 1. Kestra Tablet 10mg refill, first due 08-Dec-2026, cycle opened (STOCK HELD, Due 08-Dec-2026). 2. Press "Skip cycle" (acts at once, no question: C-09): "Cycle skipped. Its stock is back on the shelf." 3. The row now offers "Open next cycle". Press it.
- What happened: "Cycle opened and its stock reserved." The row shows "STOCK HELD, Due 07-Jan-2027" and Next due jumps to 06-Feb-2027. 100 tablets are now held (database: reserved) for a cycle that is 30 days away, taken off what the counter can sell today. There is no way to get the skipped December cycle back (a mis-click on Skip loses the month), and each further press of Skip then Open walks the schedule another month forward.
- What should have happened: "Open next cycle" should not open a cycle before its reminder window (3 days before due), or should ask first; a skipped cycle should be re-openable the same day.
- Screenshot: none (text captured)
- Likely file and line: src/lib/pharmacy/refill-subscriptions.ts:357-393 (opens the cycle at nextDueAt with no date check) (GUESS)
- Reproduced twice: no (seen once; database rows confirm the hold dated 07-Jan-2027)

### G-15 A voucher cannot be used on anything this pharmacy sells: it only works on "non-medicine items", every product is a medicine, and no screen can add any other kind
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the voucher feature cannot be used at all)
- Role, screen: Owner, Marketing (/pharmacy/marketing) "Vouchers"; Pharmacist and cashier, Counter "Voucher"
- Steps: 1. Owner issues voucher QAGROW50, "QA Growth voucher", Rs 50, 2 uses, last day 6 Jan 2027: "Voucher QAGROW50 issued. It can be used 2 times." 2. Counter: Voucher, code QAGROW50, "Check voucher": "QA Growth voucher: Rs 50.00 off one non-drug item. 2 of 2 uses left." Type own PIN, "Use on next item": "Voucher QAGROW50 will be used on the next item you add" and "Voucher QAGROW50 applied: Rs 50.00 off". 3. Add Fathomol E2E (paracetamol, over the counter).
- What happened: WARNING "Vouchers apply to non-medicine items only. Remove the voucher from this line." The tablet is not added to the bill at all (the cart stays empty), so there is no "line" to remove the voucher from, and the screen had just said the voucher was "applied". All 304 products in the workspace are of the kind "pharmaceutical"; the Add medicine form and the import have no way to add shop goods (soap, baby food). So "use it twice" and "used after its last day" could not be tried: used count stays 0 of 2.
- Smaller points on the issue form: (a) the first try was refused with "Include STOP opt-out instructions in the template." although the form says "The required footer is added for print and WhatsApp" and has no "template"; the text has to contain "Reply STOP to opt out." (b) "Cashiers ... confirm with their own PIN": the seeded Cashier has no PIN and the voucher panel does not say where to get one. (c) A past "Last day" and an over-cap value are refused clearly (worked).
- What should have happened: say at issue time what the voucher can be used on, allow shop goods to exist, and when a voucher does not fit an item add the item without the voucher.
- Screenshot: screenshots/growth-voucher-refused-on-medicine-1440-light.png
- Likely file and line: src/lib/pharmacy/voucher-scope.ts:43-49 (only productFamily FRONT_SHOP without the OTC mark counts as non-drug), vouchers issued with eligibleCategories {NON_DRUG} only (CONFIRMED by reading the code and the database)
- Reproduced twice: yes (refusal seen as Cashier-side check and as Pharmacist and cashier; item-not-added seen once)

### G-16 Prepaid: small wording and clock slips on a flow that otherwise works
- Severity: COSMETIC
- Role, screen: Owner, Prepaid tiers (/pharmacy/loyalty/prepaid)
- What was seen (each on two page loads): (a) After "Refund prepaid cash" the green line says "Payment recorded. Print the receipt for the customer." for a refund. (b) The prepaid receipt and the tier version line show the time in UTC ("8 Dec 2026, 3:02 PM UTC") while the shop clock is 8:02 PM (adds a screen to F-111), and the receipt "Reference" is a database id (cmxetw8ns07zi707dte8f2d05). (c) "Future upfront payments are refundable" starts unticked, so money taken before the owner notices is non-refundable for good ("This amount is not refundable under the payment receipt terms."). (d) "Open cash drawer" lists ten drawers as "Counter 7249 ... Counter 06F5" with no cashier name, and the owner can put cash into or take it out of another person's drawer from this page. (e) A wrong prepaid PIN at the counter answers "Payment was not accepted. Prepaid balance not used. The customer must enter their prepaid PIN." and "Refresh this bill to verify its current state." without saying the PIN was wrong (same family as F-018).
- Screenshot: none (text captured)
- Likely file and line: src/app/(app)/pharmacy/loyalty/prepaid/page.tsx (GUESS)
- Reproduced twice: yes for (a), (b), (d); (c), (e) once
