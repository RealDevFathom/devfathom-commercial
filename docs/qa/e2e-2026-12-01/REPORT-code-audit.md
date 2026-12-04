# Found by reading the code: full entries

This file belongs to [REPORT.md](REPORT.md).

### C-01. Returns screen and the reprinted receipt show code words (WRONG_ITEM, RESTOCK, BANK_TRANSFER) instead of plain reasons
- Severity: CONFUSES
- Role, screen: Cashier, pharmacist, manager, owner. Counter > Returns (address /pharmacy/counter), the 'Return and refund history' list and the 'Reprint receipt with refunds' printout. All sizes and themes.
- Steps to reproduce: 1. Sign in as cashier, open /pharmacy/counter, press Returns and look up a paid receipt.
  2. Pick a line, choose Reason 'Wrong item / strip', enter the PIN, press Restock (or Keep aside) and confirm the refund in cash.
  3. Look at 'Return and refund history' under the form.
  4. Press 'Reprint receipt with refunds'.
- What happened: The history line reads 'WRONG_ITEM: 5 units · RESTOCK: Intact strip, correct storage verified' and 'CASH refund: PKR 30.50' (for other payment types 'BANK_TRANSFER refund', 'JAZZCASH refund', and ' · CASH — manual reversal required'). The reason picked on screen as 'Wrong item / strip' is saved and shown back as WRONG_ITEM; 'Customer changed mind' comes back as CUSTOMER_CHANGED_MIND; Keep aside comes back as 'QUARANTINE:'. The reprint handed to the customer adds a block titled 'RETURNS & REFUNDS' with lines such as '2026-11-30T19:12:01.000Z WRONG_ITEM' and 'CASH: PKR 30.50 · WRONG_ITEM': a computer timestamp in UTC (five hours behind the shop, so it can show yesterday's date) and the code word. The QA database already holds two returns saved with reason 'WRONG_ITEM' and decision text starting 'RESTOCK:'.
- What should have happened: The same words the cashier chose ('Wrong item / strip', 'Restocked', 'Kept aside', 'Cash refund', 'Bank transfer refund') and the shop's own date and time, on screen and on paper.
- Likely file and line: src/components/pharmacy/counter/counter-return-panel.tsx:148-153 (codes behind the reason choices), :637 and :1136-1137 (the code, not the label, is sent as the return reason and the refund reason), :1417-1420 and :1426-1427 (history prints row.reason, integrityDecision and row.type as stored), :756-769 (reprint appendix uses toISOString and the raw reason); src/lib/pharmacy/sales.ts:2381 (stores the decision as 'RESTOCK: ...' / 'QUARANTINE: ...')
- Also: 4 places in one file: history reason, history stock decision, history refund line, printed appendix. The group-return form (counter-multi-return.tsx) takes a typed reason, so it only shows the stock-decision and payment-type words.

### C-02. Payment types appear as database words (CASH, CREDIT, BANK_TRANSFER, JAZZCASH) on the till receipt view, Day close and customer statements; khata is called CREDIT
- Severity: CONFUSES
- Role, screen: Cashier, pharmacist, manager, owner. /pharmacy/counter (receipt shown after payment, Khata statement print, customer panel 'Points ledger'), /pharmacy/counter/close (totals under Cash reconciliation), /pharmacy/finance ('Unsettled POS tenders'), /pharmacy/loyalty/prepaid ('Prepaid ledger'). All sizes and themes.
- Steps to reproduce: 1. Sign in as owner and open /pharmacy/counter/close for Gulberg Counter E2E, today.
  2. Read the lines under 'Cash reconciliation'.
  3. Scroll to the shift section of the same screen (when shifts are on) and compare the names.
  4. On /pharmacy/counter take a khata or bank-transfer payment and read the 'Payments' block of the receipt shown on screen.
  5. On the counter link a customer, open the customer panel and read 'Points ledger'; then use 'Print Khata statement'.
- What happened: Seen live on Day close (1 Dec, owner, 1440 light): 'CASH · Received 1058.50 · Refunds 30.50 · Net 1028.00 PKR', 'CREDIT · Received 25.00 · Refunds 0.00 · Net 25.00 PKR', 'JAZZCASH · Received 6.00 ...', 'LOYALTY · Received 1.00 ...'. Khata sales are labelled CREDIT here, while the shift totals on the same screen and the printed receipt call the same thing 'Khata', 'Cash', 'Bank transfer'. The on-screen receipt lists payments as CASH / CREDIT / BANK_TRANSFER / EASYPAISA. The counter's Points ledger shows 'KHATA_EARN · Receipt 409 · ...', 'EARN_REVERSAL', 'REDEMPTION_RELEASE'. The printed Khata statement given to the family lists each line as '2026-11-30T19:10:11.000Z  CHARGE  PKR 25.00' / 'PAYMENT' / 'DISHONOURED_CHEQUE' with a UTC computer timestamp. Finance shows 'Receipt 409 · Jazzcash · MANUAL_MERCHANT · PKR 6.00' (seen live). Prepaid ledger shows the entry kind as stored.
- What should have happened: One plain name per payment type everywhere (Cash, Khata, Bank transfer, JazzCash, Easypaisa, Loyalty points), plain entry names on statements ('Bought on khata', 'Payment received', 'Cheque bounced'), and shop-local dates.
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx:479-485 (raw row.type) versus :830 and :841 (same screen uses tenderTypeLabel); src/components/pharmacy/counter/counter-receipt-view.tsx:679 (raw tender.type; the plain names exist at src/lib/pharmacy/counter-receipt.ts:216-222 and are used by the printed receipt); src/server/routers/pharmacy-sales.ts:845 (khata renamed to CREDIT); src/components/pharmacy/counter/counter-console.tsx:3200 and :3206-3209 (Khata statement print), :6219 (Points ledger kind); src/app/(app)/pharmacy/finance/page.tsx:512 and :541 (provider code); src/app/(app)/pharmacy/loyalty/prepaid/page.tsx:151 (entry kind)
- Also: 7 places on 4 screens. Two confirmed in the running app (Day close totals, Finance unsettled list); the rest confirmed by reading the code.

### C-03. Goods in and purchasing show database codes for problems, storage places and approvals
- Severity: CONFUSES
- Role, screen: Procurement, inventory, manager, owner. /pharmacy/purchasing/receiving, /pharmacy/purchasing/orders, /pharmacy/purchasing/returns, /pharmacy/orders, /pharmacy/inventory. All sizes and themes.
- Steps to reproduce: 1. Sign in as procurement and open /pharmacy/purchasing/receiving for Gulberg Counter E2E.
  2. Open the 'Line 1 — medicine and pack' list in the direct purchase form and read the options.
  3. Pick a line and open 'Receive into'.
  4. Post a receipt whose price or pack differs from the order, then read 'Match exceptions' and the receipt detail.
  5. On /pharmacy/purchasing/orders open an approved order and read 'Approval history' and 'Receipts'.
- What happened: Medicine options read 'Alvin Capsule 25mg — BOX (1 BOX = 3 STRIPs = 30 units)' (seen live). 'Receive into' options read 'Front store (STORE)', '... (RACK_BIN)', '... (FRIDGE, cold chain)'. An invoice problem is shown as a badge reading PRICE_CONFLICT, PACK_CONFLICT, BONUS_SHORTAGE, SCHEME_EXPIRED, BILLED_SHORTAGE or BATCH_CONFLICT, and in the receipt detail as 'PRICE_CONFLICT · OPEN · ...'. Order approval history reads '1 Dec 2026, 05:10 · APPROVED (SUBMITTED → APPROVED) under PUR-02:SEGREGATION_OF_DUTIES' or 'under PHARMACY_SOLO_OWNER_PIN'; receipts under an order read 'GRN-1 · POSTED · 1 Dec 2026'. A supplier debit note can show PARTIALLY_SETTLED. Customer orders show READY_FOR_COLLECTION and OUT_FOR_DELIVERY. Inventory shows a stock count waiting for a second person as 'AWAITING COAUTH'.
- What should have happened: Plain words: 'Price differs from the order', 'Shelf / rack', 'Fridge', 'Approved by a second person', 'In stock', 'Partly settled', 'Ready for collection', 'Waiting for a second person'.
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:727-730 and :1801 (exception kind and status), :1032 and :1667 (location kind in brackets), :1775 and :1966 (pack level word), :1382 and :1733 (receipt status); src/app/(app)/pharmacy/purchasing/orders/page.tsx:1300-1302 (decision, statuses and policy code), :1315 (receipt status), :585, :687, :852, :1190 (status badges); src/lib/pharmacy/purchasing.ts:222 and src/lib/pharmacy/purchase-approval.ts:20 (the two policy codes); src/app/(app)/pharmacy/purchasing/returns/page.tsx:614, :669, :1063, :1123; src/components/pharmacy/customer-ordering-console.tsx:93; src/app/(app)/pharmacy/inventory/page.tsx:64-68 and :1067; src/components/ui/status-pill.tsx:98 (badge prints the raw status when no label is passed)
- Studio contract: section 6 (Status: use StatusPill with a visible label)
- Also: About 16 places on 5 screens. The pack-option wording was seen live; the rest is confirmed by reading the code (this workspace has no purchase orders or exceptions yet).

### C-04. Refusals shown to stock and order staff as code words or barcode-standard jargon
- Severity: CONFUSES
- Role, screen: Inventory, procurement, manager, owner, pharmacist. /pharmacy/inventory (Break pack), /pharmacy/purchasing/receiving (scan box), /pharmacy/orders (customer orders), /pharmacy/pharmacist-queue. All sizes and themes.
- Steps to reproduce: A. Break pack: 1. As inventory open /pharmacy/inventory, press 'Break pack' on a batch with 1 sealed pack. 2. Before confirming, have a cashier sell that pack at the counter. 3. Confirm.
  B. Goods in scan: 1. As procurement open /pharmacy/purchasing/receiving. 2. In 'Scan or search' scan a pack whose 2D code is damaged or misprinted (for example a wrong check digit).
  C. Customer orders: 1. As owner open /pharmacy/orders. 2. Act on an order that was cancelled a moment earlier in another window, or place a delivery order with a distance the branch does not allow.
- What happened: A. 'Pack break rejected. INSUFFICIENT_STOCK Refresh Inventory before trying again.' If the connection drops instead, the screen adds 'Reference: inventory-break-pack:3f6c1c0e-…' (a long machine key).
  B. 'This code could not be read (GTIN check digit does not match.). Enter the product, batch and expiry by hand.' Other bracketed texts include 'Malformed GS1 application identifier.', 'A pack-level GTIN (AI 01) is required.', 'A carton GTIN (AI 02) needs its SSCC (AI 00) and a pack count (AI 37).', 'Barcode is not a GS1 DataMatrix payload.'
  C. The red notice is the bare code: ORDER_NOT_FOUND, RESERVATION_UNAVAILABLE, INVALID_DELIVERY_DISTANCE, INVALID_FULFILLMENT, CUSTOMER_NOT_FOUND or STAFF_ACCESS_REQUIRED.
  Also: several pharmacist-queue checks refuse with no wording at all, so the screen prints the transport code itself ('NOT_FOUND', 'UNAUTHORIZED'), for example when a pharmacist picks a branch they are not assigned to.
- What should have happened: A sentence that says what happened and what to do: 'That pack was just sold. Refresh and check the stock.', 'This 2D code is damaged. Type the batch and expiry from the carton.', 'This order was already cancelled.'
- Likely file and line: src/app/(app)/pharmacy/inventory/break-pack-form.tsx:118-124 (prints the server message), :264-268 (prints the machine key); src/lib/pharmacy/inventory.ts:226 and src/server/routers/pharmacy-inventory.ts:192-206 (reason sent as the message); src/app/(app)/pharmacy/purchasing/receiving/page.tsx:2101-2106 with src/lib/pharmacy/purchasing-console.ts:971 and src/lib/pharmacy/gs1-datamatrix.ts:152, :292-344, :394 (11 jargon sentences); src/components/pharmacy/customer-ordering-console.tsx:26-38 (7 reasons translated, any other shown as is; the server has 13); src/server/routers/pharmacy-dispensing.ts:46, :75, :127, :131, :144 (refusals with no message) shown by src/components/pharmacy/dispensing/pharmacist-queue-console.tsx:89; src/app/(app)/pharmacy/purchasing/_lib/console.ts:275-280 (unknown reason passed through as the message)
- Studio contract: section 7 (Empty, loading, and error states: explain what happened and the next available action)
- Also: 4 screens. Break pack: 5 untranslated reasons (INSUFFICIENT_STOCK, INVALID_QUANTITY, INVALID_UNITS, NOT_FOUND, CROSS_BRANCH_REFERENCE). Goods-in scan: 11 sentences. Customer orders: 6 codes. Confirmed by reading the code; not triggered live. The counter itself is protected: it has 117 translated reasons and never prints a code (src/lib/pharmacy/counter-messages.ts:383-389).

### C-05. When a pharmacy screen fails to load, staff see the raw technical error text (in production, a sentence about 'Server Components' and a 'digest')
- Severity: CONFUSES
- Role, screen: Every role. 49 of the 66 pharmacy screens, including Counter (/pharmacy/counter), Day close (/pharmacy/counter/close), Khata, Loyalty, Prescriptions, Pharmacist queue, Controlled register, all 7 Purchasing screens including Goods in, Medicine catalog, all Settings screens and 14 of the 15 Accounts screens. All sizes and themes.
- Steps to reproduce: 1. Sign in as any member of staff.
  2. Open one of the screens above at a moment the page cannot be built, for example the database connection drops for a few seconds while opening Purchasing > Goods in, or a screen hits a programming fault.
- What happened: The shared error screen shows the heading 'Something went wrong' and, under it, whatever text the fault carried. In the production build that text for a failed page load is: 'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.' For a fault inside the browser it is the programmer's message, for example 'Cannot read properties of undefined (reading 'map')'. On the test server used for this QA pass it is the full internal message.
- What should have happened: A fixed plain sentence ('This screen could not be opened. Your work so far is safe. Try again, or tell the owner if it keeps happening.') with the Try Again button, in the same card layout as the page.
- Likely file and line: src/app/(app)/error.tsx:17-20 (prints error.message); same pattern at src/app/error.tsx:20. Only 7 pharmacy folders have their own error screen: src/app/(app)/pharmacy/orders/error.tsx, orders/refills/error.tsx, finance/error.tsx, inventory/error.tsx, reports/error.tsx, accounts/fiscal-exceptions/error.tsx, medicines/staged/error.tsx. The production sentence ships in node_modules/next/dist/compiled/next-server/app-page.runtime.prod.js.
- Studio contract: section 7 (Empty, loading, and error states: use the same card geometry as loaded content; explain what happened, what remains safe, and the next available action)
- Also: 49 screens fall back to this error screen; 17 are covered by their own. Confirmed by reading the code; no page crash was provoked during this pass.

### C-06. Counter, returns and day close use trade and software words a shop owner would not use: 'tender', 'base units', 'ledger', 'countersign', 'provider', 'deployment'
- Severity: CONFUSES
- Role, screen: Cashier, pharmacist, manager, owner. /pharmacy/counter (bill total, payment, returns, customer panel, refusal notices) and /pharmacy/counter/close. All sizes and themes.
- Steps to reproduce: 1. As cashier open /pharmacy/counter and add an item: the bill total lists 'Tendered'.
  2. Press Returns, look up a receipt, choose a line sold by the strip and type a quantity larger than was sold.
  3. In the refund part open the payment picker.
  4. Link a customer and redeem points.
  5. As owner close the day on /pharmacy/counter/close.
- What happened: Returns: 'Enter between 1 and 30 base units.' and 'Returning 12 base units (1 strip + 2 loose).'; the pickers are labelled 'Original tender' with first option 'Choose tender'. Redeeming points: '25 points added as a loyalty tender.'; the customer panel heading is 'Points ledger · latest 25 entries'. Khata payment: 'Loading Khata ledger…' and 'Ledger balance'. Day close after locking: 'Day closed. New tenders and drawer changes for this business date are blocked.' Refusal notices: 'This tender needs a connected provider. Take another tender.', 'Card payments are not configured on this deployment. Take another tender.', 'This action needs a second authorised pharmacist to countersign.', 'Dispensing this batch needs a recorded override reason.', 'That record belongs to a different organization.', 'This counter's offline receipt numbers are out of date.' In South Asia 'tender' is understood as a government bid, not a payment.
- What should have happened: 'Payment' instead of tender ('Take another payment type'), 'tablets' or the medicine's own smallest unit instead of base units, 'Points history' and 'Khata balance' instead of ledger, 'A second pharmacist must approve with their PIN', 'Card payments are not set up for this shop'.
- Likely file and line: src/components/pharmacy/counter/counter-return-panel.tsx:785, :1092, :1194, :1322; src/components/pharmacy/counter/counter-console.tsx:3649, :6210; src/components/pharmacy/counter/counter-tender-panel.tsx:1178, :1258; src/components/pharmacy/counter/day-close-console.tsx:478, :506; src/lib/pharmacy/counter-messages.ts:99, :100, :175, :268, :274-275
- Also: About 16 strings in 6 files. The word 'tender' alone appears in roughly 20 visible strings at the counter. Confirmed by reading the code; 'Tendered' in the bill total is visible in the QA screenshots. The counter layout is being rebuilt (PR 2392, 2424), so some of these lines may move, but the wording comes from the shared message file.

### C-07. Internal requirement codes are printed in visible text (PUR-02, POS-10)
- Severity: COSMETIC
- Role, screen: Owner, manager, procurement on /pharmacy/purchasing/orders (order detail, 'Approval history'); owner on /pharmacy/reports (card 'Observed unmet demand').
- Steps to reproduce: A. 1. Sign in as owner. 2. Open /pharmacy/purchasing/orders, choose the branch, open an order that has been approved. 3. Read 'Approval history'.
  B. 1. Open /pharmacy/reports, choose one branch and a period with recorded lost sales. 2. Read the small print under 'Observed unmet demand'.
- What happened: A. Each approval line ends 'under PUR-02:SEGREGATION_OF_DUTIES' (or 'under PHARMACY_SOLO_OWNER_PIN' when the owner approved alone).
  B. The small print reads 'Estimate method: Explicit POS-10 events grouped by requested item and cause. … Confidence: observed-events-only.' and each row reads '<record number> · STOCKOUT · 3 events · 6 requested units · estimated value 120.00 (currency unknown)'.
- What should have happened: 'Approved by a second person' / 'Approved by the owner with PIN'; 'Counted from requests staff recorded at the counter', with medicine names, plain reasons ('Out of stock', 'We do not keep it') and PKR.
- Likely file and line: src/app/(app)/pharmacy/purchasing/orders/page.tsx:1300-1302 with src/lib/pharmacy/purchasing.ts:222 and src/lib/pharmacy/purchase-approval.ts:20; src/app/(app)/pharmacy/reports/observed-demand.tsx:58-66 and :72-78 with src/lib/pharmacy/sales.ts:2821-2825; a second 'POS-10' sentence is defined at src/lib/pharmacy/back-in-stock.ts:232 for the lost-sales recovery report
- Also: 3 strings. No ticket numbers (DEV-, WHA-, MIG-) were found in any visible pharmacy text; the only matches are inside code comments. Instance B is on the Reports page, which is being rebuilt (PR 2402), so it may already be changing. Confirmed by reading the code; this workspace has no approved purchase order yet.

### C-08. In dark theme, opening any pop-up on the counter covers the whole till in a pale grey haze instead of dimming it
- Severity: COSMETIC
- Role, screen: Cashier (any counter role); /pharmacy/counter; dark theme; seen at 1440x900, the code is the same at every size. Reproduced twice (dark and light compared).
- Steps to reproduce: 1. Sign in as the cashier and open /pharmacy/counter.
  2. Switch to dark theme with the sun/moon button at the top right.
  3. Click "Returns" in the counter bar (the same happens with Take payment, the discount sheet, "asked for" / lost-sale sheet and the pack check sheet).
  4. Repeat in light theme to compare.
- What happened: In dark theme the whole dark counter behind the pop-up turns light grey and washed out - the background becomes brighter than the pop-up itself, and the bill, totals and buttons behind look bleached. Measured: the backdrop is near-white at 45% in dark theme, and ink at 45% in light theme (where it dims correctly). Every other dialog in the app uses a dark dim. Scratch screenshots: (tester working files) static/ctr-returns-dark-1440.png and (tester working files) static/ctr-returns-light-1440.png
- What should have happened: The till behind a pop-up gets darker in both themes, so the pop-up stands out and a night-shift screen does not flash light grey every time a sheet opens.
- Likely file and line: src/components/pharmacy/counter/counter-sheet.tsx:38-40 (`COUNTER_SHEET_BACKDROP = 'bg-foreground/45 ...'`, commented "ink at 45%" - but the foreground token is near-white in dark theme, src/app/globals.css:796 and :810). Used at counter-return-panel.tsx:226, counter-discount.tsx:184, counter-demand-sheet.tsx:49, counter-pack-check.tsx:39, counter-console.tsx:6439. The shared dialog uses a fixed dark dim: src/components/ui/dialog.tsx:31. (CONFIRMED by reading the code and in the browser.)
- Studio contract: section 3 (dark-theme primitives live in globals.css; use the semantic token that matches the purpose), 12 (Themes: light and dark)
- Also: 5 counter pop-ups: Take payment, Returns, Discount, "Asked for" (lost sale), Pack check.
- Re-check by a second tester: confirmed in app. Reproduced twice as cashier at 1440x900 dark on /pharmacy/counter by opening 'Returns' (read-only, closed with Escape), and compared once in light. Measured backdrop: dark = near-white (oklab L 0.975, the #f7f7f4 foreground token) at 45% over a #111110 page, so the till behind turns light grey and is brighter than the #242422 pop-up; light = ink (L 0.177) at 45%, which dims correctly. Cause as cited: src/components/pharmacy/counter/counter-sheet.tsx:39-40 uses bg-foreground/45 with the comment 'ink at 45%', but --foreground maps to --text-strong, which is #f7f7f4 in dark (src/app/globals.css:795 and :810). Same constant at counter-return-panel.tsx:226, counter-discount.tsx:184, counter-demand-sheet.tsx:49, counter-pack-check.tsx:39, counter-console.tsx:6439; I only opened Returns, the other four are by code. Corrections: the design contract has no overlay rule, so the section 3 citation is loose; the stronger evidence is the code's own comment stating the intent (ink dim). The shared dialog uses bg-black/10 (src/components/ui/dialog.tsx:31). Caveat for the lead: the 'new counter' is on the already-known list (PR 2392, 2424); I could not check whether those change this backdrop, and the backdrop itself is not named there. Screenshot: screenshots/static-contract-counter-backdrop-1440-dark.png

### C-09. Small one-tap buttons sit side by side on the online-order, refill and medicine-review screens: "Reject", "Confirm payment", "Skip cycle" act at once with no "are you sure"
- Severity: CONFUSES
- Role, screen: Staff who handle online orders and refills (owner, manager, pharmacist); /pharmacy/orders (customer portal requests), /pharmacy/orders/refills, medicine reference review on /pharmacy/medicines; most risky on a tablet or phone. Not reproduced in the browser (no waiting portal request or refill cycle in the QA data); the same small button size was measured at 28px on /pharmacy/inventory ("Refresh signals").
- Steps to reproduce: 1. Sign in as the manager on a tablet (768x1024).
  2. Open /pharmacy/orders with a customer portal request waiting for payment confirmation (or a prescription waiting for the pharmacist).
  3. Look at the row's buttons "Confirm payment" (or "Verify") and "Reject".
  4. Tap "Reject".
  5. Open /pharmacy/orders/refills with an open refill cycle and look at the row of buttons "Send to counter", "Skip cycle", "Pause", "Cancel".
- What happened: The buttons are 28px high and 8px apart. "Reject" rejects the customer's request immediately and "Confirm payment" books the payment immediately - there is no confirmation step, only a "Request rejected." / "Payment recorded" message afterwards. On refills, "Send to counter" (creates an open bill) and "Skip cycle" (puts the reserved stock back) are the same 28px size, next to each other, and also act at once. A finger that lands a few millimetres off does the opposite of what was meant.
- What should have happened: Row actions that change money, stock or a customer's request are at least 44px tall on touch screens, and a reject asks for confirmation before it is recorded.
- Likely file and line: src/components/pharmacy/customer-portal-panel.tsx:249, :254, :260 (size="sm"; handler at :79-92 calls the server straight away); src/components/pharmacy/refill-program-console.tsx:345-438 (seven size="sm" buttons; :368 Send to counter and :384 Skip cycle act at once); src/components/pharmacy/medicine-reference-workbench.tsx:900 (Accept / Reject / Defer, size="sm"). Size comes from src/components/ui/button.tsx:26 (`sm: h-7` = 28px). (CONFIRMED by reading the code.)
- Studio contract: section 6 (Buttons and controls: at least 44px for primary forms and touch-heavy contexts), 12 (States: destructive confirmation)
- Also: 30 size="sm" buttons in 12 files; the side-by-side immediate ones are in 3 files (customer-portal-panel.tsx, refill-program-console.tsx, medicine-reference-workbench.tsx). Others of the same size: inventory/transfers/transfer-card.tsx:146, :177, :191, :202 (Allocate / Approve / Dispatch a transfer), inventory/expiry-board.tsx:429, :503, :539, :601, onboarding-console.tsx:139-158, owner-data-export.tsx:274.
- Re-check by a second tester: confirmed by code. Cannot be shown in the app without creating data: read-only SQL shows 0 customer portal requests, 0 refill subscriptions and 0 refill cycles for this workspace; as manager at 768x1024, /pharmacy/orders says 'No customer requests are waiting.' and /pharmacy/orders/refills says 'No refill subscriptions at this branch yet.' Code checked line by line: src/components/pharmacy/customer-portal-panel.tsx:249, :254, :260 are size="sm" buttons in a flex row with gap-2 (8px) and each calls act() directly (handler :79-97, no confirmation dialog in the file; only a notice afterwards). size sm is h-7 = 28px (src/components/ui/button.tsx:26); no global rule enlarges it in the pharmacy workspace, and I measured live 28px size-sm buttons on /pharmacy/inventory ('Refresh signals', 'Approve count'). Strengthening detail the auditor missed: a Reject is permanent, because only a PENDING request can be decided (src/lib/pharmacy/customer-portal.ts:540 and :555), so a mis-tap means the customer must send the request again. Softening details: on refills, 'Cancel' does ask for confirmation (refill-program-console.tsx:442, dialog at :470); 'Skip cycle' (:384-398) is recoverable because 'Open next cycle' then appears (:399-413); 'Send to counter' (:368-383) only creates an open bill. 'Confirm payment' acting at once is normal for a primary action; the real gap is the destructive Reject with no confirmation (contract section 12, destructive confirmation) and the 28px height next to it (section 6). I count 31 size="sm" buttons in 12 pharmacy files, not 30. medicine-reference-workbench.tsx:899-919 confirmed as size sm Accept/Reject/Defer acting at once; I did not check whether that reject can be undone. Overlaps with the next finding on button height; the distinct part is the missing confirmation.

### C-10. Text boxes and Save buttons on stock, transfer, refund, camera and counter pop-up forms are much smaller than the dropdowns beside them and hard to hit on a touch screen
- Severity: COSMETIC
- Role, screen: All roles; worst on /pharmacy/inventory, /pharmacy/finance, /pharmacy/inventory/transfers, /pharmacy/inventory/expiry, /pharmacy/accounts/provider-refunds, /pharmacy/cameras, /pharmacy/orders, the pharmacist queue and four counter pop-ups; every size, most felt at 375 and 768. Measured twice on /pharmacy/inventory at 375x812 (my measurement and an earlier sweep).
- Steps to reproduce: 1. Sign in as the owner on a phone or tablet.
  2. Open /pharmacy/inventory and scroll to "Physical count".
  3. Compare the "Lot and location" dropdown with the boxes "Variance threshold", "Counted sealed packs", "Counted loose units" and the "Freeze count scope" button.
  4. On /pharmacy/counter open the discount sheet and choose a manager as approver: compare the approver dropdown with the PIN box under it.
  5. Open /pharmacy/counter/close for a closed day: compare the receipt-language dropdown with the "Print Z-report" button next to it.
- What happened: The dropdowns are 44px tall with a 12px corner and a white fill; the text boxes and buttons in the same form are 32px tall (some 28px or 36px) with a different corner and a see-through fill, so one form shows two kinds of field. On /pharmacy/inventory at phone width 37 of the 72 visible buttons and boxes are under 44px (36 at 32px, 1 at 28px) - including every count box, the witness PIN box, "Record write-off", "Allocate transfer" and "Issue recall and block stock". The earlier sweep found the same on /pharmacy/finance (33 small targets), /pharmacy/regulatory (13), account-activity-bridge (8), inventory/import (7), inventory/expiry (6), inventory/transfers (5). Goods-in (purchasing) and the main counter bill use 44px controls, so the product is inconsistent with itself.
- What should have happened: Fields and main buttons on forms staff fill in at the shelf or till are at least 44px tall and look the same as the dropdowns beside them.
- Likely file and line: The shared parts default to 32px and these screens do not ask for the touch size: src/components/ui/button.tsx:23-29 (default h-8, sm h-7, lg h-9; a 44px `touch` size exists at :28) and src/components/ui/input.tsx:12 (h-8). Clearest examples: src/app/(app)/pharmacy/inventory/page.tsx:1024-1041 (count boxes and button) beside the 44px `inputClass` at :58-60; src/components/pharmacy/counter/counter-discount.tsx:507 (approver PIN box, 32px, under a 44px dropdown); src/components/pharmacy/counter/day-close-console.tsx:533 ("Print Z-report", 32px, beside a 44px dropdown at :525); src/components/pharmacy/dispensing/queue-actions.tsx:77 (pharmacist Verify / Clarify / Refuse / Override / Counsel / Sign, 32px) and :139 (Confirm, 36px). (CONFIRMED by reading the code; heights measured in the browser on /pharmacy/inventory.)
- Studio contract: section 6 (Buttons and controls: at least 44px tall for primary forms and touch-heavy contexts; Select and SelectField: at least a 44px touch target)
- Also: Buttons: 126 of 519 in 50 files are under 44px (81 at 32px, 30 at 28px, 15 at 36px); most in inventory/page.tsx (11), finance/page.tsx (10), customer-ordering-console.tsx (10), refill-program-console.tsx (8), cameras/pharmacy-cameras-console.tsx (7), inventory/expiry-board.tsx (5), medicines/price-notices.tsx (5). Links drawn as buttons: 40 of 64 under 44px (e.g. "Import opening stock", "Shelf labels", "Print labels" on Inventory; "Back to inventory"). Text boxes: 81 shared Input boxes in 22 files (77 at 32px, 2 at 36px, 2 at 40px) plus 3 hand-built 36px boxes in dispensing/controlled-register-console.tsx:408-430; most in inventory/page.tsx (24), accounts/provider-refunds/refund-workspace.tsx (6), delivery-evidence-form.tsx (6), the three camera setup files (11), inventory/expiry-board.tsx (5), customer-ordering-console.tsx (4), inventory/transfers/transfer-receive-form.tsx (4), and four counter pop-ups: counter-discount.tsx:507, counter-multi-return.tsx:123 and :191, counter-demand-sheet.tsx:142 and :163, counter-pack-check.tsx:107.
- Re-check by a second tester: confirmed in app. Measured as owner on /pharmacy/inventory from fresh loads at 375x812 and 768x1024 (light): in the Physical count form the 'Lot and location' dropdown is 44px tall with a 12px corner and white fill; 'Variance threshold', 'Counted sealed packs', 'Counted loose units' are 32px tall, pill-cornered and see-through; 'Freeze count scope' is 32px with a 3px corner. Same 32px for units, witness PIN, evidence, reason, 'Record write-off', 'Allocate transfer', 'Issue recall and block stock'; 28px for 'Co-authorize variance', 'Approve count', 'Refresh signals', 'Acknowledge', 'Snooze', 'Dismiss'. Correction to the counts: the stock tester has since imported stock, so the page now shows 328 controls of which 292 are under 44px (153 at 28px, 39 at 32px, 100 at 36px), not 37 of 72; the claim holds and is larger. Also seen live on /pharmacy/orders at 768 (5 buttons at 36px, 1 box at 32px) and /pharmacy/orders/refills ('Open due cycles now' 32px). Code confirmed: src/components/ui/button.tsx:23-28 (default h-8, sm h-7, lg h-9, touch h-11 exists), src/components/ui/input.tsx:12 (h-8); no coarse-pointer or pharmacy-workspace rule enlarges them (the 44px rule in globals.css:1251 applies to .platform-workspace only). Cited examples check out: inventory/page.tsx:1024-1041 beside inputClass min-h-11 at :58-60; counter-discount.tsx:507 (PIN Input with default height under a SelectField); day-close-console.tsx:533 (default Button beside a min-h-11 select at :524-525); dispensing/queue-actions.tsx:77 (default size) and :139 (size lg = 36px). My own source recount matches the button figure exactly: 519 Button tags in the pharmacy screens and components, 126 without a 44px size; I did not recount the 81 text boxes or 40 links precisely (a rough pass gives a similar order of size). I did not open the counter discount sheet or day close (other testers are using them), so those two are by code. Contract section 6 says controls 'should be at least 44px tall for primary forms and touch-heavy contexts', so COSMETIC is the right level. Screenshot: screenshots/static-contract-small-controls-768-light.png

### C-11. Customer orders and refills say "nothing here" when the list actually failed to load
- Severity: CONFUSES
- Role, screen: Owner or any staff who work customer orders. /pharmacy/orders and /pharmacy/orders/refills. Seen at 1440x900 light on the production-mode server; not size or theme dependent.
- Steps to reproduce: 1. Sign in as the owner and open /pharmacy/orders. Normally the second card is titled "Branch fulfilment queue".
  2. Let the one background request that loads the branch queue fail once (QA returned a server error for only the "staffQueue" request in the test browser; every other request was real). Reload the page.
  3. Read the Orders card.
  4. Repeat with the branch-list request failing instead, on /pharmacy/orders and on /pharmacy/orders/refills.
  Reproduced twice (two separate loads, plus a third time with all data requests cut).
- What happened: Step 3: the card is retitled "Your orders" and says "You have not placed an order yet." There is no error and no retry, and the accept/prepare buttons for waiting customer orders are gone. The queue request is only tried once, so a single hiccup does this.
  Step 4: the Branch boxes are empty and the page says "No customer requests are waiting.", "No non-prescription, saleable item with available stock matches this branch and search." and "You have not placed an order yet." The refills page says "No refill subscriptions at this branch yet. Add the first one below." All of these are untrue: nothing was loaded.
- What should have happened: A failed load must never read as an empty list. Say "Orders could not be loaded. Nothing was changed." with a Try again button, keep the staff heading, and only say "No customer orders at this branch" after a successful answer.
- Likely file and line: src/components/pharmacy/customer-ordering-console.tsx:230-236 (queue asked once with retry off; the staff view is used only when that call succeeded), :454-481 (anything else falls through to "You have not placed an order yet."), :222-227 and :393-447 (catalogue is never asked when the branch list failed, so the "no item matches" text shows); src/components/pharmacy/customer-portal-panel.tsx:45-53 and :200-209; src/components/pharmacy/refill-program-console.tsx:102-108 and :228-241
- Studio contract: section 7 (Empty, loading, and error states); 6 (Tables: pair empty tables with an explanation)
- Also: 3 lists on /pharmacy/orders (Customer app requests, Orderable catalogue, Orders) and 1 on /pharmacy/orders/refills. Evidence: (tester working files) static/out/one/orders-staffqueue-fails-1440-light.png, orders-branches-fail-1440-light.png, refills-branches-fail-1440-light.png (same folder)

### C-12. When the connection drops, the controlled register and three dispensing screens show only "Failed to fetch" and no way to retry
- Severity: CONFUSES
- Role, screen: Pharmacist, owner, owner-operator. /pharmacy/controlled-register, /pharmacy/pharmacist-queue, /pharmacy/substitution, /pharmacy/prescriptions (also /pharmacy/counter and /pharmacy/sop for the wording). 1440x900 light, production-mode server.
- Steps to reproduce: 1. Sign in as the owner (or pharmacist) and open /pharmacy/controlled-register.
  2. Cut the page's connection to the server (QA blocked the page's data requests in the test browser, the same as the shop Wi-Fi dropping) and reload.
  3. Wait about 10 seconds.
  4. Repeat on the other addresses listed.
  Reproduced twice (full sweep with requests cut, then a second run with a single request answered with a server error).
- What happened: Controlled register: under the page title there is one small red line, "Failed to fetch". No heading, no explanation, no retry button; "Print register" is greyed out. This is the legal register a drug inspector asks to see.
  Pharmacist queue: "Review queue could not be loaded" then "Failed to fetch". Substitution: "Substitution workspace could not be loaded" then "Failed to fetch". Prescriptions: "Prescriptions could not be loaded" then "Failed to fetch Try again when the connection is restored." None of the four has a retry button; staff must know to reload the browser.
  Counter and Procedures do have a Retry button but print the same raw "Failed to fetch".
  Five more screens say "Reload the page to try again" or nothing, with no button: Your PIN, Counter computers, Printer settings, Provider refund account ("The provider refund account could not be loaded."), Card provider refunds, which also blames the wrong thing: "Unable to load your branches. Check your pharmacy counter access and try again."
- What should have happened: Plain words and a button, as Day close already does ("Could not load branches. Retry branches") and Inventory import does ("Your setup could not be loaded. Try again." + "Retry setup"): say the register could not be reached, that nothing was changed, and offer Try again. Never print the browser's own error text.
- Likely file and line: src/components/pharmacy/dispensing/controlled-register-console.tsx:180-184 and :191-195; src/components/pharmacy/dispensing/pharmacist-queue-console.tsx:87-91; src/components/pharmacy/dispensing/substitution-console.tsx:46-50; src/components/pharmacy/dispensing/prescriptions-console.tsx:297-301; src/components/pharmacy/counter/counter-console.tsx:4120-4139; src/components/pharmacy/sop/pharmacy-sop-workspace.tsx:189-200; src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx:53; src/components/pharmacy/refund-mapping-form.tsx:15; src/components/pharmacy/own-pin-settings.tsx:101; src/components/pharmacy/counter-computers.tsx:942; src/components/pharmacy/printer-settings.tsx:234
- Studio contract: section 7 (Empty, loading, and error states: explain what happened, what remains safe, and the next available action)
- Also: 6 screens print "Failed to fetch" (4 without a retry button); 5 further screens have a failure message with no retry button. Evidence: (tester working files) static/out/fail/owner__pharmacy_controlled-register.png and owner__pharmacy_counter.png; per-screen text in (tester working files) static/out/fail-owner.json

### C-13. If a screen hits an unexpected fault, 48 of the 66 pharmacy screens show a bare "Something went wrong" page with the raw technical error
- Severity: CONFUSES
- Role, screen: All roles. Every pharmacy screen that has no error page of its own, including Counter, Day close, Khata, Prescriptions, Controlled register, Purchasing, all Settings and most Accounts pages. Shown at 1440x900 light on /pharmacy/counter/close and /pharmacy/prescriptions.
- Steps to reproduce: 1. Sign in as the owner and open /pharmacy/counter/close.
  2. To imitate any unexpected fault, QA handed the page an empty answer for the day's figures (the read-only "closePreview" request) in the test browser. Nothing was saved or changed.
  3. Look at the page.
  4. Repeat on /pharmacy/prescriptions (empty answer for its "workspace" request).
- What happened: The whole Day close page, title included, is replaced by a red icon, "Something went wrong", the line "Cannot read properties of undefined (reading 'cashExpectedMinor')" and a "Try Again" button. On Prescriptions the line is "Cannot read properties of undefined (reading 'find')". It does not say which screen failed, whether the day's cash or the prescription was saved, or what to do if Try Again does not help.
- What should have happened: The same kind of page the Inventory, Finance, Orders and Reports screens already have: the screen's own title, plain words such as "Day close could not load. Nothing was changed. Check your connection and try again.", and a Try again button. The technical message should go to the log, not to staff.
- Likely file and line: src/app/(app)/error.tsx:17-20 (prints error.message to the user). It is the only error page for every pharmacy folder without its own error.tsx.
- Studio contract: section 7 (Empty, loading, and error states); 12 (States)
- Also: 48 screens (66 minus the 17 covered by src/app/(app)/pharmacy/{finance,inventory,orders,orders/refills,reports,accounts/fiscal-exceptions,medicines/staged}/error.tsx and minus the not-found catch-all). Uncovered groups: counter (2), khata, loyalty (2), marketing, medicines (2), dispensing (4), cameras, purchasing (7), regulatory (2), sop, settings (9), accounts (15), onboarding. Evidence: (tester working files) static/out/crash/crash-dayclose-preview.png and crash-prescriptions.png

### C-14. A licence's last day is cut off at 5 in the morning: the counter refuses sales for the rest of the 'valid to' date
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Owner records the dates at /pharmacy/regulatory (branch drug sale licence and qualified-person cover) and at /pharmacy/purchasing/suppliers (supplier licence 'Expires on'). Cashier and pharmacist feel it at /pharmacy/counter; the countdown banner is on /pharmacy. All sizes and themes.
- Steps to reproduce: 1. As owner open /pharmacy/regulatory for a branch and record a version with 'Licence valid to' = 31 Dec 2026 (same for 'qualified person covered to').
  2. On 30 Dec, and on 31 Dec from midnight to 04:59 Karachi time, open /pharmacy: the 'Licence renewals due' banner says '1 day left'. Sales go through.
  3. At 05:00 Karachi time on 31 Dec (which is 00:00 on the server's clock) try to take payment for a bill at /pharmacy/counter.
  4. Same pattern for a supplier: at /pharmacy/purchasing/suppliers file a licence with 'Expires on' = 31 Dec 2026 and try to order from that supplier after 05:00 on 31 Dec.
  Not replayed on screen (the seeded licence runs to 2040 and I may not change data). Confirmed by running the product's own reminder helper with those dates and by the repo's own test that pins this behaviour (src/lib/pharmacy/regulatory.test.ts:616-634).
- What happened: The date typed is stored as midnight on the server's clock, which is 5 am in Karachi, and everything compares against that instant. Result for 'valid to 31 Dec': the shop can sell from midnight to 04:59 on 31 Dec, then from 05:00 every sale and dispensing is refused for the remaining 19 hours of that date. At the same minute the banner jumps from '1 day left' straight to 'Expired' and the profile screen reads 'Licence ... expired on 31 Dec 2026'. Helper output: at 04:30 Karachi on 31 Dec 'expires in 1 day'; at 05:00 'has expired'. A supplier licence behaves the same: from 05:00 on its 'Expires on' date the supplier is treated as having no unexpired licence.
- What should have happened: The change should happen at the shop's midnight, not five hours into a trading day. Either the licence is good through the end of the date typed (what a licence 'valid to 31 Dec' means on paper) or it stops at the start of that date; it must not be 'allowed until 5 am, then refused'. The banner countdown should match the moment sales actually stop. (The start date already got this fix under DEV-298; the end date did not.)
- Likely file and line: src/lib/pharmacy/regulatory.ts:260-271 (refuses when now >= licenceValidTo / qualifiedPersonValidTo); src/lib/pharmacy/regulatory-start.ts:3-15 (only start dates use the shop's day; comment says expiry 'stays compared with at'); src/server/routers/pharmacy-onboarding.ts:179-181 and 932-938 (date stored as UTC midnight); src/lib/pharmacy/licence-renewal.ts:113-115 (days left counted from the same instant); src/lib/pharmacy/purchasing.ts:91-93 and src/lib/pharmacy/supplier-compliance-policy.ts:182 (supplier licence); src/app/(app)/pharmacy/purchasing/_lib/console.ts:434-440 (date field stored as UTC midnight)
- Also: 3 dates behave this way: branch licence 'valid to', qualified-person cover 'valid to', supplier licence 'Expires on'. Shown on 3 screens: /pharmacy (banner), /pharmacy/regulatory, /pharmacy/purchasing/suppliers; also printed on the receipt licence line.
- Lead check: the lead read src/lib/pharmacy/regulatory.ts:258-271 and regulatory-start.ts:3-15: the sale check refuses once the clock reaches the stored "valid to" instant, which is midnight UTC (05:00 in Karachi), and the code comment says only start dates were moved to the shop's day.

### C-15. A supplier return cannot be sent on the last day of its return window: from 5 am that day the screen says the window 'closed 1 days ago'
- Severity: WRONG MONEY OR STOCK
- Role, screen: Procurement, manager or owner at /pharmacy/purchasing/returns. All sizes and themes.
- Steps to reproduce: 1. At /pharmacy/purchasing/returns start a return to a supplier and in 'Return window ends' (hint: 'The supplier's deadline.') choose 5 Dec 2026.
  2. On 4 Dec at 09:00 Karachi time look at the 'Return windows' card: it says 'window closes in 0 days (5 Dec 2026)'.
  3. On 5 Dec at 09:00 Karachi time (04:00 on the server's clock) look at the same card and try to dispatch the return.
  Not replayed on screen (no supplier return exists in the test workspace and it needs waiting for a date). Confirmed by running the product's own window check with these exact times.
- What happened: On 5 Dec, the deadline day itself, from 05:00 Karachi the card says 'window closed 1 days ago - this line can no longer be dispatched for credit' and dispatch is refused with 'The supplier's return window has closed for one of these lines.' So the real last day to send the stock back is 4 Dec, the day the screen says '0 days'. Helper output: 4 Dec 09:00 Karachi = 0 days, open; 5 Dec 09:00 Karachi = -1 days, refused.
- What should have happened: A return whose deadline is 5 Dec should be allowed all day on 5 Dec in Karachi time, and the countdown should say 'closes today' on 5 Dec, not 'closed 1 days ago'. Otherwise the shop keeps expired or unwanted stock and loses the supplier credit it was entitled to.
- Likely file and line: src/lib/pharmacy/supplier-returns.ts:107-111 (closed when now >= deadline instant); src/lib/pharmacy/purchasing-console.ts:112-114, 713-717 and 834-835 (days left and CLOSED state from the same instant); src/app/(app)/pharmacy/purchasing/returns/page.tsx:307-311, 623-625 and 771-777; src/app/(app)/pharmacy/purchasing/_lib/console.ts:434-440 (the picked date is stored as UTC midnight = 5 am Karachi)
- Also: 1 date field, used by every line of every supplier return. (Expiry claims made from the expiry board use the batch expiry instead and are not affected.)

### C-16. Every khata (credit) sale is marked 'Overdue' the same day it is made, because the due date is set to the sale's own date
- Severity: CONFUSES
- Role, screen: Cashier gives the credit at /pharmacy/counter; owner, manager and finance read it at /pharmacy/khata ('Overdue accounts' count and the 'Overdue since ...' pill). WhatsApp khata reminders use the same rule.
- Steps to reproduce: 1. At /pharmacy/counter sell on khata to a family account at 10:00 Karachi time on 1 Dec and do not collect payment.
  2. Open /pharmacy/khata for that branch straight away.
  3. Repeat with a khata sale made at 00:30 Karachi time and look at /pharmacy/khata at 04:00 and again at 05:01.
  Not replayed on screen: the only two khata charges in the test workspace were paid within seconds and I may not create data. The stored rows show it: charges made at 04:45 Karachi on 1 Dec carry due time 2026-12-01 00:00 on the server clock, which is 05:00 Karachi the same morning (read-only query on pharmacy_khata_events).
- What happened: The due date saved on a khata charge is the business date of the sale itself, stored as midnight on the server's clock (5 am Karachi). The khata screen calls a charge overdue as soon as that moment has passed. So a credit sale at 10:00 shows the family as 'Overdue since 2026-12-01' and adds one to 'Overdue accounts' the moment it is made; a sale at 00:30 shows 'Owing' until 05:00 and then flips to 'Overdue' with nothing having happened. The neutral 'Owing' status can therefore only ever be seen between midnight and 5 am. The reminder job treats the same accounts as overdue from that moment.
- What should have happened: A customer who was given credit this morning should read as 'Owing', not 'Overdue'. Overdue should start only after an agreed credit period has passed (the product has no such period for khata; supplier bills at /pharmacy/accounts/ap-aging, by contrast, only become overdue the day after their due date), and the change should happen at shop midnight, not at 5 am.
- Likely file and line: src/server/routers/pharmacy-sales.ts:2801 (dueAt: input.businessDate); src/lib/pharmacy/family-khata.ts:739-743 (overdue once dueAt <= now) and 86-88, 105 (each such charge also counts as overdue in the credit-health score); src/app/(app)/pharmacy/khata/page.tsx:174 and 270-284; src/lib/pharmacy/whatsapp/khata-reminders.ts:718-722
- Also: Every khata charge (one code path creates them). Shown in 2 places on /pharmacy/khata (count and status pill) and used by the khata reminder job.
- Lead check: the lead read src/server/routers/pharmacy-sales.ts:2801 (due date set to the sale's own business date) and src/lib/pharmacy/family-khata.ts:740 (overdue once that moment has passed).

### C-17. The end date of a report is counted on some screens and left out on others, so the same two dates give different totals
- Severity: CONFUSES
- Role, screen: Owner, finance, auditor. Reports at /pharmacy/reports versus Accounts at /pharmacy/accounts/profit-loss (and the other accounts screens listed). All sizes and themes.
- Steps to reproduce: 1. Take a sale completed at 23:30 Karachi time on 30 Nov 2026.
  2. Open /pharmacy/reports and choose 1 Nov 2026 to 30 Nov 2026.
  3. Open /pharmacy/accounts/profit-loss and choose From 1 Nov 2026, To 30 Nov 2026.
  4. Live example of the same thing today: open /pharmacy/accounts/ap-aging?branch=branch_pharmacy_counter_e2e (As of 2026-12-01) and /pharmacy/accounts/balance-sheet?branch=branch_pharmacy_counter_e2e (As of 2026-12-01).
- What happened: Reports counts 30 Nov (its text says 'inclusive business dates'), so the 23:30 sale is in the total. Profit and loss stops at the first minute of 30 Nov ('To, exclusive (PKT)'), so the whole of 30 Nov including that sale is missing; the owner has to type 1 Dec to get November. Live today: supplier invoice aging says 'As of the end of 2026-12-01', while the balance sheet for the same typed date says 'Posted journal balances before 1 Dec 2026, 12:00 AM PKT' and shows 'No posted balances'. The wording that explains this is the word 'exclusive', which a shop owner is unlikely to read as 'this day is not counted'.
- What should have happened: One rule everywhere: the last date a person picks should be counted (that is how the Reports and day close screens already work), or at the very least every screen should say in plain words 'up to but not including this day' instead of 'exclusive'.
- Likely file and line: End date counted: src/lib/pharmacy/reports.ts:280-296; src/lib/pharmacy/accounts/ap-aging.ts:68-74. End date left out: src/app/(app)/pharmacy/accounts/profit-loss/page.tsx:57-60 and 119; src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx:113 and 318-328; src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:77-79; src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:50 and 83; src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx:107 and 298-302; src/lib/pharmacy/plain-language.ts:258 ('To, exclusive')
- Also: End date counted on 5 screens: /pharmacy/reports, /pharmacy/reports/branch-comparison, /pharmacy/reports/supplier-credit-follow-up, /pharmacy/reports/repeat-purchasing, /pharmacy/accounts/ap-aging. End date not counted on 10 screens (13 forms): /pharmacy/accounts/profit-loss, trial-balance-control, cash-flow, balance-sheet, liquidity-kpi, fiscal-exceptions, journal-evidence-export, account-activity-bridge, journal-entry-lookup, and 4 forms on /pharmacy/finance (statement, ledger period, margin comparison, period close). The word 'exclusive' is the only explanation on at least 6 of them (profit-loss, trial-balance-control, cash-flow, account-activity-bridge, balance-sheet, liquidity-kpi, plus 'Period ends (exclusive)' on /pharmacy/finance).

### C-18. Once a branch sets 'day ends at' later than midnight, Finance and Accounts give different totals for the same dates, and Finance still says 'midnight'
- Severity: CONFUSES
- Role, screen: Owner. The hour is set in the 'day ends at' panel on /pharmacy/finance. Totals compared between /pharmacy/finance (statement, ledger reports, margin comparison), /pharmacy/reports and day close on one side and /pharmacy/accounts/profit-loss (and the other accounts screens) on the other.
- Steps to reproduce: 1. On /pharmacy/finance set the branch's 'day ends at' to 5:00 AM (it applies from the day after tomorrow).
  2. After it applies, make a sale at 00:30 Karachi time on 2 Nov.
  3. On /pharmacy/finance read the statement with From 1 Nov, Until 2 Nov.
  4. On /pharmacy/accounts/profit-loss read From 1 Nov, To 2 Nov.
  Not replayed on screen (a change of hour only takes effect two days later). Confirmed by running the product's own day helpers with a 5 AM day end.
- What happened: The 00:30 sale belongs to the business day of 1 Nov for the counter, the day close, Reports and Finance. Finance therefore counts it in '1 Nov' (its window really runs 05:00 on 1 Nov to 05:00 on 2 Nov). Accounts > Profit and loss counts clock days, midnight to midnight, so the same sale is missing from '1 Nov' and lands in '2 Nov'. Helper output: Finance window includes the sale, Accounts window does not. On top of that the Finance page keeps telling the owner the opposite of what it does: 'From (midnight, PKT)', 'Until (midnight, PKT, not included)', 'Period start (midnight, PKT)', 'The period runs from midnight at the start of the first day ...', although the window now starts at 5 am.
- What should have happened: The day close, Finance and Accounts figures for one date should agree, or each screen should say plainly which kind of day it uses. Finance labels should name the branch's real day start (for example '5:00 AM') instead of a fixed 'midnight' once the hour has been changed.
- Likely file and line: src/app/(app)/pharmacy/finance/financial-statements.tsx:41-43 and src/app/(app)/pharmacy/finance/ledger-reports.tsx:80-82 (business-day windows) with fixed 'midnight' wording at src/app/(app)/pharmacy/finance/ledger-reports.tsx:532-534, 549, 555, 561 and src/lib/pharmacy/plain-language.ts:495-496, 549-550; clock-day windows at src/app/(app)/pharmacy/accounts/profit-loss/page.tsx:57-60, src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:78-79, src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx:50
- Also: Business-day screens: day close, /pharmacy/reports, /pharmacy/finance (3 blocks). Clock-day screens: 7 under /pharmacy/accounts (profit-loss, cash-flow, trial-balance-control, balance-sheet, liquidity-kpi, journal-evidence-export, account-activity-bridge). 7 Finance labels say 'midnight' regardless of the hour set. Only matters for a branch that has changed the hour; both test branches are still on midnight.

### C-19. Work done between midnight and 5 am shows yesterday's date on several stock and purchasing screens
- Severity: CONFUSES
- Role, screen: Inventory, procurement, manager, owner on a late or 24-hour shift. /pharmacy/inventory, /pharmacy/inventory/transfers, /pharmacy/purchasing/orders, /pharmacy/purchasing/returns, /pharmacy/accounts/provider-refunds, /pharmacy/regulatory/fbr-tier-1, and the names of two downloaded files.
- Steps to reproduce: 1. At 00:30 Karachi time on 2 Dec (19:30 on 1 Dec on the server's clock) record a stock count on /pharmacy/inventory, dispatch a transfer on /pharmacy/inventory/transfers, or create a supplier return on /pharmacy/purchasing/returns.
  2. Read the date printed beside it on that same screen.
  3. Download the near-expiry list from /pharmacy/inventory/expiry at the same hour and read the file name.
  Not replayed on screen: it only shows between 00:00 and 04:59 Karachi time and this pass ran after 05:00. Confirmed by reading the code: these screens format the moment on the server's clock, not the shop's.
- What happened: The stock count, the transfer ('Requested/Allocated ... dispatched ... closed'), the purchase request ('created'), the supplier return ('created', 'dispatched'), the provider refund event and the FBR 'Last answered' line all show 1 Dec, while the receipt, the audit log and the purchasing date-and-time stamps for the same moment show 2 Dec. The downloaded file is named near-expiry-2026-12-01.csv and the data export devfathom-data-export-2026-12-01.zip. Document numbers stamped with the date (quarantine and expiry documents, reorder requests) carry yesterday's date too.
- What should have happened: Dates on these screens and in file names should be the shop's (Karachi) date, the same as the rest of the product already shows.
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:71-72 used at 979, 1069, 1642, 1655-1656; src/components/pharmacy/inventory/transfers/transfer-card.tsx:28-29 used at 69-73; src/app/(app)/pharmacy/purchasing/_lib/console.ts:475-480 used on moments at src/app/(app)/pharmacy/purchasing/orders/page.tsx:856 and src/app/(app)/pharmacy/purchasing/returns/page.tsx:1068-1070; src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx:40 and 444; src/components/pharmacy/fbr-tier1-summary.tsx:13 and 54-55; src/components/pharmacy/inventory/expiry-board.tsx:248; src/app/api/pharmacy/data-export/route.ts:326; src/server/routers/pharmacy-inventory.ts:2976 and 3148; src/app/(app)/pharmacy/purchasing/reorder/page.tsx:76
- Also: About 13 places on 6 screens plus 2 download file names and 3 document-number stamps. Not affected (already on the shop's clock): receipts, day close, reports, khata, audit log, purchasing date-and-time stamps.

### C-20. The counter says a batch expires in one day fewer than the expiry board says for the same batch
- Severity: COSMETIC
- Role, screen: Cashier and pharmacist at /pharmacy/counter (the 'Near expiry - N d' pill and the notice 'dispenses from a batch expiring in N day(s)'); inventory and manager at /pharmacy/inventory/expiry ('N days left').
- Steps to reproduce: 1. Have stock of a batch whose printed expiry is 10 Dec 2026.
  2. At 05:40 Karachi time on 1 Dec add that medicine to a bill at /pharmacy/counter and read the near-expiry pill and notice.
  3. At the same time open /pharmacy/inventory/expiry and find the same batch.
  Not replayed on screen (no batch this close to expiry in the test stock); computed with the product's own expiry helper for these times.
- What happened: The counter rounds the remaining time down and says 'expiring in 9 day(s)' / 'Near expiry - 9 d'. The expiry board rounds it up and says '10 days left'. The two screens differ by one day for the same batch at the same moment, on every day of its remaining life; on the batch's last good day the counter says '0 d' while the board says '1 day left'.
- What should have happened: Both screens should count the same way, so the number the cashier is told to give the customer ('Tell the customer the expiry before completing the sale') matches the manager's expiry list.
- Likely file and line: src/lib/pharmacy/counter-alerts.ts:276-284 and src/components/pharmacy/counter/counter-cart.tsx:227-232 (round down); src/server/routers/pharmacy-inventory.ts:2633 and 2660 (round up)
- Also: 2 counter places (pill and notice) against 1 expiry board column and its 30/60/90-day bands.

### C-21. Counter shortcut keys go dead when the cursor is in any other box or a panel is open, and F5 (the counter's own 'Unit' key) then reloads the page
- Severity: CONFUSES
- Role, screen: Cashier, pharmacist-cashier, owner-operator (anyone selling with a keyboard). /pharmacy/counter, laptop/desktop, any theme.
- Steps to reproduce: 1. Sign in as cashier and open /pharmacy/counter on a computer whose drawer is not open yet. The cursor sits in 'Opening cash'.
  2. Press F9 (the screen says 'Take payment F9') or F2 ('F2 search'): nothing happens.
  3. Press F5, which the counter's own Shortcuts list gives as 'Sell by unit': the counter does not take the key, so the browser does what F5 always does and reloads the page. Same for F3 (browser Find bar), F6 (jumps to the address bar), F7 and F10.
  4. Click the Branch picker and press F5 or F9: again left to the browser.
  5. Compare: put the focus on a button (for example 'Link customer') and press the same keys: the counter takes every one of them.
  6. Read from the code, not run (testers were told not to add lines): with a bill open, click the quantity box on a bill line, type 3 and press F9: payment does not open; press F5: the page reloads. The same holds in the discount, voucher, customer phone, loyalty and payment boxes, and for every shortcut while any panel is open (for example F2 while the receipt is showing does not go back to search).
- What happened: The shortcut keys printed all over the counter (F2 search, F5 unit, F6 add, F7 hold, F9 take payment, F10 print) only work while the cursor is in the search box, in the 'Next line' quantity box, or on a button. Anywhere else they do nothing, or the browser acts on them: F5 reloads the counter page in the middle of a bill. Confirmed in the running app on 'Opening cash' and the Branch picker (the counter left F2-F10 to the browser there and claimed them all on a button).
- What should have happened: A key the counter advertises should either do its job wherever the cursor is on the counter, or at least be swallowed so the browser never reloads the page or opens its own Find bar during a sale. The bill-line quantity box, which the new counter uses for every quantity change, should hand the F-keys over like the search box does.
- Likely file and line: src/lib/pharmacy/counter-keymap.ts:290-297 (every field keeps the key unless it carries one of two markers) and :309-315 (any open panel silences all keys); src/components/pharmacy/counter/counter-console.tsx:4044-4056 (the handler returns before it claims the key); the only marked fields are counter-console.tsx:4814 (search) and counter-unit-toggle.tsx:186 ('Next line' quantity); the bill-line quantity box at counter-cart.tsx:184-200 is not marked; F5 = 'Sell by unit' at counter-keymap.ts:78.
- Studio contract: section 9 (every actionable control is keyboard operable); 12 (Keyboard row of the QA gate)
- Also: All text boxes and pickers on the counter except two (search, 'Next line' quantity): opening cash, branch picker, bill-line quantity, discount, voucher, loyalty card, points, customer phone, payment boxes; plus all 6 counter panels while open. counter-keymap.ts is not changed by the open counter PRs (2392, 2424); counter-cart.tsx is, and I cannot tell whether they mark the bill-line box.

### C-22. A wrong loyalty card code shows no message on a phone: the error is drawn on the page behind the open panel
- Severity: CONFUSES
- Role, screen: Cashier, /pharmacy/counter, 375x812 (nothing visible) and 1440x900 (dimmed, far from the panel), light theme. Reproduced on two fresh page loads.
- Steps to reproduce: 1. Sign in as cashier, open /pharmacy/counter at phone width (375x812).
  2. Tap 'Bill', then 'Link customer'. The 'Customer loyalty and khata' panel slides up.
  3. Type QA NOT A CARD in 'Loyalty card code' and tap 'Link card' (or press Enter).
  4. Look at the panel.
  5. Repeat at 1440x900.
- What happened: On the phone nothing changes at all: no message, the box is not marked, the typed text stays. The warning 'That is not a loyalty card code. Check the code printed under the QR.' is written into the page underneath, above the top of the screen (measured 335px off-screen). On a desktop the same warning appears at the far left of the page, greyed out behind the panel's dark overlay, not in the panel where the cashier is looking. A screen-reader user hears nothing, because the page behind an open panel is hidden from assistive technology, and the box is not flagged as wrong.
- What should have happened: The message should appear inside the panel next to the box it is about, the box should be marked as invalid, and it should be read out.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:3586-3591 and :3619-3625 (link card result goes to the page notice), :3558-3580 ('Link selected patient') and :3647-3652 ('Redeem') do the same; :4598-4602 the notice is drawn in the page's search area (and marks warnings role="alert" but aria-live="polite"); :6123-6155 the panel's form has no error text, aria-invalid or aria-describedby; :6437-6440 the panel is modal over the page.
- Studio contract: section 9 (errors use aria-invalid and descriptive text); 7 (every input requires a useful error message)
- Also: 3 actions in this one panel: 'Link card', 'Link selected patient', 'Redeem' (success and failure messages alike). Only the wrong-code case was run live; the other two need an open bill. counter-console.tsx is changed by PRs 2392/2424; I cannot tell whether they move these messages.

### C-23. At 200% zoom on a 1366x768 till screen, or on a phone held sideways, the 'Opening cash' box and 'Open drawer' button are hidden under the payment bar
- Severity: CONFUSES
- Role, screen: Cashier starting a shift. /pharmacy/counter with the drawer not yet open. Window 683x384 (what a 1366x768 screen gives at 200% browser zoom) and 812x375 (phone in landscape). Light theme. Measured on both sizes.
- Steps to reproduce: 1. Sign in as cashier on a counter computer whose drawer is not open.
  2. Open /pharmacy/counter in a 683x384 window (or set browser zoom to 200% on a 1366x768 screen, or turn a phone sideways).
  3. Look for the 'Opening cash' box and the 'Open drawer' button.
  4. Scroll the page slowly downwards.
- What happened: The card 'Open the cash drawer to start the shift' shows its text, but the box and button sit underneath the bottom bar ('Bill' / 'Take payment'): the box is at 307-351px and the bar starts at 305px. The cursor is already in that hidden box, so typed digits go somewhere the cashier cannot see. Scrolling does not help for the first 340px or so because the card is pinned; the box is fully in view only between about 350 and 480px of scroll, and after that the whole card has scrolled away. Only 183px of the 384px screen is left between the two top bars (122px) and the bottom payment bar (79px). Read from the code, not seen live: in normal selling the pinned search area (about 134px) takes most of that strip, leaving a sliver for the bill lines.
- What should have happened: With zoom or a short screen the first field of the day should be visible and the focused box should scroll into view; pinned areas should let go when the screen is this short so the bill can be read.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:4578-4583 (the whole search section, which also holds the open-drawer step at :4676-4744, is pinned with max-lg:sticky max-lg:top-0); :5704-5707 (bottom payment bar fixed below 1024px); src/components/pharmacy/counter/counter-frame.tsx:37 and :125 (two bars, 65px and 57px).
- Studio contract: section 9 (support zoom and text reflow without clipping); 12 (layout and keyboard rows)
- Also: Counter only. Both files are changed by the open counter PRs (2392, 2424); I cannot tell whether the pinning is changed.

### C-24. Open bills list: every bill has the same 'Resume' and 'Void' buttons, the rows do not say what is on the bill, and the void confirmation does not say which bill
- Severity: CONFUSES
- Role, screen: Cashier and anyone clearing unpaid bills. /pharmacy/counter, 'Open bills' (in the top row from 1280px, under 'More' below that). Seen at 1024x768 with 9 open bills in the Gulberg branch.
- Steps to reproduce: 1. Sign in as cashier, open /pharmacy/counter.
  2. Press 'More', then 'Open bills (9)'.
  3. Read the list, or move through it with Tab or a screen reader.
  4. (Read from the code; not pressed, so that no other tester's bill was touched:) press 'Void' on one row.
- What happened: Each row says only 'Open', 'Opened 30 Nov, 23:47 by Counter Gate Admin' and '0 lines · 0 units held · 0.00'. Several rows were opened in the same minute by the same person, so they look the same; no medicine name, bill number or customer is shown. The list holds nine buttons all named 'Resume' and nine all named 'Void'; a keyboard or screen-reader user hears 'Resume, Void, Resume, Void...' with nothing tying a button to its bill. The confirmation that follows reads 'Void this bill? The bill is cancelled and its stock goes back on sale' without saying which bill, its amount or its lines.
- What should have happened: Each row should name something the cashier can recognise (first medicine, customer, or a bill number), each button's name should include it (for example 'Void bill opened 23:47, 1 line, Rs 15'), and the confirmation should repeat which bill is about to be cancelled.
- Likely file and line: src/components/pharmacy/counter/counter-open-bills.tsx:128-142 (row text) and :144-170 (buttons with no bill-specific name or description); src/components/pharmacy/counter/counter-void-dialog.tsx:93-96 (confirmation text names no bill).
- Studio contract: section 9 (controls need an accessible name that identifies them); 7 (registry: keep row actions predictable)
- Also: 19 buttons in the one dialog seen (9 Resume, 9 Void, Close). Neither file is changed by the open counter PRs.

### C-25. Medicine search results are silent for a screen-reader user: arrowing through results announces nothing, and Enter adds a medicine they have not heard named
- Severity: CONFUSES
- Role, screen: A cashier using a screen reader (or screen magnifier with speech). /pharmacy/counter search box. Read from the code only: the test till was closed and testers were told not to open a drawer, so the search box could not be reached live.
- Steps to reproduce: 1. With a drawer open, type two or more letters of a medicine in 'Scan or search' with a screen reader running.
  2. Wait for results.
  3. Press Down arrow to move through them.
  4. Press Enter.
- What happened: 'Searching the catalog...' is announced, but the arrival of results and their count are not (the count is plain text; the '↑ ↓ move · Enter adds · Esc closes' help is hidden from assistive technology). The Down and Up arrows only move a coloured edge on screen; focus stays in the box and the box does not point at the highlighted result, so nothing is read. Enter then adds the highlighted result, or the first one, straight to the bill. The user learns which medicine it was only afterwards from the '1 x ... added' message.
- What should have happened: The box should announce how many results there are and read out each result as the arrows move to it (name, strength, form, prescription or controlled flag), before Enter adds it.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:4898-4923 (arrows only set a highlight), :4807-4836 (the box has no aria-activedescendant, aria-controls or aria-expanded), :5071-5076 (count is not a live region; key help is aria-hidden), :4943-4960 (Enter adds the highlighted or first result); src/components/pharmacy/counter/counter-search-results.tsx:251-263 (highlight is aria-pressed on a button that does not have focus).
- Studio contract: section 9 (every control keyboard operable; state not conveyed by colour or position alone)
- Also: Counter search only. Both files are changed by the open counter PRs (2392, 2424); I cannot tell whether they change this.

### C-26. Two menus do not close with Escape or when you tab away: the counter's 'More' menu and the Notifications panel stay open over the page
- Severity: CONFUSES
- Role, screen: Any keyboard user. 'More' on /pharmacy/counter (cashier; 768, 1024 and 1440 wide). Notifications bell in the top bar on every screen (cashier on the counter at 1440; owner on /dashboard at 375).
- Steps to reproduce: 1. Cashier, /pharmacy/counter at 1024x768. Tab to 'More' and press Enter.
  2. Press Tab eight times: focus leaves the menu and lands on 'Skip to scan or search'.
  3. Press Escape.
  4. Separately: Tab to the bell ('Notifications'), press Enter, press Escape, then press Tab.
- What happened: 'More': the menu is still open after focus has left it, and Escape does nothing because it is only listened to while focus is inside the menu. At 1024 wide the open menu covers the customer card and most of the bill total; at 768 it covers the 'Open drawer' button. 'Notifications': Escape does nothing at all; the panel stays open as focus moves on to the account menu. It can only be closed by going back to the bell and pressing it again, or by a mouse click elsewhere (which is used up closing it).
- What should have happened: Both should close on Escape from anywhere and when focus moves out of them, with focus returned to the button that opened them, as the pharmacy menu bar and the navigation drawer already do.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:2049-2057 (Escape only acts when focus is inside the More panel; no close on focus leaving); src/components/layout/topbar.tsx:713-735 (bell panel has no Escape handling and no focus handling, only a full-screen click catcher).
- Studio contract: section 6 (Navigation: menus close on Escape, outside press and navigation); 9 (close with Escape)
- Also: 2 menus. topbar.tsx is shared shell code not changed by the counter PRs; counter-console.tsx is changed by them and I cannot tell whether the More menu is.

### C-27. Possibly covered by PR 1551: outside the counter the top bar's bell, logo link, menu-bar items and breadcrumb links are smaller than 44px, and some shell text is under 12px
- Severity: COSMETIC
- Role, screen: All pharmacy staff on a phone or touch screen. /dashboard (cashier, 375 and 1440) and /pharmacy/counter/close (cashier and owner, 375 and 1440). The counter itself measured clean at 375, 768, 1024 and 1440 (no target under 44px).
- Steps to reproduce: 1. Sign in as cashier and open /dashboard on a phone (375x812).
  2. Try the bell and the logo at the top.
  3. Open the same page at 1440x900 and look at the menu bar and the breadcrumb.
  4. Open the navigation drawer on the phone and read the line under the pharmacy's name.
- What happened: Measured: Notifications bell 36x36 (phone and desktop); logo link 40x40 on a phone; every menu-bar item 36px high (Dashboard, Counter, Procedures, Sell, Dispense, Stock, Reports, Settings, More...); breadcrumb link 'Counter' 45x16. Text: 'COMPANY WORKSPACE' in the navigation drawer is 9px; 'Workspace role: Staff' is 11px; the keyboard hint in the search box and the 'Open' status on the cashier dashboard are 10px. The same bell is 44px on the counter, so the smaller size elsewhere is a choice in the code, not an accident.
- What should have happened: 44px minimum for touch targets and no text below the 10-12px metadata range the design contract allows (9px is below it).
- Likely file and line: src/components/layout/topbar.tsx:720 (bell 'h-9 w-9' unless touchTarget), :134-137 (logo 40px), :541 (11px role line); src/components/layout/sidebar.tsx:1221 (menu-bar items 'h-9'), :1026 (9px 'Company workspace'); src/components/layout/topbar-breadcrumbs.tsx:130-135 (bare text links).
- Studio contract: section 6 (controls at least 44px in touch-heavy contexts); 4 (metadata is 10-12px)
- Also: Bell: every non-counter screen. Menu bar: 5 items for a cashier, 10 for the owner. Shell files are not changed by the counter PRs. PR 1551's title promises 44px targets and 12px minimum text; I read only its title and cannot tell whether it reaches the shell.

### C-28. Phones and tablets are told to press keys they do not have: 'F2 search', 'Enter add', 'F9 take payment', 'Hold F7', 'Resume F8'
- Severity: COSMETIC
- Role, screen: Cashier on a phone or tablet. /pharmacy/counter at 375x812 (seen) and 768x1024.
- Steps to reproduce: 1. Sign in as cashier and open /pharmacy/counter on a phone.
  2. Read the empty bill area and, after tapping 'Bill', the buttons under the total.
- What happened: Under 'Start a bill' the only guidance is three keyboard keys: 'F2 search · Enter add · F9 take payment'. The Hold and Resume buttons carry 'F7' and 'F8' key caps. From the code, the search box also shows an 'F2' key cap, and 'Add to cart · F6', 'Print · F10' and 'Last receipt · Alt+R' are written into button labels at every width. A touch device has none of these keys.
- What should have happened: On touch screens the hints should be left out or replaced with what to tap (for example 'Tap the search box, tap a medicine, tap Take payment').
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:5321-5339 (empty-bill key hints), :4974-4981 (F2 key cap in the search box), :5587-5602 (Hold/Resume key caps), :5230-5232, :5530-5532, :4460 (keys inside button labels).
- Studio contract: section 10 (no desktop-only implementation)
- Also: 8 places on the counter. File is changed by the open counter PRs; I cannot tell whether they change the hints.

### C-29. On a phone the counter cuts off which branch and till you are on, and the 'Drawer' and 'Online' markers are off-screen
- Severity: COSMETIC
- Role, screen: Cashier, /pharmacy/counter at 375x812, light theme.
- Steps to reproduce: 1. Sign in as cashier and open /pharmacy/counter on a phone.
  2. Read the line under 'Counter' at the top, the branch picker, and the status markers beside it.
- What happened: The line under 'Counter' reads 'Online · Gulberg Counter ...' (143px shown of the 239px it needs), so the till name ('Counter B3A2') is never readable. The branch picker shows 'Gulberg Counte...' (it is capped at 160px). Of the status markers only 'NO OPEN' is visible, cut in the middle of the word; 'Drawer closed' and 'Online' are off to the right in a strip that can be swiped sideways but shows no scrollbar or hint. Two branches whose names start with the same 14 or so letters would look identical in the picker.
- What should have happened: The branch name should wrap or get a full line on a phone, and the status markers should wrap rather than hide.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:4309 (branch picker 'max-w-40 truncate'), :4320-4326 (status strip scrolls sideways with the scrollbar hidden); src/components/pharmacy/counter/counter-frame.tsx:61-68 (status line 'truncate').
- Studio contract: section 5 (mobile: do not shrink labels into unreadable controls); 9 (reflow without clipping)
- Also: 3 places in the counter's two top rows. Both files are changed by the open counter PRs; I cannot tell whether this is.

### C-30. Keyboard order on the counter's top row jumps: 'More' (far right) is reached before 'Open bills', 'Returns', 'Customer orders' and 'Sign out' to its left
- Severity: COSMETIC
- Role, screen: Keyboard user, /pharmacy/counter at 1280px and wider (seen at 1440x900).
- Steps to reproduce: 1. Cashier, /pharmacy/counter at 1440x900.
  2. Press Tab from the Branch picker and watch where the focus ring goes.
- What happened: After the Branch picker the ring jumps to 'More' at the far right, then back left to 'Open bills', 'Returns', 'Customer orders', 'Sign out'. 'More' is drawn last but comes first in the page.
- What should have happened: Focus should move left to right in the order the buttons are drawn.
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:4362-4373 ('More' is placed before the other actions in the page and moved to the end visually with 'order-last').
- Studio contract: section 12 (Keyboard: logical tab order)
- Also: 1. File is changed by the open counter PRs; I cannot tell whether this is.

### C-31. Three counter boxes have no visible label, only grey hint text that disappears when you type
- Severity: COSMETIC
- Role, screen: Cashier, /pharmacy/counter: the main search box, 'Points' in the loyalty panel, 'Customer phone' on the lost-sale strip. Read from the code; the labels exist for screen readers only.
- Steps to reproduce: 1. With a drawer open, look at the search box: it shows only 'Brand, generic or barcode'.
  2. Open 'Link customer' with a customer linked: the box beside 'Redeem' shows only 'Points'.
  3. After recording a lost sale, the phone box shows only 'Customer phone'.
  4. Type in any of them.
- What happened: The hint text is the only visible name for the box and vanishes as soon as something is typed.
- What should have happened: A visible label beside or above each box, as the rest of the counter has ('Opening cash', 'Loyalty card code', 'Amount').
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:4807-4809 with :4831 (search), :6185-6197 (points to redeem); src/components/pharmacy/counter/counter-lost-sale-chips.tsx:107-115 (customer phone).
- Studio contract: section 9 (forms require visible labels); 7 (every input requires a visible label)
- Also: 3 boxes. Both files are changed by the open counter PRs; I cannot tell whether these are.

### C-32. Counter panels skip heading levels and one repeats its own title, which muddles screen-reader navigation
- Severity: COSMETIC
- Role, screen: Screen-reader user, /pharmacy/counter: 'Patient, prescription and checks' panel and 'Customer loyalty and khata' panel. Seen in the running app's heading list.
- Steps to reproduce: 1. Cashier, /pharmacy/counter. Press Shift+F2 (or the Patient button) and list the headings with a screen reader.
  2. Close it, press 'Link customer' and list the headings.
- What happened: Patient panel: the title is a level-2 heading and the sections under it ('Safety blocks', 'Patient') are level 4, with level 5 below them; level 3 is skipped. Loyalty panel: 'Customer loyalty and khata' appears twice as a level-2 heading, once as the panel title and again as the card title directly under it (also visible twice on screen).
- What should have happened: Headings in order (2, then 3, then 4) and one title per panel.
- Likely file and line: src/components/pharmacy/counter/counter-rx-panel.tsx:611, :644, :697 (h4 directly under the panel's h2), :1002, :1026, :1117 (h5); src/components/pharmacy/counter/counter-console.tsx:6101 and :6108-6110 (the same title twice).
- Studio contract: section 9 (semantic headings in order)
- Also: 2 panels. counter-rx-panel.tsx is not changed by the open counter PRs; counter-console.tsx is.

### C-33. A full box (or a strip) cannot be sold when the older batch is down to a few loose tablets and the newer batch is still sealed
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Cashier and every counter role, /pharmacy/counter, any size or theme. Server rule, not the loose-unit screen.
- Steps to reproduce: 1. Have one medicine with two batches at the branch: an older batch that is an opened box (example: 82 loose tablets, no sealed box, box of 100) and a newer batch that is all sealed (example: 5 sealed boxes).
  2. Sign in as cashier, open /pharmacy/counter, search the medicine. The row offers whole boxes as available (it counts tablets across both batches).
  3. Choose the box unit, quantity 1, add to the bill.
  4. Variant: older batch has 5 loose tablets left, add 1 strip of 10.
- What happened: The system always takes the earliest-expiry batch first and does not think in packs. It splits the one box as 82 tablets from the old batch plus 18 from the new batch; the new batch has no loose tablets, so the line is refused with: "This quantity does not match how the batch sits on the shelf. Sell the open loose units first, or break a pack in Inventory before selling strips or loose units." The customer asked for a sealed box. A cashier has no Inventory right, so the sale stops until a manager approves a batch change or someone with Inventory access breaks a pack. Worked example run with the real allocation function (planAllocation): batches OLD=82, NEW=500, ask 100 -> [OLD 82, NEW 18]; applying the shelf rule (remainder 18 > loose on shelf 0) -> INVALID_ARRANGEMENT. Strip variant: [OLD 5, NEW 5] -> refused the same way. Proved by running the pure function plus the rule copied from the code; not clicked through in the browser. I could not check whether PR 2392 / 2424 change this (no PR branches locally, internet not allowed).
- What should have happened: A whole box should be taken from a batch that has a sealed box, and a short remainder on the old batch should not send the cashier away to Inventory. At the least the message should say which batch is the problem and let the cashier continue.
- Likely file and line: src/lib/pharmacy/inventory.ts:368-380 (takes min(outstanding, units in batch), no pack awareness); src/lib/pharmacy/stock-ledger.ts:856-860 (refusal); src/lib/pharmacy/counter-messages.ts:83-84 (message); src/lib/pharmacy/counter.ts:943 (whole units counted across batches); src/lib/vertical-catalog.ts:1033-1036 (cashier has no pharmacy:inventory)
- Also: Every medicine sold loose or by strip hits this each time a batch runs down while a newer batch is on the shelf.
- Lead check: the lead read src/lib/pharmacy/stock-ledger.ts:852-860: the refusal is there as described. Not tried at the counter.

### C-34. Refund of a JazzCash, EasyPaisa, Raast or bank-transfer payment moves no money and offers no cash option
- Severity: WRONG MONEY OR STOCK
- Role, screen: Manager or owner (refund needs their PIN), /pharmacy/counter returns and refund panel, any size.
- Steps to reproduce: 1. Take a bill paid partly or fully by JazzCash (existing example: receipt 409, Rs 10.00 = cash Rs 4.00 + JazzCash Rs 6.00).
  2. As manager open the bill in the counter's return panel, record the return, and under "Refund to" pick "JAZZCASH · PKR 6.00 remaining".
  3. Enter the PIN and confirm.
- What happened: The refund is saved as "refund to JAZZCASH" and nothing else happens: no money is sent (these are manually confirmed payments), no cash leaves the till in the system, and the screen gives no instruction to send the money back from the JazzCash app. There is no "pay in cash from this drawer" choice for these payment types (that tick box exists only for CARD and WALLET). The books are told the bank paid Rs 6.00 back. In practice the cashier hands the customer cash, so the drawer is Rs 6.00 short at close with nothing to explain it; or the customer leaves with no money. Proved by tracing the code with receipt 409's figures: for tender type JAZZCASH the cash-fallback flag is ignored (only CARD/WALLET), no drawer is attached, no CASH_REFUND movement is written, and the journal credits BANK. Not executed (database is read-only for this lane).
- What should have happened: For manually confirmed payments the refund screen should let the manager choose cash from the drawer (recorded as cash out, so expected cash is right) or tell them in plain words to send the money back themselves and mark it as owed until done.
- Likely file and line: src/lib/pharmacy/settlement.ts:1112-1151 (only CARD/WALLET get the cash fallback; other types get no drawer); src/components/pharmacy/counter/counter-return-panel.tsx:423-424, 452, 1195-1205, 1364-1375; src/lib/pharmacy/finance-postings.ts:1006-1015 (refund credited to BANK)
- Also: 4 payment types: JAZZCASH, EASYPAISA, RAAST, BANK_TRANSFER. Both refund forms in the return panel (return-and-refund, and refund only).
- Lead check: the lead read src/lib/pharmacy/settlement.ts:1112-1117: the cash option exists only for card and wallet payments.

### C-35. Bills and change come out in paisa that cannot be paid in cash; nothing rounds to the rupee
- Severity: WRONG MONEY OR STOCK
- Role, screen: Cashier, /pharmacy/counter payment panel, any size. Shared pricing and payment code on develop (not the new loose-unit screen).
- Steps to reproduce: 1. Cashier, /pharmacy/counter: add one loose tablet of Fathomol E2E (Rs 2.50) and take cash Rs 500.
  2. Or give a 10% item discount on that tablet and take exact cash.
- What happened: Existing sales in this workspace show it: receipt 408 bill Rs 2.50, cash Rs 500.00, change shown and recorded Rs 497.50; receipts 410 and 411 bill Rs 2.25 paid "exactly" in cash; receipt 615 bill Rs 32.50, cash Rs 100, change Rs 67.50; receipt 412 Rs 182.50. 5 of the 19 completed bills carry paisa. There are no coins below Rs 1, so the cashier must round by hand; the drawer's expected cash keeps the paisa, so the count is off every day and each close needs a variance note. Related, by design but worth knowing: a loose unit is the pack price divided and rounded DOWN to the paisa, so selling a pack one by one brings in less than the pack price (ran the real price function: box of 30 at Rs 100.00 -> tablet Rs 3.33 -> 30 tablets = Rs 99.90; box of 10 at Rs 99.99 -> Rs 99.90; box of 100 at Rs 250 -> exact). It never charges above the printed price.
- What should have happened: A cash-rounding rule for the amount due (to the nearest rupee, with the rounding shown on the receipt and booked to its own line) so the change the screen shows can actually be given and the drawer can balance.
- Likely file and line: src/lib/pharmacy/medicine.ts:195-205 (loose price floored to a 1-paisa step by default); src/lib/pharmacy/settlement.ts:736-741 and 816-820 (tenders must equal the paisa total, change = received minus amount, no rounding); src/components/pharmacy/counter/counter-tender-panel.tsx:324-326
- Also: Existing data: receipts 408, 410, 411, 412, 615. Affects every loose-unit line, every percentage discount and every strip whose price is not a whole rupee.

### C-36. Refunding a khata sale the customer has already paid off leaves three different balances and lets the till take more than is owed
- Severity: WRONG MONEY OR STOCK
- Role, screen: Manager or owner for the refund, cashier for the repayment; /pharmacy/counter (return panel, khata payment) and /pharmacy/khata.
- Steps to reproduce: 1. Sell Rs 500.00 on khata to a customer with a family account.
  2. Take a khata repayment of Rs 500.00 in cash at the counter (balance 0).
  3. The customer returns the goods. Manager records the return and picks "Refund to: CREDIT · PKR 500.00 remaining".
  4. Later sell the same customer Rs 800.00 on khata.
  5. Open the khata payment box and take Rs 800.00.
- What happened: Ran the real khata functions (settleFamilyKhata, readKhataBalance) on an in-memory ledger with exactly these entries: after step 3 the balance is minus Rs 500.00 (the shop owes the customer; no cash is given and the screen does not say so, the customer paid cash and gets a credit). After step 4 the counter shows a balance of Rs 300.00. In step 5 a payment of Rs 800.00 is ACCEPTED, the function reports "remaining balance 0", while the ledger balance is minus Rs 500.00 again. Cause: the ledger balance is charges minus all payments, but the repayment check and the overdue figures look at each sale separately and ignore a sale that was paid twice (once by the customer, once by the refund), so the Rs 500 credit is never used up. The owner's overdue-receivables figure would still show Rs 500 owing on the second sale after the customer has paid the real Rs 300.
- What should have happened: A refund on a khata sale that is already paid should either pay the customer back or be kept as a credit that every screen uses the same way: the repayment box must not accept more than the balance it shows, and overdue figures must net the credit.
- Likely file and line: src/server/routers/pharmacy-sales.ts:815-833 (refund written as a payment against the already-paid sale, no check); src/lib/pharmacy/family-khata.ts:192-207 (repayment limit = unpaid part of each sale, over-paid sales ignored) vs 336-357 (ledger balance); src/lib/pharmacy/khata-repayment.ts:231-236, 274; src/lib/pharmacy/reports.ts:326 (overdue uses the per-sale view)
- Also: 3 different balance rules: counter/khata list balance, repayment limit, overdue receivables report.

### C-37. A stock count can never be cancelled, and two counts of the same batch each take their shortage off the stock
- Severity: WRONG MONEY OR STOCK
- Role, screen: Inventory, manager, owner; /pharmacy/inventory (Stock counts and Daily cycle count).
- Steps to reproduce: 1. Inventory user records a count for a batch: book 21, counted 19. Because the difference is above the threshold it waits for a second person (this exact count exists now in the test workspace, waiting, unit cost Rs 193.88).
  2. Before it is approved, the same shelf is counted again (a recount, or the daily cycle count list): book is still 21, counted 19, a second count waits.
  3. A second person approves both, each with a reason.
- What happened: Each approval posts the difference that was saved when its count was entered (minus 2), without checking the book quantity again. Stock goes 21 -> 19 -> 17 although 19 are on the shelf, and shrinkage is booked twice: Rs 775.52 instead of Rs 387.76. The same happens if a count sits unapproved for days and is approved after someone has already corrected the stock another way. There is also no way to throw a count away: the only buttons are "Approve count" and "Co-authorize variance", and a count has only the states open, awaiting second person, approved. A count keyed with a typing mistake stays on the list for ever and can still be approved by anyone later. Traced through the code with the figures of the waiting count; not executed (read-only lane), the stock tester can confirm on screen.
- What should have happened: A count should be discardable, a new count of the same batch should replace the waiting one, and approval should re-check the book quantity (or post the difference against the quantity as it is now).
- Likely file and line: src/lib/pharmacy/inventory-operations.ts:382-456 (no check for an existing waiting count; difference saved at entry), 521-560 (approval posts the saved difference); prisma/schema.prisma:1048-1052 (no cancelled state); src/app/(app)/pharmacy/inventory/page.tsx:1077-1113 (approve only)
- Also: Existing data: 1 count waiting for a second person (21 -> 19) and 1 open count with no difference, neither can be removed.

### C-38. A discount of exactly the owner's maximum is dropped or refused on some bills because of half-paisa rounding
- Severity: CONFUSES
- Role, screen: Cashier with manager PIN, /pharmacy/counter (automatic promotions and the whole-bill discount). Only when the owner has set a maximum discount (this test workspace has none set).
- Steps to reproduce: A. Owner sets maximum discount 5% and runs a 5% promotion. Cashier adds 1 strip priced Rs 12.50, then 2 strips, then 3.
  B. Owner maximum 5%. Cashier puts two different Rs 12.50 items on a bill (or two Rs 2.50 items) and gives a whole-bill discount of 5%.
- What happened: A (ran the real promotion and limit functions in the same order the sale code uses them): 1 strip -> promotion works out to Rs 0.63 (rounded up), the owner's limit to Rs 0.62 (rounded down), so the promotion is skipped and the cashier is told "This promotion is above the owner's maximum discount, so the item was added at full price." 2 strips -> Rs 1.25 applied. 3 strips -> skipped again. 4 -> applied. 5 -> skipped. Same for a Rs 8.35 unit at 10%/10%. B (ran the real planBillDiscount): two lines of Rs 12.50 at 5% with a 5% maximum -> refused, asked Rs 1.25, the bill "can take at most Rs 1.24"; two lines of Rs 2.50 -> asked Rs 0.25, at most Rs 0.24; the screen tells the cashier to "Give Rs 1.24 or less". With a 10% maximum the same 5% goes through.
- What should have happened: A discount equal to the owner's maximum should always be allowed. The promotion, the per-line limit and the whole-bill figure should round the same way.
- Likely file and line: src/lib/pharmacy/promotions.ts:176 (promotion rounds half up) vs src/lib/pharmacy/smart-discount.ts:54-59 (limit rounds down); src/lib/pharmacy/sales.ts:955-978 (skip and notice); src/lib/pharmacy/bill-discount.ts:220 (whole-bill amount rounded once) vs 255-266 and 289 (limit rounded per line, then refused); src/components/pharmacy/counter/counter-bill-discount.tsx:111-115
- Also: 2 discount paths: automatic promotions, whole-bill discount. Any price ending in .50 paisa-sensitive amounts (strips at Rs 12.50, units at Rs 2.50).

### C-39. The day-close figures and the Z-report cannot be tied together
- Severity: CONFUSES
- Role, screen: Manager, owner; /pharmacy/counter/close and the printed Z-report.
- Steps to reproduce: 1. Open /pharmacy/counter/close for Gulberg, business date 1 Dec 2026 (first close, cut at 04:49 Karachi time).
  2. Compare "Gross sales", "Net sales", the payment-type rows and "Expected cash".
- What happened: From the saved close: Gross sales Rs 1,089.50, Refunds Rs 30.50, Net sales Rs 1,059.00, Expected cash Rs 1,053.00. Payment rows: CASH received 1,058.50, refunds 30.50, net 1,028.00; CREDIT 25.00; JAZZCASH 6.00; LOYALTY 1.00. (a) The rows add up to Rs 1,060.00, not the Rs 1,059.00 net sales, because the rows include a Rs 1.00 points payment on a bill that is still unpaid and open, while sales count finished bills only. (b) "Gross sales" is really sales after discounts: the items sold came to Rs 1,090.00 and Rs 0.50 of discounts is shown nowhere. (c) Expected cash Rs 1,053.00 is Rs 25.00 more than the cash row's net Rs 1,028.00: that is a khata repayment paid into the till, which neither the screen summary nor the Z-report lists (opening float and paid-in/paid-out are not printed either). An owner cannot get from the lines printed to the expected cash.
- What should have happened: Show discounts as their own line (or rename the figure), show payments taken on bills not yet finished separately, and list opening cash, khata repayments, paid in and paid out so that the lines add up to expected cash.
- Likely file and line: src/lib/pharmacy/settlement.ts:210-223 and 1248 ("gross" = line price minus discount); src/lib/pharmacy/settlement.ts:1702-1736 and src/lib/pharmacy/day-close.ts:49-64 (sales: finished bills only; payments: every payment of the day); src/lib/pharmacy/counter-receipt-presentation.ts:268-296; src/components/pharmacy/counter/day-close-console.tsx:453-486
- Also: Close screen and printed Z-report (English and Urdu label sets).

### C-40. Selling a sealed box takes loose tablets off the books, so the sealed/loose split on screen drifts from the shelf
- Severity: CONFUSES
- Role, screen: Cashier sells at /pharmacy/counter; inventory staff see the result at /pharmacy/inventory and on count sheets.
- Steps to reproduce: 1. Have a batch with sealed boxes and at least one box worth of loose units (after a pack was broken).
  2. Cashier sells 1 box (pack unit) and hands over a sealed box.
  3. Look at the batch in Inventory.
- What happened: Existing sales show it: receipts 401 and 403 (Fathomol E2E, box of 100) and 412 (Fathomcof E2E, box of 60) were sold as one PACK each, and the stock entry reduced loose units by 100 / 100 / 60 and sealed packs by 0. Receipt 404 (no loose stock in that batch) reduced sealed packs by 1. The total is right, but the system now believes more sealed boxes and fewer loose units are on the shelf than there are. Fathomol shows 0 sealed + 82 loose. Follow-on effects: count sheets ask staff to confirm a sealed/loose split that is wrong, and a later loose or strip sale can be refused ("break a pack in Inventory") although loose tablets are physically there.
- What should have happened: A sale by the box should come off sealed boxes when the batch has one; loose units should only be used when the cashier sells loose or there is no sealed box.
- Likely file and line: src/lib/pharmacy/stock-ledger.ts:856-863 ("maximize loose depletion"), 883-884
- Also: 3 of the 4 completed pack sales in the workspace (receipts 401, 403, 412).

### C-41. Dispatching a branch transfer fails with an unexplained error when the quantity does not match the sealed/loose split of the batch
- Severity: CONFUSES
- Role, screen: Inventory, manager, owner; /pharmacy/inventory/transfers (Dispatch, after a second person has approved). Both branches need a licence profile, which Johar Town does not have in this workspace, so this could not be clicked through here.
- Steps to reproduce: 1. Batch on the shelf: 3 sealed boxes of 60 + 41 loose (Fathomcof E2E as read during this pass), 221 units in all.
  2. Allocate a transfer of 50 units of that batch to the other branch; a second person approves it.
  3. Press Dispatch.
- What happened: Dispatch works out the quantity as whole packs plus remainder (50 -> 0 boxes + 50 loose) without looking at what the shelf holds (41 loose). The stock entry would leave minus 9 loose units; the database refuses a negative balance and the whole dispatch fails with a raw error instead of a sentence the user can act on. Ran the real arrangementFor function: Fathomcof 50 units -> loose 41 - 50 = -9; Fathomcillin (1 sealed box of 80 + 159 loose) 160 units -> sealed 1 - 2 = -1; all 239 units -> sealed -1. Write-offs and quarantine already use a helper that fits the real shelf split; dispatch does not. Nothing is saved, so stock stays right, but an approved transfer cannot leave until someone guesses that a pack must be broken (or loose units used) first.
- What should have happened: Dispatch should take the units the way the shelf holds them (as write-off does), or refuse at allocation with a plain message naming the batch and what to do.
- Likely file and line: src/lib/pharmacy/inventory-operations.ts:1137-1165 (normalised split used for dispatch) vs 195-233 (shelf-aware helper used elsewhere); prisma/migrations/20260902130000_pharmacy_batch_stock_ledger/migration.sql:175-176 (non-negative check); src/server/routers/pharmacy-inventory.ts:225 (error passed through as is); src/components/pharmacy/inventory/transfers/transfer-presentation.ts:130-131
- Also: 2 of the 4 seeded Gulberg batches currently hold more loose units than the dispatch rule assumes (Fathomcof, Fathomcillin).

