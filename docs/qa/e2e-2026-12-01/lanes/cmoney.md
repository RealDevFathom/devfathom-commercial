# Lane cmoney: counter money and stock at Gulberg Counter E2E (deep pass, 8 Dec 2026)

Tester sessions: cmoney-cashier (Counter 2A26), cmoney-owner, cmoney-pharmacist, cmoney-pharmacist-cashier, cmoney-manager. All times Karachi (PKT) unless marked UTC. All figures checked with read-only SQL on devfathom_qa_e2e.

## Ledger (my own sales, refunds and repayments on business day 8 Dec 2026, Gulberg)

| # | Time PKT | What | Receipt | Who / counter | Lines | Total | Paid by | Notes |
|---|---|---|---|---|---|---|---|---|
| S1 | 19:32 | sale | 626 | QA Cashier, 2A26 (drawer opened 19:28 with 0.00) | Mirola Sachet 100mg 1 box (20) 706.00; Kestra Syrup 50mg 1 at 486.00 | 1192.00 | Cash 1192.00 (exact) | |
| S2 | 19:33 | sale | 627 | QA Cashier, 2A26 | Kestra Syrup 50mg 2 at 486.00 | 972.00 | JazzCash 972.00 (payer "QA Payer One", ref 4821) | |
| S3 | 19:34 | sale | 830 | QA Cashier, 2A26 | Fathomcof E2E 1 bottle (60 units) | 180.00 | Cash 10.00 + JazzCash 170.00 (payer "QA Payer Two", ref 7733) | |
| S4 | 19:35 | sale | 832 | QA Cashier, 2A26 | Fathomol E2E 3 loose tablets at 2.50 | 7.50 | Cash received 10.00, change 2.50 | |

| S5 | 19:36 | sale | 833 | QA Cashier, 2A26 | Fathomol E2E 5 loose tablets at 2.50, line discount 10% (1.25) approved by QA Manager PIN | 11.25 | Cash received 20.00, change 8.75 | |
| S6 | 19:39 | sale | 835 | QA Cashier, 2A26 | Fathomol E2E 24 loose tablets | 60.00 | Khata, QA Customer Three (limit 60.00, exactly at limit, no approval asked) | |
| S7 | 19:42 | sale | 836 | QA Cashier, 2A26 | Fathomol E2E 4 loose tablets | 10.00 | Khata, QA Customer Three, over limit: approved by QA Owner PIN, limit raised to 70.00 | |
| K1 | 19:43 | khata repayment | KP-AEBF9BC423 | QA Cashier, 2A26 | QA Customer Three | 50.00 | Cash into drawer 2A26 | put against receipt 835 (oldest); balance 20.00 |
| K2 | 19:44 | khata repayment | KP-1A4707D66E | QA Cashier, 2A26 | QA Customer Three | 10.00 | JazzCash, reference JC5566 | put against receipt 835 (now fully paid); balance 10.00 |
| R1 | 19:46 | return + refund on 835 | - | QA Owner, own counter (drawer opened 19:45 with float 1000.00) | all 24 tablets, restocked, "Customer changed mind" | -60.00 | "CREDIT" (khata) | khata balance became -50.00 |
| S8 | 19:47 | sale | 838 | QA Cashier, 2A26 | Fathomol E2E 12 loose tablets | 30.00 | Khata, QA Customer Three | khata balance -20.00 |

| R2 | 19:49 | part return + refund on 627 | - | QA Owner counter | 1 of 2 Kestra Syrup, restocked | -486.00 | "JAZZCASH" | no drawer, no reference |
| R3 | 19:49 | part return + refund on 626 | - | QA Owner counter | 1 Kestra Syrup, restocked | -486.00 | Cash from owner drawer | |
| R4 | 19:50 | part return + refund on 833 | - | QA Owner counter | 2 of 5 discounted tablets, restocked | -4.50 | Cash | 2 x (2.50 - 0.25) |
| R5 | 19:51 | part return + refund on 832 | - | QA Owner counter | 1 of 3 tablets, Damaged, kept aside on QUAR-1 | -2.50 | Cash | |
| R6 | 19:51 | full return on 830 | - | QA Owner counter | 1 bottle (60 units) Fathomcof, Damaged, kept aside | -170.00 | "JAZZCASH" | screen said "refunded PKR 170.00"; Rs 10.00 left "awaiting refund" |
| R7 | 19:52 | refund only on 830 | - | QA Owner counter | the Rs 10.00 left over | -10.00 | Cash | |
| R8 | 19:54 | full return on 618 (bill of 1 Dec) | - | QA Owner counter | 2 strips Fathomol, restocked | -25.00 | "JAZZCASH" | Rs 20.00 (cash part) LEFT "awaiting refund" on purpose |
| R9 | 19:55 | rest of 833 | - | QA Owner counter | 3 tablets, restocked | -6.75 | Cash | bill fully returned: 4.50 + 6.75 = 11.25 |
| R10 | 19:56 | rest of 832 | - | QA Owner counter | 2 tablets, restocked | -5.00 | Cash | bill fully returned: 2.50 + 5.00 = 7.50 |
| R11 | 19:57 | part return on 836 (unpaid khata bill) | - | QA Owner counter | 2 of 4 tablets, restocked | -5.00 | "CREDIT" (khata) | khata balance -25.00 |
| G1 | 19:56 | goods in (for test 1) | DP-CM-0001 | QA Procurement, approved by QA Manager PIN | Fathomol E2E batch FTH-CM-9901, exp 30-Jun-2029, 2 boxes of 100 | cost 250.00 | on account, QA South Distributors | posted into Front store || S9 | 20:05 | controlled sale | 850 | QA Pharmacist and cashier, Counter 9DD0 (drawer opened 20:02 with 0.00), approved by QA Pharmacist PIN | Fathomadol E2E 1 capsule, patient Ayesha Karim E2E, prescription of Dr Imran Shah E2E captured 8 Dec | 15.00 | Cash received 20.00, change 5.00 | controlled register entry 4, balance 97 |

## Findings

### Most imported tablets and capsules cannot be sold at all, not even as a sealed box: the counter thinks a box holds 10 while the stock sits in boxes of 30 or 100
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Cashier (same for every selling role), /pharmacy/counter, 1440x900, light
- Steps to reproduce:
  1. Cashier, Counter, drawer open. Type "Qavex Tablet 10mg" in Scan or search. The row reads "Pack MRP 77.00 · Pack: 100 units · Stock: 70 boxes (700 units)". The shelf (and Inventory) has 7 sealed boxes of 100.
  2. Leave "Adds as" on Pack and press Enter. Repeat with Strip, and with Unit.
  3. Repeat step 2 (Pack) with "Zentro Capsule 25mg" (row says "117 boxes (1,170 units)", really 39 boxes of 30), "Kestra Tablet 10mg" ("100 boxes (1,000 units)", really 10), "Qavex Capsule 25mg" ("36 boxes (360 units)", really 12), and Strip of "Mirola Tablet 10mg".
- What happened: every one is refused with "This quantity does not match how the batch sits on the shelf. Sell the open loose units first, or break a pack in Inventory before selling strips or loose units." There is no loose stock and the customer asked for a sealed box. Nothing is added to the bill. Boxes with no strips inside sell normally (Mirola Sachet 100mg box of 20, Kestra Syrup). Database: for these medicines the catalogue has only two pack sizes, "BOX" and "STRIP 10 per box", and no tablet level, so the counter counts a box as 10; the goods-in batch says 100 (or 30) per pack with 7 sealed and 0 loose. Asking for "1 box" therefore asks for 10 out of a sealed pack of 100 and is refused. 16 of the 24 QA medicines received at Gulberg are tablets or capsules built this way (every Qavex / Zentro / Mirola / Kestra / Dolvin tablet and capsule).
- What should have happened: one box on the shelf should be one box at the counter. The medicine import (or goods-in) should not be able to leave a medicine with a box size that disagrees with its stock, and the counter message should say what is wrong.
- Screenshot: screenshots/cmoney-imported-box-cannot-be-sold-1440-light.png
- Likely file and line: src/lib/pharmacy/stock-ledger.ts:856-860 (refusal, CONFIRMED by reading the code); the medicine import that creates BOX + STRIP levels with no unit level (GUESS: src/lib/pharmacy medicine import / publication code); src/lib/pharmacy/counter.ts:943 (boxes counted as units / 10) (GUESS)
- Reproduced twice: yes (Qavex Tablet at 19:28 and 19:30 as Pack, Strip and Unit; four more medicines at 19:31)

### The "Loyalty and khata" panel shows the customer's lifetime khata purchases as the khata figure, a limit of 0.00 and "Available credit 0.00", while the payment sheet beside it shows the real balance and limit
- Severity: WRONG MONEY OR STOCK
- Role, screen: Cashier, /pharmacy/counter, "Loyalty and khata" panel (after "Link selected patient"), 1440x900, light
- Steps to reproduce:
  1. Cashier: start a bill, Shift+F2, find patient "QA Customer Three", then open "Loyalty and khata" and press "Link selected patient".
  2. Read the line under the customer's name. Then press Take payment > Khata and choose the account.
- What happened: with a real balance of 0.00 and a limit of 60.00 the panel said "12 points · Khata 60.00 / 0.00 · Available credit 0.00"; the payment sheet said "Ledger balance 0.00 · Limit 60.00 · Used 0.00 · Available 60.00". After one more khata bill of 60.00 the panel said "Khata 120.00 / 0.00" (the customer owed 60.00). After repayments of 60.00 and a refund of 60.00 (real balance minus 50.00) it said "Khata 70.00 / 0.00 · Available credit 0.00" while the sheet said "Ledger balance -50.00 · Used -50.00 · Available 120.00". The panel adds up every khata bill ever made minus refunds and ignores what the customer has paid back; its limit is a different, unused limit that is always 0.00. A cashier reading the panel would tell a customer who owes nothing that they owe Rs 60 or Rs 120 and have no credit left.
- What should have happened: one khata balance, one limit and one "available" figure, the same in the panel, the payment sheet, the repayment box and /pharmacy/khata.
- Screenshot: screenshots/cmoney-khata-panel-available-credit-1440-light.png and cmoney-khata-sheet-available-1440-light.png
- Likely file and line: src/lib/pharmacy/customer-loyalty.ts:508-531 (sum of khata tenders minus refunds, never the repayments; limit taken from the customer record, not the khata account) (CONFIRMED by reading the code); src/components/pharmacy/counter/counter-console.tsx:6163-6168
- Reproduced twice: yes (19:38, 19:41, 19:47, three different wrong figures)

### A customer who paid part cash, part JazzCash and returns everything is told "Return recorded and refunded" for only one part; the rest waits unseen lower down the panel
- Severity: WRONG MONEY OR STOCK
- Role, screen: Owner, /pharmacy/counter > Returns & refunds, 1440x900, light
- Steps to reproduce:
  1. Cashier sells Fathomcof E2E 1 bottle, Rs 180.00, takes Cash 10.00 then JazzCash 170.00 (receipt 830).
  2. Owner: Returns & refunds, receipt 830, return the whole line. "Refund to" offers one payment only: pick "JAZZCASH · PKR 170.00 remaining". The refund box fills itself with 170.00. PIN, Keep aside.
  3. Second time: receipt 618 of 1 December (Rs 45.00 = cash 20.00 + JazzCash 25.00), return both strips, pick JAZZCASH.
- What happened: the green message says "Return recorded and refunded: PKR 170.00." (second time "PKR 25.00"). The goods returned were worth 180.00 (45.00). Nothing in the message says Rs 10.00 (Rs 20.00) is still owed to the customer. Only after scrolling down does a second form appear: "Refund returned value awaiting refund · Returned value awaiting refund: PKR 10.00", which needs the reason chosen again, the other payment picked, the amount typed and the PIN typed in the box of the form above (its "Confirm refund" stays grey until then). An owner who closes the panel after the green message has short-paid the customer; nothing later reminds anyone (see the day-close entry below for whether Day close mentions it).
- What should have happened: one return should refund its full value in one go, split across the original payments, or the message should say in the same place "PKR 10.00 still to refund from CASH" and keep the panel on that step.
- Screenshot: screenshots/cmoney-mixed-return-10-not-refunded-1440-light.png, cmoney-mixed-return-done-618-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-return-panel.tsx (refund capped at the one chosen payment; success text) (GUESS)
- Reproduced twice: yes (receipts 830 and 618)

## Verdicts on the code-audit items (tried in the running app)

### C-32 full box refused when the old batch is down to loose tablets and a newer batch is sealed: CONFIRMED IN THE APP
- Set-up: old batch FTH-2201 had 5 loose tablets and no sealed box; I received a new batch FTH-CM-9901 (2 sealed boxes of 100, expiry 30-Jun-2029) by direct purchase DP-CM-0001. SQL: FTH-2201 STORE-1 on hand 5 (0 sealed + 5 loose); FTH-CM-9901 on hand 200 (2 sealed + 0 loose).
- Cashier, Counter, 19:58 and again 19:59 after a fresh load: search "Fathomol E2E". The row offers "Stock: 2 boxes + 5 tabs (205 tabs)". Adds as Pack, Enter: refused, "This quantity does not match how the batch sits on the shelf. Sell the open loose units first, or break a pack in Inventory before selling strips or loose units." Adds as Strip, Enter: refused with the same words. Nothing is added; an empty bill is left open. The cashier's only way forward is to sell the 5 loose tablets first or fetch someone with Inventory rights. Tried three times in all (Pack twice, Strip once).
- Screenshot: screenshots/cmoney-full-box-refused-two-batches-1440-light.png

### C-33 refund of a JazzCash payment: CONFIRMED IN THE APP
- Three refunds to JazzCash: receipt 627 (486.00, 19:49), receipt 830 (170.00, 19:51), receipt 618 (25.00, 19:54). "Refund to" offers only "JAZZCASH · PKR 972.00 remaining" and "No refund now — record the return only". There is no cash choice and no box for a reference. After confirming, the screen says "Return recorded and refunded: PKR 486.00." and the history line says "JAZZCASH refund: PKR 486.00". Nothing tells the owner that no money has moved and that they must send it from the JazzCash app themselves.
- SQL: the three refund rows have no drawer, no provider reference (pharmacy_refunds.drawerSessionId and providerRef are empty); no drawer movement was written. If the owner hands the customer cash instead, the drawer will be short by that amount with nothing to explain it.
- Screenshot: screenshots/cmoney-jazzcash-refund-form-1440-light.png, cmoney-jazzcash-refund-done-1440-light.png

### C-34 bills and change in paisa: CONFIRMED IN THE APP
- Receipt 832: 3 loose tablets of Fathomol = bill 7.50; cash received 10.00; the sheet shows "Change 2.50" and the receipt prints "Change 2.50". Receipt 833: 5 tablets less 10% = 11.25; cash 20.00; "Change 8.75". Refunds then came out as 4.50, 6.75 and 2.50 in cash. SQL: tenders CASH 750 (received 1000, change 250) and CASH 1125 (received 2000, change 875); the drawer expects those exact paisa.
- The single tablet of Qavex Tablet 10mg at Rs 0.77 could not be tried: no unit of that medicine can be sold at all (see the first finding).
- Screenshot: screenshots/cmoney-paisa-change-1440-light.png

### C-35 refund of a khata sale already paid off: PARTLY CONFIRMED (the customer gets no money back and the account goes below zero; the till did NOT take more than is owed)
- Steps done: khata bill 835 for 60.00 (QA Customer Three); repaid 50.00 cash (KP-AEBF9BC423) and 10.00 JazzCash (KP-1A4707D66E), both put against 835, so 835 was paid in full. Owner then returned all 24 tablets: "Refund to" offers only "CREDIT · PKR 60.00 remaining" or "No refund now". Result: "Return recorded and refunded: PKR 60.00."
- What happened: the customer had paid Rs 60.00 in cash and JazzCash, gave the goods back, and received nothing. SQL: khata charges 130.00, payments 180.00, balance minus 50.00. The repayment box then listed "QA Customer Three · Owes PKR -50.00"; /pharmacy/khata listed "PKR -50.00 · CLEAR · Nothing owed" with "Total owed PKR 0.00"; the payment sheet said "Ledger balance -50.00 · Used -50.00 · Available 120.00" (limit 70.00). No screen says in words that the shop owes the customer Rs 50, and there is no button to pay it out.
- Not reproduced: after one more khata bill of 30.00 (receipt 838, balance minus 20.00, two bills of 10.00 and 30.00 unpaid in the per-bill view) I typed a repayment of 40.00: the box answered "This account owes nothing." and kept "Record payment" grey. So the screen does not take more than is owed.
- Screenshot: screenshots/cmoney-khata-refund-paid-off-form-1440-light.png, cmoney-khata-after-refund-payment-box-1440-light.png, cmoney-khata-after-refund-khata-page-1440-light.png, cmoney-khata-after-refund-takes-40-1440-light.png

## Controlled medicine sold end to end (task 7): every stop

Result: SOLD. Receipt 850, 8 Dec 20:05, 1 capsule Fathomadol E2E, Rs 15.00, patient Ayesha Karim E2E, rung up by QA Pharmacist and cashier, approved by QA Pharmacist (PIN). Stops on the way:
1. "File the missing prescription for the earlier emergency supply": there is no place to do it. /pharmacy/prescriptions (pharmacist) has "New patient", "New prescriber", "Capture prescription", "Prescription register" and "Refill support"; the word "emergency" does not appear on the page. See the finding below. It did not block the prescription sale.
2. Capturing the prescription (pharmacist, /pharmacy/prescriptions): worked first time with a picture attached ("Prescription captured. Pharmacist review and dispensing consent still apply."). The medicine dropdown lists all 300+ medicines; the search box above it narrows it. The form for Fathomadol offers the form "Capsule" only.
3. Cashier (QA Cashier) cannot ring it up at all: "Controlled medicine needs the patient address, a pharmacist PIN, and a prescription or an emergency prescriber. Only a pharmacist can authorise it at this till: ask the pharmacist on duty." No panel opens for the pharmacist to type a PIN on the cashier's till; the pharmacist has to sign in on a till of their own. An empty bill is left open (already reported, F-015).
4. QA Pharmacist and cashier, own till: the panel "Authorise Fathomadol E2E" opens with three steps. Step 1 "Patient" is already marked done and the address box says "Use the address on file". With prescription, second pharmacist and PIN filled in, the foot of the panel says "Ready. The pharmacist's PIN is checked when the line is added." Pressing "Authorise line" is then refused: "Enter the patient address for this supply. The address on file is missing or incomplete." The PIN is wiped and has to be typed again. (Small finding below.)
5. With an address typed, the second attempt went through; payment in cash was normal.
6. The "Prescription line" list for Fathomadol also offers the patient's three Fathomcillin prescriptions; only one of the four can work.

Controlled register afterwards (/pharmacy/controlled-register, owner): entry 4 "8 Dec 2026, 8:05 PM PKT · Sale · Dr Imran Shah E2E PMC-E2E-1 · Ayesha Karim E2E, CNIC masked, address · Fathomadol E2E · Fathom Labs E2E · 1 / -1 · FMD-5501 · QA Pharmacist, PIN witnessed · balance 97". SQL: register running balance 97; stock of batch FMD-5501 on hand 97 (3 sealed + 37 loose). The two agree. The footer reads "4 rows · in 20 · out 3 · FMD-5501 balance 97 · QB0007 balance 20". "Print register" opens the print window. There is no export (no CSV or PDF button). The emergency-supply entries 1 and 2 still read "Emergency sale" with no prescription, and both follow-ups are still open in the database.

### The prescription for an emergency supply of a controlled medicine can never be filed: no screen offers it, and the patient is barred from another emergency supply of that medicine for good
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Pharmacist, /pharmacy/prescriptions; Owner, /pharmacy/controlled-register; 1440x900, light
- Steps to reproduce:
  1. Patient "Ayesha Karim E2E" has an emergency supply of Fathomadol E2E on record (register entry 1, 1 Dec, "Emergency sale", no prescription).
  2. As pharmacist open /pharmacy/prescriptions and look for a way to attach the doctor's prescription to that supply. Capture a new prescription for Fathomadol E2E for the same patient and doctor (done 8 Dec, 20:00).
  3. As owner open /pharmacy/controlled-register.
- What happened: the Prescriptions screen has no list of emergency supplies waiting for a prescription and no way to link one. After the new prescription was captured, and after a sale against it, register entry 1 still reads "Emergency sale" with no prescription and no "prescription received" mark, and the follow-up is still open (SQL: pharmacy_emergency_rx_follow_ups, both rows status OPEN since 30 Nov). The counter refuses another emergency supply of the same medicine to the same patient while a follow-up is open, and nothing in the product ever closes one: in the code the follow-up record is only created and read, never updated. The register also has no way to show that the legal follow-up prescription arrived.
- What should have happened: a "Prescriptions still owed" list for the pharmacist, where the prescription that arrives later is attached to the emergency entry; the register should then show it and the block should lift.
- Screenshot: screenshots/cmoney-controlled-register-1440-light.png
- Likely file and line: src/server/routers/pharmacy-sales.ts:3678-3686 and 3732-3743 (follow-up read and created; there is no update anywhere in src) (CONFIRMED by reading the code); src/lib/pharmacy/controlled-register.ts:65; src/app/(app)/pharmacy/prescriptions (no emergency section)
- Reproduced twice: yes (screen read on two loads; database checked before and after the new prescription and the sale)

### The controlled register prints a web address in the "Drug" column instead of a prescription reference
- Severity: CONFUSES
- Role, screen: Owner, /pharmacy/controlled-register, 1440x900, light
- Steps to reproduce: 1. Sell a controlled medicine against a captured prescription that has a picture. 2. Open the Controlled register.
- What happened: entry 4 shows under the medicine name "Rx /api/pharmacy/prescription-files?id=29017d96-9fc2-47e4-a054-a6e42fd201a6 · serial written on Rx". That is a technical address, not a prescription number or date an inspector could use; it is also what "Print register" will print.
- What should have happened: the prescription's date and doctor, or a short reference, with the picture behind a "View prescription" link.
- Screenshot: screenshots/cmoney-controlled-register-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/controlled-register (register row rendering of the prescription file reference) (GUESS)
- Reproduced twice: yes (two loads)

### The controlled-medicine panel marks the patient step "done" and says "Ready" when the patient has no address on file, then refuses and wipes the PIN
- Severity: CONFUSES
- Role, screen: Pharmacist and cashier, /pharmacy/counter, panel "Authorise Fathomadol E2E", 1440x900, light
- Steps to reproduce: 1. Pick patient Ayesha Karim E2E, add Fathomadol E2E as Unit. 2. In the panel choose the prescription, tick "Register serial written on the prescription", choose QA Pharmacist, type PIN 4444. Leave "Patient address" as it is ("Use the address on file"). 3. Press "Authorise line".
- What happened: before pressing, step 1 was shown as done and the foot of the panel said "Ready. The pharmacist's PIN is checked when the line is added." After pressing: "Enter the patient address for this supply. The address on file is missing or incomplete." The second pharmacist's PIN was cleared and had to be typed again. (The message itself is clear, which is better than the catch-all in F-004.)
- What should have happened: the panel knows the patient; it should show the address on file, or show the step as "to do" when there is none, before the second pharmacist is asked for a PIN.
- Screenshot: screenshots/cmoney-controlled-authorise-panel-1440-light.png
- Likely file and line: src/components/pharmacy/counter (controlled authorisation panel, step status) (GUESS)
- Reproduced twice: no (seen once; the second attempt was made with an address). Listed here for completeness; treat as "seen once".
