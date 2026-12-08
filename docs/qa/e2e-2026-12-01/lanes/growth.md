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
- What happened: the order cannot be completed, and the cash cannot be booked into a drawer, unless someone knows an identifier that the Counter, Settings > Counter computers and the order screen never display. "Complete order" pressed before that simply does nothing visible. The "operation key" is a programmer's retry token that staff must invent. Every refusal is a code word (`RUNNER_REQUIRED`, `INDEPENDENT_RECEIVER_REQUIRED`, `DRAWER_NOT_OPEN`).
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
