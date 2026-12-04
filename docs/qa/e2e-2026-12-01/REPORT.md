# Pharmacy end-to-end QA pass, 1 December 2026 (findings only)

Tested: branch `develop` at commit `ccae7a7`, run inside a private container against a private
PostgreSQL 16 database holding synthetic data only. Nothing in the product, its tests or its
configuration was changed. The pass started on 1 December and, after two machine restarts and a
usage limit, was finished on 4 December on the same build and data.

This report has three companion files in the same folder: [REPORT-across-screens.md](REPORT-across-screens.md)
(the full parts of the findings that repeat on many screens), [REPORT-code-audit.md](REPORT-code-audit.md)
(findings from reading the code) and [lanes/](lanes/) (each tester's working notes, tables and ledgers).

## Summary

**115 findings reproduced in the running app:** BLOCKS A SALE OR A LEGAL DUTY: 10 / WRONG MONEY OR STOCK: 7 / CONFUSES: 86 / COSMETIC: 12.
A further 40 were found by reading the code and are listed apart (BLOCKS A SALE OR A LEGAL DUTY: 2 / WRONG MONEY OR STOCK: 5 / CONFUSES: 23 / COSMETIC: 10).

### What works

- **Selling.** Over-the-counter sales by name search and by barcode, single tablets and strips from a
  box with the right prices, a discount approved by a manager's PIN, cash plus JazzCash on one bill, a
  khata sale and a khata repayment (the balance on the counter slip and on the Khata screen agree), a
  part return with cash refund, a void, receipts, a whole-day close with its Z-report, and a cash
  sale made with the keyboard only at desktop and phone width. A bill opened on 1 December and paid
  on 4 December was dated 4 December, as it should be.
- **Money agrees.** Over six back-to-back readings, sales, refunds, cash, khata, expiry value and
  profit matched to the paisa between Dashboard, Reports, Compare branches, Finance, Profit and loss,
  Balance sheet, Trial balance, Cash flow, Day close, Khata, Inventory and the database. Every screen
  counts "today" by the Karachi day; a bill made at 04:44 in the morning lands on the right date
  everywhere.
- **Stock.** Opening stock import into a branch that has not traded yet (187,650 units, exact to the
  rupee in the books), the supplier register, a purchase order from draft to receiving, goods-in
  against the order with short and over lines raised as exceptions, a direct purchase, a stock count
  approved by a second person, hold and release from the expiry board, shelf labels and a supplier
  price list.
- **Protection.** Where it could be checked, the server refused what a role may not do, even when the
  screen offered it. Single-branch cashiers were kept to their branch on the Counter, Khata and
  Procedures. Staff who are not owners cannot see other staff's contact details.
- **Layout.** No sideways page scroll on any of the 67 pharmacy addresses at 1440, 1024, 768 and 375
  wide, light and dark; one main title per screen; the shell matches the Studio contract; dark theme is
  readable; no emoji icons or gradients.

### The ten most important findings

1. **A shop with one pharmacist and one cashier cannot complete a prescription sale.** The cashier may
   not add the medicine, the pharmacist may not take the money, and after the pharmacist signs, the
   cashier's payment is still refused. A signed bill also "forgets" its patient when it is resumed.
   (F-001, F-002, F-005)
2. **A patient added today can never be given a controlled medicine.** The server demands a recorded
   "dispensing consent" and no screen can record one. Other controlled refusals all show one sentence
   that hides the real reason, such as a missing CNIC or a wrong PIN. (F-003, F-004)
3. **Controlled medicines cannot be put into stock by Procurement or a Manager.** The screen says no
   qualified person exists when five do, and a controlled delivery saved without one can never be
   posted, changed or deleted. (F-036)
4. **Closing a recall puts the recalled stock straight back on sale**, and while recalled it is still
   shown and counted as "Available". (F-037)
5. **Goods-in keeps medicines on sale after their printed expiry.** The expiry box defaults to "Month
   printed", so a pack printed 8 December is sellable to 31 December and is missing from the 30-day
   expiry list. (F-038)
6. **A new pharmacy's approvers are locked out until they set up an authenticator app**, with nothing
   for staff who have no smartphone; five password entries in 15 minutes then lock the whole account.
   This is the default for a new pharmacy. (F-025, F-026)
7. **A second Punjab branch cannot be made able to sell by its owner**, yet stock can be imported into
   it: 187,650 units now sit at a branch that can neither sell nor send them out. Known cause, PR 1920.
   (F-060)
8. **Opening stock is typed twice and can be refused for good.** The medicine import asks for
   quantity, batch, expiry and cost and uses none of them for stock; the second file is refused once the
   branch has made one sale, and expired stock cannot be recorded at all. (F-042, F-040,
   F-039)
9. **What the shop owes suppliers is wrong or invisible.** The books record a delivery at a different
   amount from the supplier's invoice (cost is rounded per tablet), the Dashboard says "No data
   recorded yet" and the aging screen says "Nothing outstanding" while PKR 228,178.68 is owed.
   (F-066, F-067)
10. **Day close tells the owner a third of sales were "voided".** Ordinary quantity changes on a bill
    are counted as voided sales and raise an URGENT warning about staff. (F-006)

Also worth early attention: saving any loyalty setting silently drops the earning rate to 1% (confirmed by a live save)
(F-069); the "Read profit and loss" button does nothing (F-070); a cashier who works
only at the second branch cannot open the Refill program (F-091); any member with a branch can
open the full Inventory screen by typing its address (F-098); the manager is shown Reports and
then refused (F-093).

### What could not be tested, and why

- **Transfer between branches, and selling at the second branch.** Johar Town could not be licensed:
  the only Punjab rule set is provisional (PR 1920), and this container has no file storage, so the
  licence evidence upload fails.
- **A completed controlled-medicine sale.** Stopped by the faults in finding 2 above: the one patient
  who could buy already had an emergency supply on record (a correct refusal), and a new patient cannot
  be given consent. The controlled register was checked as it stood.
- **Printed paper, and one cashier's shift close.** The print window closes by itself in the test
  browser, so only on-screen receipts and the Z-report text were read. There is no control for a
  cashier to end their own shift at this branch, so only the whole-day close was done.
- **Offline counter.** Two of the repository's offline counter tests failed here. The cause was not
  established: this container's browser is a newer build than the one the repository pins, so it may be
  the environment.
- **Counter approvals with authenticator codes.** In the workspace that keeps the default setting
  nobody is allowed to sell, so only set-up, recovery and a purchasing approval were tested there. All
  counter approvals were tested with staff PINs.
- **Card machines, tax, cash shifts, printers, cameras, WhatsApp and SMS.** No card terminal, tax
  profile, print bridge, camera gateway or message provider is set up in this workspace, and cash
  shifts are switched off, so those screens were checked empty or at zero only.
- **Saving settings.** Testers on the screen-by-screen lanes did not save settings, so success and
  error messages after a save were not seen on most settings, accounts and marketing screens. (The
  loyalty fault was confirmed afterwards by a live save, then put back.)
- **Second look.** Every finding was reproduced twice by its tester. An independent second tester then
  re-checked 82 findings from the stock, money and screen lanes: 77 were upheld (39 of them with
  corrections, which are applied here), 3 were already known, 1 was not upheld and 1 needs a save to
  confirm. A usage limit stopped the re-check of the counter, permissions, second-branch and
  authenticator lanes (68 findings) and of most code-reading findings; the lead re-ran or read the code
  for the most serious of those and says so on each ("Lead check").
- **Not looked at:** reduced-motion mode, the full keyboard order of every screen, Urdu and
  right-to-left (on hold), and the platform operator's screens.


## Index of findings

| No. | Severity | Finding |
|---|---|---|
| F-001 | BLOCKS A SALE OR A LEGAL DUTY | A shop with one Pharmacist and one Cashier cannot sell a prescription medicine at all |
| F-002 | BLOCKS A SALE OR A LEGAL DUTY | The pharmacist who rings up a prescription cannot sign it, and cannot reach the "sign it myself" option either |
| F-003 | BLOCKS A SALE OR A LEGAL DUTY | A patient added today can never be given a controlled medicine: nothing in the product records "dispensing consent" |
| F-004 | BLOCKS A SALE OR A LEGAL DUTY | Controlled medicine is refused with one catch-all sentence that hides the real reason (missing CNIC, wrong PIN, wrong prescription) |
| F-005 | BLOCKS A SALE OR A LEGAL DUTY | A signed prescription bill tells the cashier "requires a prescription" again after it is resumed or the page is reloaded |
| F-025 | BLOCKS A SALE OR A LEGAL DUTY | A new approver can do no work at all until an authenticator app is set up, and the screen offers nothing to someone without a smartphone |
| F-026 | BLOCKS A SALE OR A LEGAL DUTY | Five password entries in 15 minutes lock the person out of their whole account, with "Too many attempts. Try later." and no time given |
| F-036 | BLOCKS A SALE OR A LEGAL DUTY | A controlled medicine cannot be put into stock by Procurement or a Manager: the screen says no qualified person exists when five do, and a draft filed without one can never be posted |
| F-060 | BLOCKS A SALE OR A LEGAL DUTY | A second Punjab branch cannot be made able to sell by its owner; 187,650 units sit at a branch that can neither sell nor send stock out |
| F-091 | BLOCKS A SALE OR A LEGAL DUTY | A cashier who works only at the second branch cannot open the Refill program at all |
| F-006 | WRONG MONEY OR STOCK | Day close reports ordinary quantity changes as "voided sales" and raises an URGENT warning about staff |
| F-037 | WRONG MONEY OR STOCK | "Close after reconciliation" on a recall puts the recalled stock straight back on sale; while recalled, the stock is still shown and counted as "Available" |
| F-038 | WRONG MONEY OR STOCK | Goods-in: the expiry box asks for a full date but defaults to "Month printed", so a pack printed "08-Dec-2026" is kept on sale until 31-Dec-2026, while the receipt still reads "expires 08-Dec-2026 (month precision)" |
| F-039 | WRONG MONEY OR STOCK | Stock that has already expired cannot be recorded at opening at all |
| F-066 | WRONG MONEY OR STOCK | The books record a different amount owed for a delivery than the supplier's invoice, because cost is rounded to whole paisa per tablet before it is multiplied back up |
| F-067 | WRONG MONEY OR STOCK | The Dashboard says "No data recorded yet" for what the shop owes suppliers while the books show PKR 228,178.68 owed, and the aging screen says "Nothing outstanding" |
| F-069 | WRONG MONEY OR STOCK | Loyalty: the "How points are earned" choice always starts on "1% of spend", so saving any other loyalty setting quietly changes the earning rate |
| F-007 | CONFUSES | Day close shows an "Expected cash" figure that cannot be worked out from the lines on the screen |
| F-008 | CONFUSES | "Take payment" goes grey after about 30 seconds if the bill is left untouched |
| F-009 | CONFUSES | The Pack / Strip / Unit switch on a bill line disappears when the search box is cleared or the page is reloaded |
| F-010 | CONFUSES | A cashier cannot open the drawer with any cash in it, and the "manager" the screen sends them to cannot do it either |
| F-011 | CONFUSES | The Manager is shown a working-looking Counter and a "Returns & refunds" button, and is refused on both |
| F-012 | CONFUSES | A cashier cannot end their own shift; Day close turns them away with words about "workspace administrator" |
| F-013 | CONFUSES | Pharmacist queue: six buttons with no guidance, "Sign" works with nothing checked, and a signed line stays under "Waiting" |
| F-014 | CONFUSES | If the medicine is added before the patient is chosen, the prescription block never clears |
| F-015 | CONFUSES | A refused prescription or controlled line leaves an empty bill open, and Day close counts it as "unpaid and holding stock" |
| F-016 | CONFUSES | "Open and held bills" does not say what is on each bill |
| F-017 | CONFUSES | A khata sale made a minute ago is already shown as "OVERDUE" |
| F-018 | CONFUSES | A wrong approval PIN is never called wrong |
| F-019 | CONFUSES | The Owner cannot void an abandoned bill that holds a controlled medicine, and is not told who can |
| F-020 | CONFUSES | The Z-report and Day close show one net cash difference, so a short drawer is hidden by another drawer, and a drawer Rs 50 short raises no flag |
| F-021 | CONFUSES | Words on the counter that a shop worker would not understand, and code words shown to staff |
| F-024 | CONFUSES | The counter opens as a working till for people who cannot sell |
| F-027 | CONFUSES | Refreshing the page during set-up quietly changes the key, so the code from the phone is refused with no explanation |
| F-028 | CONFUSES | Every refused code gets the same message, so a phone with the wrong time can never find out why |
| F-029 | CONFUSES | The recovery codes are lost for good if the tab is closed on the last step, and there is no way to see them again or get new ones |
| F-030 | CONFUSES | Settings offers an administrator a "Reset" button for their own authenticator, takes the password, then refuses: "Ask the owner to reset your approval authenticator." |
| F-031 | CONFUSES | Screens still say "PIN" while they need the 6-digit app code (grouped; likely covered by PR 2442/2377) |
| F-032 | CONFUSES | On the direct purchase form the approver's code is asked for in the middle of a long form, so it has usually expired by the time the form is sent |
| F-033 | CONFUSES | Two different "authenticator" set-ups sit side by side in Settings and nothing says they are separate |
| F-034 | CONFUSES | Setting up on the phone itself: the QR code cannot be scanned and the 32-letter key has no Copy button |
| F-035 | CONFUSES | After a direct purchase is saved, the form stays filled in with the purchase just saved, the approver's code included |
| F-040 | CONFUSES | Opening stock cannot be imported for a branch that has already made even one sale, and the screen only says so after the whole file has been uploaded and mapped |
| F-041 | CONFUSES | The opening stock file is refused if "Cost per tablet/unit" has more than 2 decimal places, although a tablet's cost almost always does |
| F-042 | CONFUSES | The medicine import asks for opening quantity, batch, expiry and purchase price, then uses none of them for stock: the owner must type the same things again in a second file, in different units |
| F-043 | CONFUSES | After the imported medicines were created, the Medicine catalogue page still says they are "waiting for review ... not in the medicine catalogue ... cannot be sold", every row says "Not reviewed yet", and five columns say "Not supplied as text" |
| F-044 | CONFUSES | "Imported stock" page says "Unknown" for every quantity the owner supplied and prints database IDs |
| F-045 | CONFUSES | The "Medicine catalogue" screen never shows the catalogue, and the only change it offers for an existing medicine is a new name |
| F-046 | CONFUSES | Direct purchase: leaving "Receive into" empty gives "Stock location id: Too small: expected string to have >=1 characters" |
| F-047 | CONFUSES | Direct purchase with a blank batch number or a blank expiry answers "Could not confirm the outcome. Reload this page and check the record before retrying." |
| F-048 | CONFUSES | The Inventory screen answers every action with the same two sentences, so staff never learn why something was refused |
| F-049 | CONFUSES | The person approving a stock count cannot see which medicine it is, who counted, or whether stock is short or over |
| F-050 | CONFUSES | There is no way to put a suspect lot on hold unless it is close to expiry or the owner issues a formal recall |
| F-051 | CONFUSES | Purchasing > Reorder says "Nothing to reorder - No medicine is running short" while 277 medicines with a reorder level have no stock at all |
| F-052 | CONFUSES | Stock transfer between branches is refused because Johar Town has no licence recorded, and the message does not say which branch or where to fix it |
| F-053 | CONFUSES | Price screen says "Conversion unavailable" and "Not set / UNIT" for every boxed medicine |
| F-054 | CONFUSES | On a phone, the stock count and write-off forms on Inventory run off the right edge of their card and the screen |
| F-055 | CONFUSES | Lists and dropdowns that become very long with real data, with no search and no pages |
| F-056 | CONFUSES | Purchasing asks "Choose a branch" again every time you change tab; four different branch pickers across these screens |
| F-057 | CONFUSES | Inventory still offers a working "Allocate transfer" form while the Transfers screen says branch transfers are switched off |
| F-058 | CONFUSES | Expiry board treats opening stock as a distributor called "OPENING" and pre-fills a return to an unrelated supplier |
| F-059 | CONFUSES | Reports: the "Expiry and supplier-return advisor" lists every batch one under another with no paging, so the page is about 100 phone screens long and "Available reports" is buried under it |
| F-061 | CONFUSES | Pressing "Save this version" with no licence evidence looks as if nothing happened |
| F-062 | CONFUSES | When the licence file fails to upload, the real reason is hidden behind an older message |
| F-063 | CONFUSES | The counter tells the cashier to ask "your owner or manager", but a manager cannot open that screen and the owner cannot finish it |
| F-064 | CONFUSES | The owner's screens do not agree about Johar Town: two say it cannot trade, the home page says the pharmacy "can sell now", the rest say nothing |
| F-065 | CONFUSES | Questions on the licence form that an owner cannot answer with confidence |
| F-068 | CONFUSES | Finance cannot show what the stock is worth today: its stock value stops at midnight this morning |
| F-070 | CONFUSES | Profit and loss: the "Read profit and loss" button does nothing, so the owner cannot change the dates or the branch (the same on Finance "Read statements") |
| F-071 | CONFUSES | The Dashboard and Inventory round money to whole rupees, so they do not match Reports and the accounts |
| F-072 | CONFUSES | After the day is reopened, Dashboard and Reports still show the earlier close's shortage "PKR 1 short" as final, while Day close says "Awaiting count" |
| F-073 | CONFUSES | "Cash" means four different amounts on four screens for the same day |
| F-074 | CONFUSES | "Sales" on Reports and "Sales revenue" in Finance differ by the day's refunds, and no screen shows gross, discounts, refunds, net and the number of bills together |
| F-075 | CONFUSES | Several money screens leave today out when they open, so they show nothing or zeros beside screens that show today's sales |
| F-076 | CONFUSES | Balance sheet never says which branch it is for, and has no way to change branch |
| F-077 | CONFUSES | Cash flow says "Choose an active branch" while a branch is already chosen |
| F-078 | CONFUSES | Fiscal exception screen asks the owner to type an internal "branch ID", and answers "Access denied" if they type the branch name |
| F-079 | CONFUSES | Journal entry lookup shows money in paisa: Rs 300.00 appears as "30000" |
| F-080 | CONFUSES | Finance is one page 16 screens long, and the branch switch for its reports is 11 screens down |
| F-081 | CONFUSES | No statement can cover more than 92 days, so there is no yearly profit and loss |
| F-082 | CONFUSES | "Download account entries" says "Some entries are missing" when it only means there is a second page |
| F-083 | CONFUSES | General journal vouchers: the empty screen points to "voucher commands" that are not on the screen |
| F-084 | CONFUSES | Tax profile asks for the rate as "Rate (0–1)" |
| F-088 | CONFUSES | The auditor is shown the cost value of expiring stock on the Dashboard and Reports but not on Inventory |
| F-090 | CONFUSES | With "All available" branches chosen, stock alerts read "Not calculated yet" although Gulberg alone shows 286 |
| F-092 | CONFUSES | Customer orders opens on another branch and shows that branch's stock and prices |
| F-093 | CONFUSES | Manager is shown "Reports & Insights" in the menu, is told managers get reports, and is then refused |
| F-094 | CONFUSES | Purchasing tab "Returns & claims" is always shown but refuses Manager and Procurement |
| F-095 | CONFUSES | Inventory page shows links and forms that the server refuses for the role looking at it |
| F-096 | CONFUSES | Reports button "Repeat purchasing" is shown to Finance, Auditor and Owner / Operator and refuses all three |
| F-097 | CONFUSES | The Auditor has no audit log |
| F-098 | CONFUSES | Any member with a branch can open Inventory and the Expiry board by typing the address, with every stock form switched on |
| F-099 | CONFUSES | Goods in offers Procurement a branch they are not assigned to, then shows a load failure |
| F-100 | CONFUSES | "Imported stock" lists the whole workspace's import rows to any signed-in member |
| F-101 | CONFUSES | Manager holds "Handle customer orders" but has no way to reach Customer orders |
| F-102 | CONFUSES | Role access panel says one thing, the screens another |
| F-103 | CONFUSES | "Pharmacist and cashier" (the one-person-shop role) has no Procedures |
| F-105 | CONFUSES | Words and codes a shop owner would not understand, on most screens |
| F-106 | CONFUSES | "You cannot open this" is said about thirty different ways; some refused screens show a normal form and say nothing; none offers a way back |
| F-108 | CONFUSES | Onboarding says "BLOCKED: Activation is refused" and, on the next line, "It can sell now" |
| F-109 | CONFUSES | Cameras: the owner is told "an administrator" must set up "a supported gateway" and is given nothing to press |
| F-110 | CONFUSES | Notifications panel does not close with Escape or by clicking the page |
| F-111 | CONFUSES | Times are shown in UTC on two screens, five hours off the shop's clock |
| F-022 | COSMETIC | Keyboard and touch notes on the counter (design contract sections 6 and 9) |
| F-023 | COSMETIC | Small wording and layout slips |
| F-085 | COSMETIC | Finance's "Balance sheet" button does not look like a button |
| F-086 | COSMETIC | On a phone the money columns of the statements are off-screen |
| F-087 | COSMETIC | The cash coverage CSV gives amounts in paisa under technical column names |
| F-089 | COSMETIC | Day close for an earlier date warns about today's unpaid bills |
| F-104 | COSMETIC | Staff profile pages in a pharmacy show agency words |
| F-107 | COSMETIC | While a pharmacy screen is loading on a slow connection it shows the title "Onboarding" and "Loading your setup steps", whatever screen was asked for |
| F-112 | COSMETIC | Money, dates and quantities are written differently from screen to screen |
| F-113 | COSMETIC | The same screen has different names in the menu, the path line and the page title; some path lines show raw address words |
| F-114 | COSMETIC | Many buttons and boxes are smaller than the 44 px the Studio contract asks for (section 6) |
| F-115 | COSMETIC | Small layout slips against the Studio contract |

## Findings: selling at the counter (the trading day)

Branch Gulberg, roles cashier, pharmacist, pharmacist and cashier, manager and owner. Approvals here used a staff PIN.

### F-001. A shop with one Pharmacist and one Cashier cannot sell a prescription medicine at all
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-002. The pharmacist who rings up a prescription cannot sign it, and cannot reach the "sign it myself" option either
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-003. A patient added today can never be given a controlled medicine: nothing in the product records "dispensing consent"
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: the lead searched the code: the server procedure that records consent (src/server/routers/pharmacy-prescriptions.ts:361, recordConsent) is not called from any screen or component.

### F-004. Controlled medicine is refused with one catch-all sentence that hides the real reason (missing CNIC, wrong PIN, wrong prescription)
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-005. A signed prescription bill tells the cashier "requires a prescription" again after it is resumed or the page is reloaded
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-006. Day close reports ordinary quantity changes as "voided sales" and raises an URGENT warning about staff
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-007. Day close shows an "Expected cash" figure that cannot be worked out from the lines on the screen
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-008. "Take payment" goes grey after about 30 seconds if the bill is left untouched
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-009. The Pack / Strip / Unit switch on a bill line disappears when the search box is cleared or the page is reloaded
- Severity: CONFUSES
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-010. A cashier cannot open the drawer with any cash in it, and the "manager" the screen sends them to cannot do it either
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-011. The Manager is shown a working-looking Counter and a "Returns & refunds" button, and is refused on both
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-012. A cashier cannot end their own shift; Day close turns them away with words about "workspace administrator"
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-013. Pharmacist queue: six buttons with no guidance, "Sign" works with nothing checked, and a signed line stays under "Waiting"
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-014. If the medicine is added before the patient is chosen, the prescription block never clears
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-015. A refused prescription or controlled line leaves an empty bill open, and Day close counts it as "unpaid and holding stock"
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-016. "Open and held bills" does not say what is on each bill
- Severity: CONFUSES
- Role, screen, size, theme: Cashier, Pharmacist and cashier; Counter, Open bills; 1440x900; light
- Steps: 1. Press Open bills when several bills are open.
- What happened: each row reads like "Opened 30 Nov, 23:47 by Counter Gate Admin · 1 line · 1 unit held · 15.00". Two rows were identical. No medicine name, no patient or customer, no counter name. The cashier has to resume bills one by one to find the pharmacist's bill. The times are in the computer's own time zone (the test browser showed 23:47 on 30 Nov for a bill opened at 04:47 on 1 Dec Karachi time), while receipts and Day close use Karachi time.
- What should have happened: show the first medicine names and the patient or customer on each row, and use the shop's time everywhere.
- Screenshot: screenshots/trade-open-bills-no-medicine-names-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx (open bills dialog) (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-017. A khata sale made a minute ago is already shown as "OVERDUE"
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: the lead read the cause: src/server/routers/pharmacy-sales.ts:2801 sets the due date to the sale's own business date, and src/lib/pharmacy/family-khata.ts:740 calls a charge overdue once that moment has passed. The code audit found the same independently.

### F-018. A wrong approval PIN is never called wrong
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-019. The Owner cannot void an abandoned bill that holds a controlled medicine, and is not told who can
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-020. The Z-report and Day close show one net cash difference, so a short drawer is hidden by another drawer, and a drawer Rs 50 short raises no flag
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-021. Words on the counter that a shop worker would not understand, and code words shown to staff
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-022. Keyboard and touch notes on the counter (design contract sections 6 and 9)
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
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-023. Small wording and layout slips
- Severity: COSMETIC
- Role, screen, size, theme: Cashier; Counter; 1440x900; light
- What happened (each seen at least twice): "Rack STORE-1 1 units" and "1 notes to pass on" (should be "1 unit", "1 note"); line text "Tablet · tablet · 1 tablet @ 2.50" repeats the form; the receipt says "unit: 3 × 2.50" for tablets and prints "Tendered 100.00" and "Cash received 100.00" as two lines while the bill panel beside it says "Tendered 32.50"; every receipt line, also for over-the-counter medicine on a paid receipt, carries a greyed "Print Rx labels · 50 × 30 mm" button and a hint; the field labels "Opening cash" and "Find account" sit on top of the field's border.
- Screenshot: screenshots/trade-receipt-preview-rx-label-hint-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-receipt-view.tsx, counter-cart.tsx, counter-open-drawer-step.tsx (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-024. The counter opens as a working till for people who cannot sell
- Severity: CONFUSES
- Role, screen: procurement, inventory (checked by typing); manager, finance, auditor (screen seen, typing not tried); /pharmacy/counter; 1440x900 light
- Steps: 1. Sign in as qa.procurement. 2. Type /pharmacy/counter. 3. Type "Fathom" in the search box (do not press Enter).
- What happened: the whole counter is drawn: branch, "Start a bill", Open bills, Returns, Customer orders, Voucher, Discount, Hold, Resume, Void. The only hint is a small grey line "Payments are taken by counter staff." After typing, a red line says "You do not have permission for this action." with the buttons "Retry search" and "Capture as unfulfilled demand". Retrying can never work.
- Should be: one panel on arrival: "You do not have counter access. Ask the owner."
- Screenshots: perm-procurement-counter-opens-without-counter-access-1440-light.png, perm-auditor-counter-by-address-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:1790 (the hint line); the page has no access gate, src/app/(app)/pharmacy/counter/page.tsx (GUESS)
- Reproduced twice: yes (procurement twice, inventory once)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## Findings: approvals with authenticator codes (the default for a new pharmacy)

Tested in a second synthetic workspace that keeps the default setting, because the main test workspace uses staff PINs.

### F-025. A new approver can do no work at all until an authenticator app is set up, and the screen offers nothing to someone without a smartphone
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Rabia Receiver and Adnan Approver, /approval-authenticator-setup (every other address sends them back to it), 1440x900 light and 375x812 dark
- Steps: 1. Sign in as receiver@ph-pur.test in a pharmacy where the authenticator switch is at its default (ON). 2. Try to open Dashboard, Sell (/pharmacy/counter), Goods in (/pharmacy/purchasing/receiving), Stock (/pharmacy/inventory), Settings, Team.
- What happened: every address goes to one screen, "Set up your authenticator app". The only buttons are "Continue" and "Sign out". Nothing can be sold, received or even looked at. The text says "Your account opens once the app is set up." It does not say what to do if the person has no smartphone, has a phone with no room or no data to install an app, or left the phone at home. There is no "ask your owner" line, no help link, and no contact. It does not show whose account this is or which pharmacy (no name, no email, no pharmacy name, no logo), and it does not say how long set-up takes.
- What should have happened: one line telling the person who to ask when they cannot install an app (the owner can switch the pharmacy to PINs), plus the signed-in name and the pharmacy name. Consider letting the person keep doing ordinary work that needs no approval (in this workspace receiving a purchase order needs none, see "What worked") and asking for the app only when they first approve something.
- Note: the repository's own purchasing browser test stops at this screen for the same reason.
- Screenshot: screenshots/authcode-setup-first-screen-375-dark.png
- Likely file and line: src/app/approval-authenticator-setup/page.tsx:31-51; the rule is src/lib/approval-authenticator-gate.ts:118-142 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver and approver, two separate browsers)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: the lead saw this screen independently: it is what stopped the repository's own purchasing browser test (see "What was run").

### F-026. Five password entries in 15 minutes lock the person out of their whole account, with "Too many attempts. Try later." and no time given
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Adnan Approver, /settings then /approval-authenticator-setup, 1440x900 light
- Steps (what a manager who lost a phone would do): 1. Set up the app (password entry 1; a page refresh during set-up costs another, see finding 3). 2. Later open Settings, "Lost your phone? Use a recovery code". 3. Type a recovery code with a typing mistake, with the right password: "That recovery code is not valid or has already been used." 4. Type it as it might be copied from paper, in capitals with a space in place of the dash: same refusal. 5. Type it exactly: accepted, the app is removed and the person is sent to "Set up your authenticator app". 6. Enter the password and press Continue.
- What happened: "Too many attempts. Try later." Every later try gave the same line (I tried at 01:04, 01:05 and 01:08 UTC). Because the account is closed until the app is set up (finding 1), the person can do nothing at all: not approve, not receive, not even open Settings. The message does not say how long to wait (the code says 15 minutes from the first entry) and correct passwords count towards the limit just like wrong ones.
- What should have happened: a correct password should not use up attempts; the message should say when to try again ("Try again after 6:11 AM"); and a person who has just used a recovery code should not be shut out of the set-up that the recovery code exists for.
- Screenshot: screenshots/authcode-setup-too-many-attempts-1440-light.png
- Likely file and line: src/lib/password-reauthentication.ts:24-25 (limit of 5 per 15 minutes counted before the password is checked) and src/server/routers/approval-authenticator.ts:87-89 (the message) (CONFIRMED by reading the code)
- Reproduced twice: yes (three separate page loads over four minutes all refused)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-027. Refreshing the page during set-up quietly changes the key, so the code from the phone is refused with no explanation
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup, 1440x900 light and 375x812 dark
- Steps: 1. Enter the password, press Continue: the QR code and "Setup key" appear. 2. Add the account in the phone app. 3. The page is refreshed (or the browser tab is reopened, or the phone screen locks and the page reloads). 4. The screen is back at "Your current password". Enter it again. 5. Type the 6-digit code the phone shows.
- What happened: "That code is incorrect. Try again." every time. The screen made a new key at step 4 and the phone still holds the old one. Nothing says the key changed or that the old entry in the app must be deleted and the new QR scanned. The person now also has a dead entry in their app with the same name as the working one.
- What should have happened: keep the same key until set-up is finished, or say plainly "This is a new key. Remove the earlier entry from your app and scan this one."
- Screenshot: screenshots/authcode-setup-old-key-refused-375-dark.png
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:30 (the step is kept only in the page's memory) and src/server/routers/approval-authenticator.ts:240-290 (GUESS for the exact line that makes a new key each time)
- Reproduced twice: yes (receiver, then approver)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-028. Every refused code gets the same message, so a phone with the wrong time can never find out why
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup; receiver, /pharmacy/purchasing/receiving (direct purchase)
- Steps: at the set-up step "6-digit code from your app" I typed, one after another: a wrong code (000000), a code 5 minutes old, a code 90 seconds ahead (what a phone whose clock runs fast shows), and a code from the earlier key (finding 3).
- What happened: all four gave "That code is incorrect. Try again." A code up to one step old (30 to 59 seconds) is accepted, which is good. Nothing on the screen mentions the phone's clock. A phone whose time is off by more than about a minute will be refused for ever and the person cannot tell why. On the direct purchase form the same situation gives "An authorized approver must enter a valid PIN." (see finding 7). One more case found: the code a person uses to finish set-up is spent by the set-up itself, so if a colleague asks for an approval straight away and is given the code still showing on the phone, it is refused with that same PIN line (seen at 01:12 UTC, right after Adnan set up again; the next code, 30 seconds later, worked). Each code works once, and nothing on any screen says so.
- What should have happened: after a refusal, add one line: "Codes change every 30 seconds. Wait for a new one. If it keeps failing, set your phone's date and time to automatic."
- Screenshot: screenshots/authcode-setup-old-key-refused-375-dark.png (same message)
- Likely file and line: src/server/routers/approval-authenticator.ts:323 (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-029. The recovery codes are lost for good if the tab is closed on the last step, and there is no way to see them again or get new ones
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup (last step) and /settings, 1440x900 light
- Steps: 1. Finish set-up up to "Save your recovery codes" (10 codes, shown as xxxxx-xxxxx). 2. Do NOT tick "I have saved my recovery codes"; close the tab or type another address. 3. Open the workspace again, go to Settings.
- What happened: the workspace opens normally (the tick box is not enforced once the tab is gone). Settings says "10 recovery codes left." and offers only "Lost your phone? Use a recovery code". There is no button to show the codes again or to make new ones, and the last step has no Copy, Print or Download button. A person who lost the codes only finds out on the day the phone is lost. Then the only way is "ask the owner or an administrator to reset it"; an administrator cannot reset themselves (finding 6).
- What should have happened: a "Make new recovery codes" button in Settings (asking for the password or a code), and Copy / Print on the last step.
- Screenshot: screenshots/authcode-setup-recovery-codes-375-dark.png and authcode-settings-no-way-to-see-recovery-codes-1440-light.png
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:170-211 and src/app/(app)/settings/approval-authenticator-section.tsx:449-484 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver, then approver)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-030. Settings offers an administrator a "Reset" button for their own authenticator, takes the password, then refuses: "Ask the owner to reset your approval authenticator."
- Severity: CONFUSES
- Role, screen: Rabia Receiver (Admin), /settings, card "Authenticator for approvals", 1440x900 light
- Steps: 1. Under "Reset a member's authenticator" the only name listed is her own, with a "Reset" button. 2. Press Reset, enter the password, press "Confirm reset".
- What happened: "Ask the owner to reset your approval authenticator." The button was offered for something that is never allowed, and the password entry counted towards the limit in finding 2. In this workspace nobody is the owner, so there is no one to ask.
- What should have happened: do not list the signed-in person, or show the line "Only the owner can reset yours" in place of the button.
- Screenshot: screenshots/authcode-settings-reset-self-refused-1440-light.png
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:533-620 and src/lib/approval-authenticator.ts:298 (CONFIRMED by reading the code)
- Reproduced twice: yes (two separate visits to Settings)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-031. Screens still say "PIN" while they need the 6-digit app code (grouped; likely covered by PR 2442/2377)
- Severity: CONFUSES
- Role, screen: Rabia Receiver, 1440x900 light. Seen on screen in this authenticator pharmacy:
  - /pharmacy/purchasing/receiving, "Direct purchase — no purchase order": field label "Approver PIN" and hint "The approver must enter their PIN." Typing the approver's current 6-digit app code in this field WORKS; a real PIN cannot exist here.
  - Same form, a code that had rolled over (95 seconds old), and the same code used a second time: "An authorized approver must enter a valid PIN." Nothing says the code expired or that each code works once.
  - Same page, draft direct purchase panel: field "Direct purchase approver PIN (existing drafts)" with hint "Required if this draft predates verified approval. The recorded approver must enter their PIN." It is shown on a draft that was approved a minute earlier, and posting works with the field left empty; the receiver cannot tell whether it is needed.
  - /pharmacy/inventory, "Adjustments and write-off custody": label "Witness PIN" and "The witness enters their own PIN here. Only colleagues assigned to this branch with a PIN can witness." (Adnan is listed as a witness although he has no PIN and, at that moment, no app either.)
  - /settings, card "Authenticator for approvals", after set-up: "Your PIN is no longer accepted for approvals." shown to people who never had a PIN.
  - /team, "What Adnan Approver can do": the phrase "authenticator code (or PIN, if the owner turned the authenticator off)" is repeated about 45 times in one panel of 27,000 characters; three lines still say PIN only: "an over or short above the owner's limit needs the PIN of another manager or owner", "approve another person's shift's over or short above the owner's limit with their PIN", "authorize or withdraw a supplier and set their purchase-approval PIN".
  - Not seen on screen, read in the code: /pharmacy/purchasing/orders "Owner PIN" with hint "Sole active owners may approve with PIN reauthentication." (orders/page.tsx:1361-1368); "A controlled medicine needs the qualified person named on the receipt to enter their PIN" (purchasing/_lib/console.ts:141); "Witness PIN" on the branch transfer receive form (src/components/pharmacy/inventory/transfers/transfer-receive-form.tsx:81).
- What should have happened: each label and message should name the thing this pharmacy uses ("Approver's 6-digit code from their app"), as /pharmacy/purchasing/returns already does (it picks "approval code" or "PIN" from the pharmacy's setting).
- Screenshot: screenshots/authcode-direct-purchase-approver-pin-label-1440-light.png, authcode-direct-purchase-stale-code-message-1440-light.png, authcode-direct-purchase-draft-pin-field-1440-light.png, authcode-inventory-witness-pin-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1276, 1287, 1876-1882; src/lib/pharmacy/purchase-approval.ts:21; src/app/(app)/pharmacy/inventory/page.tsx:1263; src/app/(app)/settings/approval-authenticator-section.tsx:151; src/lib/abac/pharmacy-sub-roles.ts (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-032. On the direct purchase form the approver's code is asked for in the middle of a long form, so it has usually expired by the time the form is sent
- Severity: CONFUSES
- Role, screen: Rabia Receiver, /pharmacy/purchasing/receiving, "Direct purchase — no purchase order", 1440x900 light
- Steps: 1. Fill the form from top to bottom: reference, supplier, invoice number and dates, warranty, reason, "Approved by" = Adnan Approver, "Approver PIN" = the code Adnan reads out. 2. Carry on down the form: choose the medicine, then batch, expiry, precision, MRP, packs, price, shelf (eight more fields below the code). 3. Press "File direct purchase (draft)". I simulated a person who takes a minute and a half over step 2 by entering a code 95 seconds old.
- What happened: refused with "An authorized approver must enter a valid PIN." The page jumps back up to the red "Approver PIN" box, but the message itself is printed under the "File direct purchase (draft)" button about a thousand pixels lower, out of sight. The filled-in fields are kept (good), including the dead code. The approver has to be asked for a new code.
- What should have happened: ask for the code last, next to the button (or in a small box after pressing the button), show the refusal next to the code box, clear the dead code, and say "That code has expired, ask for the current one."
- Screenshot: screenshots/authcode-direct-purchase-stale-code-1440-light.png (the jump to the red box, no message in view) and authcode-direct-purchase-stale-code-message-1440-light.png (where the message is)
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1286-1294 (field placed before the line capture) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-033. Two different "authenticator" set-ups sit side by side in Settings and nothing says they are separate
- Severity: CONFUSES
- Role, screen: receiver and approver, /settings, 1440x900 light
- Steps: 1. Finish the forced set-up. 2. Open Settings.
- What happened: the card "Two-Factor Authentication" ("enter a code from an app on your phone along with your password") shows a button "Enable two-factor authentication" as if nothing had been set up, right beside "Authenticator for approvals: SET UP". A person who has just scanned a QR code is asked to do what looks like the same thing again. If they do, their app holds two entries for the same pharmacy and they must know which code goes where.
- What should have happened: one sentence on each card saying what it is for ("for signing in" / "for approving refunds and discounts") and that they are separate; or one app entry for both.
- Screenshot: screenshots/authcode-settings-two-authenticators-1440-light.png
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:111-125 and the two-factor card on the same page (GUESS for the second file)
- Reproduced twice: yes (both people)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-034. Setting up on the phone itself: the QR code cannot be scanned and the 32-letter key has no Copy button
- Severity: CONFUSES
- Role, screen: Adnan Approver, /approval-authenticator-setup step 2, 375x812 dark
- Steps: 1. Sign in on the phone (the only device many shop staff have). 2. Enter the password, Continue.
- What happened: the instructions say "Scan this QR code, or add an account with the setup key below." A phone cannot scan its own screen. The key is 32 letters and digits in one unbroken line of 12-pixel type, with no Copy button and no "Open in authenticator app" link; it has to be selected by a long press or copied by hand, and a refresh on the way back from the app changes it (finding 3). The instructions name Google Authenticator and Microsoft Authenticator but do not say where to get them or that they are free.
- What should have happened: a Copy button, the key shown in groups of four, and on a phone a button that opens the authenticator app directly.
- Screenshot: screenshots/authcode-setup-scan-step-375-dark.png (QR and key blurred by me)
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:131-141 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver at 1440, approver at 375)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-035. After a direct purchase is saved, the form stays filled in with the purchase just saved, the approver's code included
- Severity: CONFUSES
- Role, screen: Rabia Receiver, /pharmacy/purchasing/receiving, "Direct purchase — no purchase order", 1440x900 light
- Steps: 1. Fill the direct purchase form and press "File direct purchase (draft)". 2. The green line "Direct purchase DP-QA-AUTH-1 drafted with a recorded bypass…" appears at the top. 3. Scroll down to the form.
- What happened: reference, invoice number, batch and the six characters in "Approver PIN" are all still in the boxes. A second press tries to file the same purchase again; a receiver starting the next purchase must overwrite every box and may leave the previous invoice number or batch in place. Same family as DEV-1069 (substitution form), on a different form.
- What should have happened: an empty form after a successful save.
- Screenshot: none in docs (the values were read from the boxes by the script)
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1200-1300 (GUESS)
- Reproduced twice: yes (DP-QA-AUTH-1 and DP-QA-AUTH-2)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## Findings: stock (opening stock, goods-in, counts, recalls, expiry, transfers, second branch)

### F-036. A controlled medicine cannot be put into stock by Procurement or a Manager: the screen says no qualified person exists when five do, and a draft filed without one can never be posted
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: procurement and manager, /pharmacy/purchasing/receiving?branch=branch_pharmacy_counter_e2e, 1440x900, light
- Steps: 1. As procurement open Purchasing > Goods in > Gulberg. 2. Direct purchase: reference DP-QA-CTRL, supplier QA South Distributors, invoice INV-QA-S-0006, warranty text, reason, approver QA Manager + PIN, line 1 "Qavex Injection 5mg - BOX", batch QB0007, expiry 2027-08-28, exact day, MRP 299.00, 4 packs, 224.25, Receive into Front store. Leave "Qualified person" on "Not a controlled medicine". 3. "File direct purchase (draft)". 4. "View saved record", then "Post into stock".
- What happened: step 3 is accepted ("drafted with a recorded bypass") although the line is a controlled medicine and no qualified person was chosen. At step 4 the panel shows "Qualified person PIN: No other active user with a dispensing PIN can witness this receipt." with a bare PIN box. Posting answers "PIN is required."; with the pharmacist's PIN it answers "A different qualified person must enter their PIN." The draft has no edit or delete action, so it stays in "Draft receipts 1" for ever.
- Second part: I filed it again as DP-QA-CTRL2 with "Qualified person" = QA Pharmacist. As procurement and as manager the posting panel still says "No other active user with a dispensing PIN can witness this receipt." and refuses the pharmacist's PIN. Only when the OWNER opens the same draft does a "Qualified person PIN" list appear (QA Pharmacist); the owner then posted it with the pharmacist's PIN (stock +20, one controlled register entry written).
- What should have happened: refuse the draft at step 3 with "choose the qualified person"; let whoever receives goods pick the qualified person at posting; if the list cannot be loaded say so instead of "no other active user"; allow a draft to be corrected or cancelled.
- Screenshot: screenshots/stock-controlled-receipt-draft-cannot-be-posted-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:281-291 (the list of witnesses fails to load for these roles and is silently replaced by an empty list) and :1850 (empty-list wording) (CONFIRMED by reading the code); src/lib/pharmacy/goods-receipt.ts:153-158 (CONFIRMED)
- Reproduced twice: yes (DP-QA-CTRL and DP-QA-CTRL2; procurement and manager)
- Re-check by a second tester: Confirmed. Opened draft DP-QA-CTRL as procurement and as manager: "Qualified person PIN — No other active user with a dispensing PIN can witness this receipt." with a bare PIN box, exactly as quoted; the draft form on the same page lists five qualified people. SQL: DP-QA-CTRL is DRAFT with no qualified person and a controlled line; DP-QA-CTRL2 POSTED with user_qa_pharmacist. No edit/discard action exists for a draft receipt (code search). Cause is firmer than the tester's guess: src/server/routers/pharmacy-purchasing.ts:2194-2236 refuses the witness list to anyone without safety or dispense access, and returns an empty list when the draft names no qualified person (so DP-QA-CTRL cannot be posted by anyone, owner included); page.tsx:280-291 swallows the refusal; :1850 has only the "No other active user" wording (the reversal form at :1910 has a proper "could not load" message, the posting form does not). goods-receipt.ts:153-158 correct. Not re-seen: the DP-QA-CTRL2 panel as procurement/manager (it is posted now) and the two PIN refusals (pressing Post is not allowed to me).

### F-037. "Close after reconciliation" on a recall puts the recalled stock straight back on sale; while recalled, the stock is still shown and counted as "Available"
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, /pharmacy/inventory?branch=branch_pharmacy_counter_e2e, section "Recalls and quarantine", 1440x900, light
- Steps: 1. Manufacturing batch "Mirola Injection 5mg - batch QB0021", reference QA-HOLD-0001, a reason, "Issue recall and block stock". 2. Look at the lot in "Lots by earliest expiry" and at the four figures at the top. 3. "Acknowledge branch". 4. "Close after reconciliation".
- What happened: after step 1 the lot still carries the grey "AVAILABLE" pill and "17 boxes (85 units)"; the only sign is the small grey text "Batch is recalled." under a greyed "Break pack" button. "Available units" still includes the 85 units and "Held units" stays 0 (SQL: the 85 units stay AVAILABLE in Front store; the batch is marked RECALLED, which is what stops the counter by code: src/lib/pharmacy/counter.ts:460, not checked at the counter because I may not open a shift). After step 4 (with only "1/2 branches acknowledged") the batch is ACTIVE again and all 85 units are sellable. Nothing asked what happened to the recalled packs (returned, destroyed, written off).
- What should have happened: recalled units should leave "Available" (show under Held units, red status), and closing a recall should not make the remaining stock sellable without a recorded decision for those units.
- Screenshot: screenshots/stock-recalled-batch-still-available-1440-light.png
- Likely file and line: src/lib/pharmacy/inventory-operations.ts:1493-1498 (closing sets the batch back to ACTIVE) (CONFIRMED); the lot row wording in src/app/(app)/pharmacy/inventory/page.tsx (GUESS)
- Reproduced twice: yes (QB0021, then QA-HOLD-0002 on Mirola Cream QB0019: RECALLED/AVAILABLE 39, then ACTIVE/AVAILABLE 39 after close)
- Re-check by a second tester: Confirmed, with a correction. Not re-seen live (both recalls are closed; issuing one is a write). Confirmed by code and SQL: createRecall (inventory-operations.ts:1286-1300) only marks the batch RECALLED and moves no stock; the Inventory page shows the balance's own status pill and sums every AVAILABLE balance into "Available units" whatever the batch state (inventory/page.tsx:424, :459, :806; "Batch is recalled." at :839-840); closeRecall sets the batch back to ACTIVE at inventory-operations.ts:1494-1498. SQL: QB0021 and QB0019 are ACTIVE, AVAILABLE 85 and 39, and each lot has only its RECEIPT movement, so neither recall nor close moved a unit. Correction: "1/2 branches acknowledged" is not a bypass; the code requires every branch that holds the batch to acknowledge (only Gulberg held it), the screen's denominator simply counts all branches. To see it live: owner issues a recall on one batch, then look at the lot pill and the four top figures before and after "Close after reconciliation".

### F-038. Goods-in: the expiry box asks for a full date but defaults to "Month printed", so a pack printed "08-Dec-2026" is kept on sale until 31-Dec-2026, while the receipt still reads "expires 08-Dec-2026 (month precision)"
- Severity: WRONG MONEY OR STOCK
- Role, screen: procurement, /pharmacy/purchasing/receiving (direct purchase and purchase-order receipt), 1440x900, light
- Steps: 1. In a goods-in line type Printed expiry 08-12-2026 and leave "Expiry precision" on its default "Month printed (e.g. 06/2027)". 2. File and post. 3. Read the receipt panel, then Stock > Inventory, then Stock > Expiry.
- What happened: receipt panel: "Batch QB0001 - expires 08-Dec-2026 (month precision)". Inventory and the expiry board: "Expires 31-Dec-2026 ... Within 60 days - 31 days left"; "Expires within 30 days: 0 units". SQL: batch expiry stored as end of December. Two screens give two different expiry dates for the same batch, and the pack that really expires in 7 days is not in the 30-day list.
- What should have happened: when "Month printed" is chosen ask for month and year only; if a day is typed, keep the day; show one expiry everywhere.
- Screenshot: screenshots/stock-goods-in-month-precision-shows-day-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1773 (display) and the "Expiry precision" default near :1551 (CONFIRMED by reading the code)
- Reproduced twice: yes (19 lines of DP-QA-0001; again on reload of the receipt and on the expiry board)
- Re-check by a second tester: Confirmed. Seen as procurement on DP-QA-0001: "Batch QB0001 · expires 08-Dec-2026 (month precision)". Inventory screen (manager): same lot "31-Dec-2026"; "EXPIRES WITHIN 30 DAYS 0 units", 60 days 1,060, 90 days 1,870. SQL: line printedExpiry 2026-12-08, precision MONTH, batch expiresAt 2026-12-31 19:00 UTC (end of December, Karachi). Form: "Printed expiry" is a date box and "Expiry precision" starts on "Month printed (e.g. 06/2027)" (read from the page; page.tsx:1550-1559; display at :1773). Both file references right.

### F-039. Stock that has already expired cannot be recorded at opening at all
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, /pharmacy/inventory/import
- Steps: dry-run opening-b1-a.csv; rows with Expiry 2026-11-10 (7 rows in file A, 2 in file B) show "Supply a future expiry as YYYY-MM or YYYY-MM-DD, or leave it blank if it is not recorded."
- What happened: the row is rejected and blocks the whole file. The message invites the owner to blank the date, which would bring expired stock in as sellable with "expiry not recorded".
- What should have happened: accept the row and put it straight into held / expired stock (not sellable), or tell the owner where expired stock is to be recorded instead.
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:97 (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Code confirmed at owner-import.ts:99 (tester cited :97); wording exact. The comment above it (DEV-853) shows the refusal of a passed expiry is deliberate. Files: 7 rows with 2026-11-10 in file A and 2 in file B (counted). Not re-read on screen; tester's row dump shows 7. The risk that the message invites blanking the date (stock then comes in sellable as "not recorded") follows from the code.

### F-040. Opening stock cannot be imported for a branch that has already made even one sale, and the screen only says so after the whole file has been uploaded and mapped
- Severity: CONFUSES (the first tester rated it BLOCKS A SALE OR A LEGAL DUTY; changed on re-check)
- Role, screen: owner, /pharmacy/inventory/import, 1440x900, light
- Steps: 1. Sign in as owner. 2. Stock > Import opening stock. 3. Branch "Gulberg Counter E2E", Stock location "Front store". 4. Choose opening-b1-a.csv (228 rows). 5. Check mapping (all nine columns are matched automatically). 6. Click "Run dry-run diff".
- What happened: red pill "COMMIT BLOCKED", "0 of 228 valid rows", and the first bullet: "Opening imports must finish before sales, receiving, or other stock operations begin. Use inventory receiving or counts for an operating branch." The confirmation tick box and "Commit opening stock" are disabled. There is nothing the owner can do: the sales cannot be undone. Nothing on step 1 (before uploading) says "this branch has already started trading, so this screen is closed for it"; the branch is still offered in the Branch list. The small print on step 1 does say "Complete opening imports before sales or receiving begin", but as general advice, not as "Gulberg is already past this point".
- What should have happened: either allow an opening/top-up import on a trading branch (the medicines in the file had never been stocked or sold), or say on step 1, next to the Branch box, that this branch can no longer use the import, and offer a bulk goods-in route. In this workspace the order of events that a new owner naturally follows (seed/demo sale first, or: import medicines, sell the four items you typed in by hand, then import the rest) locks the import for good.
- Also: "Use inventory receiving or counts" is not a link, and a count cannot add a medicine that has no lot yet (the count form only lists lots that already exist).
- Screenshot: screenshots/stock-opening-import-blocked-gulberg-1440-light.png
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:66-69 (CONFIRMED by reading the code: any stock movement at the branch whose kind is not OPENING blocks the whole file)
- Reproduced twice: yes (00:01 and 00:04 UTC, fresh page load each time)
- Re-check by a second tester: Confirmed, with a correction. Re-ran as owner: Gulberg + Front store + opening-b1-a.csv (228 rows), all nine columns auto-mapped, "Run dry-run diff" -> red pill "COMMIT BLOCKED", "0 of 228 valid rows · 0 counted single units · PKR 0.00 opening valuation." and the bullet quoted word for word. Gulberg is still offered in the Branch list; step 1 only carries the general line "Complete opening imports before sales or receiving begin." Code: src/lib/pharmacy/migration/owner-import.ts:66-69 (the message is on :69). SQL now: Gulberg has 64 SALE, 29 RECEIPT, 43 ADJUSTMENT, 3 RETURN, 5 BREAK_PACK movements (tester wrote 49 sales; it has grown). Severity: it is a deliberate rule, no sale or legal duty is stopped outright and goods-in does work as the detour (the tester stocked 24 medicines that way), so I rate it CONFUSES / a product decision for the owner. Part test-data: Gulberg had automated-test sales before the import was tried; but a real owner who sells first and imports later meets the same wall.

### F-041. The opening stock file is refused if "Cost per tablet/unit" has more than 2 decimal places, although a tablet's cost almost always does
- Severity: CONFUSES (the first tester rated it WRONG MONEY OR STOCK; changed on re-check)
- Role, screen: owner, /pharmacy/inventory/import, 1440x900, light
- Steps: as above with any of the three prepared files (cost values like 0.5313, 2.6600). Every row gets the red message "MRP and cost must be nonnegative PKR amounts with at most two decimals, within the supported range."
- What happened: all 228 / 57 / 190 rows rejected. The same message is used for MRP and for cost, so the owner cannot tell which of the two columns is wrong. "nonnegative" and "within the supported range" are not shop words.
- What should have happened: accept at least 4 decimals for the cost of one tablet (the screen itself asks for cost per tablet, not per pack), or let the owner give cost per pack. Say which column is wrong.
- Measured effect of rounding (my 2-decimal copies of the three files): Johar Town file value PKR 3,129,564.78 after rounding vs 3,129,492.70 before (difference PKR 72.08 on 190 rows); Gulberg file A 3,730,695.41 vs 3,730,565.84 (PKR 129.57).
- Screenshot: screenshots/stock-opening-import-blocked-gulberg-1440-light.png (same run; row messages are in the table below the fold)
- Likely file and line: src/lib/pharmacy/migration/owner-import.ts:98 and :104 (CONFIRMED: pattern allows only 1-2 decimals; one message for both columns)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Code confirmed: the pattern allows 1-2 decimals at owner-import.ts:100 and the shared message is at :106 (tester cited :98 and :104). Message wording exact. The sample "0.5313" is shown on the mapping step. Row messages not re-read on screen (my script stopped after the status); the tester's saved row dump shows the message on 228 of 228 rows. Correction: step 2 does say, before the dry run, "PKR amounts allow up to two decimal places", which the finding leaves out. Rounding figures re-computed from the CSVs and correct: Johar Town 3,129,564.78 vs 3,129,492.70 (72.08); Gulberg file A 3,730,695.41 vs 3,730,565.84 (129.57). Nothing wrong is recorded (the file is refused) and the distortion is about 0.002%, so CONFUSES; the money side is the same root cause as the goods-in rounding finding (unit cost kept in whole paisa).

### F-042. The medicine import asks for opening quantity, batch, expiry and purchase price, then uses none of them for stock: the owner must type the same things again in a second file, in different units
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/medicines (Medicine import template) then /pharmacy/inventory/import
- What I checked for one row, "Qavex Injection 5mg" (file row 7: 5 per pack, Box, MRP 299.00, purchase price 224.25, class NARCOTICS, supplier QA South Distributors, barcode 8964000055433, opening quantity 27, batch QB0007, expiry 2027-08-28, shelf B-8, reorder level 10):
  - Staged row detail on screen: "Catalogue medicine: Created - MRP Rs 299.00 - purchase price Rs 224.25 - units per pack 5", "Barcode 8964000055433 added to the pack", "Supplier: QA South Distributors - not one of your suppliers, so it was not linked", "Reorder level 10 packs - set as the branch's safety stock", "Controlled medicine: Yes - set from legacy class NARCOTICS", "Staged quantity - not stock: 27 packs x 5 = 135 units", "Batch number QB0007", "Expiry date 2027-08-28", "Sellable stock: Not established".
  - Stored (SQL): medicine controlled = yes, saleable = yes; pack BOX of 5 with the barcode; pack price MRP 299.00 (source "import"); safety stock 50 units at Gulberg only (nothing for Johar Town). NOT stored anywhere usable: opening quantity, batch, expiry, shelf, supplier. 296 of the 300 medicines came in with no sale class at all (neither over-the-counter nor prescription).
  - Zero stock was created. No screen turns the staged quantity into stock.
- Plain answer: YES. To get sellable stock the owner must build a second file for /pharmacy/inventory/import repeating barcode, batch, expiry and MRP, and re-express the purchase price per tablet instead of per pack (and rounded to 2 decimals) and the quantity in single tablets instead of packs. The template text ("one row per medicine, with prices, pack size and opening stock"; "Shelf or rack ... the shelf is chosen when the opening stock is added") suggests the first file is enough.
- Likely file and line: src/components/pharmacy/medicine-import-template.tsx (wording) and no caller of the staged quantities outside src/lib/pharmacy/migration/ (GUESS)
- Reproduced twice: yes (lead's run; my re-read of row 7 and row 1 plus SQL)
- Re-check by a second tester: Confirmed, with a correction. SQL: staged row 7 holds 135 units (27 x 5), batch QB0007, expiry 2027-08-28, MRP 299.00, cost 224.25, shelf B-8, reorder 10; medicine is controlled and saleable; safety stock 50 units; all 300 safety-stock rows are at Gulberg, none at Johar Town; Gulberg has no OPENING movement at all. Template text "one row per medicine, with prices, pack size and opening stock" is at medicine-import-template.tsx:47. Correction: all 300 imported medicines have neither the prescription nor the over-the-counter flag (4 of them are flagged controlled); the tester wrote 296. I did not re-open the staged row detail on screen.

### F-043. After the imported medicines were created, the Medicine catalogue page still says they are "waiting for review ... not in the medicine catalogue ... cannot be sold", every row says "Not reviewed yet", and five columns say "Not supplied as text"
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/medicines?branchId=branch_pharmacy_counter_e2e&sourceId=cmx3xccc600137y7dwpfdknbt&batchId=cmx3xccca00147y7dqkxvn4y7 , 1440x900, light
- Steps: open the page after the batch was approved (300 medicines exist and are sellable by SQL; I received and posted stock for 24 of them).
- What happened: heading text "These rows come from your old system and are waiting for review. They are not in the medicine catalogue or in stock yet, so they cannot be sold."; pill "Ready to review"; each row: "Not supplied as text" five times (Quantity in old system, MRP, Purchase price, Price per unit, Units per pack) then "7 packs x 100 = 700 units" and "Not reviewed yet". Opening a row shows "Original status: Staged - unverified", "Catalogue: Identity / pack review required", "Verified: Not established" right above "Catalogue medicine: Created - MRP Rs 77.00 ...". The block "Original source references" lists twelve names from some other system's export (Name, aliasname, active, saleprice, purprice, PackUnits, QTY, name, classname, Category, UnitPrice, PackQty, StockValue), all "Not supplied as text": the table is looking for those column names, and the product's own template calls the columns MRP, Purchase price, Units per pack, Opening quantity. Also shown to the owner: "medicines-a.csv - SHA256 affa8505... - manual-columns/3;barcode=9,batch=12,cost=6,expiry=13,mrp=5,pack=2,product=0,quantity=11", "Source key sha256:...:row:7", "Natural key preview - never applied: med.product:qavex injection 5mg".
- What should have happened: show the values from the file under the template's own column names; after creation say "300 medicines created; stock not added yet: next step Import opening stock" with a link.
- Screenshot: screenshots/F-import-not-supplied-as-text-1440-light.png (lead's)
- Likely file and line: src/components/pharmacy/staged-medicine-catalogue.tsx:475 and src/components/pharmacy/staged-review-display.ts:7 and :36 (CONFIRMED the strings; cause is a GUESS)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: the lead saw the same on three loads when first importing the 300 medicines: screenshots/F-import-not-supplied-as-text-1440-light.png

### F-044. "Imported stock" page says "Unknown" for every quantity the owner supplied and prints database IDs
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/inventory/imports (Stock > Inventory > "Imported stock references"), 1440x900, light
- What happened: "Imported medicine rows 300", "Rows with reported stock 0"; every row: Original QTY Unknown, Original PackQty Unknown, Original PackUnits Unknown, although the file had an opening quantity on 285 rows (SQL: the staged row holds 700 units for row 1). Column "Source row identity" prints "Source: cmx3xccc600137y7dwpfdknbt / Import batch: cmx3xccca00147y7dqkxvn4y7 / Source row: 1 / Row ID: cmx3xcceu00157y7d58vzgkjg". Help text: "no quantities here are multiplied or rounded into units", "valid decimals keep their original precision".
- What should have happened: show the quantity from the file; leave internal IDs out.
- Screenshot: screenshots/stock-imported-stock-unknown-and-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/imports/page.tsx:68, :124, :155 (CONFIRMED strings)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Seen as owner on /pharmacy/inventory/imports: "IMPORTED MEDICINE ROWS 300", "ROWS WITH REPORTED STOCK 0", every row Unknown / Unknown / Unknown, and "Source: cmx3xccc… / Import batch: … / Source row: 1 / Row ID: …". SQL: 285 of the 300 staged rows hold a quantity above zero (row 1 = 700). The page counts a column literally named "QTY" (imports/page.tsx:68), which the product's own template does not use. Lines :124 and :155 right.

### F-045. The "Medicine catalogue" screen never shows the catalogue, and the only change it offers for an existing medicine is a new name
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/medicines (and /pharmacy/medicines/staged, which is almost the same page), all sizes, both themes
- Steps:
  1. Sign in as owner, open Stock > Medicine catalog.
  2. Read the page from top to bottom.
  3. Type "Qavex" into "Find catalogue item to edit" (near the bottom), pick an item.
- What happened: the page headed "Medicine catalogue" is the import-review screen for the old system's file ("Source references", "Stage a source file", "Candidates and source quantities"). There is no list of the medicines that are actually in the catalogue, no search over them, and no way to open one. The only thing reachable for an existing medicine is one box, "Proposed product name", which sends a rename for review. "Price intelligence" (/pharmacy/medicines/prices) shows "Selling policy: Not set" for all 300 packs but has no control to set it.
- What should have happened: a searchable list of the shop's medicines with price, pack, prescription/controlled flags and stock, and an obvious way to correct one (Studio contract section 7, "Registry or data list": header with primary action, filters/search, bounded table, pagination).
- Screenshot: v2-medicines-only-catalogue-search-1440-light.png, v2-prices-300-rows-no-search-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/medicines/page.tsx:63-76 (page is import review + edit queue + add form only); src/components/pharmacy/catalogue-approval-queue.tsx:200 (`changes: { productName }` is the only edit the screen can propose) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Fresh load of /pharmacy/medicines at 1440 light as owner. Page order is: "Source references, separate from physical stock", "Medicine import template", "Stage a source file", "Candidates and source quantities" (the 300 import rows), then "Find catalogue item to edit" with one box "Proposed product name" and "Submit edit for review", then "Add medicine". No list of catalogue medicines. Code agrees: src/components/pharmacy/catalogue-approval-queue.tsx:200 sends `changes: { productName }` only; page.tsx return block is lines 63-75. /pharmacy/medicines/prices shows "Not set" under SELLING POLICY and the only button is "Export CSV". A search of src for another screen that edits price / prescription-only flag of an existing medicine found none under /pharmacy. Wording quoted correctly.

### F-046. Direct purchase: leaving "Receive into" empty gives "Stock location id: Too small: expected string to have >=1 characters"
- Severity: CONFUSES
- Role, screen: procurement, /pharmacy/purchasing/receiving, "Direct purchase - no purchase order", 1440x900, light
- Steps: fill the header, choose a medicine on line 1, batch, expiry, MRP, packs, price; do not touch "Receive into" (it starts on "Choose..." although the branch has only one receiving shelf); "File direct purchase (draft)".
- What happened: red text under the button exactly as in the title. No box is marked. Values are kept. When receiving against a purchase order the same box is already filled with "Front store", so the two forms behave differently.
- What should have happened: pre-select the only shelf (as the order form does) or say "Line 1: choose where to receive into".
- Screenshot: screenshots/stock-goods-in-receive-into-raw-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1655-1665 ("Receive into" default) (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen: on the direct-purchase line "Receive into" starts on "Choose…" although its only option is "Front store (STORE)". The message itself appears only after pressing "File direct purchase (draft)", which I may not press; by code it is exactly what would be shown: the box is required text in pharmacy-purchasing.ts:1624 and src/app/(app)/pharmacy/purchasing/_lib/console.ts:236-258 turns the validation failure into "<Field name>: <library message>". Better file reference than page.tsx:1655-1665: console.ts:236-258 for the wording, and the direct-purchase line not being given the branch default (page.tsx:226 computes it; the order-receipt lines at :1073/:1114 pass it).

### F-047. Direct purchase with a blank batch number or a blank expiry answers "Could not confirm the outcome. Reload this page and check the record before retrying."
- Severity: CONFUSES
- Role, screen: procurement, /pharmacy/purchasing/receiving, direct purchase, 1440x900, light
- Steps: as above but leave "Batch number" empty (second try: batch filled, "Printed expiry" empty). File.
- What happened: the message in the title each time. SQL: no receipt created. (An expiry in the past IS refused clearly: "This pack is already expired. Reject the units into quarantine, or do not receive it.")
- What should have happened: "Line 1 needs a batch number" / "Line 1 needs an expiry date".
- Screenshot: screenshots/stock-goods-in-blank-batch-could-not-confirm-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_components/action-outcomes.tsx:138-142 (GUESS for why the refusal is treated as "uncertain")
- Reproduced twice: yes (blank batch twice, blank expiry twice)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-048. The Inventory screen answers every action with the same two sentences, so staff never learn why something was refused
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
- Re-check by a second tester: Confirmed. By code: inventory/page.tsx:635-655 gives "Inventory action completed." on success and, for refusals, the fixed sentence in src/lib/pharmacy/action-error-message.ts:4, quoted exactly. Recall actions are explicitly kept generic (page.tsx:83, :643). Seen live as manager and as inventory role: the "Issue recall and block stock" form and the "Allocate transfer" form are both offered to them. The three refusals were not re-triggered (each is a save attempt). Small exception the finding omits: a refused "Release manual hold" and a user with no inventory access get their own messages.

### F-049. The person approving a stock count cannot see which medicine it is, who counted, or whether stock is short or over
- Severity: CONFUSES
- Role, screen: manager, /pharmacy/inventory , section "Physical count", 1440x900, light
- Steps: 1. As inventory: "Lot and location" Qavex Syrup 50mg batch QB0003, Counted sealed packs 30, loose 0, "Freeze count scope". 2. As manager open the same section.
- What happened: the entry reads "AWAITING COAUTH - 1 frozen line - 01-Dec-2026 - variance 3 units", a "Variance reason" box and "Co-authorize variance". No medicine, batch, shelf, counter's name, expected or counted figure, and "variance 3" for a shortage of 3 (no minus sign). A manager needs no PIN to approve.
- Screenshot: screenshots/stock-count-approval-no-medicine-name-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:1066-1077 (CONFIRMED)
- Reproduced twice: yes (counts on QB0003 and QB0006)
- Re-check by a second tester: Confirmed, with a correction. Seen as manager: "AWAITING COAUTH · 1 frozen line · 01-Dec-2026 · variance 2 units", a "Variance reason" box and "Co-authorize variance"; no medicine, batch, counter's name or direction, no PIN box. Correction: the entry now waiting says "variance 2 units" (Qavex Drops QB0006); the "variance 3 units" entry is the approved one. Code page.tsx:1066-1077 right; the figure is an absolute value, which is why there is no minus sign.

### F-050. There is no way to put a suspect lot on hold unless it is close to expiry or the owner issues a formal recall
- Severity: CONFUSES
- Role, screen: inventory; /pharmacy/inventory and /pharmacy/inventory/expiry
- What happened: the Inventory screen has "Held stock" with "Release manual hold" but no "hold" or "quarantine" action. The only "Quarantine units" button is on the Expiry board, which lists only lots expiring within 30/60/90/180 days. Lots with a later expiry (for example Mirola Injection QB0021, Feb 2028) can only be blocked by "Issue recall and block stock", which only the owner could use. Held units stay in "Front store" with status Quarantine; nothing moves to the "Quarantine shelf" location.
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx (no quarantine action in the list at :500-620) (CONFIRMED by reading the code)
- Reproduced twice: yes (looked for the action as inventory and as owner)
- Re-check by a second tester: Confirmed. By code: the Inventory page's action list (page.tsx:482-623) has release-quarantine but no place-hold action; "Quarantine units" exists only in src/components/pharmacy/inventory/expiry-board.tsx:516/:540. On screen now the "Held stock" block is absent because nothing is held (it only renders when something is). Not re-checked: that held units stay in Front store.

### F-051. Purchasing > Reorder says "Nothing to reorder - No medicine is running short" while 277 medicines with a reorder level have no stock at all
- Severity: CONFUSES
- Role, screen: procurement /pharmacy/purchasing/reorder?branch=branch_pharmacy_counter_e2e ; inventory /pharmacy/inventory "Stock action centre"; 1440x900, light
- What happened: Reorder: "Distributor drafts 0, Lines to review 0, No distributor on record 1", "Nothing to reorder", and one item "Fathomol E2E - Short 153 units". It only looks at medicines that were sold in the last 28 days. Stock action centre (after pressing "Refresh signals"): 277 "Stockout" and 4 "Low stock" entries, e.g. "Nurex Capsule 25mg - Nothing saleable is on hand against an approved safety stock of 900 units". SQL agrees with the action centre: 300 reorder levels at Gulberg, 277 with zero stock, 4 below level, 19 at or above.
- /pharmacy/reports/replenishment is a one-medicine-at-a-time forecasting form ("Planning / forecast horizon", "Forecast method", "user-supplied scenario"); it is not a list of what to reorder.
- Screenshots: screenshots/stock-reorder-says-nothing-while-277-out-of-stock-1440-light.png , screenshots/stock-action-centre-stockouts-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/reorder/page.tsx:304 (GUESS for the rule)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Seen as procurement: "DISTRIBUTOR DRAFTS 0, LINES TO REVIEW 0, NO DISTRIBUTOR ON RECORD 1", "Nothing to reorder — No medicine is running short", "Fathomol E2E — Short 153 units". Seen as inventory role: Stock action centre "#1 · STOCKOUT … Nurex Capsule 25mg … approved safety stock of 900 units". SQL now: 300 reorder levels at Gulberg, 276 with no stock, 5 below level, 19 at or above (the tester's 277/4 was true before the 20 Qavex Injection units were posted); open signals 277 stockout, 4 low stock. Correction: the Reorder page does print its rule ("For each medicine sold here: units needed = units sold ÷ 28 days × …"), so the cause is stated on screen, not hidden; the disagreement between the two screens stands.

### F-052. Stock transfer between branches is refused because Johar Town has no licence recorded, and the message does not say which branch or where to fix it
- Severity: CONFUSES
- Role, screen: inventory, /pharmacy/inventory/transfers?branch=branch_pharmacy_counter_e2e , 1440x900, light
- Steps: owner switches "Branch transfers" on; inventory chooses Zentro Syrup 50mg QB0010, 10 units, to "Johar Town QA Branch - Front store", "Allocate transfer".
- What happened: "Both branches need a current premises licence on their regulatory profile before stock can move between them." Stock unchanged (SQL 45 before and after). No branch name, no link to Settings > Branch regulatory profile (/pharmacy/regulatory).
- Screenshot: screenshots/stock-transfer-blocked-premises-licence-1440-light.png
- Likely file and line: src/components/pharmacy/inventory/transfers/transfer-presentation.ts:125 (CONFIRMED string)
- Reproduced twice: yes
- Re-check by a second tester: Needs a save to confirm. The refusal itself is correct and comes from the test data: SQL shows only Gulberg has a regulatory profile. The wording is exact at transfer-presentation.ts:125 and names no branch and no link. To see it live: owner switches "Branch transfers" on, then inventory presses "Allocate transfer" for any Gulberg lot to Johar Town; read the red message.

### F-053. Price screen says "Conversion unavailable" and "Not set / UNIT" for every boxed medicine
- Severity: CONFUSES
- Role, screen: owner, /pharmacy/medicines/prices ("Price intelligence"), 1440x900, light
- What happened: rows for box packs (Qavex Tablet 10mg box of 100, Mirola Sachet box of 20, Rosta Injection box of 5) show Pack "BOX - Conversion unavailable", Confirmed MRP "Rs 77.00 - Not set / UNIT", Selling policy "Not set", Variance "Unknown". Single-unit packs show "1 UNIT" and "Rs 607.00 / UNIT". The pack sizes exist (goods-in shows "1 BOX = 10 STRIPs = 100 units" for the same medicine). Column words: "Policy / effective", "Other source", "Selling policy", "Variance".
- Screenshot: screenshots/stock-price-intelligence-conversion-unavailable-1440-light.png
- Likely file and line: src/components/pharmacy/medicines/price-notices.tsx:202 (CONFIRMED string)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Seen as owner: Qavex Tablet 10mg "BOX — Conversion unavailable", "Rs 77.00 — Not set / UNIT", selling policy "Not set", variance "Unknown"; Imexa Syrup "UNIT — 1 UNIT", "Rs 607.00 / UNIT"; Mirola Sachet and Rosta Injection boxes the same as Qavex. String at price-notices.tsx:202. Goods-in on the same data prints "1 BOX = 10 STRIPs = 100 units", so the pack sizes exist.

### F-054. On a phone, the stock count and write-off forms on Inventory run off the right edge of their card and the screen
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/inventory, 375x812, light and dark (fine at 768, 1024 and 1440)
- Steps: 1. Open Stock > Inventory on a 375-wide screen. 2. Scroll to "Physical count". 3. Scroll to "Adjustments and write-off custody". 4. Scroll to "Near-expiry and return windows".
- What happened: in "Physical count" the dropdown, the three number boxes and the "Freeze count scope" button are wider than the card and are cut off at the right edge of the screen (button's right edge at 381px on a 375px screen, card ends at 359px). The same in "Adjustments and write-off custody": the lot dropdown, all boxes and the "Record write-off" button are cut; the help text under Witness PIN is cut mid-word ("Only colleagues assigne"). The page itself does not scroll sideways, so the cut part cannot be reached. In "Near-expiry and return windows" the two links sit beside the title instead of under it, so the title is squeezed into five lines ("Near- / expiry / and / return / windows").
- What should have happened: fields stay inside the card (contract section 5: "Preserve at least 16px page-side padding", "Actions wrap below headings"; section 12: "No document horizontal overflow; bounded table overflow only").
- Screenshot: v2-inventory-count-form-cut-off-375-dark.png, v2-inventory-count-form-cut-off-375-light.png, v2-inventory-writeoff-form-cut-off-375-dark.png, v2-inventory-expiry-heading-squeezed-375-dark.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:1005 (`grid gap-3 sm:grid-cols-2`) and :1226 (`grid gap-3 md:grid-cols-3`): the long option text ("Qavex Tablet 10mg · batch QB0001 · Front store") sets the column width because the grid children have no `min-w-0`; :1567-1574 for the heading actions (GUESS for the cause, CONFIRMED for the place)
- Reproduced twice: yes (375 dark and 375 light on separate loads; the sweep also flagged the same elements)
- Re-check by a second tester: Confirmed, with a correction. Owner, 375x812 dark and light, fresh loads. Seen in the picture: in "Physical count" the dropdown, three boxes and "Freeze count scope" run past the card edge to the screen edge; the form is 301px wide but its contents are 344px ("Physical count") and 369px (write-off). "Near-expiry and return windows" title is 29px wide and wraps to five lines. Correction: the statement "the page itself does not scroll sideways, so the cut part cannot be reached" is wrong. The app's own scrolling area (`main.studio-canvas`, overflow-x auto) is 375px wide with 406px of content, so the whole Inventory page slides sideways by 31px at 375. The document does not overflow, which is why the sweep reported none; this is still sideways page scrolling against contract section 12 and the lane's "What worked: no sideways scrolling of the page" line does not hold for /pharmacy/inventory at 375. File lines 1005, 1226 and 1567-1574 are the right places.

### F-055. Lists and dropdowns that become very long with real data, with no search and no pages
- Severity: CONFUSES
- Role, screen, size, theme: owner, 1440 light and 375 dark; measured twice on warm loads
- Steps and what happened:
  1. /pharmacy/inventory with branch Johar Town (190 lots after the opening import): "Lots by earliest expiry" prints all 189 lots in one table, no search box, no pages. The page is 18,803px tall at 1440 (about 26 screens). The count, write-off, transfer and recall forms are below that table, so staff scroll past every lot to reach them. The four dropdowns "Lot and location", "Lot", "Stock" and "Manufacturing batch" each list 189-190 options with no search. Page weight 1.9 MB. Screenshot v2-inventory-189-lots-no-search-1440-light.png
  2. /pharmacy/medicines/prices: one table with all 300 priced packs, no search, no filter, no pages; 26,625px tall at 1440 (37 screens) and 41,656px at 375 (57 screens). Only control: "Export CSV". Screenshot v2-prices-300-rows-no-search-1440-light.png
  3. /pharmacy/purchasing/orders: "Line 1 — medicine and pack" in both "Draft a requisition" and "Draft an ad-hoc order" is a plain dropdown of 398 medicine-and-pack options, no typing to search. (The code marks this as a known temporary exception, DEV-1001, in line with contract section 6 "Long-list native exceptions"; reported here because with 300 medicines it is already slow to use.)
  4. /pharmacy/inventory/expiry for Johar Town: 22 lots, each with three small forms, 10,553px tall; no search (acceptable today, will grow).
- What worked: every screen showed its content in under 2.2 seconds on a warm load, including the two very long ones; /pharmacy/inventory/imports (50 rows a page, search box) and the medicines import list (25 rows a page, search and filter) are fine.
- What should have happened: search or filter plus pages on a list of this size (contract section 7, registry recipe: "filters/search → bounded table or card list → pagination/summary").
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:312-314 (lots query has no limit) and :775 (every lot rendered); src/components/pharmacy/medicines/price-notices.tsx:159-175; src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx:139-190 (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Measured again. Johar Town inventory: 189 table rows, no search box, dropdowns with 189/189/189/190 options (SQL: 189 lots with a balance, 190 lots). Price intelligence: 300 rows in one table, no search, only "Export CSV", 26,625px tall at 1440. Correction: item 3 (the 398-option medicine dropdown on Requisitions & orders) is ALREADY KNOWN: it is a native select kept as the documented DEV-1001 exception (form-controls.tsx:139) and falls under the native-select work in PR 2417; drop it from this finding. inventory/page.tsx:312-314 (query without a limit) is right.

### F-056. Purchasing asks "Choose a branch" again every time you change tab; four different branch pickers across these screens
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/purchasing/receiving, /reorder, /returns, /orders; all sizes
- Steps: 1. Open Purchasing > Goods in. 2. Pick "Gulberg Counter E2E". 3. Click the "Reorder" tab. 4. Click "Goods in" again.
- What happened: after step 3 the Reorder tab shows "Choose a branch" again; after step 4 Goods in asks again too. The choice is not kept between the tabs of the same area. Across the 19 screens the branch is chosen in four different ways: a "Working branch" card with an "Open branch" button (Inventory, Transfers), a dropdown with "Switch branch" (Labels, Orders, and Goods in after choosing), two large tiles (Goods in, Reorder, Returns before choosing), a dropdown with "Show batches" (Medicines).
- What should have happened: choose the branch once; the tabs keep it.
- Screenshot: v2-purchasing-asks-branch-again-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_lib/console.ts:26-32 (tab links are fixed addresses without the chosen branch) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Followed the four steps as owner at 1440 light. After picking Gulberg the address is /pharmacy/purchasing/receiving?branch=branch_pharmacy_counter_e2e; clicking "Reorder" goes to /pharmacy/purchasing/reorder (no branch) and shows the "Choose a branch" card with the two tiles; clicking "Goods in" goes to /pharmacy/purchasing/receiving and asks again. _lib/console.ts:26-32 holds fixed tab addresses. The four picker styles were seen on Inventory, Returns (after choosing), Reorder (before choosing) and Medicines.

### F-057. Inventory still offers a working "Allocate transfer" form while the Transfers screen says branch transfers are switched off
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/inventory and /pharmacy/inventory/transfers, all sizes
- Steps: 1. Open Stock > Inventory > "Stock transfers" address /pharmacy/inventory/transfers: the card "Branch transfers" shows OFF and "Send stock" says "Branch transfers are switched off." 2. Open /pharmacy/inventory and scroll to "Inter-branch transfers".
- What happened: the Inventory page shows the full form (stock, destination branch, units) with an enabled black "Allocate transfer" button and no word about the switch. I did not press it (look-only lane); by the code the server checks the switch, so the member of staff would fill the form and then be refused.
- What should have happened: the same "switched off" message in both places.
- Screenshot: v2-inventory-transfer-form-while-off-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:1385-1422 (form shown whenever there is stock and a second branch; the switch is never read on this page) (CONFIRMED by reading the code; the refusal itself NOT tested)
- Reproduced twice: yes (form seen on three loads while the switch showed OFF)
- Re-check by a second tester: Confirmed, with a correction. Seen on fresh loads: /pharmacy/inventory/transfers says "Branch transfers are switched off. Stock already in transit can still be received."; /pharmacy/inventory shows "Inter-branch transfers" with stock, destination, units and an enabled "Allocate transfer" button and no word about the switch. Correction: "working" is not shown. By the code the press is refused (pharmacy-inventory.ts:1817 `requireSwitch: true`, branch-transfer-policy.ts:116) and the Inventory page then shows only its general failure sentence (inventory/page.tsx:636-653 never passes the reason on), so staff would not be told transfers are off. To confirm needs a write: on /pharmacy/inventory enter 1 unit and press "Allocate transfer" while the switch is OFF, read the message, and check that pharmacy_interbranch_transfers still has 0 rows for this workspace (it has 0 now).

### F-058. Expiry board treats opening stock as a distributor called "OPENING" and pre-fills a return to an unrelated supplier
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/inventory/expiry?branch=branch_qa_second (Johar Town), all sizes
- Steps: 1. Open Stock > Inventory, branch Johar Town, "Act on expiring stock". 2. Read the first group.
- What happened: the group is headed "OPENING", "22 stock positions · value at risk PKR 501,890.85", with the warning "This distributor is not matched to a supplier record, so a claim cannot be drafted for the group. Add the supplier in Purchasing, or draft each lot's return below." "OPENING" is the marker the opening-stock import put on the lots, not a distributor. Each lot under it shows "Supplier on the lot: OPENING" and a "Return to supplier" form whose supplier is already set to "QA South Distributors" (the only supplier on record, which never supplied these lots) with the full quantity (for example 2250 units) already typed in. On Inventory the same lots read "Batch QC0125 · OPENING".
- What should have happened: opening stock described as "Opening stock (no supplier recorded)", no advice to add a supplier called OPENING, and no supplier chosen in advance.
- Screenshot: v2-expiry-opening-as-distributor-1440-light.png
- Likely file and line: src/components/pharmacy/inventory/expiry-board.tsx:609 (GUESS for the grouping logic; CONFIRMED for the message)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. /pharmacy/inventory/expiry?branch=branch_qa_second as owner, 1440 light: group "OPENING", "22 stock positions · value at risk PKR 501,890.85", the "not matched to a supplier record" warning, "Supplier on the lot: OPENING", and a "Return to supplier" form already set to "QA South Distributors" with 2250 units. Not a test-data artefact: the product's own opening-stock import writes the word (src/lib/pharmacy/migration/opening-stock.ts:390); SQL shows all 190 Johar Town lots with supplier name OPENING. Correction to the file reference: the pre-chosen supplier comes from expiry-board.tsx:472, `defaultValue={row.suggestedSupplierId ?? props.suppliers[0]!.id}` (first supplier on file when none is suggested); line 609 is only the warning text. Only one supplier exists in this workspace, so the dropdown had nothing else to show.

### F-059. Reports: the "Expiry and supplier-return advisor" lists every batch one under another with no paging, so the page is about 100 phone screens long and "Available reports" is buried under it
- Severity: CONFUSES
- Role, screen, size, theme: owner, Reports (/pharmacy/reports), all sizes; worst at 375
- Steps to reproduce: 1. Sign in as the owner. 2. Open Reports > Reports & Insights. 3. Scroll down past "Daily work pack".
- What happened: after the 300 test medicines got opening stock, the advisor shows 212 entries, each with the same two sentences ("Insufficient history: this branch has no completed dispensing or sales history in the observation window. No supplier return window is recorded; none was guessed."), "Batch", "On hand", "Value at risk" and "Supplier: OPENING". The page is 73,659 px tall at 375 wide (100 screens) and 35,685 px at 1440 (49 screens). "Anomaly review signals", "Pack authentication flags", "Available reports" and "Daily owner digest" come after it, so an owner on a phone will not reach them. A real shop with a few hundred batches gets the same.
- What should have happened: show the top few and a "Show all" or pages (§7 Registry: "bounded table or card list → pagination/summary"); say the repeated sentence once.
- Known overlap: reports are being rebuilt as pictures (PR 2402). I am reporting only the unbounded list because a redraw of the charts would not obviously fix it. Other things on this page that PR 2402 may or may not replace, listed once and not counted: filter boxes labelled "Ingredient ID" and "Batch ID" that expect an internal code to be typed; "Supplier: OPENING"; "Organization-wide safety queue".
- Screenshot: v3-reports-expiry-advisor-endless-375-dark.png, v3-reports-expiry-advisor-endless-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/page.tsx, the "Expiry and supplier-return advisor" section (GUESS for the exact line)
- Reproduced twice: yes (375 dark and 1440 light, separate loads; the list was short before the stock import and long after it)
- Re-check by a second tester: Confirmed, with a correction. Fresh load as owner, 1440 light only (375 not re-measured). The advisor now shows 189 entries with "Insufficient history..." and "Supplier: OPENING" (the tester counted 212; other testers have sold since). The scrolling area is 36,330 px tall at 1440 (tester: 35,685); the advisor starts about 4,760 px down and "Available reports" about 33,620 px down; no "Show all", "Next" or paging button on the page. Database: 219 stock lots in the workspace (190 Johar Town, 29 Gulberg), so the list is close to one entry per lot and a real shop with a few hundred lots gets the same. Line for the report: src/app/(app)/pharmacy/reports/page.tsx about :863-865 (expiryAdvice.map with no limit). Overlaps the reports rebuild (PR 2402) only in part, as the tester says.

### F-060. A second Punjab branch cannot be made able to sell by its owner; 187,650 units sit at a branch that can neither sell nor send stock out
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen, size, theme: owner, /pharmacy/regulatory (branch Johar Town) and cashier2, /pharmacy/counter; 1440x900 light
- Steps: 1. As owner open Settings > Regulatory profile, choose "Johar Town QA Branch — Lahore". 2. Read the form. 3. As cashier2 open the counter.
- What happened: the province box has one option, "Punjab (rules provisional)", with "These rules are still provisional, so this branch cannot operate on them yet." Licence category has one option, "Provisional — awaiting DevFathom rule review". Permitted schedules: "Nothing to choose yet". A yellow note says "Recording a profile does not approve them for production use." The counter says "This counter cannot sell yet ... This branch has no regulatory profile in force". Meanwhile the opening stock import was accepted for this branch: 189 lots, 187,650 units, PKR 3,129,564.78 at cost (figures from the money tester and the database). That stock cannot be sold (sale gate) and cannot be moved to Gulberg (transfer needs a licence at both branches).
- What should have happened: either the owner can record the real licence and start selling, or the product stops the owner earlier (before importing three million rupees of stock into a branch that cannot trade) and says in one place who must do what.
- Screenshot: screenshots/branch2-counter-cashier2-cannot-sell-1440-light.png , screenshots/branch2-counter-owner-cannot-sell-1440-light.png
- Likely file and line: src/lib/pharmacy/regulatory.ts:246-254 (provisional rules refuse), src/server/routers/pharmacy-onboarding.ts:223-253 (which rule set a profile is saved on), src/lib/pharmacy/branch-transfer-policy.ts:77-87 (CONFIRMED by reading the code)
- Reproduced twice: yes (screens loaded fresh four times)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: known cause, PR 1920 (Punjab rule set). Listed because of what it does to an owner today: stock can be imported into a branch that can then neither sell it nor send it out.

### F-061. Pressing "Save this version" with no licence evidence looks as if nothing happened
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/regulatory (Johar Town), 1440x900 light
- Steps: 1. Choose Johar Town. 2. Fill every box (storage description, licence number SYNTHETIC-QA-2, dates 2026-01-01 to 2030-12-31, qualified person SYNTHETIC-QP-2, roster, dates). Do not attach a file. 3. Scroll down and press "Save this version".
- What happened: the button flickers and the screen stays where it is, at the bottom of a long form. No message is in view. The only message, "Upload a scan or photograph of the licence as evidence.", appears next to the file box about one and a half screens higher (measured 92 px to 387 px above the top of the window). For other boxes the page jumps to the box in error; for this one it cannot, because the code tries to put the cursor in a hidden box.
- What should have happened: jump to the Licence evidence box, or show the message beside the Save button.
- Screenshot: screenshots/branch2-regulatory-save-missing-evidence-no-visible-error-1440-light.png
- Likely file and line: src/components/pharmacy/regulatory-profile-form.tsx:237-241 (focus looks for `[name="licenceEvidenceFileRef"]`, which is the hidden input at :709) (CONFIRMED by reading the code)
- Reproduced twice: yes (three fresh loads)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-062. When the licence file fails to upload, the real reason is hidden behind an older message
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/regulatory (Johar Town), 1440x900 light
- Steps: 1. Fill the form, press "Save this version" without a file (message "Upload a scan or photograph of the licence as evidence." appears at the file box). 2. Now choose a PNG in "Licence evidence". The upload fails (here because this test server has no file storage; in a shop it would be a dropped connection or a file that is too large).
- What happened: the box still reads "No evidence attached yet." and "Upload a scan or photograph of the licence as evidence." The owner has just done exactly that. The true reason ("Uploads are unavailable.") is never shown, because the older message wins. On a fresh page (upload first, no earlier save) the true reason is shown. "Uploads are unavailable." itself gives no next step (try again? call someone?).
- What should have happened: after a failed upload show the upload's own failure and what to do; clear the older message when a new file is chosen.
- Screenshot: screenshots/branch2-regulatory-upload-unavailable-1440-light.png (fresh page, true reason shown)
- Likely file and line: src/components/pharmacy/regulatory-profile-form.tsx:693 (`errors.licenceEvidenceFileRef ?? uploadError`), :276-300 (the old message is cleared only on success); wording at src/app/api/upload/route.ts:110 (CONFIRMED by reading the code)
- Reproduced twice: yes
- Note: the upload failing at all is this test server's setup, not a product fault.
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-063. The counter tells the cashier to ask "your owner or manager", but a manager cannot open that screen and the owner cannot finish it
- Severity: CONFUSES
- Role, screen, size, theme: cashier2 and owner, /pharmacy/counter (branch Johar Town), 1440x900 light
- Steps: 1. Sign in as QA Cashier Branch Two; the counter opens on Johar Town.
- What happened: banner "This counter cannot sell yet", pill "BLOCKS SALES", "This branch has no regulatory profile in force, so it cannot sell yet. Ask your owner or manager to set this up." The reason is clear. The "who" is half wrong: the regulatory profile screen is for the workspace administrator only (a manager gets "This page is not available to you"). The owner gets a link "Add the branch regulatory profile" that opens the right branch, fills the long form, and only then learns from the next message that DevFathom support must act ("The province rules for this branch are still provisional ... Contact DevFathom support to confirm the province rules.", src/lib/pharmacy/counter-setup.ts:69-74).
- What should have happened: name the owner only; and for a province whose rules are provisional say at once that DevFathom must confirm the rules, so nobody fills a form that cannot help.
- Screenshot: screenshots/branch2-counter-cashier2-cannot-sell-1440-light.png , screenshots/branch2-counter-owner-cannot-sell-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-setup.ts:56-59 and the "Ask your owner or manager" line in the counter banner component (GUESS for the second); src/server/routers/pharmacy-onboarding.ts:427 (`adminProcedure`) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-064. The owner's screens do not agree about Johar Town: two say it cannot trade, the home page says the pharmacy "can sell now", the rest say nothing
- Severity: CONFUSES
- Role, screen, size, theme: owner (and cashier2 for the counter), 1440x900 light; counter and regulatory also checked at 375 dark, counter at 768 light (no overflow, same words)
- Steps: open each screen below with Johar Town chosen.
- What happened (what each screen tells the owner about the unlicensed branch):
  | Screen | What it says about Johar Town |
  |---|---|
  | Counter (/pharmacy/counter) | "This counter cannot sell yet. BLOCKS SALES. This branch has no regulatory profile in force, so it cannot sell yet." Owner gets the link "Add the branch regulatory profile"; cashier gets "Ask your owner or manager to set this up." Adding a medicine is refused with the same words. |
  | Regulatory profile (/pharmacy/regulatory) | Pill "NO PROFILE"; "PENDING LEGAL REVIEW: Punjab rules are provisional and await legal sign-off. Dispensing and activation remain blocked ..."; "This branch has no regulatory profile in force. Until it does, dispensing and activation are refused — not warned about." |
  | Settings > Onboarding (/pharmacy) | "DevFathom has approved Fathom Pharmacy E2E. It can sell now." and "Step 4: Premises and licences. DONE. A branch holds a licence and qualified-person cover that are valid today." Nothing says the second branch has none. |
  | Dashboard (/dashboard), branch Johar Town | Sales PKR 0, expiry values, stock signals "Not calculated yet". Nothing about the licence or that the branch cannot sell. |
  | Inventory (/pharmacy/inventory) | 187,650 available units, 189 lots, all forms offered. Nothing about the licence. |
  | Stock transfers (/pharmacy/inventory/transfers) | "Moves stock between this pharmacy's own licensed branches" and the OFF switch. It does not say Johar Town is not licensed; the owner finds out only after switching on and pressing "Allocate transfer" (reported by the stock tester). |
  | Goods in (/pharmacy/purchasing/receiving) | "Receiving into Johar Town QA Branch." Nothing about the licence; by the code, receiving and the opening import are not checked against the licence, so stock can come in but cannot go out. |
  | Day close (/pharmacy/counter/close) | "OPEN DAY", expected cash 0.00, "Drawer 1 · Opened 05:58 by QA Cashier Branch Two · Open". Nothing about the branch being unable to sell. |
  | Settings > Branch assignments (/pharmacy/settings/branches) | Lists the branch, its closing mode and its staff. No licence status, no link to the regulatory profile. |
- What should have happened: one plain line wherever a branch is chosen ("Johar Town cannot sell or send stock yet: no licence recorded. Who fixes it: ..."), and Step 4 should say which branches are covered ("1 of 2 branches") instead of "DONE".
- Screenshot: screenshots/branch2-onboarding-says-can-sell-and-licences-done-1440-light.png , branch2-onboarding-says-can-sell-and-licences-done-375-dark.png , branch2-regulatory-johar-provisional-1440-light.png , branch2-regulatory-johar-provisional-375-dark.png , branch2-counter-cashier2-cannot-sell-375-dark.png , branch2-counter-cashier2-cannot-sell-768-light.png
- Likely file and line: src/lib/pharmacy/onboarding.ts:272-283 and :303-305 (Step 4 is "at least one branch"); src/components/pharmacy/onboarding-console.tsx:194 (CONFIRMED by reading the code)
- Reproduced twice: yes
- Not repeated here: "BLOCKED" beside "It can sell now" on the same card (lane v3), "IN FORCE" beside "cannot operate" for Gulberg (lane v2, finding 9), the transfer refusal wording (lane stock).
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-065. Questions on the licence form that an owner cannot answer with confidence
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/regulatory (Johar Town), 1440x900 light
- Steps: choose Johar Town and read "Record the first version" from top to bottom.
- What happened:
  1. Two province boxes. "Province this branch operates in" (7 choices, its own "Save province" button) and, a few lines below, "Province" with one choice, "Punjab (rules provisional)", that cannot be changed.
  2. "Coverage roster" is a plain text box with the hint "Where the roster showing their hours at this branch is kept." If left empty the message asks to "Upload or reference the roster" (wording in the code), but there is nowhere to upload. Lower on the same page a separate card "Pharmacist coverage hours" asks for the hours again, and says they "refuse no sale". An owner cannot tell which of the two counts.
  3. "Registered from" / "Registered to" under "Qualified person": the summary line later calls the same dates "covered to". It is not clear whether this is the pharmacist's own registration or their cover at this branch.
  4. "Keep prescriptions (years)" 5, "Keep invoices (years)" 6, "Keep controlled-drug register (years)" 10 arrive filled in, with no word on where the numbers come from or whether they are the legal minimum. An owner will save them as they are, and the record can never be edited afterwards ("A regulatory profile is never edited").
  5. "Licence category" offers only "Provisional — awaiting DevFathom rule review", which is not a kind of licence.
- What should have happened: one province box; say whether the roster is a file or a note; name the dates; say the source of the retention years.
- Screenshot: screenshots/branch2-regulatory-johar-provisional-1440-light.png (top of the form)
- Likely file and line: src/components/pharmacy/regulatory-profile-form.tsx:152-160 and :518-533 (two province boxes), :775-788 (roster), :794-821, :855-910; src/lib/pharmacy/regulatory-profile-form.ts:158-161 (CONFIRMED by reading the code)
- Reproduced twice: yes (text identical on three fresh loads). Technical words on this screen were already listed by lane v2.
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## Findings: money, reports and accounts

The core figures agreed: over six back-to-back readings, sales, refunds, cash, khata, expiry value and profit matched to the paisa between Dashboard, Reports, Compare branches, Finance, Profit and loss, Balance sheet, Trial balance, Cash flow, Day close, Khata, Inventory and the database, apart from the rounding and definition differences listed here. No screen counted "today" by the wrong day.

### F-066. The books record a different amount owed for a delivery than the supplier's invoice, because cost is rounded to whole paisa per tablet before it is multiplied back up
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, Purchasing > Goods in (/pharmacy/purchasing/receiving), Accounts > Balance sheet, Accounts > Posted cash coverage. 1440x900, light. (The receipts were entered by the stock tester; I only read them.)
- Steps: 1. Receive goods where the box price does not divide evenly by the tablets in the box, for example 45 boxes of 100 at PKR 434.35 a box (receipt DP-QA-0001, line 14, Mirola Tablet 10mg). 2. Post the receipt. 3. Open the posted receipt in Goods in. 4. Open Accounts > Balance sheet (As of tomorrow) and read Liabilities.
- What happened: the posted receipt shows only "PKR 4.34 / unit landed" for that line (434.35 / 100 = 4.3435, rounded). The books take 4,500 units x 4.34 = PKR 19,530.00; the invoice line is 45 x 434.35 = PKR 19,545.75. Over the whole receipt the invoice comes to PKR 228,190.74 and the books (stock value and "goods received, not yet paid") hold PKR 228,178.68: PKR 12.06 less. Single lines are off by between -8.58 and +15.75. The second receipt, GRN-QA-0001, invoice PKR 14,717.42, is in the books at PKR 14,717.00. Balance sheet Liabilities at 00:33:40: PKR 242895.68, which is the two rounded amounts added; the two invoices add to PKR 242,908.16. No discount, tax, bonus or freight was involved.
- What should have happened: what is owed for a delivery is the invoice total. Stock value, the amount owed and, later, cost of goods sold and profit should carry the invoice money exactly (keep the line total and derive the unit cost from it, or keep more decimals for unit cost). When the owner pays the supplier PKR 228,190.74 the books will be left with PKR 12.06 that matches nothing.
- Also: a posted receipt shows no invoice total and no pack price anywhere (the page has no "total" at all), so the owner cannot check the receipt against the paper invoice.
- Screenshot: money-goods-in-unit-cost-rounded-1440-light.png (line "Mirola Tablet 10mg, PKR 4.34 / unit landed ... 45 BOX x 100 = 4,500 units"), money-balance-sheet-gulberg-liabilities-1440-light.png
- Likely file and line: src/lib/pharmacy/receiving.ts:343-351 (`receiptLineUnitCostMinor` divides the line cost by units and rounds to a whole paisa); src/lib/pharmacy/finance-postings.ts:128-138 (the amount owed is built from units x that rounded unit cost, although the comment says it is owed per invoice) (CONFIRMED by reading the code and the stored lines)
- Reproduced twice: yes (two posted receipts show it; database read 00:41 and 00:42:07; screens 00:33:40 pass 5 and 00:41:41)
- Related: the stock tester reports the same rounding at the opening import (cost per tablet limited to 2 decimals).
- Re-check by a second tester: Confirmed. Opened posted receipt DP-QA-0001 in Goods in (00:57 UTC): "Mirola Tablet 10mg, PKR 4.34 / unit landed", "Batch QB0015 ... MRP PKR 595.00 · 45 BOX × 100 = 4,500 units"; no pack price and no total anywhere on the receipt. Database, my own SELECT: line 14 is 45 packs at 434.35 = 19,545.75 on the invoice, stored unit cost 4.34 x 4,500 = 19,530.00 (15.75 less). Whole receipt: packs x pack price 228,190.74, units x stored unit cost 228,178.68, difference 12.06; per line the books are between 15.75 below and 8.58 above the invoice (the tester's "-8.58 and +15.75" has the signs the other way round). GRN-QA-0001: 14,717.42 against 14,717.00. No freight, discount, tax, bonus or rejected units on any line. Balance sheet Liabilities now PKR 243792.68 = 228,178.68 + 14,717.00 + 897.00 (a third receipt, DP-QA-CTRL2, posted 00:42 with no rounding gap). Code confirmed: receiving.ts:345-352 `receiptLineUnitCostMinor` rounds landed cost per unit to a whole paisa; finance-postings.ts:100-101 and :133-138 post inventory and the single GOODS_RECEIVED_ACCRUAL credit from unitCostMinor x units; no rounding or price-variance account exists to absorb the gap. Not a test-data artefact: any pack price that does not divide evenly by the units in the pack does it. Not on the known list (PR 2412 is about wording). What happens when the supplier is actually paid 228,190.74 could not be tested (needs a save).
- Lead check: the lead read src/lib/pharmacy/receiving.ts:345-351: the cost of one unit is the line cost divided by its units, rounded to a whole paisa, and that rounded figure is what stock and the books then use.

### F-067. The Dashboard says "No data recorded yet" for what the shop owes suppliers while the books show PKR 228,178.68 owed, and the aging screen says "Nothing outstanding"
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, Dashboard > "Claims & aging" (/dashboard); Accounts > Supplier expense invoice aging (/pharmacy/accounts/ap-aging); Accounts > Balance sheet; Accounts > Posted cash coverage. 1440x900, light
- Steps: 1. (Done by the stock tester) receive goods from a supplier on credit: goods receipt DP-QA-0001, supplier invoice INV-QA-S-0001, QA South Distributors, Net 30 days. 2. As owner open the Dashboard and read "ACCOUNTS PAYABLE" in the "Claims & aging" card. 3. Open Accounts > Supplier expense invoice aging for Gulberg. 4. Open Accounts > Balance sheet for Gulberg with "As of" tomorrow. 5. Open Accounts > Posted cash coverage, cutoff tomorrow.
- What happened: Dashboard: "ACCOUNTS PAYABLE — No data recorded yet" and "ACCOUNTS RECEIVABLE — No data recorded yet". Aging screen: "Nothing outstanding. No supplier expense invoice for this branch was open". Balance sheet: Liabilities PKR 228178.68. Posted cash coverage: ACCOUNTS PAYABLE 0.00, GOODS-RECEIVED ACCRUAL 228178.68. Database: 228,178.68 owed for goods received (242,895.68 by 00:28 after a second receipt; the Dashboard and aging screen still said the same).
- What should have happened: one answer to "what do I owe my distributors, and to whom". Today the Dashboard tile is never filled in (the code returns nothing for both tiles, always), the aging screen only knows about non-stock expense bills, and the only place the amount appears is one line called GOODS_RECEIVED_ACCRUAL on two accounting screens, with no supplier name and no due date although the supplier has 30-day terms. "No data recorded yet" is untrue once goods have been received.
- Screenshots: money-dashboard-payables-no-data-1440-light.png, money-ap-aging-nothing-outstanding-1440-light.png, money-balance-sheet-gulberg-liabilities-1440-light.png, money-cash-coverage-accrual-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:520-521 (`accountsPayableMinor: null, accountsReceivableMinor: null`, hard-coded) (CONFIRMED); the missing per-supplier view of goods owed is a gap, not a line (GUESS)
- Reproduced twice: yes (pass 3 00:23:33 to 00:24:04, pass 4 00:28:07 to 00:28:36, pass 5 00:33:20 to 00:33:47, and a fresh load for the screenshots at 00:27)
- Note: the Dashboard rebuild is known (PR 2390, 2437); this entry is about the number, not the layout.
- Re-check by a second tester: Confirmed, with a correction. Seen at 00:54 UTC as owner. Dashboard (All available and Gulberg) > Claims & aging: "ACCOUNTS PAYABLE — No data recorded yet", "ACCOUNTS RECEIVABLE — No data recorded yet". /pharmacy/accounts/ap-aging Gulberg: "Nothing outstanding / No supplier expense invoice for this branch was open at the end of 2026-12-01." and "0 invoices read". Balance sheet Gulberg cutoff 2 Dec: Liabilities PKR 243792.68 (row GOODS_RECEIVED_ACCRUAL). Posted cash coverage: ACCOUNTS PAYABLE 0.00, GOODS-RECEIVED ACCRUAL 243792.68. Database 243,792.68 (three posted receipts: 228,178.68 + 14,717.00 + 897.00). Corrections: (a) the amount is now 243,792.68, the 228,178.68 in the title was the 00:23 figure; (b) the aging screen is honestly titled "Supplier expense invoice aging" and says it covers non-stock invoices only, so it is not itself wrong; the real fault is the Dashboard tile, hard-coded to nothing at src/lib/pharmacy/reports.ts:520-521 (confirmed), plus no per-supplier view of goods owed; (c) the Dashboard tile shows a dash, not a zero, so it withholds the figure rather than stating a wrong one: a lead may fairly rate this CONFUSES. Possible overlap with the known Dashboard rebuild (PR 2390, 2437): I could not check whether those PRs fill the tile.
- Lead check: the lead read src/lib/pharmacy/reports.ts:520-521: the dashboard's payable and receivable figures are fixed at empty in the code. The dashboard is being rebuilt (PR 2390, PR 2437, which adds "Money owed"), so the dashboard half of this may already be replaced; the aging screen saying "Nothing outstanding" is not.

### F-068. Finance cannot show what the stock is worth today: its stock value stops at midnight this morning
- Severity: CONFUSES (the first tester rated it WRONG MONEY OR STOCK; changed on re-check)
- Role, screen: owner, Finance > Ledger reports > "Perpetual valuation" (/pharmacy/finance), 1440x900, light
- Steps: 1. As owner open Finance for Johar Town QA Branch (I used the address /pharmacy/finance?branch=branch_qa_second; the page's own "Working branch" picker leads to the same address). 2. Scroll to "Ledger reports". "Stock value at (midnight, PKT)" is already today's date and the date box will not take a later one. 3. Read "Perpetual valuation". 4. Open Accounts > Balance sheet for the same branch with "As of" set to tomorrow.
- What happened: Finance says "Stock value at 1 Dec 2026, 12:00 AM PKT ... No matching posted ledger rows." The Balance sheet for the same branch says INVENTORY 3129564.78. The shop had just loaded opening stock worth PKR 3,129,564.78 (187,650 units) at 05:15. Typing tomorrow's date into the address (ledgerAt=2026-12-02) is refused with "Choose real calendar dates with a period of 1–92 days, a valuation cutoff no later than today ... No ledger queries ran", and that message also blanks the margin and leakage sections of the page.
- What should have happened: the stock value screen should be able to show the value as of now (or end of today), like the Balance sheet does. As built, stock received, imported or sold today is never in the figure until tomorrow, and an owner who has just finished the opening import is told there is no stock value.
- Also: no screen shows stock value at retail (MRP), and Inventory shows no total value at all, only "expiring within N days".
- Screenshots: screenshots/money-finance-stock-value-johar-empty-1440-light.png, money-finance-stock-value-tomorrow-refused-1440-light.png, money-balance-sheet-johar-inventory-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/finance/ledger-reports.tsx:493-507 and :521 (cutoff is the start of the picked day and may not be later than now), :574 (date box max = today) (CONFIRMED by reading the code)
- Reproduced twice: yes (00:20:07 pass 2 and 00:27:26 fresh load; refusal of tomorrow at 00:16:03 pass 1 and 00:27:29)
- Re-check by a second tester: Confirmed, with a correction. Fresh load of /pharmacy/finance?branch=branch_qa_second at 00:53 UTC. "Perpetual valuation ... Stock value at 1 Dec 2026, 12:00 AM PKT. Branch: Johar Town QA Branch." then "No matching posted ledger rows. This is not proof of zero activity or complete cost coverage. Try another period or branch." Date box "Stock value at (midnight, PKT)" has value 2026-12-01 and max 2026-12-01. ledgerAt=2026-12-02 gives the red message quoted word for word ("Choose real calendar dates with a period of 1–92 days, a valuation cutoff no later than today, and a listed margin grouping. No ledger queries ran. Submitted filters: ...") and the valuation, margin and leakage blocks are not drawn. Balance sheet for Johar, cutoff 2 Dec: INVENTORY 3129564.78. Database: 187,650 units x cost = 3,129,564.78. File lines right (ledger-reports.tsx:493, :507, :521, :574). Correction on severity: no figure on the screen is wrong. The screen says in its own label and intro that the value is "taken at midnight at the start of its own chosen day", and the correct value is on the Balance sheet. It is a gap (no "as of now" stock value on Finance) and a misleading empty message on opening day, not wrong money. Not a test-data artefact: any stock received today is left out until tomorrow.

### F-069. Loyalty: the "How points are earned" choice always starts on "1% of spend", so saving any other loyalty setting quietly changes the earning rate
- Severity: WRONG MONEY OR STOCK
- Role, screen, size, theme: owner, Loyalty points (/pharmacy/loyalty), all sizes, both themes
- Steps to reproduce:
  1. Sign in as the owner and open Sell > Loyalty points.
  2. Read the "Earning rate" card: "Current earning rate: 5% of spend".
  3. Look at the form directly below, "How points are earned".
- What happened: "1% of spend" is the selected choice although the current rate is 5%. The same form also holds the point value, the expiry days, the khata tick box and the manager limit, and there is one button, "Save earning rate". Those four fields are filled in with the current values; the rate choice is not. An owner who only changes "Points expire after (days)" and presses Save also changes the rate from 5% to 1% for every customer, with no warning (the server records "the full program" on every save).
- What should have happened: the form should open on the rate that is in force (here 5%), or ask the owner to pick a rate before it can be saved.
- Screenshot: screenshots/v3-loyalty-rate-form-wrong-default-1440-light.png and v3-loyalty-rate-form-wrong-default-768-dark.png
- Likely file and line: src/app/(app)/pharmacy/loyalty/earn-rate-form.tsx:28 (`useState(presets[0]?.id ...)`), and src/app/(app)/pharmacy/loyalty/page.tsx:222-228 where the current values are passed in without the current rate; src/app/(app)/pharmacy/loyalty/earn-rate-actions.ts:38-41 sends the full program every time (CONFIRMED by reading the code)
- Reproduced twice: yes (seen on three separate page loads: 1440 light, 768 dark, 375 dark)
- Re-check by a second tester: Confirmed. Fresh load as owner, 1440 light. Card reads "CURRENT EARNING RATE 5% of spend"; the radio group below has "1% of spend" checked (value percent-1), the other four fields carry the current values (1, blank, ticked, 500). Database: pharmacy_loyalty_program_versions has one row, version 1, PERCENT_OF_SPEND, earnPoints 500 (= 5%). Code read: earn-rate-form.tsx:28 starts on presets[0]; page.tsx:222-231 passes defaults without the rate; earn-rate-actions.ts:38-52 always sends `option`; loyalty-router.ts programSettingsFor builds the rule from the option sent, with no carry-forward for the rate. So a save without touching the radio publishes version 2 at 1%. Not saved by me. To see it live: change only "Points expire after (days)", press "Save earning rate", then read the "Current earning rate" tile (would say 1% of spend) and the new "Earning rate history" table. Small caveat on severity: the button is labelled "Save earning rate" and the tile updates after the save, so an attentive owner can notice; the effect is on points earned from then on only.
- Lead check: confirmed by a live save. As owner, with the screen showing "Current earning rate: 5% of spend", the lead changed only "Points expire after (days)" to 365 and pressed "Save earning rate". The screen then showed "Current earning rate: 1% of spend" and the database holds a new version 2 at 1%. The lead then saved 5% and no expiry again (version 3), so the workspace is back as it was. Screenshots: screenshots/lead-loyalty-before-save-only-expiry-changed-1440-light.png, screenshots/lead-loyalty-after-save-rate-dropped-1440-light.png

### F-070. Profit and loss: the "Read profit and loss" button does nothing, so the owner cannot change the dates or the branch (the same on Finance "Read statements")
- Severity: CONFUSES
- Role, screen, size, theme: owner, Accounts > Profit and loss (/pharmacy/accounts/profit-loss) and Finance (/pharmacy/finance, "Read statements"), 1440x900, light
- Steps to reproduce:
  1. Sign in as the owner and open /pharmacy/accounts/profit-loss.
  2. Change the "From" date (for example to 20 November 2026).
  3. Press "Read profit and loss" (or press Enter in a date box).
- What happened: nothing. The address stays /pharmacy/accounts/profit-loss and the report for the default dates stays on screen. The other dates only load if they are typed into the address by hand.
- What should have happened: the report reloads for the chosen dates and branch.
- Screenshot: screenshots/lead-profit-loss-button-does-nothing-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/accounts/profit-loss/page.tsx:122 and src/app/(app)/pharmacy/finance/financial-statements.tsx:120: the shared Button is used without type="submit", and it defaults to type="button" (CONFIRMED by reading the code and the page: the button's type is "button")
- Reproduced twice: yes (first seen by the re-check tester on two fresh loads, then by the lead on two more)

### F-071. The Dashboard and Inventory round money to whole rupees, so they do not match Reports and the accounts
- Severity: CONFUSES
- Role, screen: owner (also finance and auditor), Dashboard (/dashboard) and Inventory (/pharmacy/inventory) against Reports (/pharmacy/reports). 1440x900, light
- Steps: 1. Open the Dashboard, read "Today's trade". 2. Open Reports with From and To both today.
- What happened: Dashboard "TODAY'S SALES PKR 1,090", "REFUNDS PKR 31", "CASH VARIANCE PKR -1". Reports, same moment: "SALES PKR 1,089.50", "REFUNDS PKR 30.50", "CASH VARIANCE PKR 1 short". Database: 1,089.50, 30.50, -1.00. Same for stock: Dashboard and Inventory "PKR 501,891" where Reports and its CSV say "PKR 501,890.85".
- What should have happened: the same figure written the same way. A cashier's refund of 30.50 shown as 31 on the owner's first screen invites a pointless hunt for 50 paisa. "PKR -1" and "PKR 1 short" should be one wording.
- Screenshots: money-dashboard-trade-rounded-1440-light.png (taken 00:27, by then PKR 1,122 / 539 / -1 / 31), money-reports-glance-today-1440-light.png
- Likely file and line: src/app/(app)/dashboard/pharmacy-dashboard-content.tsx:52 (`maximumFractionDigits: 0`); src/app/(app)/pharmacy/inventory/page.tsx:70 (same) (CONFIRMED)
- Reproduced twice: yes (passes 1 to 5)
- Re-check by a second tester: Confirmed. 00:53 to 00:55 UTC, owner. Dashboard (All and Gulberg): "TODAY'S SALES PKR 1,207", "GROSS MARGIN PKR 582", "CASH VARIANCE PKR -1", "REFUNDS PKR 31". Reports, 1 Dec, same branch choice: "SALES PKR 1,207.00", "GROSS MARGIN PKR 581.75", "CASH VARIANCE PKR 1 short", "REFUNDS PKR 30.50". Database: sales 1,207.00, refunds 30.50, variance -1.00. Inventory Johar: "PKR 151,638 / 501,891 / 958,991" against Reports "PKR 501,890.85". Lines right: pharmacy-dashboard-content.tsx:52 and inventory/page.tsx:70 (`maximumFractionDigits: 0`). The figures are the same amounts rounded, so CONFUSES is the right level.

### F-072. After the day is reopened, Dashboard and Reports still show the earlier close's shortage "PKR 1 short" as final, while Day close says "Awaiting count"
- Severity: CONFUSES
- Role, screen: owner, Day close (/pharmacy/counter/close), Reports, Dashboard. 1440x900, light
- Steps: 1. (Already done in this workspace) close the day with a 1 rupee shortage, then reopen it for trading (owner, 05:03). 2. Open Day close for Gulberg, today. 3. Open Reports for today. 4. Open the Dashboard.
- What happened: Day close: badge "REOPENED FOR TRADING", Expected 1165.50, Counted 1052.00, Variance "Awaiting count", one drawer open. Reports: "CASH VARIANCE PKR 1 short. REVIEW. Counted cash is short of expected on final closes. Review the close notes." Dashboard: "CASH VARIANCE PKR -1, Based on day closes". At that moment expected and counted were 113.50 apart on Day close because trading had resumed.
- What should have happened: once a day is reopened its earlier close is no longer the final word. Reports and Dashboard should say the day is open again (or "not final yet"), not keep presenting the old shortage as a final-close result.
- Screenshots: money-dayclose-reopened-cash-1440-light.png, money-reports-glance-today-1440-light.png, money-dashboard-trade-rounded-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:398 (the cash-variance query takes the latest close with `isFinal=true`; it never looks at `pharmacy_day_reopens`) (CONFIRMED by reading the query; the database row for close no. 1 still has isFinal = true after the reopen)
- Reproduced twice: yes (pass 3 00:23:39 to 00:23:49, pass 4 00:28:13 to 00:28:22, pass 5 00:33:26 to 00:33:33)
- Re-check by a second tester: Confirmed, with a correction. 00:54 UTC. Day close Gulberg 1 Dec: badge "REOPENED FOR TRADING", Expected cash 1170.50, Counted cash 1052.00, Variance "Awaiting count", "Running total so far: 0 of 2 open drawers counted." Reports: "CASH VARIANCE PKR 1 short / REVIEW / Counted cash is short of expected on final closes. Review the close notes." Dashboard: "CASH VARIANCE PKR -1 / Based on day closes". Database: close no. 1 isFinal = true, variance -1.00, one row in pharmacy_day_reopens. Code at src/lib/pharmacy/reports.ts:398 reads the latest isFinal close and never the reopen table (confirmed). Corrections: expected is now 1170.50 (tester quoted 1165.50 at 00:33) and two drawers are open, not one. Fair context for the lead: the 1.00 shortage is a real, booked loss on the 25 drawers already counted (ledger CASH_OVER_SHORT 1.00), so the number is not wrong; only the "final closes" wording is stale once the day is reopened.

### F-073. "Cash" means four different amounts on four screens for the same day
- Severity: CONFUSES
- Role, screen: owner, Reports, Day close, Finance, Accounts > Cash flow. 1440x900, light
- Steps: open each screen for Gulberg, today, within the same minute (pass 3, 00:23:41 to 00:23:59).
- What happened: Reports "CASH PKR 1,058.50" (cash taken for sales, before refunds, without khata repayments). Day close "CASH ... Net 1028.00" (after refunds) and "Expected cash 1053.00" (after refunds, plus khata repayments). Finance "Cash PKR 1052.00" (the books: expected less the 1 rupee written off). Cash flow "CLOSING 1058.00" (cash and bank together, although the page is titled Cash flow and the column is not labelled "cash and bank"). All four are arithmetically right against the database.
- What should have happened: the owner compares the Reports "Cash" tile with the cash in the drawer. It should either be the expected drawer cash, or carry a plain label such as "Cash sales before refunds". The Cash flow total should say it includes the bank.
- Screenshots: money-reports-glance-today-1440-light.png, money-dayclose-reopened-cash-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:398 (`cashMinor` = sum of CASH tenders only) (CONFIRMED); label text in src/app/(app)/pharmacy/reports/page.tsx (GUESS)
- Reproduced twice: yes (pass 3: 1,058.50 / 1028.00 / 1053.00 / 1052.00 / 1058.00; pass 5: 1,171.00 / 1140.50 / 1165.50 / 1164.50 / 1170.50)
- Re-check by a second tester: Confirmed, with a correction. 00:54 to 00:55 UTC, Gulberg, 1 Dec: Reports "CASH PKR 1,176.00"; Day close "CASH · Received 1176.00 · Refunds 30.50 · Net 1145.50 PKR" and "Expected cash 1170.50"; Finance "Cash PKR 1169.50"; Cash flow CLOSING 1175.50. Database: cash tenders 1,176.00, refunds 30.50, khata paid in 25.00, cash in books 1,169.50, bank 6.00. All arithmetically right, as the tester says. Correction: the Cash flow page does show where the extra 6.00 comes from (its movement list labels each row "Cash" or "JazzCash", and Finance shows "Bank PKR 6.00" on the next line), so "includes the bank" is discoverable, though the total column is not labelled. This is a labelling problem, not a wrong figure.

### F-074. "Sales" on Reports and "Sales revenue" in Finance differ by the day's refunds, and no screen shows gross, discounts, refunds, net and the number of bills together
- Severity: CONFUSES
- Role, screen: owner, Reports and Finance / Accounts > Profit and loss. 1440x900, light
- Steps: 1. Reports, From and To today, Gulberg: read SALES. 2. Accounts > Profit and loss, Gulberg, From today, To tomorrow: read SALES REVENUE and Net revenue.
- What happened: Reports "SALES PKR 1,089.50". Profit and loss "SALES REVENUE 1059.50", "Net revenue 1059.00". Three different "sales" numbers for one day. The bills came to 1,090.00 before discounts. Reports takes off the 0.50 discount but not the 30.50 of refunds (it shows refunds in a separate tile), giving 1,089.50. Profit and loss "Sales revenue" takes off the refunds but not the discount, giving 1059.50, and "Net revenue" takes off both, giving 1059.00. Neither screen says next to the number what has and has not been taken off.
- Also missing everywhere: the number of bills today (database: 14, later 16), sales by payment method for a date range (only Day close shows cash / khata / wallet, for one day, and only as long as you can open Day close), tax.
- What should have happened: one "Sales today" block that reads gross, less discounts, less refunds, equals net, with the bill count, and the same words on both screens.
- Screenshots: money-reports-glance-today-1440-light.png, money-finance-statement-formats-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:388-397 (Sales = line gross less line discount, refunds not deducted) (CONFIRMED)
- Reproduced twice: yes (pass 2 and pass 3: 1,089.50 against 1059.50; pass 5: 1,202.00 against 1172.00)
- Re-check by a second tester: Confirmed. 00:54 to 00:55 UTC. Reports Gulberg 1 Dec "SALES PKR 1,207.00"; Profit and loss 1 Dec to 2 Dec "SALES REVENUE 1177.00", "SALES DISCOUNT 0.50", "Net revenue 1176.50". Database: gross 1,207.50, discounts 0.50, refunds 30.50, 17 completed bills. 1,207.50 - 0.50 = 1,207.00; 1,207.50 - 30.50 = 1,177.00; less 0.50 = 1,176.50. No bill count on either screen. Lines right (reports.ts:388-397). Each figure is correct for its own definition; the fault is the missing explanation.

### F-075. Several money screens leave today out when they open, so they show nothing or zeros beside screens that show today's sales
- Severity: CONFUSES
- What this is: The default date on the Balance sheet, on Finance's gross-margin comparison and on Finance's stock value ends at last midnight, while the rest of the same pages include today. On a day with sales the owner sees "No posted balances" or 0.00 next to today's real figures. Partly a test-data effect here (all sales in this workspace are dated today); a shop with history would see yesterday's figures with today silently missing.
- Seen in 3 groups of screens, each reproduced twice by its tester:
  - Money: Some screens leave today out when they open and others include it, so the same page can show a profit of 523.00 and 0.00
  - Accounts and Finance screens: Balance sheet opens empty on a day that has sales ("No posted balances")
  - Accounts and Finance screens: Finance: the "Gross-margin comparison" shows all zeros while the sections above it show sales
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-075.

### F-076. Balance sheet never says which branch it is for, and has no way to change branch
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/balance-sheet`, all sizes
- Steps: 1. Open Accounts > Balance sheet. 2. Look for a branch name or a branch picker.
- What happened: there is only a date. The page silently shows the first branch by name (Gulberg). The name "Gulberg" is nowhere on the screen. The only way to see Johar Town's balance sheet is to go to Finance, scroll 11 screens down to "Working branch", switch, scroll back up and press "Balance sheet". An owner with two shops will read this as the balance sheet of the whole business. At 00:27 UTC the two branches were PKR 243,151.30 (Gulberg) and PKR 3,129,564.78 (Johar Town) in assets, so the difference is large.
- Should happen: show the branch name in the heading and offer the same branch picker the other 9 report screens have.
- Screenshot: `v1-balance-sheet-codes-1440-light.png`
- Likely file and line: `balance-sheet/balance-sheet-report.tsx:79-95` (form has a hidden branch field only), `page.tsx:53-56` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Loaded with cutoff 2 Dec: no combobox on the page, the word "Gulberg" does not appear anywhere in the main area; address carries branch=branch_pharmacy_counter_e2e from a hidden field (balance-sheet-report.tsx:81). page.tsx:46-56 picks the first active branch by name. Not test data.

### F-077. Cash flow says "Choose an active branch" while a branch is already chosen
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/cash-flow`, all sizes
- Steps: 1. Open Accounts > Classified cash-flow projection.
- What happened: the branch box already shows "Gulberg Counter E2E" and both dates are filled in, but the card below says "Projection unavailable. Choose an active branch to authorize and read its projection. No financial data is shown." Nothing loads until "Show cash flow" is pressed with the values that were already there. Profit and loss, which looks the same, loads straight away.
- Should happen: load the report for the branch shown, or leave the branch box empty.
- Screenshot: `v1-cash-flow-says-choose-branch-1440-light.png`
- Likely file and line: `accounts/cash-flow/page.tsx:65` (report only runs when the address has a branch) and `:146` (box pre-selects the first branch) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Fresh load: branch box shows "Gulberg Counter E2E", dates 11/01/2026 and 12/02/2026, card "Projection unavailable / Choose an active branch to authorize and read its projection. No financial data is shown." Pressing "Show cash flow" unchanged loads the report (1170.50). cash-flow/page.tsx:65 and :146 as cited.

### F-078. Fiscal exception screen asks the owner to type an internal "branch ID", and answers "Access denied" if they type the branch name
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/fiscal-exceptions`, all sizes
- Steps: 1. Open Accounts > Fiscal exception evidence. 2. In "Active branch ID" type `Gulberg Counter E2E`. 3. Created from 1 Nov 2026, Created before 2 Dec 2026. 4. Press "Apply evidence window".
- What happened: "Evidence unavailable. Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required." The owner is the admin. The screen only works with the hidden code `branch_pharmacy_counter_e2e`, which no screen shows the owner; the help line says "Use the branch ID from your workspace administrator" (the owner is that person). Every other accounts screen has a branch list.
- Should happen: a branch list like the other screens; and a wrong branch should say "branch not found", not "access denied".
- Screenshots: `v1-fiscal-asks-for-branch-id-1440-light.png`, `v1-fiscal-branch-name-access-denied-1440-light.png`
- Likely file and line: `accounts/fiscal-exceptions/page.tsx:46-49, 65` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Followed the steps exactly. With "Gulberg Counter E2E": "Evidence unavailable / Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required." With branch_pharmacy_counter_e2e the register loads ("Gulberg Counter E2E · branch_pharmacy_counter_e2e", CONFIGURED: OFF, 0 rows). Label "Active branch ID" and help line quoted exactly (page.tsx:47, :65).

### F-079. Journal entry lookup shows money in paisa: Rs 300.00 appears as "30000"
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/journal-entry-lookup`, all sizes
- Steps: 1. Open Accounts > Journal entry lookup. 2. Branch Gulberg, Journal entry ID `cmx3x0lvm006f1b7dxcnoi90a` (a Rs 300.00 cash payment), from 1 Dec 2026 12:00 AM until 2 Dec 2026 12:00 AM. 3. Press "Look up exact entry".
- What happened: the lines read CASH / DEBIT / 30000 and SALES_CLEARING / CREDIT / 30000 under the column "Amount (minor)", with the total "30000 / 30000 / 0". The card is titled "Authorized branch slice" and shows the branch as `branch_pharmacy_counter_e2e`, the source as `PHARMACY_TENDER · cmx3x0lv7006e1b7dw4v5vhid`, and each line by its internal ID. Account activity has the same habit in its "Details": "0 + 22818768 − 56125 = 22762643 (smallest currency unit)".
- Also: the screen can only be used by typing a 25-character internal entry ID. That ID is only found by opening a journal row on Finance and copying "Entry cmx3…"; there is no link from the row to this screen.
- Should happen: PKR 300.00, the branch name, and a link from the journal row.
- Screenshot: `v1-journal-lookup-amount-in-paisa-1440-light.png`
- Likely file and line: `accounts/journal-entry-lookup/page.tsx:299-306` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Followed the steps: lines "CASH DEBIT 30000" and "SALES_CLEARING CREDIT 30000", footer "Branch-slice debit / credit / signed difference 30000 / 30000 / 0", card "Authorized branch slice", Branch "branch_pharmacy_counter_e2e", Source "PHARMACY_TENDER · cmx3x0lv7006e1b7dw4v5vhid". SELECT on finance_journal_lines: amountMinor 30000 both lines (= PKR 300.00); Cash flow lists the same payment as "PKR 300.00". page.tsx:299-306 right.

### F-080. Finance is one page 16 screens long, and the branch switch for its reports is 11 screens down
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/finance`; measured at 1440x900 (page 11,862 px tall in a 721 px window; 32 screenfuls at 375 px)
- Steps: 1. Open Finance. 2. Try to see the same statements for the other branch.
- What happened: the page stacks, in this order: profit and loss, balances, trial balance, cash flow, the journal, stock value, gross margin, leakage, true profit, margin comparison, then "Working branch" (the branch switch, 8,038 px down), then five settings panels (wallet details, khata reminders, maximum discount, when the business day ends, whole-bill discount), then settlement batch, money movement, close period, recent transactions, bank reconciliation and tax profile. There are no tabs, no jump links and no "back to top". The switch that decides which branch all the reports above are for sits below them. Shop settings such as "When the business day ends" are buried between reports and posting forms, where nobody would look for them.
- Should happen: the contract's detail-page recipe (section 7) asks for "tabs or anchored sections"; the branch switch belongs at the top next to the heading.
- Screenshot: `v1-finance-branch-switch-far-down-1440-light.png`
- Likely file and line: `src/app/(app)/pharmacy/finance/page.tsx:332-454` (order of sections; branch form at 420) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. Measured at 1440x900: scroll height 12,018 px in a 721 px window (16.7 screens; grows with the journal), "Working branch" at 8,038 px, after Gross-margin comparison and before the wallet/reminder/discount/day-end panels. Correction: the contract quote "tabs or anchored sections" (section 7) is from the "Organization/detail page" recipe; Finance is not clearly that page type, so treat it as a usability finding, not a contract break. Branch form is at finance/page.tsx:422.

### F-081. No statement can cover more than 92 days, so there is no yearly profit and loss
- Severity: CONFUSES
- Role, screen, size, theme: Owner; tried on Profit and loss, Trial-balance control and Cash flow (the same 92-day limit is in the code for Account activity, Journal entry lookup, Journal download, Fiscal exceptions and Finance's statements)
- Steps: 1. Open Accounts > Profit and loss. 2. Branch Gulberg, From 1 Jan 2026, To 2 Dec 2026. 3. Press "Read profit and loss".
- What happened: "Report unavailable. Choose one branch and a valid date window of up to 92 days, with the exclusive end after the start, then retry." Trial balance: "Report controls need attention. Choose a date window greater than zero and no longer than 92 days." Cash flow: "Projection unavailable. Choose an active branch and a valid date window of at most 92 days, then retry." The limit is not mentioned before the owner presses the button (only Finance's lower sections mention it).
- Should happen: an owner or their accountant needs a tax-year statement. If the limit stays, say so next to the date fields.
- Screenshot: `v1-profit-loss-year-refused-1440-light.png`
- Likely file and line: `accounts/profit-loss/page.tsx:74`, `trial-balance-control/page.tsx:70`, `cash-flow/page.tsx:113`, `src/server/routers/pharmacy-finance.ts:77` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed, with a correction. The three refusal sentences are exact (Trial balance and Cash flow reproduced through their forms; pharmacy-finance.ts:75 holds the 92-day rule, cited as :77). Correction to the steps, and a missed defect: on Profit and loss step 3 cannot be done. The "Read profit and loss" button is rendered type="button" and does nothing (two fresh loads: click and Enter both leave the address at /pharmacy/accounts/profit-loss and the 1 Nov-2 Dec report on screen). The refusal only appears when the dates are put in the address (?branch=...&from=2026-01-01&to=2026-12-02). So on that screen the owner cannot change branch or dates at all: profit-loss/page.tsx:122 `<Button className="min-h-11" ...>` has no type="submit" (shared Button defaults to type="button"). Same defect on Finance: "Read statements" (finance/financial-statements.tsx:120) is type="button"; changing "Until" and pressing it or Enter does nothing (two fresh loads). All other 15 screens' filter buttons are type="submit" (DOM sweep). This dead-button defect deserves its own finding (CONFUSES; arguably higher, since the Finance statement period cannot be changed from that form).

### F-082. "Download account entries" says "Some entries are missing" when it only means there is a second page
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/journal-evidence-export`, all sizes
- Steps: 1. Open Accounts > Journal evidence export. 2. Branch Gulberg, 1 Nov 2026 to 2 Dec 2026, Page 1. 3. Press "Read authorized page".
- What happened: "Some entries are missing · Other activity may not be included". Opening "Details" shows "Page 1 · 25 entries returned · page cap 25 · 47 entries counted in the window." Nothing is missing; there are 47 entries and the page holds 25. For Johar Town (1 entry) the same line says "Page ready".
- Should happen: "Showing 1 to 25 of 47. Go to page 2 for the rest", with a Next button instead of a page number box.
- Screenshot: `v1-journal-export-some-entries-missing-1440-light.png`
- Likely file and line: `accounts/journal-evidence-export/page.tsx:240` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Followed the steps: "Some entries are missing · Other activity may not be included"; Details: "Page 1 · 25 entries returned · page cap 25 · 53 entries counted in the window." (53 now, 47 when the tester looked; SELECT gives 55 a few minutes later as other testers post). page.tsx:240 right. The Johar Town "Page ready" case not re-checked.

### F-083. General journal vouchers: the empty screen points to "voucher commands" that are not on the screen
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/accounts/general-journal`, all sizes
- Steps: 1. Open Accounts > General journal vouchers. 2. Choose Gulberg, press "Show vouchers".
- What happened: "No journal vouchers exist for this branch yet. Drafts saved through the voucher commands appear here." There is no button, form or link to make a voucher on this screen, and nothing called "voucher commands" anywhere in the menus. The card under it lists the "Allowed voucher accounts".
- Should happen (contract section 6: "Pair empty tables with a useful next action or explanation"): a "New voucher" action, or a sentence saying where vouchers are made.
- Screenshot: `v1-vouchers-empty-points-to-commands-1440-light.png`
- Likely file and line: `accounts/general-journal/page.tsx:174` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Gulberg > "Show vouchers": "No journal vouchers exist for this branch yet. Drafts saved through the voucher commands appear here." The only controls in the main area are the branch box and "Show vouchers". No voucher-creating screen found by a search of src/app and src/components. page.tsx:174 right.

### F-084. Tax profile asks for the rate as "Rate (0–1)"
- Severity: CONFUSES
- Role, screen, size, theme: Owner, `/pharmacy/finance` > Publish tax profile, all sizes
- What happened: the field is labelled "Rate (0–1)" with the faint example "0.18". An owner thinking "18%" must know to type 0.18. Next to it: "Medicine PCT / HS code", "SRO reference (always provisional)", "Verify against the final gazette before operational use."
- Should happen: "Tax rate (%)" taking 18.
- Not tested: what happens if 18 is typed (publishing changes data, outside this lane).
- Screenshot: `v1-finance-tax-rate-0-1-1440-light.png`
- Likely file and line: `finance/page.tsx:958` (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Seen on Finance > Publish tax profile: label "Rate (0–1)", faint "0.18", "Medicine PCT / HS code", "SRO reference (always provisional)", "Verify against the final gazette before operational use." page.tsx:958. What happens when 18 is typed NEEDS A WRITE (pressing "Publish approved version" with 18 in the rate box, then reading the error or the saved rate) and was not done.

### F-085. Finance's "Balance sheet" button does not look like a button
- Severity: COSMETIC
- Role, screen, size, theme: Owner, `/pharmacy/finance`, all sizes, both themes
- What happened: the header action "Balance sheet" is drawn as plain bold text: its border and background are fully transparent (measured `border 1px rgba(0,0,0,0)`), and it sits 28 px to the left of the heading text, under the description, not right-aligned. It reads as a stray label.
- Likely file and line: `finance/page.tsx:324-329` uses the shared `outline` button style, `src/components/ui/button.tsx:13-14` (`border-border` comes out transparent) (GUESS on the cause; if so every "outline" button in the product is affected: "Previous page"/"Next page" on Fiscal exceptions use it too)
- Screenshot: `v1-finance-header-action-not-a-button-1440-light.png` (the words "Balance sheet" under the description)
- Reproduced twice: yes (light and dark)
- Re-check by a second tester: Confirmed, with a correction. Seen: plain bold "Balance sheet" under the description, x=55 against heading x=83 (28 px left), border rgba(0,0,0,0), background transparent. Correction to the cause and scope: it is NOT every outline button. "Previous page"/"Next page" on Fiscal exceptions (`<Button variant="outline">`) do have a border (rgb(233,233,229)). The Finance link uses the raw class string `buttonVariants({variant:'outline',size:'lg'})` on a Link (finance/page.tsx:327), which keeps both `border-transparent` and `border-border`; the transparent one wins. The Button component merges classes and is fine. Only links styled with raw buttonVariants(outline) are affected.

### F-086. On a phone the money columns of the statements are off-screen
- Severity: COSMETIC
- Role, screen, size, theme: Owner, 375x812, both themes
- What happened: Balance sheet shows only "Classification / account" and "Normal side" (DEBIT/CREDIT); both amount columns need a sideways swipe inside the table (table is 636 px in a 301 px box). Trial-balance control: the totals table is 1,422 px wide in a 301 px box (about five swipes). Cash coverage: the answer ("Coverage", "Status") is the last of 10 columns (1,189 px). Finance margin tables: only the batch name is visible. The page itself never scrolls sideways (good).
- Should happen: put the amount next to the name on narrow screens (drop "Normal side" first), or stack rows as cards.
- Screenshot: `v1-balance-sheet-amounts-offscreen-375-dark.png`
- Reproduced twice: yes (light and dark)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-087. The cash coverage CSV gives amounts in paisa under technical column names
- Severity: COSMETIC
- Role, screen: owner, Accounts > Posted cash coverage > "Export KPI CSV", 1440x900, light
- Steps: 1. Open the screen for Gulberg, cutoff tomorrow. 2. Press "Export KPI CSV".
- What happened: the screen shows CASH 1052.00, BANK 6.00. The file has columns "cash_minor","bank_minor","numerator_minor","cutoff_exclusive_utc" and values "105200","600", cutoff "2026-12-01T19:00:00.000Z" (UTC). An owner or accountant opening it in a spreadsheet reads one hundred and five thousand.
- What should have happened: rupees with two decimals and plain headings, as the Reports CSV already does ("Sales","PKR 1,089.50").
- Evidence: scratchpad/money/dl/liq-gul-0-posted-cash-coverage-kpi.csv
- Likely file and line: src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx (GUESS)
- Reproduced twice: yes (downloaded 00:18:18 and 00:35:02; second file: "cash_minor" "116450" for 1164.50 on screen)
- Re-check by a second tester: Confirmed. Pressed "Export KPI CSV" myself at 00:58 UTC (a browser-side download, nothing saved on the server). File: "cash_minor","bank_minor",...,"cutoff_exclusive_utc" with "118950","3100", cutoff "2026-12-01T19:00:00.000Z". (Cash had moved to 1189.50 and bank to 31.00 by then because other testers were selling.) Columns defined in src/lib/pharmacy/accounts/liquidity-kpi.ts:151-158, not in the page file the tester guessed.

### F-088. The auditor is shown the cost value of expiring stock on the Dashboard and Reports but not on Inventory
- Severity: CONFUSES
- Role, screen: auditor, Dashboard, Reports, Inventory. 1440x900, light
- Steps: 1. Sign in as qa.auditor. 2. Dashboard > Expiry exposure. 3. Reports, today. 4. Stock > Inventory, scroll to "Near-expiry and return windows".
- What happened: Dashboard "EXPIRY VALUE · 60 DAYS PKR 151,638", "· 90 DAYS PKR 501,891"; Reports "EXPIRING IN 90 DAYS PKR 501,890.85" (while Sales, Margin, Cash and Refunds on the same Reports page are hidden as "—"). Inventory for the same person shows "EXPIRES WITHIN 60 DAYS 1,060 units" with no rupee value (the owner sees PKR there).
- What should have happened: one rule. Either cost values are for people with financial access (then Dashboard and Reports should hide them from the auditor too) or they are not (then Inventory should show them).
- Screenshots: money-auditor-dashboard-expiry-value-1440-light.png, money-auditor-reports-expiry-value-1440-light.png, money-auditor-inventory-expiry-units-1440-light.png (Johar Town: "8,060 units" where the Dashboard says PKR 151,638)
- Likely file and line: src/server/routers/pharmacy-inventory.ts:2167 (Inventory shows cost only with `reports:financial`) against src/lib/pharmacy/reports.ts:125-152 (expiry value needs only `reports:operational`) (CONFIRMED)
- Reproduced twice: yes (00:21:55 to 00:22:32 and 00:34:43 to 00:34:55, fresh loads, both branches)
- Re-check by a second tester: Confirmed. As qa.auditor, 00:59 UTC, Johar Town: Dashboard "EXPIRY VALUE · 60 DAYS PKR 151,638", "· 90 DAYS PKR 501,891", "· 180 DAYS PKR 958,991"; Reports "EXPIRING IN 90 DAYS PKR 501,890.85" while SALES, GROSS MARGIN, CASH, CASH VARIANCE, REFUNDS are "—"; Inventory "EXPIRES WITHIN 60 DAYS 8,060 units", no rupee value. Gulberg Inventory: "1,060 units". Code as cited (pharmacy-inventory.ts:2167 needs reports:financial; reports.ts expiry metrics need reports:operational). Which of the two rules is intended is a product decision; the inconsistency is real.

### F-089. Day close for an earlier date warns about today's unpaid bills
- Severity: COSMETIC
- Role, screen: owner, Day close (/pharmacy/counter/close), 1440x900, light (same at 375x812)
- Steps: 1. Open Day close, branch Gulberg. 2. Set "Business date" to 30 Nov 2026 (a day with no drawers and no sales).
- What happened: "Expected 0.00, Counted 0.00, No drawers were opened for this date" and, in amber, "8 open bills are still unpaid and holding stock. Resume or void them from Open bills on the counter." All 8 open bills were started on 1 Dec (database: first 04:45, last 05:31 Karachi time on 1 Dec).
- What should have happened: the warning belongs to the day the bills were opened on (or should say "today"). On an old date it suggests that day still has unpaid bills.
- Screenshot: money-dayclose-30nov-open-bills-1440-light.png
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx:643-645 (shows the branch's open bills whatever date is picked) (GUESS: the count is not filtered by the chosen date)
- Reproduced twice: yes (00:25:43 "7 open bills", 00:36 at 375 wide and 00:37:29 "8 open bills")
- Re-check by a second tester: Confirmed. /pharmacy/counter/close Gulberg, date 30 Nov 2026, 00:54 UTC: "OPEN DAY", Expected 0.00, Counted 0.00, "9 open bills are still unpaid and holding stock. Resume or void them from Open bills on the counter.", "No drawers were opened for this date." Database: 9 OPEN bills, first created 23:45 UTC 30 Nov (04:45 on 1 Dec in Karachi), last 00:47 UTC 1 Dec; none belongs to 30 Nov. Lines right (day-close-console.tsx:643-645).

### F-090. With "All available" branches chosen, stock alerts read "Not calculated yet" although Gulberg alone shows 286
- Severity: CONFUSES
- Role, screen: owner, Reports (/pharmacy/reports) and Dashboard > Stock actions. 1440x900, light
- Steps: 1. Reports, From and To today, Branch "Gulberg Counter E2E": read STOCK ALERTS. 2. Change Branch to "All available". 3. Same on the Dashboard branch picker.
- What happened: Gulberg: "STOCK ALERTS 286", "RECOMMENDED ORDERS 0" (database: 286 open stock alerts at Gulberg). All available: "STOCK ALERTS Not calculated yet", "RECOMMENDED ORDERS Not calculated yet". Dashboard the same: Gulberg 286, All available "Not calculated yet ... Refresh them in Inventory." The reason is that Johar Town's alerts have never been worked out, and the total is withheld until every branch has been.
- What should have happened: an owner on the all-branches view (the view the Dashboard opens on) should not lose sight of 286 known alerts. Show "286 at Gulberg; Johar Town not calculated yet", or the known count with a note.
- Evidence: scratchpad/money/p3.js output (00:39:40 to 00:40:04); the Reports screenshot money-reports-glance-today-1440-light.png shows the "Not calculated yet" wording on the all-branches view.
- Likely file and line: src/lib/pharmacy/reports.ts:477-491 and :505 (the count is returned only when every selected branch has at least one stock alert on record; otherwise nothing) (CONFIRMED by reading the code; it is deliberate, see the definition text at :100)
- Reproduced twice: yes (00:39:40 to 00:39:48 and 00:39:50 to 00:39:57, then Dashboard 00:40)
- Re-check by a second tester: Confirmed, with a correction. 00:54 UTC. Reports Gulberg: "STOCK ALERTS 286", "RECOMMENDED ORDERS 0". Reports All available: both "Not calculated yet". Dashboard Gulberg: "OPEN STOCK SIGNALS 286"; All available: "Not calculated yet / Stock signals have not been worked out for this scope. Refresh them in Inventory." Database: 286 OPEN rows in pharmacy_stock_signals for Gulberg, none for Johar Town. Corrections: the Dashboard tile is named "OPEN STOCK SIGNALS", not "STOCK ALERTS"; the behaviour is deliberate (reports.ts:475-491 and :505, comment DEV-729: a zero is never shown for a branch that has not been evaluated). It depends on Johar Town never having had its signals worked out, which is the normal state of any newly opened branch, so not a pure test-data artefact; it should clear once someone refreshes stock signals for Johar Town in Inventory (a save I may not make).

## Findings: roles and permissions

What each built-in role is shown against what the server allows. The full role-by-menu table and the role-by-screen matrix (10 roles, 67 addresses) are in `lanes/perm.md`.

### F-091. A cashier who works only at the second branch cannot open the Refill program at all
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: cashier2 (assigned only to Johar Town QA Branch), /pharmacy/orders/refills, 1440x900 light
- Steps: 1. Sign in as qa.cashier2. 2. Open Counter > Customer orders > Refill program (or type /pharmacy/orders/refills).
- What happened: the page shows only "Your role cannot manage refill subscriptions at this branch. Ask the owner for the customer orders permission and a branch assignment." There is no branch picker, so the cashier cannot move to their own branch. Adding `?branch=branch_qa_second` to the address changes nothing. The cashier has the customer orders permission and a branch assignment; the screen simply opened on Gulberg (the first branch in the list) and refused that.
- The same thing happens to a Gulberg-only cashier who picks "Johar Town QA Branch" in the Branch picker on this page: the whole page is replaced by that sentence, the picker is gone, and only a reload brings it back.
- Should be: open on a branch the person is assigned to, and offer only those branches.
- Screenshots: perm-cashier2-refills-dead-end-1440-light.png, perm-cashier-refills-branch-other-branch-1440-light.png
- Likely file and line: src/components/pharmacy/refill-program-console.tsx:104 (default is `branches[0]`) and :148 (the refusal replaces the picker) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. As qa.cashier2, fresh load of /pharmacy/orders/refills, ?branch=branch_qa_second and ?branchId=branch_qa_second all show only the card "Refill subscriptions" with the exact sentence "Your role cannot manage refill subscriptions at this branch. Ask the owner for the customer orders permission and a branch assignment." No picker (0 comboboxes). SELECT confirms cashier2 has an active assignment to branch_qa_second only and the Cashier role holds pharmacy:orders, so the message is false for this person. Second part also reproduced as qa.cashier: picker offers both branches; choosing "Johar Town QA Branch" (a selection, no save) replaces the whole card with the same sentence, picker gone, server 403. Code read: src/components/pharmacy/refill-program-console.tsx:104 (`branchChoice || branches[0]`) and :148-157 (FORBIDDEN returns early without the picker); the branch list is every active branch ordered by name (src/server/routers/pharmacy-ordering.ts:307-313), so this hits any single-branch member whose branch is not alphabetically first. Not a test-data artefact.
- Lead check: seen again by the lead on two fresh loads as the second-branch cashier: the Refill program shows only "Your role cannot manage refill subscriptions at this branch" and no branch picker.

### F-092. Customer orders opens on another branch and shows that branch's stock and prices
- Severity: CONFUSES
- Role, screen: cashier2 (Johar Town only) and cashier (Gulberg only), /pharmacy/orders, 1440x900 light. Also procurement, inventory, finance, auditor by typing the address.
- Steps: 1. Sign in as qa.cashier2. 2. Counter > Customer orders.
- What happened: "Fulfilling branch" is pre-set to "Gulberg Counter E2E · Lahore", a branch this cashier is not assigned to, and the catalogue shows Gulberg's stock and prices ("Fathomcof E2E, 3 PACKS, PKR 180.00", "Fathomol, 0 PACKS, PKR 250.00"). The staff parts of the page are missing with no explanation: no "Customer app requests" card, no "Ordering for customer" picker, and the queue is titled "Your orders" as if the cashier were a customer. Only after the cashier changes Fulfilling branch to Johar Town do "Ordering for customer" and "Branch fulfilment queue" appear.
- For the Gulberg cashier both pickers offer "Johar Town QA Branch". Picking it in the "Branch" picker of "Customer app requests" makes that whole card disappear without a message (the server answered "forbidden"); picking it under "Fulfilling branch" switches the catalogue to the other branch.
- Should be: start on the person's own branch; do not offer or show branches they are not assigned to, or say plainly "you are not assigned to this branch".
- Screenshots: perm-cashier2-orders-opens-on-other-branch-1440-light.png, perm-cashier-orders-branch-other-branch-1440-light.png, perm-cashier-orders-fulfillingbranch-other-branch-1440-light.png, perm-auditor-orders-by-address-1440-light.png
- Likely file and line: src/components/pharmacy/customer-ordering-console.tsx:224 (`selectedBranchId || branches[0]`) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Not tested: whether "Place order" for the other branch is accepted (that would change data).
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: seen again by the lead on two fresh loads: the second-branch cashier's Customer orders opens on Gulberg and lists Gulberg's packs and prices.

### F-093. Manager is shown "Reports & Insights" in the menu, is told managers get reports, and is then refused
- Severity: CONFUSES
- Role, screen: manager, /pharmacy/reports, 1440x900 light (and the phone drawer)
- Steps: 1. Sign in as qa.manager. 2. Click "Reports & Insights" in the top menu.
- What happened: "Reports unavailable: You need the operational reports permission to view pharmacy reports. Ask your workspace administrator to grant it." Three other places say the opposite: the menu offers the entry; the manager's dashboard says "Owner reports stay with the owner and managers."; and Team > Role access > Manager lists, under "Manage their branches" (ticked), "Read the Reports centre, replenishment report, daily work pack and supplier list for their branches" and "Save their Reports centre dashboard layout". The Replenishment report itself (/pharmacy/reports/replenishment) does open for the manager, but the only link to it is on the refused page.
- Should be: either the manager gets the Reports centre for their branches, or the menu entry, the dashboard sentence and the role description are removed.
- Screenshots: perm-manager-reports-menu-entry-refused-1440-light.png, perm-manager-dashboard-says-reports-for-managers-1440-light.png, perm-owner-role-panel-manager-reads-reports-centre-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/page.tsx:113-121 (page lock asks only for `reports:operational`) (CONFIRMED by reading the code); menu entry src/components/layout/sidebar.tsx:409-417; description src/lib/abac/pharmacy-sub-roles.ts:546; dashboard sentence src/app/(app)/dashboard/pharmacy-staff-home.tsx:32
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: seen again by the lead on two fresh loads: the manager's menu shows "Reports & Insights" and the page answers "Reports unavailable. You need the operational reports permission".

### F-094. Purchasing tab "Returns & claims" is always shown but refuses Manager and Procurement
- Severity: CONFUSES
- Role, screen: manager, procurement; /pharmacy/purchasing > "Returns & claims" tab; 1440x900 light
- Steps: 1. Sign in as qa.procurement (or qa.manager). 2. Purchasing. 3. Click the tab "Returns & claims" (also the card "Returns & claims" on the overview).
- What happened: "You do not have purchasing access: Supplier returns, debit notes and supplier credit need both the procurement capability and financial report access. Ask a workspace administrator to add financial report access to your role. Nothing on this page has been hidden because of missing data — the surface itself is closed to your role." The title is wrong (they do have purchasing access; they are on a purchasing tab), and "procurement capability" and "surface" are not shop words.
- Should be: hide the tab for people who cannot use it, or name the real reason in the title.
- Screenshots: perm-procurement-returns-tab-refused-1440-light.png, perm-manager-returns-tab-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_lib/console.ts:31 (tab listed for everyone) (CONFIRMED); src/app/(app)/pharmacy/purchasing/returns/page.tsx:111-121 (GUESS, from the code-reading note)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-095. Inventory page shows links and forms that the server refuses for the role looking at it
- Severity: CONFUSES
- Role, screen: manager, inventory (from their menu); /pharmacy/inventory; 1440x900 light
- Steps: 1. Sign in as qa.inventory or qa.manager. 2. Inventory. 3. Click "Import opening stock" at the top. 4. Go back, scroll to "Recalls and quarantine", click "Review DRAP recall alerts".
- What happened: step 3 gives "Owner access required: A workspace administrator with Pharmacy Inventory enabled must import opening stock." Step 4 gives "Recall review permission required: Ask your administrator for pharmacy safety access." On the same card the form "Issue recall and block stock" is enabled for both roles, although the server keeps recalls for people with the safety permission (createRecall is on the safety gate in the code; I did not submit it).
- Should be: do not show an entry the role cannot use, or grey it with one line saying who can.
- Screenshots: perm-manager-inventory-links-to-refusals-1440-light.png, perm-manager-import-link-refused-1440-light.png, perm-manager-recall-link-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:670 and :740 (import link), :1492 (DRAP link) (CONFIRMED); src/server/routers/pharmacy-inventory.ts:2013 (`createRecall: regulatory`) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-096. Reports button "Repeat purchasing" is shown to Finance, Auditor and Owner / Operator and refuses all three
- Severity: CONFUSES
- Role, screen: finance, auditor, owner-operator; /pharmacy/reports > "Repeat purchasing"; 1440x900 light
- Steps: 1. Sign in as qa.auditor. 2. Reports & Insights. 3. Click "Repeat purchasing" at the top.
- What happened: the report's whole filter form is drawn, then under it "Repeat report unavailable: Owner financial-report access, an enabled pharmacy reports module and an authorized active branch are required. Contact your workspace administrator."
- Should be: hide the button for readers who are not the owner, or show a plain refusal instead of a working-looking form.
- Screenshots: perm-auditor-repeat-purchasing-link-refused-1440-light.png, perm-finance-repeat-purchasing-link-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/page.tsx:526-531 (button for every reader); src/server/routers/pharmacy-reports.ts:291-292 ("Owner access is required.") (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-097. The Auditor has no audit log
- Severity: CONFUSES
- Role, screen: auditor, /audit-logs, 1440x900 light
- Steps: 1. Sign in as qa.auditor. 2. Look for "Audit log: who did what" (only the owner's menu has it). 3. Type /audit-logs.
- What happened: the page jumps to the dashboard with no message. The Auditor role holds one grant ("Use operational reports") and can read Reports and Replenishment only. A person named Auditor cannot see who did what.
- Should be: decide whether the Auditor reads the audit log; if not, say so on a refusal panel rather than bouncing silently. The same silent bounce happens for /hr and /team/stats for every non-owner.
- Screenshot: perm-auditor-audit-log-sends-to-dashboard-1440-light.png
- Likely file and line: src/app/(app)/audit-logs/page.tsx:18 (`redirect('/dashboard')`) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: seen again by the lead on two fresh loads: the auditor opening /audit-logs is sent to the dashboard with no message.

### F-098. Any member with a branch can open Inventory and the Expiry board by typing the address, with every stock form switched on
- Severity: CONFUSES
- Role, screen: cashier, pharmacist, pharmacist-cashier, procurement, finance, auditor; /pharmacy/inventory and /pharmacy/inventory/expiry; 1440x900 light
- Steps: 1. Sign in as qa.cashier (or qa.auditor). 2. Type /pharmacy/inventory.
- What happened: the full Inventory page for the person's branch: available units, every lot with medicine, batch number, supplier name, expiry and location. These controls are enabled for the cashier: 26 "Break pack" buttons, "Freeze count scope", "Co-authorize variance", "Record write-off" (with witness PIN box), "Allocate transfer" (to the other branch), "Issue recall and block stock", "Refresh signals". On the Expiry board the Auditor has "Draft return claim", "Draft supplier return" and "Quarantine units" enabled for each lot. I stopped at "the control is enabled" and submitted nothing. Reading the code, the server keeps all of these for people with the stock permission (so they would be refused after the person has filled the form). At the same time /pharmacy/inventory/labels and /pharmacy/inventory/transfers do refuse these roles ("Permission required: Ask a workspace administrator for pharmacy inventory access."), so the rule is not the same from one inventory screen to the next.
- Should be: the same refusal panel as Labels and Transfers, or a clearly read-only stock list without the forms.
- Screenshots: perm-cashier-inventory-by-address-1440-light.png, perm-cashier-inventory-write-forms-offered-1440-light.png, perm-auditor-inventory-by-address-write-forms-1440-light.png, perm-auditor-expiry-board-by-address-1440-light.png, perm-procurement-inventory-by-address-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:211-266 (only the module and a branch assignment are checked; only two blocks use `canControlInventory`, :893 and :1121) (CONFIRMED); server gates src/server/routers/pharmacy-inventory.ts:150, :1499, :1700, :1784, :3177 (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.
- Lead check: seen again by the lead on two fresh loads as cashier (whose menu has only Dashboard, Counter and Procedures): the full Inventory page opens by address with Break pack, Record write-off, Allocate transfer and "Issue recall and block stock" all enabled. The lead pressed one of them: "Confirm break pack" was refused by the server ("Pack break rejected. You do not have permission for this action."), and nothing changed in the database. So the server does protect the action; the fault is that the screen and all its stock figures are open to roles the menu hides it from, and the forms look usable. Screenshots: screenshots/lead-cashier-break-pack-refused-1440-light.png, screenshots/lead-cashier-break-pack-result-1440-light.png

### F-099. Goods in offers Procurement a branch they are not assigned to, then shows a load failure
- Severity: CONFUSES
- Role, screen: procurement (Gulberg only), /pharmacy/purchasing/receiving, 1440x900 light
- Steps: 1. Sign in as qa.procurement. 2. Purchasing > Goods in. 3. "Choose a branch" offers Gulberg Counter E2E and Johar Town QA Branch; click Johar Town.
- What happened: "This surface could not load. Receipts for this branch could not be read. This read failure does not confirm or undo earlier changes. Check their outcomes before retrying. No data was changed. [Try again]". It reads like a fault; the real reason is that the person is not assigned to that branch. "Try again" cannot help. The Reorder tab on the same console does it properly: "Reordering for Gulberg Counter E2E — the only branch you are assigned to."
- Should be: offer only assigned branches (as Reorder does), or say "You are not assigned to this branch".
- Screenshots: perm-procurement-goods-in-offers-unassigned-branch-1440-light.png, perm-procurement-goods-in-other-branch-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx (branch chooser lists every active branch) (GUESS); message in src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx:144
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-100. "Imported stock" lists the whole workspace's import rows to any signed-in member
- Severity: CONFUSES
- Role, screen: every role including cashier and auditor; /pharmacy/inventory/imports; 1440x900 light
- Steps: 1. Sign in as qa.cashier. 2. Type /pharmacy/inventory/imports (it is also the "Imported stock references" link on Inventory).
- What happened: "IMPORTED MEDICINE ROWS 300 — All retained import reference rows in this workspace", searchable and paged; the page also opens for the Johar-only cashier. Each row carries internal record ids (see finding 12). The sister page "Import opening stock" correctly says "Owner access required".
- Should be: owner and stock roles only, without the internal ids.
- Screenshot: perm-cashier-imported-stock-internal-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/imports/page.tsx; src/…/imported-stock.ts:31-57 (GUESS, from the code-reading note)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-101. Manager holds "Handle customer orders" but has no way to reach Customer orders
- Severity: CONFUSES
- Role, screen: manager, top menu, 1440x900 light and phone drawer
- What happened: Customer orders opens only from the Counter (the "Customer orders" button there). The manager's menu has no Counter and no Customer orders entry. Typing /pharmacy/orders gives the manager the full order desk and Refill program for both branches. So the grant works but nothing leads to it.
- Should be: a menu entry for roles that hold the grant without the Counter.
- Screenshot: none (it is an absence; the manager's menu is in the table in section 1)
- Likely file and line: src/components/layout/sidebar.tsx:373-380 (Customer orders is only an `activePrefixes` of Counter) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-102. Role access panel says one thing, the screens another
- Severity: CONFUSES
- Role, screen: owner, Team > Role access, 1440x900 light. The panel is otherwise accurate and unusually detailed; these are the mismatches I could see:
  - Manager and reports: see finding 3.
  - Owner: "Record prescriptions", "Dispense prescriptions" and "Give discounts" are not ticked for the Owner role, yet the Owner's menu shows Prescriptions and the Owner opens the full Prescriptions workspace (capture form, new patient). The access comes from being workspace Admin; the panel does not say what Admin adds on top of the role.
  - Cashier, "Take payment": "View khata accounts and statements, sign customers up for khata, record repayments…". The Khata screen refuses a cashier ("An authorized owner … required"). If khata for cashiers lives only inside the counter, the line should say so. (I did not sell, so I did not open khata from inside a bill.)
  - Finance page versus panel on discounts: see finding 12.
- Screenshots: perm-owner-role-panel-manager-reads-reports-centre-1440-light.png, perm-owner-prescriptions-1440-light.png, perm-cashier-khata-refusal-dead-end-1440-light.png
- Likely file and line: src/lib/abac/pharmacy-sub-roles.ts (descriptions), src/app/(app)/team/role-access-panel.tsx (GUESS)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-103. "Pharmacist and cashier" (the one-person-shop role) has no Procedures
- Severity: CONFUSES
- Role, screen: pharmacist-cashier, menu and /pharmacy/sop, 1440x900 light
- What happened: Pharmacist, Cashier, Manager, Procurement and Inventory all have Procedures. The combined role has no menu entry, and the address gives "Procedures are not available to you: Your workspace or your role does not include pharmacy procedures. Ask a pharmacy administrator if you need them." The Role access panel agrees (not ticked), so this is how the ready-made role is built, but a single-handed shop then has nobody who can do the daily checklists except the owner.
- Screenshot: perm-pharmacist-cashier-procedures-by-address-1440-light.png
- Likely file and line: src/lib/vertical-catalog.ts:1088-1096 (the role is missing from the procedure grants list) (CONFIRMED)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-104. Staff profile pages in a pharmacy show agency words
- Severity: COSMETIC
- Role, screen: cashier, manager; /team and /team/<person>; 1440x900 light
- What happened: the Team list says "16 team members across 1 departments." Each card has two small icon counters ("0", "0") with no visible label. A colleague's profile shows "FIRM", "Shared projects (0)", "Tasks you can see", "ROLE Employee" (the top bar calls the same thing "Staff"). A person's own profile shows "Personal stats · this week", "OPEN TASKS", "MEETINGS", "PUNCTUALITY", "Leave balances · Vacation / Sick / Remote", "Performance Notes". None of these mean anything at a pharmacy counter.
- What non-owners can see or change about other staff: name, pharmacy role, department, start date, status and "last active"; no email or phone of others; no edit, invite or role controls. Only the owner has "Role access" and "Add Member".
- Screenshots: perm-cashier-team-profile-agency-words-1440-light.png, perm-cashier-team-other-member-1440-light.png
- Likely file and line: src/app/(app)/team/[id]/member-detail-content.tsx:191 ("FIRM") and following; src/app/(app)/team/team-content.tsx (GUESS for the counters)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

## Findings: across many screens

### F-105. Words and codes a shop owner would not understand, on most screens
- Severity: CONFUSES
- What this is: Headings, help text, buttons and refusals are written in system, ledger and test-bench language, and several screens print permission keys (for example pharmacy:discount), internal code names (SALES_CLEARING, MANUAL_MERCHANT, GOODS_RECEIVED_ACCRUAL), database record numbers and a file fingerprint. One finding; the parts below list the exact words screen by screen.
- Seen in 9 groups of screens, each reproduced twice by its tester:
  - Stock: Words on the stock and purchasing screens that a shop owner would not understand (one finding, many screens)
  - Stock and buying screens: Words a shop owner would not understand, screen by screen
  - Money: Accounting screens show internal code names and technical words instead of shop words
  - Accounts and Finance screens: Codes and internal IDs are shown to staff on 9 of the 17 screens
  - Accounts and Finance screens: The wording on these screens is written for a ledger engineer
  - Selling, dispensing and settings screens: Marketing reads like a test bench: "sandbox", "bounded batch", "captured campaigns", "adapter fault", "causal uplift"
  - Selling, dispensing and settings screens: Counter computers and Printer settings explain themselves in engineer's words
  - Selling, dispensing and settings screens: Several screens describe themselves in words a shop owner would not use
  - Roles: Refusal messages use permission keys, role codes and system words
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-105.

### F-106. "You cannot open this" is said about thirty different ways; some refused screens show a normal form and say nothing; none offers a way back
- Severity: CONFUSES
- What this is: A member of staff who opens a screen they may not use gets a different sentence on almost every screen, often in system words, with eleven different names for who to ask. Five Accounts screens show an ordinary form with an empty branch list and never say access is refused. Khata, Loyalty and Marketing offer a retry link that can never work. No refused screen has a button back to the counter or the dashboard.
- Seen in 5 groups of screens, each reproduced twice by its tester:
  - Selling, dispensing and settings screens: The ten "you cannot open this" screens each say it a different way, two offer a "retry" that can never work, and none offers a way back
  - Accounts and Finance screens: A cashier who lands on these screens often gets a normal-looking form and no word that they have no access
  - Stock and buying screens: "No access" messages for a cashier are written in system language and offer no next step
  - Roles: Accounts pages opened by address show a working form instead of "no access"
  - Roles: The no-permission state is worded about thirty different ways
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-106.

### F-107. While a pharmacy screen is loading on a slow connection it shows the title "Onboarding" and "Loading your setup steps", whatever screen was asked for
- Severity: COSMETIC (the first tester rated it CONFUSES; changed on re-check)
- Role, screen, size, theme: owner (the same file serves every role); seen on Counter, Prescriptions, Substitution, Marketing, Reports, Branch comparison, Repeat purchasing, Replenishment, Prepaid tiers and all nine settings screens (Branch assignments, Camera privacy, Counter computers, Download my data, One pharmacist per shift, Pharmacist check at each sale, Your PIN, Printer settings, Provider refund account); 1440 light
- Steps to reproduce:
  1. Sign in and open the Dashboard.
  2. Be on a slow connection (I delayed each page answer by 1.8 seconds in the test browser; a shop on mobile data gets this by itself).
  3. Choose Sell > Counter in the menu (or any screen in the list above).
- What happened: for the length of the wait the screen shows the small label "PHARMACY", the big title "Onboarding", "The twelve steps between a new pharmacy workspace and its first legal sale." and a card "Loading your setup steps" with twelve grey rows. Then the real screen appears. On the Counter the top bar and menu are also gone during that time. A cashier pressing "Counter" sees "Onboarding" first and can think they pressed the wrong thing. Prepaid tiers shows "Onboarding", then "Loyalty points", then its own title; Branch comparison shows "Onboarding", then "Reports", then its own title.
- What should have happened: a loading picture with the title of the screen being opened, or a neutral one (§7 "Use the same card geometry as loaded content"). Screens that have their own loading state do this already: Khata ("Loading Khata accounts"), Controlled register, Day close, Loyalty points, Customer orders, Refill program, Pharmacist queue, Procedures.
- Screenshot: v3-loading-shows-onboarding-on-counter-1440-light.png, v3-loading-shows-onboarding-on-your-pin-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/loading.tsx:4-15 (the Onboarding loading picture sits at the top of the pharmacy folder, so every screen below it without its own loading file inherits it) (CONFIRMED by reading the code and by the test)
- Reproduced twice: yes (two separate runs; 19 screens in the second run)
- Re-check by a second tester: Confirmed, with a correction. Real, but smaller than written, and the steps as written do not give the result for Counter. I delayed page answers by 1.8 s in my own test browser and clicked the real menu items (two runs). Result: the Dashboard stays on screen for the wait, then "Onboarding / Loading your setup steps" shows for about 0.3 s before the real title on Prescriptions, Your PIN, Counter computers, Printer settings and Branch assignments. It did NOT show on Counter (twice), Marketing, Reports, Khata or Cameras: those went to their own loading picture or straight to the page. Code agrees: src/app/(app)/pharmacy/loading.tsx:4-15 is the Onboarding picture and is inherited only by screens with no loading file of their own; counter/, counter/close/, marketing/, reports/, reports/repeat-purchasing/ and reports/replenishment/ each have their own loading.tsx. The tester's list (Counter, Marketing, Reports, Repeat purchasing, Replenishment for the whole wait, top bar gone on Counter) came from pushing the address through the page's router in a script (v3/loading2.js), not from a menu click, so it does not describe what staff do. Correct list: the nine settings screens, Prescriptions, and probably Substitution, Branch comparison and Prepaid tiers (not re-tested). Fix is still worth doing (make the shared loading picture neutral).
- Lead check: the lead read src/app/(app)/pharmacy/loading.tsx: it is titled "Onboarding" and is the loading screen for every pharmacy address that has none of its own.

### F-108. Onboarding says "BLOCKED: Activation is refused" and, on the next line, "It can sell now"
- Severity: CONFUSES
- Role, screen, size, theme: owner, Onboarding (/pharmacy), all sizes, both themes
- Steps to reproduce: 1. Sign in as the owner. 2. Open Settings > Onboarding. 3. Read the "Activation status" card.
- What happened: an amber "BLOCKED" pill, then "Activation is refused until these 7 steps are done: Organization type, Legal business, Launch jurisdiction and 4 more." and directly under it "DevFathom has approved Fathom Pharmacy E2E. It can sell now. These steps stay visible so you can see what your approval rests on." The pharmacy is in fact active and selling. (The count was 8 at first and 7 later, because another tester added a supplier.)
- What should have happened: once the pharmacy is approved the card should not say "Blocked" or "refused"; it should say it is approved and list the steps as "still to record". (This is the Onboarding page, not the dashboard "Pharmacy approved" card that DEV-1068 covers.)
- Also on this page: step names and help use office words a shop owner will not know: "Launch jurisdiction", "Commercial package", "Owner and role templates", "Parties and balances", "counterparty", "Readiness and parallel run", "received into the ledger", "qualified-person cover".
- Screenshot: v3-onboarding-blocked-but-can-sell-1440-light.png
- Likely file and line: src/components/pharmacy/onboarding-console.tsx:185-197 (CONFIRMED by reading the code: the pill and first sentence follow "all steps done", the second sentence follows the organisation status)
- Reproduced twice: yes
- Re-check by a second tester: Confirmed. Fresh load as owner, 1440 light. Card "Activation status" shows the amber pill "BLOCKED", then "Activation is refused until these 7 steps are done: Organization type, Legal business, Launch jurisdiction and 4 more." and directly below "DevFathom has approved Fathom Pharmacy E2E. It can sell now. These steps stay visible so you can see what your approval rests on." Quoted exactly; count is 7 now. Database: organizations.status = ACTIVE, activatedAt 2026-09-01. onboarding-console.tsx:185-197 is the right place (pill and first sentence follow overview.ready; second sentence follows organization.status). Test-data check: this workspace was seeded straight to ACTIVE (platformApprovedAt is empty), but it is not only a seed artefact: the platform approval form lets DevFathom approve with unmet checks (src/components/platform/pharmacy-approval-form.tsx, platformApprovalUnmetChecks), so a real approved pharmacy can show the same pair of lines. Not DEV-1068 (that is the dashboard card). The second half (office words in step names) is opinion; I did not weigh it.

### F-109. Cameras: the owner is told "an administrator" must set up "a supported gateway" and is given nothing to press
- Severity: CONFUSES
- Role, screen, size, theme: owner, Cameras (/pharmacy/cameras) and Camera privacy (/pharmacy/settings/cameras/privacy), all sizes, both themes
- Steps to reproduce: 1. Sign in as the owner. 2. Open Reports > Cameras.
- What happened: three cards: "Camera gateway not configured: Camera setup and evidence capture stay unavailable until an administrator configures a supported gateway. No camera footage is being simulated.", "Registered cameras: No cameras registered yet.", "Evidence retention by branch: No gateways registered yet." The owner is the administrator, and there is no button, link or instruction for what a "gateway" is or who sets it up. The description says "Counter and cold-chain camera presets with private evidence stills", which is not shop language. Camera privacy has the same dead end ("No active camera gateway is enrolled.").
- Also: both camera screens sit in the Reports menu (the Reports pill is lit), while the trail at the top of Camera privacy says "Pharmacy > Settings > Cameras > Privacy". A person looking for camera settings will look under Settings and not find them.
- What should have happened: say who sets this up (for example "DevFathom support connects your cameras: contact ...") or hide the screen until it can be used (§7 empty state: "the next available action"; §6 Navigation).
- Screenshot: v3-cameras-no-next-step-1440-light.png, v3-cameras-under-reports-1440-light.png
- Likely file and line: src/components/pharmacy/cameras/pharmacy-cameras-console.tsx:352-361; src/components/layout/sidebar.tsx:727 (Cameras listed in the Reports menu) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-110. Notifications panel does not close with Escape or by clicking the page
- Severity: CONFUSES
- Role, screen: every role, bell in the top bar on every page; 1440x900 and 375x812, light
- Steps: 1. Sign in as anyone. 2. Tab to the bell, press Enter (or click it). 3. Press Escape. 4. Click anywhere on the page below the top bar.
- What happened: the panel stays open after Escape and after a click on the page; it closes only by clicking the bell again or clicking inside the top bar. While open it covers the right end of the menu row (the "More" menu at 1440). Keyboard focus is not moved into the panel and Tab walks past it. The panel has no role or name for a screen reader. The bell is 36x36 px while its neighbours are 44x44.
- Should be: close on Escape and on any outside click, move focus in and give it back, 44px target.
- Screenshots: perm-owner-notifications-stay-open-1440-light.png, perm-cashier-notifications-stay-open-375-light.png
- Likely file and line: src/components/layout/topbar.tsx:719-734 (hand-built toggle; the click-catcher `fixed inset-0` measures only the 75px top bar, 1394x75 at 1440 and 375x75 on the phone, because it sits inside the blurred top bar; no Escape handler) (CONFIRMED by reading the code and by measuring)
- Reproduced twice: yes (owner and cashier, both sizes)
- Re-check by a second tester: not done (the re-check run was cut short by a usage limit). The first tester reproduced it twice.

### F-111. Times are shown in UTC on two screens, five hours off the shop's clock
- Severity: CONFUSES
- What this is: Supplier-credit follow-up and Purchasing > Returns & claims print times in UTC computer format while every other screen uses Karachi time.
- Seen in 2 groups of screens, each reproduced twice by its tester:
  - Money: Supplier-credit follow-up prints times in UTC computer format on a screen that otherwise speaks Karachi time
  - Stock and buying screens: Returns & claims shows the time in UTC, five hours off the shop's clock
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-111.

### F-112. Money, dates and quantities are written differently from screen to screen
- Severity: COSMETIC
- What this is: At least six ways of writing money (PKR, Rs, bare numbers, with and without thousands separators, "(currency not confirmed)"), five ways of writing dates and times, and three ways of writing stock quantities in one table. Large amounts such as 3129564.78 are hard to read.
- Seen in 5 groups of screens, each reproduced twice by its tester:
  - Money: Money is written in at least six different ways, several of them hard to read for large amounts
  - Accounts and Finance screens: Money is hard to read: no thousands separators, three ways of writing the currency
  - Stock and buying screens: Dates, money and quantities are written differently from screen to screen
  - Selling, dispensing and settings screens: Dates and times are written five different ways across these screens
  - Stock: Stock quantities are written three different ways in the same table
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-112.

### F-113. The same screen has different names in the menu, the path line and the page title; some path lines show raw address words
- Severity: COSMETIC
- What this is: For example "Liquidity-kpi", "Provider-refunds", "Drap-recalls" and "Fbr-tier-1" appear in the path line at the top, and Cameras sits under the Reports menu while its path says Settings.
- Seen in 4 groups of screens, each reproduced twice by its tester:
  - Accounts and Finance screens: The same screen has up to three different names
  - Stock and buying screens: The path line at the top shows raw address words and names that differ from the page title
  - Selling, dispensing and settings screens: The trail at the top shows pieces of the web address instead of the screen's name
  - Selling, dispensing and settings screens: Names do not match between the menu, the trail and the page title; the small label above titles is written three ways; the browser tab of Prepaid tiers has no name
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-113.

### F-114. Many buttons and boxes are smaller than the 44 px the Studio contract asks for (section 6)
- Severity: COSMETIC
- What this is: Controls of 28 to 36 px on Finance, Inventory, Expiry, Transfers, Regulatory and several settings screens, including main action buttons, and small touch targets in the top bar at phone width.
- Seen in 4 groups of screens, each reproduced twice by its tester:
  - Accounts and Finance screens: Many controls are shorter than the 44 px the contract requires
  - Stock and buying screens: Many buttons and boxes are 28-32px tall, below the 44px the contract asks for; field shapes differ between sister screens
  - Selling, dispensing and settings screens: Some buttons and boxes are smaller than the 44 px the design contract asks for on forms and touch screens
  - Roles: Small touch targets in the shell and on the dashboard at phone width
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-114.

### F-115. Small layout slips against the Studio contract
- Severity: COSMETIC
- What this is: Minor look-and-feel breaks collected screen by screen.
- Seen in 3 groups of screens, each reproduced twice by its tester:
  - Accounts and Finance screens: Small look-and-feel breaks on Finance
  - Stock and buying screens: Small layout slips against the Studio contract
  - Selling, dispensing and settings screens: Small layout and grammar slips
- Steps, exact words, screenshots, file references and re-checks for every part: [REPORT-across-screens.md](REPORT-across-screens.md), under F-115.

## Not counted as findings

Already known (an open pull request or ticket covers it), merged into another finding, or not upheld on re-check:

- A cash refund can be paid from a drawer the system believes is empty, leaving "Expected: PKR -6.00" (Counter): listed under "Seen once": the refund itself was made a single time (the minus figure it left was then seen on three loads of Day close)
- Goods-in rounds the cost of one tablet to whole paisa, so stock value no longer equals the supplier's invoice (Stock): merged into F-066 (same fault: cost per tablet rounded to whole paisa)
- Roles are stopped in places their job needs (Stock): merged into F-094 and F-095 (links and tabs offered to roles the server refuses)
- Purchasing forms use the browser's plain dropdowns (Stock): already known, PR 2417 (plain browser dropdowns)
- Day close uses the browser's plain dropdowns while every other screen uses the Studio dropdown (Selling, dispensing and settings screens): already known, PR 2417 (plain browser dropdowns on Day close)
- Counter top bar: the status pills are cut off when space is short (known redesign, PR 2392; noted because the text becomes unreadable) (Selling, dispensing and settings screens): already known, PR 2392 (counter redesign; status pills cut off)
- Date boxes show month first (12/01/2026 for 1 December) (Accounts and Finance screens): not upheld on re-check (the month-first date boxes came from the test browser's own language setting, not the product)
- The medicines import screen contradicts itself: "cannot be sold" next to "ALL MEDICINES CREATED", every row still "NOT REVIEWED YET" (Stock and buying screens): merged into F-043 (same screen, same contradiction)
- Regulatory profile: "IN FORCE" and "this branch cannot operate on them yet" on the same screen; no licence category or permitted schedules can be chosen for Punjab (Stock and buying screens): merged into F-060 (regulatory profile for a Punjab branch; known, PR 1920)
- Finance role is refused on Finance, Accounts, Day close and Khata: known, PR 2413.
- "Reopen today" asks for a PIN it refuses: known, PR 2442.
- Owner dashboard layout and the "Pharmacy approved" card: known, PR 2390, PR 2437 and DEV-1068 (only the dashboard's numbers were judged here).
- Substitution screen carries one bill's replacement, notes and acknowledgement to the next bill: already ticketed, DEV-1069.
- An all-batches recall misses a batch received between draft and confirmation: already ticketed, DEV-1070.
- Clinical data across branches: known, PR 2419.

## Seen once

Seen a single time, or found only by reading the code, so not counted above. Each list is as the tester wrote it.

### Counter: seen once
- After opening a khata account on a bill and reloading the page, the customer card went back to "Walk-in customer / No customer on this bill" although the khata account was still chosen in the payment sheet. Receipt 619 does not print the customer's name.
- Owner's "Who runs this till" list offers people who cannot take payments (QA Auditor, QA Finance, QA Inventory, QA Procurement, QA Manager, QA Pharmacist), and tells the Owner "An opening cash above 0 needs a manager or owner." (trade-who-runs-this-till-list-1440-light.png)
- Khata payment dialog offers tenders Raast and Easypaisa although only JazzCash is set up for sales at this branch; the More menu stays visible behind the dialog. (trade-khata-payment-dialog-1440-light.png)
- "CLINICAL ADVICE ... Confirm each is intended, then acknowledge." After a reload there was nothing to press to acknowledge; the sale went through anyway (the text does say the sale is not blocked).
- A second scan of the same barcode when stock is short: "SHORT BY 98 UNITS. Only 0 boxes on hand. Reduce the quantity or record the shortage." Correct, but there was nothing on the screen to "record the shortage" with.
- Discount sheet opens on "Next item" even when the bill already has the item on it; the cashier must switch to "Bill line".
- The first reload after opening the drawer on the development build showed the open-drawer form again for several seconds with "Checking the cash drawer. Please wait." (server was under load; not repeated on the production build).

### Stock: seen once
- Stock action centre showed "No actionable stock signals" at 00:27 UTC although 277 medicines with a reorder level had no stock; the 285 entries appeared only after I pressed "Refresh signals". I did not wait to see whether it refreshes by itself.
- Purchasing > Returns & claims (owner): "As of 1 Dec 2026, 12:37 AM UTC" while every other time on the purchasing screens is in PKT ("1 Dec 2026, 5:24 AM PKT").
- Suppliers: after a colleague verified the licence the list read "Licence evidence (2)" with the same licence twice ("SUPERSEDED UNVERIFIED" and "VERIFIED").
- After "File direct purchase (draft)" succeeds, the whole form (19 lines and the approver PIN) is still filled in under the success message until "View saved record" is pressed; a second press of the button looks possible (not tried).
- Opening import commit during a server restart showed only "Failed to fetch" above the helpful recovery text (server was crashing: environment, not counted).

### Stock: code-read only (not reproduced in the browser)
- Opening import refuses a file whose total value is above PKR 21,474,836.47: "The total exceeds the supported stock or journal amount range. Arrange the handover with staff assistance." (src/lib/pharmacy/migration/owner-import.ts:187). A shop with more stock than that must split files by value, which the screen does not explain.
- Counter search and sale skip batches that are not ACTIVE (src/lib/pharmacy/counter.ts:460, src/lib/pharmacy/sales.ts:1874), which is what keeps recalled stock off the counter.

### Money: seen once
- Day close payment lines add up to 1,090.50 while sales were 1,089.50: the extra 1.00 is loyalty points taken on a bill that is still open (never completed), and Profit and loss already counts that 1.00 as "LOYALTY REDEMPTION" expense. It comes from the earlier automated test data; I could not reproduce it because I do not sell. Worth a look by the trade tester: paying part of a bill with points and then leaving it open puts money in the day's totals for a sale that does not exist yet.
- Dashboard "As of 12/1/2026, 12:15:17 AM · transactional pharmacy ledgers": month-first date, no time zone, taken from the browser's own clock setting, while every other screen says "1 Dec 2026, 5:15 AM PKT". The test browser runs in UTC so I cannot say what a Karachi computer shows. src/app/(app)/dashboard/pharmacy-dashboard-content.tsx:426 (`toLocaleString()` with no zone) (CONFIRMED in code, not confirmed on a Karachi machine).
- Finance role: the Reports page shows this person today's Sales, Margin, Cash and Refunds, but the Dashboard hides the "Today's trade" card from them and Finance / Accounts say "Permission required". Known, PR 2413; noted only because the same numbers are open on one screen and closed on another.
- Auditor on Inventory: the page shows the auditor working buttons such as "Allocate transfer" and "Issue recall and block stock" (visible in money-auditor-inventory-expiry-units-1440-light.png). I did not press them (read-only lane); the permissions tester should check whether they are refused.
- Reports with Supplier = "QA South Distributors" shows SALES PKR 0.00 for today (00:39:42, 00:39:52). Plausible, because today's bills were all for the seeded demo medicines whose lots name a supplier ("Fathom Distributors E2E") that is not in the supplier list, so no filter can ever select them; not checked further.
- Code reading only, not reproduced: the report totals are cast to a 32-bit whole number of paisa (`::int` in src/lib/pharmacy/reports.ts:397-398 and :422). A period's sales, cash or expiring-stock value above PKR 21,474,836.47 would make the query fail. Johar Town's 180-day expiry value is already PKR 958,991; a chain or a 31-day period could reach the limit. (GUESS: not tested, I cannot create that much data read-only.)

### Roles: seen once
- Team > Add Member (owner): the Department picker offers only "Leadership" for a pharmacy workspace. I opened the form once and closed it without sending.
- /pharmacy/finance (owner): an unsettled tender row reads "Receipt 409 · Jazzcash · MANUAL_MERCHANT · PKR 6.00" (a raw code). Belongs to the money lane; noted in passing.

### Accounts and Finance screens: seen once (not confirmed a second way)
- Cheques due > "Details" says "Dates use UTC." while every other screen uses Pakistan time. If cheque due dates really are shown in UTC, a cheque due on the 1st could show as due on the 30th. There are no cheques in this workspace and recording one is outside this lane (no posting), so only the sentence was seen. `src/lib/pharmacy/plain-language.ts:623`.
- Before the first goods receipt of the pass (00:15 UTC) the Gulberg balance sheet showed stock as a negative asset: "Assets INVENTORY −536.00", total assets PKR 521.00. The sheet still balanced. Cause as far as I can tell: the seeded test stock was put in without an opening entry, then sold. Johar Town, whose opening stock was imported through the app during the pass, shows a proper opening entry (Inventory 3,129,564.78 against Opening balance equity), so this looks like test data, not the product. Passing it on for the money tester to confirm.
- "Sales clearing" sat at PKR −1.00 the whole time (debits 1,120.50 / credits 1,121.50, later 1,233.00 / 1,234.00) and is listed under Assets and under "Receivables, payables and cash at cutoff". A clearing account should normally return to zero; a one-rupee leftover from the earlier automated sales (a loyalty redemption of exactly PKR 1.00 exists) may be the cause. For the money tester.

### Stock and buying screens: seen once
- /pharmacy/medicines, "Find catalogue item to edit": typing "Qavex" appeared to offer only "Qavex Syrup 50mg" although seven medicines start with Qavex. Read from the page text once; I did not open the dropdown to count, so this may be a reading artefact.
- /pharmacy/inventory/import says "Up to 1 MiB, 250 stock rows" per file while the medicines import on /pharmacy/medicines accepts 20,000 rows. A shop with 300 medicines has to split its opening stock into two files. Not exercised here (stock lane).

### Selling, dispensing and settings screens: seen once
- Counter at 1440 with four status pills ("NO OPEN BILL", "DAY CLOSED", "DRAWER CLOSED", "ONLINE"): the last pill was cut to "ON". Seen at 00:01 UTC while the day was closed (dev server, before the crash); the day was reopened by another tester afterwards, so I could not see it again. Same cause as the counter pill finding above.
- Onboarding step 8 "Medicine catalog readiness" says "NEEDS YOU: Publish a medicine, then attach the barcode printed on its pack" although the catalogue already has medicines with barcodes (for example Fathomol E2E, 8964000111222). I did not check what the step really waits for, and the stock tester was changing the catalogue at the time.
- /pharmacy/does-not-exist answered with page status 200 (not 404) while showing the proper "Page not found" screen. Not visible to staff.

### Second branch: seen once
**A cashier can open the cash drawer for the day on a branch that cannot sell**
- Severity: CONFUSES
- Role, screen: cashier2, /pharmacy/counter (Johar Town), 1440x900 light
- Steps: 1. Counter shows "This counter cannot sell yet". 2. Type 0 in "Opening cash", press "Open drawer".
- What happened: "SUCCESS. Cash drawer opened for this counter." and the pill "DRAWER OPEN", directly under the banner that says the counter cannot sell. No bill can be started (adding "Rosta Sachet 100mg" was refused, stock stayed 540). The owner's Day close screen for Johar Town now shows an open drawer to count for a day on which the branch could not trade. The cashier has no way to close the drawer again from the counter.
- What should have happened: do not offer "Open drawer" while the branch is blocked, or say that nothing can be sold yet.
- Screenshot: screenshots/branch2-counter-drawer-open-on-blocked-branch-1440-light.png
- Likely file and line: the licence check runs only on starting a bill, dispensing and taking payment (src/lib/pharmacy/sales.ts:384, :785, :832; src/lib/pharmacy/settlement.ts:698), not on opening a drawer (CONFIRMED by reading the code)
- Reproduced twice: no (one drawer per counter computer per day; I did not open a second one)

**Code reading only, not run: recording "the next version" for a Punjab branch that is selling today would stop it selling**
- Severity: BLOCKS A SALE OR A LEGAL DUTY (if it happens)
- Why not run: it cannot be undone and Gulberg is in use by another tester; also nothing can be saved on this server (no file storage).
- What the code does: "Save this version" always ties the new version to the province's own rule set, and for Punjab the only one is the provisional set (src/server/routers/pharmacy-onboarding.ts:861-868, :223-253). Saving closes the version in force (:908-913). The sale check then reads the new version and refuses it because its rules are provisional (src/lib/pharmacy/regulatory.ts:246-254). A closed version cannot be reopened and a new one must start later (:894-906), so only a DevFathom operator can bring the branch back.
- Who is exposed: Gulberg in this workspace (its working version sits on a made-up rule set), and in real life any Punjab branch that sells on a platform "placeholder" profile: the screen itself tells that owner "Finish this profile ... record a version with your real licence and premises below to complete it" (src/components/pharmacy/regulatory-profile-form.tsx:423-431). The only warning on the form is the small hint "These rules are still provisional, so this branch cannot operate on them yet." A pharmacy approved by DevFathom as a whole is not affected (the branch check is skipped for it).
- Suggested check for whoever owns PR 1920: until Punjab rules are confirmed, refuse or loudly confirm a save that would replace a version that is in force.

**Code reading only, not run: saving Johar Town's licence would flip Step 4 back to "not done" for the whole pharmacy**
- The home page's licence step looks only at the branch with the newest profile (src/lib/pharmacy/onboarding.ts:272-283, :303-305). Gulberg's starts 1 Sep 2026. A Johar Town version dated today would be newer, cannot operate (provisional rules), and so "Premises and licences" would show as outstanding although Gulberg is unchanged. The save message would say "Premises and licences is still outstanding".

### Authenticator approvals: seen once, or confirmed only by reading the code
**S1. Turning the authenticator ON takes one tap with no question asked, and it closes every approver's account, the owner's included, until each sets up an app**
- Severity: BLOCKS A SALE OR A LEGAL DUTY (if it happens during trading hours)
- Role, screen: the owner, /settings, card "Authenticator for approvals", switch "Require authenticator for approvals"
- How I know: read in the code, NOT pressed. Pressing it in the shared workspace would have locked out every other tester's manager, pharmacist and owner; the authcode workspace has nobody who is treated as the owner. Turning it OFF asks for a code or the password and shows a red warning box. Turning it ON sends the change straight away: no "are you sure", no password, no list of who will be affected. From the next click, every person who can approve (the owner, managers, pharmacists) lands on the screen in finding 1 and can do nothing until they have set up an app.
- The description under the switch (seen on screen, screenshot below) reads: "On by default. Approvals take a code from each person's authenticator app, not a fixed PIN. Anyone who can approve must set up the app before their account works. Staff with no login keep their PIN. Off: everyone approves with their permanent PIN, and app codes are not accepted; apps stay set up for when you turn it back on." It does mention "before their account works", but in small grey type, without saying "this starts the moment you turn it on, and it includes you". The switch itself is small and sits on the owner's PERSONAL settings page between the password card and Appearance, although it changes the rule for the whole pharmacy.
- What should happen: turning it on should show who will be asked (names and count), warn that they cannot work until they finish, and offer "start tomorrow" or "ask at next sign-in".
- Screenshot: screenshots/authcode-owner-switch-description-1440-light.png (taken as owner of "Fathom Pharmacy E2E", nothing pressed)
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:286-298 and src/server/routers/approval-authenticator.ts:496-552 (CONFIRMED by reading the code)

**S2. After an administrator resets someone's authenticator, neither screen says that person is now shut out**
- Seen once: Rabia pressed Reset for Adnan Approver and saw "Reset. The member can set up a new authenticator." Adnan's next click landed on "Set up your authenticator app" with no word that an administrator had reset it, and he could do nothing else until he finished (finding 1). The reset box also gives no warning before "Confirm reset".

**S3. The approved direct purchase does not name who approved it**
- Seen once: the receipt panel says "Bypass approved 1 Dec 2026, 6:00 AM PKT. Recorded permanently." with no name, although Adnan Approver was chosen and his code was taken.

**S4. Signing out from the set-up screen lands on a different address**
- Seen once: "Sign out" on /approval-authenticator-setup went to http://devfathom.localhost:3100/login, not the pharmacy's own address. This may be how this test machine is set up (its sign-in address is configured to that host), so it is noted, not claimed.

**S5. The stock write-off form is shown to a person without stock rights and refuses only after it is filled in**
- Seen once: Rabia Receiver filled "Adjustments and write-off custody" (1 unit, witness Adnan, a code) and got "You don't have inventory access — ask an owner." Nothing was written off (available stock stayed at 90 units).

**S6. Words a shop owner would not know, seen in passing in purchasing**
- "Ordered 100 canonical units" (shortage exception), "Bypass approved", "draft predates verified approval", "Posting creates the batch lot, both dispositions and any match exception in one transaction".

**S7. A recovery code is refused unless typed exactly in small letters with the dash**
- Severity: CONFUSES
- Role, screen: Adnan Approver, /settings, "Lost your phone? Use a recovery code", 1440x900 light
- Steps: 1. Open the recovery code box. 2. Type a valid code in capital letters with a space where the dash is (as it is easily copied from a handwritten note). 3. Enter the right password, press "Use code".
- What happened: "That recovery code is not valid or has already been used." The same code typed in small letters with the dash was accepted. Each refused try also uses up one of the five password entries in finding 2 and one of five recovery tries.
- What should have happened: ignore capitals, spaces and dashes.
- Screenshot: none (the box shows only the one-line message)
- Likely file and line: src/server/routers/approval-authenticator.ts:369-371 (the typed code is hashed as typed) (CONFIRMED by reading the code)
- Reproduced twice: no (tried once; the cause is confirmed in the code)

**S8. The counter opens for a person who may not sell, then answers "DANGER. You do not have permission for this action." to a search**
- Severity: CONFUSES
- Role, screen: Rabia Receiver (Admin, no selling right), /pharmacy/counter, 1440x900 light
- Steps: 1. Open "Sell" in the top menu: the full counter opens with the search box, cart and pay button. 2. Type "Amox".
- What happened: two red boxes, "DANGER / You do not have permission for this action." and again under the search with buttons "Retry search" and "Capture as unfulfilled demand". Beside the pay button: "Payments are taken by counter staff." Nothing says which permission or who can give it. On Team the Admin cannot give it either: every tick is greyed with "You cannot change this: you cannot do it yourself." or "Only the owner can change this", and "Start from a ready-made role" has an empty list.
- What should have happened: do not show Sell to someone who cannot sell, or open with one plain line: "You cannot sell. Ask the owner for the Take payment right."
- Screenshot: none saved in docs (working screenshot only)
- Likely file and line: (GUESS) the counter page under src/app/(app)/pharmacy/counter
- Reproduced twice: no (one visit; the other lanes may have this from the other workspace)

### Counter: done once
**A cash refund can be paid from a drawer the system believes is empty, leaving "Expected: PKR -6.00"**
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

## Found by reading the code

A separate code-level audit of six areas (missing states, internal words shown to staff, Studio contract breaks, day boundaries, money and stock maths, counter and dashboard accessibility). Each entry has a worked example or the exact code path, but unless it says otherwise it was NOT clicked through in the app and NOT re-checked by a second tester (that run was cut short by a usage limit). They are therefore listed apart and counted separately. Full entries with steps and file references: [REPORT-code-audit.md](REPORT-code-audit.md).

| No. | Severity | Finding |
|---|---|---|
| C-14 | BLOCKS A SALE OR A LEGAL DUTY | A licence's last day is cut off at 5 in the morning: the counter refuses sales for the rest of the 'valid to' date |
| C-32 | BLOCKS A SALE OR A LEGAL DUTY | A full box (or a strip) cannot be sold when the older batch is down to a few loose tablets and the newer batch is still sealed |
| C-15 | WRONG MONEY OR STOCK | A supplier return cannot be sent on the last day of its return window: from 5 am that day the screen says the window 'closed 1 days ago' |
| C-33 | WRONG MONEY OR STOCK | Refund of a JazzCash, EasyPaisa, Raast or bank-transfer payment moves no money and offers no cash option |
| C-34 | WRONG MONEY OR STOCK | Bills and change come out in paisa that cannot be paid in cash; nothing rounds to the rupee |
| C-35 | WRONG MONEY OR STOCK | Refunding a khata sale the customer has already paid off leaves three different balances and lets the till take more than is owed |
| C-36 | WRONG MONEY OR STOCK | A stock count can never be cancelled, and two counts of the same batch each take their shortage off the stock |
| C-01 | CONFUSES | Returns screen and the reprinted receipt show code words (WRONG_ITEM, RESTOCK, BANK_TRANSFER) instead of plain reasons |
| C-02 | CONFUSES | Payment types appear as database words (CASH, CREDIT, BANK_TRANSFER, JAZZCASH) on the till receipt view, Day close and customer statements; khata is called CREDIT |
| C-03 | CONFUSES | Goods in and purchasing show database codes for problems, storage places and approvals |
| C-04 | CONFUSES | Refusals shown to stock and order staff as code words or barcode-standard jargon |
| C-05 | CONFUSES | When a pharmacy screen fails to load, staff see the raw technical error text (in production, a sentence about 'Server Components' and a 'digest') |
| C-06 | CONFUSES | Counter, returns and day close use trade and software words a shop owner would not use: 'tender', 'base units', 'ledger', 'countersign', 'provider', 'deployment' |
| C-09 | CONFUSES | Small one-tap buttons sit side by side on the online-order, refill and medicine-review screens: "Reject", "Confirm payment", "Skip cycle" act at once with no "are you sure" |
| C-11 | CONFUSES | Customer orders and refills say "nothing here" when the list actually failed to load |
| C-12 | CONFUSES | When the connection drops, the controlled register and three dispensing screens show only "Failed to fetch" and no way to retry |
| C-13 | CONFUSES | If a screen hits an unexpected fault, 48 of the 66 pharmacy screens show a bare "Something went wrong" page with the raw technical error |
| C-16 | CONFUSES | The end date of a report is counted on some screens and left out on others, so the same two dates give different totals |
| C-17 | CONFUSES | Once a branch sets 'day ends at' later than midnight, Finance and Accounts give different totals for the same dates, and Finance still says 'midnight' |
| C-18 | CONFUSES | Work done between midnight and 5 am shows yesterday's date on several stock and purchasing screens |
| C-20 | CONFUSES | Counter shortcut keys go dead when the cursor is in any other box or a panel is open, and F5 (the counter's own 'Unit' key) then reloads the page |
| C-21 | CONFUSES | A wrong loyalty card code shows no message on a phone: the error is drawn on the page behind the open panel |
| C-22 | CONFUSES | At 200% zoom on a 1366x768 till screen, or on a phone held sideways, the 'Opening cash' box and 'Open drawer' button are hidden under the payment bar |
| C-23 | CONFUSES | Open bills list: every bill has the same 'Resume' and 'Void' buttons, the rows do not say what is on the bill, and the void confirmation does not say which bill |
| C-24 | CONFUSES | Medicine search results are silent for a screen-reader user: arrowing through results announces nothing, and Enter adds a medicine they have not heard named |
| C-25 | CONFUSES | Two menus do not close with Escape or when you tab away: the counter's 'More' menu and the Notifications panel stay open over the page |
| C-37 | CONFUSES | A discount of exactly the owner's maximum is dropped or refused on some bills because of half-paisa rounding |
| C-38 | CONFUSES | The day-close figures and the Z-report cannot be tied together |
| C-39 | CONFUSES | Selling a sealed box takes loose tablets off the books, so the sealed/loose split on screen drifts from the shelf |
| C-40 | CONFUSES | Dispatching a branch transfer fails with an unexplained error when the quantity does not match the sealed/loose split of the batch |
| C-07 | COSMETIC | Internal requirement codes are printed in visible text (PUR-02, POS-10) |
| C-08 | COSMETIC | In dark theme, opening any pop-up on the counter covers the whole till in a pale grey haze instead of dimming it |
| C-10 | COSMETIC | Text boxes and Save buttons on stock, transfer, refund, camera and counter pop-up forms are much smaller than the dropdowns beside them and hard to hit on a touch screen |
| C-19 | COSMETIC | The counter says a batch expires in one day fewer than the expiry board says for the same batch |
| C-26 | COSMETIC | Possibly covered by PR 1551: outside the counter the top bar's bell, logo link, menu-bar items and breadcrumb links are smaller than 44px, and some shell text is under 12px |
| C-27 | COSMETIC | Phones and tablets are told to press keys they do not have: 'F2 search', 'Enter add', 'F9 take payment', 'Hold F7', 'Resume F8' |
| C-28 | COSMETIC | On a phone the counter cuts off which branch and till you are on, and the 'Drawer' and 'Online' markers are off-screen |
| C-29 | COSMETIC | Keyboard order on the counter's top row jumps: 'More' (far right) is reached before 'Open bills', 'Returns', 'Customer orders' and 'Sign out' to its left |
| C-30 | COSMETIC | Three counter boxes have no visible label, only grey hint text that disappears when you type |
| C-31 | COSMETIC | Counter panels skip heading levels and one repeats its own title, which muddles screen-reader navigation |

## What was run

Set-up
- PostgreSQL 16 in the container on a private port; `bun prisma/prepare-extensions.ts`; `bunx prisma migrate deploy` (339 migrations); `bun run db:seed`; a restricted application role as in `docs/LOCAL_SETUP.md`.
- The repository's pharmacy counter seed (`scripts/seed-pharmacy-e2e.ts`, run by `bun run test:e2e:pharmacy-counter`) and purchasing seed (`tests/e2e/pharmacy-purchasing-seed.ts`).
- On top of the counter workspace, using the repository's own role templates: a second branch ("Johar Town QA Branch"), all nine pharmacy modules, and one user for each of the ten built-in roles plus a second-branch cashier. Staff PINs for the approving roles.
- 300 synthetic medicines loaded through the product's own "Medicine import template" screen (approved by the pharmacist, created by the owner); 189 opening-stock lots (187,650 units) imported at Johar Town through "Import opening stock"; 24 medicines stocked at Gulberg through goods-in.
- The app was first run with `bun run dev`. With seven testers on it the development server ran out of memory, so from 00:15 UTC on 1 December the same code was served as a production build (`next build`, then `node scripts/start-standalone.mjs`). Nothing captured before that time is used.
- The main test workspace has the owner switch "authenticator for approvals" OFF (staff PINs), as the repository's counter seed sets it. A new pharmacy has it ON; that was tested in the purchasing seed's workspace.

Playwright (each with `--trace off`)
- `bun run test:e2e:pharmacy-counter` (counter, offline counter, procedures, first sale): 39 tests, **35 passed, 3 failed, 1 skipped**.
  - `time-to-first-sale.spec.ts` failed because this run did not set the platform administrator variables it needs. Not a product fault.
  - `pharmacy-counter-offline.spec.ts` and `pharmacy-counter-offline-sale.spec.ts` failed: after the browser was reopened with no network the counter did not show its offline state. Cause not established (see "What could not be tested").
  - Side effect: the run overwrote two tracked images under `qa-evidence/dev-957-phase-2/`. They were restored and not committed.
- `playwright.pharmacy-purchasing.config.ts` (`pharmacy-purchasing.spec.ts`) against the production build: 7 tests, **0 passed, 7 failed**. Tests 1 to 6 never reach a purchasing screen: the seeded user is stopped at "Set up your authenticator app", because the spec's seed neither enrols an authenticator nor switches the requirement off (the counter seed does). This is a stale test fixture, not a purchasing fault; the purchasing journey itself was tested by hand and worked. Test 7 failed because the test runner in this container cannot resolve `ph-pur-e2e.localhost`.
- `pharmacy-owner-import-visual-qa.spec.ts`: 1 test, **failed in 1.3 s**: it calls `selectOption` on the "Branch" field, which is now a Studio select and not a native one. Stale test.
- Not run: `pharmacy-finance.spec.ts` (needs the restaurant acceptance fixture and its database roles), `pharmacy-medicine-import-visual-qa.spec.ts` (needs a single-owner pharmacy), and the two `platform-control-plane-pharmacy-*` specs (platform operator sign-in with its own set-up).
- Environment note: the repository pins a Playwright whose browser build was not in the container, so the pinned Playwright was pointed at the container's pre-installed, newer Chromium.

Hands-on testing in the browser (Chromium through Playwright scripts, synthetic data)
- Seven test lanes run in parallel, each reproducing its findings twice: trading day; stock; roles and permissions (10 roles x 67 addresses, 670 page loads, twice); money and reports (six timed comparisons of every money screen against the database); and three screen-by-screen lanes covering all 66 pharmacy screens plus the not-found page and the dashboard shell at 1440x900, 1024x768, 768x1024 and 375x812, light and dark (624 owner page loads, plus pharmacist and cashier loads for no-access states).
- Two gap lanes: licensing and using the second branch; approvals with authenticator codes in a default workspace.
- Independent re-checks of 82 findings from the stock, money and three screen lanes.
- A code-level audit of six areas, with worked examples run against the product's own functions and read-only database queries.
- Lead checks: 18 findings re-run in the app or read in the code by the lead, marked "Lead check" on each.
- 244 screenshots are kept in `screenshots/`, each backing a finding.

## Needs the owner's decision

1. **Prescription sales with a separate pharmacist and cashier** (F-001). The ready-made roles keep dispensing and taking payment apart on purpose, and the result is that only an "Owner / Operator" or "Pharmacist and cashier" can finish a prescription sale. Should a cashier be able to take payment once a pharmacist has signed?
2. **Opening stock** (F-042, F-040, F-039). Should the medicine import post the opening stock it already collects? Should an opening import be allowed after the first sale? Should expired stock be recorded (held, not sellable) so it can be returned or destroyed on the books?
3. **Goods-in expiry** (F-038). Should the default be the full printed date, with "month only" as the exception?
4. **Recalls** (F-037). Should closing a recall ever return stock to sale by itself, and should recalled stock be shown as held from the moment the recall is issued?
5. **Authenticator codes as the default for approvals** (F-025, F-026). Approvers are shut out of all work until they set one up, there is no path for staff without a smartphone, and the switch is a single tap. Is this the right default for a small shop?
6. **Who should see what** (F-093, F-097, F-098). Should a Manager read Reports (the menu and the role description say yes, the server says no)? Should the Auditor have the audit log? Should every member with a branch be able to read the whole Inventory screen?
7. **Cost of a tablet** (F-066). Keep more decimal places for unit cost, or post the invoice total, so the books match the supplier's invoice?
8. **Yearly statements**. No statement can cover more than 92 days. Is a yearly profit and loss needed?
9. **From the code audit, not yet tried in the app** (see [REPORT-code-audit.md](REPORT-code-audit.md)): a licence's last valid day ends at 05:00 in the morning; bills and change come out in paisa that cannot be paid in cash; a refund of a JazzCash, EasyPaisa or bank payment has no cash option. Each needs a rule from the owner before it is fixed.
10. **Khata credit period** (F-017). A credit sale shows as OVERDUE the minute it is made, because its due date is the day of the sale. How many days of credit should a khata customer get before they count as overdue?
11. **Drawer floats and returns** (F-010, F-011). Cashiers are sent to "a manager" for an opening float and for returns, but only the Owner can do either. Should a Manager be able to?
12. **The two offline counter tests** should be re-run on the pinned browser to settle whether offline selling is broken or only this container's browser differs.
