# Money lane: do the same figures agree everywhere?

Tester lane `money`. Started 00:01 UTC 1 Dec 2026 (05:01 Karachi). Read-only: I only opened screens, changed dates and branch pickers, and downloaded exports. Nothing was sold, received, closed, posted or changed by me.

How each comparison was made: one script (`scratchpad/money/pass.sh`) reads the database, opens every money screen back to back (63 to 70 seconds for all of them), saves a screenshot and the text of each, then reads the database again. A disagreement only counts if the database did not change between the two reads (or the change is known and accounted for). Passes: pass1 00:15, pass2 00:19, pass3 00:23, pass4 00:28, pass5 00:33, pass6 00:46 UTC, all on the production build. Everything read before 00:15 UTC (dev server, crashing) was used only to learn the screens and is not quoted below.

"Today" in this workspace is business day 1 Dec 2026 (Asia/Karachi, day ends at midnight). All amounts PKR.

## Figure tables (figure x screen x value x time x database value)

Times are UTC on 1 Dec 2026. "DB" is the read-only SQL value taken immediately before and after the pass. Branch in square brackets.

### 1. Sales today

Pass 3 (screens 00:23:29 to 00:24:17; DB read 00:23:17 and 00:24:29; sales rows did not change between the reads: 14 bills).

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Sales (after line discounts, before refunds) | Dashboard > Today's trade [All] | PKR 1,090 | 00:23:29 | 1,089.50 |
| same | Dashboard [Gulberg] | PKR 1,090 | 00:23:33 | 1,089.50 |
| same | Reports, 1 Dec [All] | PKR 1,089.50 | 00:23:39 | 1,089.50 |
| same | Reports, 1 Dec [Gulberg] | PKR 1,089.50 | 00:23:41 | 1,089.50 |
| same | Reports > Compare branches, Gulberg row | PKR 1,089.50 | 00:23:46 | 1,089.50 |
| same | Reports CSV export [Gulberg] (downloaded 00:18) | "PKR 1,089.50" | 00:18:12 | 1,089.50 |
| Gross before discounts | Finance and Profit and loss: trial balance "Sales revenue" credits | 1090.00 | 00:23:51 | 1,090.00 |
| Discounts | Finance / Profit and loss "SALES DISCOUNT" | 0.50 | 00:23:51 / 00:23:53 | 0.50 |
| Refunds | Dashboard [All], [Gulberg] | PKR 31 | 00:23:29 | 30.50 (3 refunds) |
| Refunds | Reports [All], [Gulberg] | PKR 30.50 | 00:23:39 | 30.50 |
| Refunds | Day close [Gulberg], Cash line | Refunds 30.50 | 00:23:49 | 30.50 |
| Net of refunds | Finance / Profit and loss "SALES REVENUE" | 1059.50 | 00:23:51 / 00:23:53 | 1,090.00 - 30.50 = 1,059.50 |
| Net of refunds and discounts | Finance / Profit and loss "Net revenue"; Finance "NET LEDGER REVENUE" | 1059.00 / PKR 1059.00 | 00:23:51 | 1,059.00 |
| Cash taken | Reports "CASH" [Gulberg] | PKR 1,058.50 | 00:23:41 | cash tenders 1,058.50 |
| Cash taken | Day close [Gulberg] "CASH · Received" | 1058.50 | 00:23:49 | 1,058.50 |
| Khata (on credit) | Day close "CREDIT · Received" | 25.00 | 00:23:49 | 25.00 (2 tenders) |
| Wallet | Day close "JAZZCASH · Received" | 6.00 | 00:23:49 | 6.00 |
| Loyalty points | Day close "LOYALTY · Received" | 1.00 | 00:23:49 | 1.00 (on a bill that is still open, see Seen once) |
| Card | Day close | no line | 00:23:49 | 0 |
| Number of bills | not shown on Dashboard, Reports, Finance or Day close | - | - | 14 completed |
| Tax | not shown anywhere (no tax profile is active) | - | - | no tax recorded |
| Sales, Johar Town | Dashboard / Reports / Compare branches | PKR 0 / PKR 0.00 / PKR 0.00 | 00:23:36 to 00:23:46 | 0 bills |

Pass 4 (screens 00:28:04 to 00:28:49; DB 00:28:00: 15 bills, 1,122.00; DB 00:29:20: 16 bills, 1,202.00; bill 616 for 80.00 was completed at 00:28:17, in the middle of the pass, so screens read before and after it differ for a known reason).

| Figure | Screen | Value shown | Time | DB value at that moment |
|---|---|---|---|---|
| Sales | Dashboard [All] / [Gulberg] | PKR 1,122 | 00:28:04 / 00:28:07 | 1,122.00 (15 bills) |
| Sales | Reports [All] / [Gulberg] | PKR 1,122.00 | 00:28:13 / 00:28:16 | 1,122.00 |
| Sales | Compare branches | PKR 1,202.00 | 00:28:20 | 1,202.00 (16 bills) |
| Net of refunds | Finance / Profit and loss "SALES REVENUE" | 1172.00 | 00:28:24 / 00:28:26 | 1,202.50 - 30.50 = 1,172.00 |
| Cash taken | Reports [Gulberg] | PKR 1,091.00 | 00:28:16 | 1,091.00 |
| Cash taken | Day close "CASH · Received" | 1171.00 | 00:28:22 | 1,171.00 |

Pass 5 (screens 00:33:17 to 00:33:59; DB read 00:33:12 and 00:34:25; no sale, refund or payment changed between the reads: 16 bills). This is the cleanest pass.

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Sales | Dashboard [All] / [Gulberg] | PKR 1,202 / PKR 1,202 | 00:33:17 / 00:33:20 | 1,202.00 (gross 1,202.50 less 0.50 discount) |
| Sales | Reports [All] / [Gulberg] | PKR 1,202.00 / PKR 1,202.00 | 00:33:26 / 00:33:28 | 1,202.00 |
| Sales | Compare branches, Gulberg row | PKR 1,202.00 | 00:33:32 | 1,202.00 |
| Refunds | Dashboard / Reports / Day close | PKR 31 / PKR 30.50 / 30.50 | 00:33:20 / 00:33:28 / 00:33:33 | 30.50 |
| Net of refunds | Finance / Profit and loss "SALES REVENUE" | 1172.00 / 1172.00 | 00:33:36 / 00:33:38 | 1,172.00 |
| Net of refunds and discounts | Finance / Profit and loss "Net revenue" | 1171.50 / 1171.50 | 00:33:36 / 00:33:38 | 1,171.50 |
| Cash taken | Reports "CASH" / Day close "CASH · Received" | PKR 1,171.00 / 1171.00 | 00:33:28 / 00:33:33 | 1,171.00 (16 cash tenders) |
| Khata / wallet / loyalty | Day close | 25.00 / 6.00 / 1.00 | 00:33:33 | 25.00 / 6.00 / 1.00 |

Pass 6 (screens 00:46:50 to 00:47:30; DB read 00:46:42 and 00:47:57; nothing changed between the reads except one more open bill: 17 completed bills after bill 617 for 5.00 cash at 05:46).

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Sales | Dashboard [Gulberg] / Reports [Gulberg] / Compare branches | PKR 1,207 / PKR 1,207.00 / PKR 1,207.00 | 00:46:50 / 00:46:58 / 00:47:02 | 1,207.00 |
| Net of refunds | Finance / Profit and loss "SALES REVENUE" | 1177.00 / 1177.00 | 00:47:06 / 00:47:08 | 1,207.50 - 30.50 = 1,177.00 |
| Cash taken | Reports "CASH" / Day close "CASH · Received" | PKR 1,176.00 / 1176.00 | 00:46:58 / 00:47:04 | 1,176.00 (17 cash tenders) |
| Expected cash | Day close (27 drawer rows sum 1170.50) | 1170.50 | 00:47:04 | 1,176.00 - 30.50 + 25.00 = 1,170.50 |
| Cash in the books | Finance / Balance sheet | PKR 1169.50 / 1169.50 | 00:47:06 / 00:47:10 | 1,169.50 |
| Cash and bank movement | Cash flow (23 rows sum 1175.50) | 1175.50 | 00:47:14 | 1,169.50 + 6.00 |
| Gross profit | Dashboard / Reports / Compare branches / Finance / Profit and loss | PKR 582 / PKR 581.75 / PKR 581.75 / 581.75 / 581.75 | 00:46:50 to 00:47:08 | 1,177.00 - 0.50 - 594.75 = 581.75 |
| Net profit | Finance / Profit and loss / Balance sheet | 258.12 / 258.12 / PKR 258.12 | 00:47:06 to 00:47:10 | 581.75 - 321.63 - 1.00 - 1.00 = 258.12 |
| Owed for goods received | Balance sheet Liabilities | PKR 243792.68 | 00:47:10 | 243,792.68 (three receipts) |
| Owed to suppliers | Dashboard "ACCOUNTS PAYABLE" | "—" | 00:46:50 | 243,792.68 |
| Units on hand [Gulberg] | Inventory tile / sum of 28 lot rows | 16,812 / 16,812 | 00:47:30 | see stock table |

Result: every sales screen agrees with the database to the paisa, except that the Dashboard rounds to whole rupees (finding 3) and that "Sales" and "Sales revenue" are two different things with no explanation (finding 6).

Cross-check with the trade tester's sales ledger (findings/trade.md, read 00:38): their bill 615 (05:24, 32.50, cash) and bill 616 (05:28, 80.00, cash) plus the 14 earlier bills (1,089.50) give 1,202.00 sales and 1,171.00 cash, which is what Reports, Compare branches, Day close and the database show in pass 5.

Day boundary check (00:25:32 to 00:25:48): the 14 seed bills were completed between 23:44 and 23:49 UTC on 30 Nov, which is 04:44 to 04:49 on 1 Dec in Karachi. A screen that used the UTC day would file them under 30 Nov. I asked each screen for 30 Nov only: Reports [Gulberg] PKR 0.00, Compare branches PKR 0.00, Profit and loss "No posted P&L movements", Cash flow "No cash movements", Trial balance "No account totals found", Day close for 30 Nov 0.00. Asked for 1 Dec they all show the bills. Every screen I could test uses the Karachi day. No finding.

### 2. Stock value and units on hand

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Units on hand [Johar Town] | Inventory "AVAILABLE UNITS" | 187,650 | 00:20:24 (pass 2), 00:24:49 (pass 3), 00:34:25 (pass 5) | 187,650 (no change after 00:15:49) |
| same | Inventory, sum of the 189 lot rows shown | 187,650 | 00:20:24 | 187,650 |
| Stock value at cost [Johar Town] | Accounts > Balance sheet "INVENTORY" (cutoff 2 Dec) | 3129564.78 | 00:20:11, 00:24:26, 00:34:06 | units x cost = 3,129,564.78 |
| same | Accounts > Trial-balance control "Inventory" | 3129564.78 | 00:20:14 | 3,129,564.78 |
| same | Finance > Ledger reports > "Perpetual valuation" (latest date the screen accepts: 1 Dec) | "No matching posted ledger rows" | 00:20:07, 00:27:26 | 3,129,564.78 (finding 1) |
| Stock value at retail [Johar Town] | not shown on any screen | - | - | 4,282,521.64 |
| Units on hand [Gulberg] | Inventory "AVAILABLE UNITS" / sum of rows | 683 / 683 | 00:15:59 | 683 at 00:15:13, 682 at 00:17:15 (moving: the counter was holding stock on open bills) |
| same | Inventory / sum of rows | 16,796 / 16,796 | 00:28:49 | 16,716 at 00:28:00, 16,793 at 00:29:20 (goods-in running; tile equals the rows on the same page) |
| Units on hand [Gulberg] | Inventory / sum of 28 rows | 16,812 / 16,812 | 00:47:30 (pass 6, nothing moving) | 16,812 |
| Stock value at cost [Gulberg] | Balance sheet "INVENTORY" | 227642.68 | 00:23:55 | books 227,642.68; units x cost 229,998.93 (see note) |
| same | Balance sheet "INVENTORY" | 242876.30 | 00:47:10 (pass 6) | books 242,876.30; units x cost 245,237.55; gap exactly 2,361.25 (see note) |
| Expiring within 60 / 90 days [Gulberg] | Dashboard / Reports / Inventory | PKR 1,329, PKR 9,841 / PKR 9,841.10 / PKR 1,329, PKR 9,841 | 00:46:50 / 00:46:58 / 00:47:30 | 1,328.60 / 9,841.10 |
| Expiring within 60 days [Johar Town] | Dashboard / Inventory | PKR 151,638 / PKR 151,638 | 00:19:28 / 00:20:24 | 151,638.00 |
| Expiring within 90 days [Johar Town] | Dashboard / Reports / Reports CSV [All] / Inventory | PKR 501,891 / PKR 501,890.85 / "PKR 501,890.85" / PKR 501,891 | 00:19:28 / 00:19:36 / 00:18:15 / 00:20:24 | 501,890.85 |
| Expiring within 180 days [Johar Town] | Dashboard / Inventory | PKR 958,991 / PKR 958,991 | 00:19:28 / 00:20:24 | 958,991.37 |

Note on Gulberg stock value: the books are lower than units x cost by PKR 2,361.25 in the quiet pass 6 (about 2,356 at 00:23 while open bills were holding stock). 2,361.25 is exactly the starting value of the four seeded demo medicines (1,825.25 still on the shelf at 00:01 plus the 536.00 already sold): their stock was put straight into the database by the test seed, never through goods-in or the opening import, so it never reached the books. I do not count it as a product fault. Johar Town, whose stock all came through the app's own opening import, matches to the paisa.

### 3. Cash in the drawer [Gulberg]

Pass 3 (00:23:49 to 00:24:01; DB unchanged for cash between reads).

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Expected cash, day | Day close "Expected cash" | 1053.00 | 00:23:49 | cash sales 1,058.50 - refunds 30.50 + khata paid in 25.00 = 1,053.00 |
| Expected cash, sum of the 26 drawer rows | Day close | 1053.00 | 00:23:49 | 1,053.00 |
| Counted cash, day | Day close "Counted cash" | 1052.00 | 00:23:49 | 1,052.00 (25 closed drawers) |
| Counted cash, sum of drawer rows | Day close | 1052.00 | 00:23:49 | 1,052.00 |
| Over or short | Day close "Variance" | Awaiting count (day shows "REOPENED FOR TRADING") | 00:23:49 | close no. 1 recorded -1.00; day reopened at 05:03 Karachi |
| Over or short | Reports [All], [Gulberg] | PKR 1 short | 00:23:39 / 00:23:41 | -1.00 on close no. 1 |
| Over or short | Dashboard [All], [Gulberg] | PKR -1 | 00:23:29 / 00:23:33 | -1.00 |
| "Cash" | Reports [Gulberg] | PKR 1,058.50 | 00:23:41 | cash tenders before refunds |
| "CASH ... Net" | Day close | 1028.00 | 00:23:49 | 1,058.50 - 30.50 |
| "Cash" | Finance "Receivables, payables and cash at cutoff"; Balance sheet; Trial balance; Posted cash coverage | PKR 1052.00 / 1052.00 / 1052.00 / 1052.00 | 00:23:51 to 00:24:01 | books: 1,083.50 in - 31.50 out = 1,052.00 |
| Cash and bank movement | Cash flow "NET MOVEMENT" / "CLOSING"; sum of the 20 rows listed | 1058.00 / 1058.00; 1058.00 | 00:23:59 | cash 1,052.00 + bank 6.00 |
| Per shift | no shifts exist (the cash-shift feature is off for these drawers; `pharmacy_cash_shifts` is empty) | - | - | 0 shifts |
| Johar Town | Day close | Expected 0.00, counted 0.00, "OPEN DAY", no drawers | 00:24:20, 00:34:00 | no drawers |

Pass 4 (00:28:22 to 00:28:34): Day close expected 1165.50 (rows sum 1165.50), counted 1052.00; Finance / Balance sheet / Trial balance / Coverage cash 1164.50; Cash flow 1170.50 (22 rows sum 1170.50). DB: 1,171.00 - 30.50 + 25.00 = 1,165.50 expected; books 1,164.50 (expected less the 1.00 shortage already written off at close no. 1); cash + bank 1,170.50. All agree.

Pass 5 (00:33:33 to 00:33:45; DB unchanged): Day close expected 1165.50 (26 rows sum 1165.50), counted 1052.00, variance "Awaiting count"; Reports "CASH VARIANCE PKR 1 short"; Dashboard "PKR -1"; Finance / Balance sheet / Trial balance / Coverage cash 1164.50; Cash flow 1170.50 (22 rows sum 1170.50). Same as pass 4, same as the database.

Result: the arithmetic is right everywhere. Two problems for a reader: the word "Cash" carries four different amounts (finding 5) and the 1 rupee shortage is still shown as final after the day was reopened (finding 4).

### 4. Khata [Gulberg]

Pass 3, pass 4 and pass 5 (same values each time; DB unchanged: one account, charges 25.00, payments 25.00).

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Total owed by customers | Khata "TOTAL OWED" | PKR 0.00 | 00:24:14, 00:28:47, 00:33:57 | 0.00 |
| Accounts owing / overdue | Khata | 0 / 0 | 00:24:14 | 0 / 0 |
| Per customer: Counter test family | Khata row: balance / limit / last payment | PKR 0.00 / PKR 25.00 / 2026-12-01 | 00:24:14 | 0.00 / 25.00 / paid 04:45 on 1 Dec Karachi (23:45 UTC 30 Nov): the Karachi date is shown, correct |
| Sum of rows | Khata | 0.00 | 00:24:14 | 0.00 |
| Khata overdue | Dashboard "KHATA AGING" | PKR 0 | 00:23:33 | 0.00 |
| Khata overdue | Compare branches "KHATA OVERDUE" | PKR 0.00 | 00:23:46 | 0.00 |
| Owed by customers in the books | Finance "Accounts receivable"; Balance sheet; Trial balance | PKR 0.00 / 0.00 / 0.00 (25.00 debit, 25.00 credit) | 00:23:51 to 00:23:57 | 25.00 - 25.00 |
| Owed by customers | Dashboard "ACCOUNTS RECEIVABLE" | "— No data recorded yet" | 00:23:33 | 0.00 (finding 2) |
| Repayments today | Finance "Recent transactions": Customer receipt, Counter test family | PKR 25.00 | 00:23:51 | 25.00 |
| Repayments today | Cash flow row "customer receipt KP-FA7996C763" | PKR 25.00 | 00:23:59 | 25.00 |
| Sold on khata today | Day close "CREDIT · Received" | 25.00 | 00:23:49 | 25.00 |
| Johar Town | Khata | PKR 0.00, "No Khata accounts on this branch yet" | 00:24:46, 00:34:23 | none |

Result: agrees everywhere. The data is thin (one account, fully repaid); the trade tester had not made a new khata sale by the time of my last pass.

### 5. Purchases and what is owed to suppliers [Gulberg]

Pass 3 (00:23:55 to 00:24:12), after the stock tester posted goods receipt DP-QA-0001 from "QA South Distributors" (supplier invoice INV-QA-S-0001, terms Net 30 days). DB: goods received not yet paid 228,178.68; supplier expense invoices 0; supplier credits 0; returns 0.

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Owed to suppliers | Dashboard > Claims & aging "ACCOUNTS PAYABLE" | "— No data recorded yet" | 00:23:33 | 228,178.68 |
| Owed to suppliers | Accounts > Supplier expense invoice aging | "Nothing outstanding", "0 invoices read" | 00:24:04 | 0 expense invoices; 228,178.68 for goods |
| Owed to suppliers | Accounts > Posted cash coverage | ACCOUNTS PAYABLE 0.00, GOODS-RECEIVED ACCRUAL 228178.68 | 00:24:01 | 228,178.68 |
| Owed to suppliers | Accounts > Balance sheet "Liabilities" | PKR 228178.68 (row GOODS_RECEIVED_ACCRUAL) | 00:23:55 | 228,178.68 |
| Credit expected back from suppliers | Purchasing overview "CREDIT OUTSTANDING" | PKR 0.00 | 00:24:06 | 0 |
| same | Reports > Supplier-credit follow-up | "No qualifying follow-up records" | 00:24:12 | 0 |
| Open supplier claims | Dashboard | 0 | 00:23:33 | 0 |
| Goods receipt DP-QA-0001, value | Goods in, posted receipt | no total shown; per line only "PKR 4.34 / unit landed" etc. | 00:41:41 | invoice (packs x pack price) 228,190.74; in the books 228,178.68 (finding 15) |
| Goods receipt GRN-QA-0001, value | Goods in, posted receipt | no total shown | 00:41:44 | invoice 14,717.42; in the books 14,717.00 |

Pass 4 (00:28:28 to 00:28:36), after a second goods receipt: Balance sheet Liabilities PKR 242895.68; Posted cash coverage accrual 242895.68; AP aging "Nothing outstanding"; Dashboard "—". DB 242,895.68.

Pass 5 (00:33:20 to 00:33:55): unchanged from pass 4 (Dashboard "—", AP aging "Nothing outstanding", Balance sheet Liabilities PKR 242895.68, accrual 242895.68, DB 242,895.68).

Result: the two accounting screens agree with the database's books. The Dashboard and the aging screen tell the owner nothing is owed (finding 2), and the books themselves are PKR 12.48 below the two supplier invoices (finding 15).

### 6. Profit [Gulberg]

Pass 3 (00:23:29 to 00:23:55; DB unchanged: revenue 1,090.00, refunds 30.50, discounts 0.50, cost of goods 545.00 - 9.00 returned = 536.00).

| Figure | Screen | Value shown | Time | DB value |
|---|---|---|---|---|
| Gross profit | Dashboard "GROSS MARGIN" [All], [Gulberg] | PKR 523 | 00:23:29 / 00:23:33 | 523.00 |
| Gross profit | Reports "GROSS MARGIN" [All], [Gulberg] | PKR 523.00 | 00:23:39 / 00:23:41 | 523.00 |
| Gross profit | Compare branches "MARGIN" | PKR 523.00 | 00:23:46 | 523.00 |
| Gross profit | Finance "Gross profit"; "LEDGER GROSS MARGIN"; "TRUE PROFIT" | 523.00 / PKR 523.00 / PKR 523.00 | 00:23:51 | 523.00 |
| Gross profit, sum of batch rows | Finance, gross margin by batch (4 rows) | 342.00 + 103.50 + 90.00 - 12.50 = 523.00 | 00:23:51 | 523.00 |
| Gross profit, sum of item rows | Finance, true profit by item (2 rows) | 329.50 + 193.50 = 523.00 | 00:23:51 | 523.00 |
| Gross profit | Accounts > Profit and loss "Gross profit" | 523.00 | 00:23:53 | 523.00 |
| Gross profit | Finance > "Gross-margin comparison", as it opens | 0.00 (currency not confirmed), "No matching sales entries in either period" | 00:25:53, 00:27:33 | 523.00 (finding 7) |
| Net profit | Finance / Profit and loss "NET PROFIT" | 521.00 | 00:23:51 / 00:23:53 | 523.00 - loyalty 1.00 - cash short 1.00 = 521.00 |
| Net profit | Balance sheet "Cumulative posted current result" | PKR 521.00 | 00:23:55 | 521.00 |
| Margin, Johar Town | Dashboard / Reports / Compare branches | "—" | 00:23:36 to 00:23:46 | no sales |

Pass 4: Dashboard PKR 539 and Reports PKR 539.25 at 00:28:04 to 00:28:16 (15 bills); Compare branches PKR 579.25 at 00:28:20, Finance 579.25 at 00:28:24, Profit and loss 579.25 at 00:28:26 (16 bills, after bill 616 at 00:28:17). DB: 539.25 before, 579.25 after. All agree.

Pass 5 (00:33:17 to 00:33:40; DB unchanged): gross profit Dashboard PKR 579, Reports PKR 579.25, Compare branches PKR 579.25, Finance 579.25 (ledger margin and true profit PKR 579.25), Profit and loss 579.25; DB 1,172.00 - 0.50 - 592.25 = 579.25. Net profit fell to 255.62 on Finance, Profit and loss and the Balance sheet ("Cumulative posted current result PKR 255.62") because the stock tester's count posted a stock loss of 321.63 ("INVENTORY SHRINKAGE 321.63"; Finance leakage table: Qavex Syrup 50mg PKR 321.63; DB 321.63). 579.25 - 321.63 - 1.00 - 1.00 = 255.62. All agree.

Result: profit agrees on every screen once the same dates are asked for.

### Exports

| Export | Compared with | Result |
|---|---|---|
| Reports > "Export CSV" [Gulberg] and [All], 1 Dec (00:18:12, 00:18:15) | the "Selected period at a glance" tiles on the same page | identical text for all 9 values, including "PKR 1 short" |
| Accounts > Posted cash coverage > "Export KPI CSV" (00:18:18) | the table on the page (cash 1052.00, bank 6.00) | same amounts, but in paisa with no label: "cash_minor","105200" (finding 10) |
| Reports > "Print / Save as PDF" | opens the browser print window; nothing to download | not compared |
| Finance > "Export this journal page as evidence" | a link to another page, not a download | not compared |
| Dashboard, Compare branches, Profit and loss, Balance sheet, Trial balance, Cash flow, Khata, Day close, AP aging, Cheques due | no export button | - |

## Findings

Counts: BLOCKS A SALE OR A LEGAL DUTY 0; WRONG MONEY OR STOCK 3 (findings 1, 2, 15); CONFUSES 10 (3, 4, 5, 6, 7, 8, 9, 11, 12, 14); COSMETIC 2 (10, 13). Six more notes under "Seen once". No screen was found counting "today" by the UTC day, and no two screens gave different values for the same figure over the same dates other than by rounding (finding 3).

### 1. Finance cannot show what the stock is worth today: its stock value stops at midnight this morning
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, Finance > Ledger reports > "Perpetual valuation" (/pharmacy/finance), 1440x900, light
- Steps: 1. As owner open Finance for Johar Town QA Branch (I used the address /pharmacy/finance?branch=branch_qa_second; the page's own "Working branch" picker leads to the same address). 2. Scroll to "Ledger reports". "Stock value at (midnight, PKT)" is already today's date and the date box will not take a later one. 3. Read "Perpetual valuation". 4. Open Accounts > Balance sheet for the same branch with "As of" set to tomorrow.
- What happened: Finance says "Stock value at 1 Dec 2026, 12:00 AM PKT ... No matching posted ledger rows." The Balance sheet for the same branch says INVENTORY 3129564.78. The shop had just loaded opening stock worth PKR 3,129,564.78 (187,650 units) at 05:15. Typing tomorrow's date into the address (ledgerAt=2026-12-02) is refused with "Choose real calendar dates with a period of 1–92 days, a valuation cutoff no later than today ... No ledger queries ran", and that message also blanks the margin and leakage sections of the page.
- What should have happened: the stock value screen should be able to show the value as of now (or end of today), like the Balance sheet does. As built, stock received, imported or sold today is never in the figure until tomorrow, and an owner who has just finished the opening import is told there is no stock value.
- Also: no screen shows stock value at retail (MRP), and Inventory shows no total value at all, only "expiring within N days".
- Screenshots: screenshots/money-finance-stock-value-johar-empty-1440-light.png, money-finance-stock-value-tomorrow-refused-1440-light.png, money-balance-sheet-johar-inventory-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/finance/ledger-reports.tsx:493-507 and :521 (cutoff is the start of the picked day and may not be later than now), :574 (date box max = today) (CONFIRMED by reading the code)
- Reproduced twice: yes (00:20:07 pass 2 and 00:27:26 fresh load; refusal of tomorrow at 00:16:03 pass 1 and 00:27:29)

### 2. The Dashboard says "No data recorded yet" for what the shop owes suppliers while the books show PKR 228,178.68 owed, and the aging screen says "Nothing outstanding"
- Severity: WRONG MONEY OR STOCK
- Role, screen: owner, Dashboard > "Claims & aging" (/dashboard); Accounts > Supplier expense invoice aging (/pharmacy/accounts/ap-aging); Accounts > Balance sheet; Accounts > Posted cash coverage. 1440x900, light
- Steps: 1. (Done by the stock tester) receive goods from a supplier on credit: goods receipt DP-QA-0001, supplier invoice INV-QA-S-0001, QA South Distributors, Net 30 days. 2. As owner open the Dashboard and read "ACCOUNTS PAYABLE" in the "Claims & aging" card. 3. Open Accounts > Supplier expense invoice aging for Gulberg. 4. Open Accounts > Balance sheet for Gulberg with "As of" tomorrow. 5. Open Accounts > Posted cash coverage, cutoff tomorrow.
- What happened: Dashboard: "ACCOUNTS PAYABLE — No data recorded yet" and "ACCOUNTS RECEIVABLE — No data recorded yet". Aging screen: "Nothing outstanding. No supplier expense invoice for this branch was open". Balance sheet: Liabilities PKR 228178.68. Posted cash coverage: ACCOUNTS PAYABLE 0.00, GOODS-RECEIVED ACCRUAL 228178.68. Database: 228,178.68 owed for goods received (242,895.68 by 00:28 after a second receipt; the Dashboard and aging screen still said the same).
- What should have happened: one answer to "what do I owe my distributors, and to whom". Today the Dashboard tile is never filled in (the code returns nothing for both tiles, always), the aging screen only knows about non-stock expense bills, and the only place the amount appears is one line called GOODS_RECEIVED_ACCRUAL on two accounting screens, with no supplier name and no due date although the supplier has 30-day terms. "No data recorded yet" is untrue once goods have been received.
- Screenshots: money-dashboard-payables-no-data-1440-light.png, money-ap-aging-nothing-outstanding-1440-light.png, money-balance-sheet-gulberg-liabilities-1440-light.png, money-cash-coverage-accrual-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:520-521 (`accountsPayableMinor: null, accountsReceivableMinor: null`, hard-coded) (CONFIRMED); the missing per-supplier view of goods owed is a gap, not a line (GUESS)
- Reproduced twice: yes (pass 3 00:23:33 to 00:24:04, pass 4 00:28:07 to 00:28:36, pass 5 00:33:20 to 00:33:47, and a fresh load for the screenshots at 00:27)
- Note: the Dashboard rebuild is known (PR 2390, 2437); this entry is about the number, not the layout.

### 3. The Dashboard and Inventory round money to whole rupees, so they do not match Reports and the accounts
- Severity: CONFUSES
- Role, screen: owner (also finance and auditor), Dashboard (/dashboard) and Inventory (/pharmacy/inventory) against Reports (/pharmacy/reports). 1440x900, light
- Steps: 1. Open the Dashboard, read "Today's trade". 2. Open Reports with From and To both today.
- What happened: Dashboard "TODAY'S SALES PKR 1,090", "REFUNDS PKR 31", "CASH VARIANCE PKR -1". Reports, same moment: "SALES PKR 1,089.50", "REFUNDS PKR 30.50", "CASH VARIANCE PKR 1 short". Database: 1,089.50, 30.50, -1.00. Same for stock: Dashboard and Inventory "PKR 501,891" where Reports and its CSV say "PKR 501,890.85".
- What should have happened: the same figure written the same way. A cashier's refund of 30.50 shown as 31 on the owner's first screen invites a pointless hunt for 50 paisa. "PKR -1" and "PKR 1 short" should be one wording.
- Screenshots: money-dashboard-trade-rounded-1440-light.png (taken 00:27, by then PKR 1,122 / 539 / -1 / 31), money-reports-glance-today-1440-light.png
- Likely file and line: src/app/(app)/dashboard/pharmacy-dashboard-content.tsx:52 (`maximumFractionDigits: 0`); src/app/(app)/pharmacy/inventory/page.tsx:70 (same) (CONFIRMED)
- Reproduced twice: yes (passes 1 to 5)

### 4. After the day is reopened, Dashboard and Reports still show the earlier close's shortage "PKR 1 short" as final, while Day close says "Awaiting count"
- Severity: CONFUSES
- Role, screen: owner, Day close (/pharmacy/counter/close), Reports, Dashboard. 1440x900, light
- Steps: 1. (Already done in this workspace) close the day with a 1 rupee shortage, then reopen it for trading (owner, 05:03). 2. Open Day close for Gulberg, today. 3. Open Reports for today. 4. Open the Dashboard.
- What happened: Day close: badge "REOPENED FOR TRADING", Expected 1165.50, Counted 1052.00, Variance "Awaiting count", one drawer open. Reports: "CASH VARIANCE PKR 1 short. REVIEW. Counted cash is short of expected on final closes. Review the close notes." Dashboard: "CASH VARIANCE PKR -1, Based on day closes". At that moment expected and counted were 113.50 apart on Day close because trading had resumed.
- What should have happened: once a day is reopened its earlier close is no longer the final word. Reports and Dashboard should say the day is open again (or "not final yet"), not keep presenting the old shortage as a final-close result.
- Screenshots: money-dayclose-reopened-cash-1440-light.png, money-reports-glance-today-1440-light.png, money-dashboard-trade-rounded-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:398 (the cash-variance query takes the latest close with `isFinal=true`; it never looks at `pharmacy_day_reopens`) (CONFIRMED by reading the query; the database row for close no. 1 still has isFinal = true after the reopen)
- Reproduced twice: yes (pass 3 00:23:39 to 00:23:49, pass 4 00:28:13 to 00:28:22, pass 5 00:33:26 to 00:33:33)

### 5. "Cash" means four different amounts on four screens for the same day
- Severity: CONFUSES
- Role, screen: owner, Reports, Day close, Finance, Accounts > Cash flow. 1440x900, light
- Steps: open each screen for Gulberg, today, within the same minute (pass 3, 00:23:41 to 00:23:59).
- What happened: Reports "CASH PKR 1,058.50" (cash taken for sales, before refunds, without khata repayments). Day close "CASH ... Net 1028.00" (after refunds) and "Expected cash 1053.00" (after refunds, plus khata repayments). Finance "Cash PKR 1052.00" (the books: expected less the 1 rupee written off). Cash flow "CLOSING 1058.00" (cash and bank together, although the page is titled Cash flow and the column is not labelled "cash and bank"). All four are arithmetically right against the database.
- What should have happened: the owner compares the Reports "Cash" tile with the cash in the drawer. It should either be the expected drawer cash, or carry a plain label such as "Cash sales before refunds". The Cash flow total should say it includes the bank.
- Screenshots: money-reports-glance-today-1440-light.png, money-dayclose-reopened-cash-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:398 (`cashMinor` = sum of CASH tenders only) (CONFIRMED); label text in src/app/(app)/pharmacy/reports/page.tsx (GUESS)
- Reproduced twice: yes (pass 3: 1,058.50 / 1028.00 / 1053.00 / 1052.00 / 1058.00; pass 5: 1,171.00 / 1140.50 / 1165.50 / 1164.50 / 1170.50)

### 6. "Sales" on Reports and "Sales revenue" in Finance differ by the day's refunds, and no screen shows gross, discounts, refunds, net and the number of bills together
- Severity: CONFUSES
- Role, screen: owner, Reports and Finance / Accounts > Profit and loss. 1440x900, light
- Steps: 1. Reports, From and To today, Gulberg: read SALES. 2. Accounts > Profit and loss, Gulberg, From today, To tomorrow: read SALES REVENUE and Net revenue.
- What happened: Reports "SALES PKR 1,089.50". Profit and loss "SALES REVENUE 1059.50", "Net revenue 1059.00". Three different "sales" numbers for one day. The bills came to 1,090.00 before discounts. Reports takes off the 0.50 discount but not the 30.50 of refunds (it shows refunds in a separate tile), giving 1,089.50. Profit and loss "Sales revenue" takes off the refunds but not the discount, giving 1059.50, and "Net revenue" takes off both, giving 1059.00. Neither screen says next to the number what has and has not been taken off.
- Also missing everywhere: the number of bills today (database: 14, later 16), sales by payment method for a date range (only Day close shows cash / khata / wallet, for one day, and only as long as you can open Day close), tax.
- What should have happened: one "Sales today" block that reads gross, less discounts, less refunds, equals net, with the bill count, and the same words on both screens.
- Screenshots: money-reports-glance-today-1440-light.png, money-finance-statement-formats-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts:388-397 (Sales = line gross less line discount, refunds not deducted) (CONFIRMED)
- Reproduced twice: yes (pass 2 and pass 3: 1,089.50 against 1059.50; pass 5: 1,202.00 against 1172.00)

### 7. Some screens leave today out when they open and others include it, so the same page can show a profit of 523.00 and 0.00
- Severity: CONFUSES
- Role, screen: owner, Finance (/pharmacy/finance) and Accounts > Balance sheet (/pharmacy/accounts/balance-sheet). 1440x900, light
- Steps: 1. Open Finance without touching any date. 2. Read "Net P&L projection" and "Ledger gross margin" (both open on 1 Nov to 2 Dec, today included). 3. Scroll to "Gross-margin comparison" (opens on 1 Nov to 1 Dec, "not included", so today is left out). 4. Open Accounts > Balance sheet without touching the date.
- What happened: on one page: Gross profit 523.00 and LEDGER GROSS MARGIN PKR 523.00 (539.25 by 00:27), then "Gross-margin comparison: No matching sales entries in either period", Revenue 0.00, Gross margin 0.00. Balance sheet opens with "Posted journal balances before 1 Dec 2026, 12:00 AM PKT ... No posted balances" although the shop has cash, stock and bills owed today.
- What should have happened: every money screen should open on a period that includes today (as Reports, Compare branches, the statements and the ledger margin already do), or say in plain words "up to the end of yesterday".
- Screenshots: money-finance-margin-comparison-zero-1440-light.png, money-finance-ledger-margin-523-1440-light.png, money-balance-sheet-default-empty-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/finance/margin-comparison.tsx:159-160 (default "until" = today, exclusive); src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx:77-85 (default cutoff = today, exclusive) (CONFIRMED)
- Reproduced twice: yes (00:05 on the dev server, 00:25:53 to 00:25:58 probe, 00:27:33 screenshot run)

### 8. Money is written in at least six different ways, several of them hard to read for large amounts
- Severity: CONFUSES (COSMETIC for the smaller ones)
- Role, screens, 1440x900, light. One finding, list of places (all seen in pass 3 and again in pass 4):
  - "PKR 1,089.50" (Reports, Compare branches, Khata, Purchasing): the clear one.
  - "PKR 1,090" whole rupees (Dashboard, Inventory): see finding 3.
  - "1059.50" with no currency and no thousands separator (Finance statements, Profit and loss, Day close tiles "1053.00", Trial balance, Cash flow, Posted cash coverage). At Johar Town the Balance sheet and Trial balance read "3129564.78": three million rupees with no commas.
  - "PKR 1059.00" with currency but no thousands separator (Finance ledger margin, true profit, "Cash PKR 1052.00"; Balance sheet totals "PKR 228178.68"; Finance journal "Debits PKR 3129564.78").
  - "1,059.50 (currency not confirmed)" (Finance > Gross-margin comparison). Every amount in that table carries "(currency not confirmed)" although the workspace currency is PKR and the section above it on the same page says "Amounts in PKR".
  - "CASH · Received 1058.50 · Refunds 30.50 · Net 1028.00 PKR" currency at the end (Day close).
  - "Rs" instead of "PKR": Finance field label "Minimum balance to remind (Rs)" (seen on screen); the medicine pack screens also format prices as "Rs" (src/components/pharmacy/medicine-pack-setup.tsx:20, read in code, not opened by me).
  - Units: Inventory tile "187,650" with commas, but for the owner "8060 units at risk", "20832 units at risk" without, on the same page (the auditor's version of the same card writes "8,060 units").
- What should have happened: one money format for the whole product (the design contract asks for tabular numbers in ledgers, section 4, and one component for figures, section 6 "KPI or ledger figure: stat.tsx"); thousands separators always.
- Screenshots: money-finance-statement-formats-1440-light.png, money-balance-sheet-johar-inventory-1440-light.png, money-balance-sheet-gulberg-liabilities-1440-light.png, money-finance-margin-comparison-zero-1440-light.png, money-inventory-johar-expiry-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-receipt.ts:298 `formatMinor` (no separators; Reports adds commas by hand at src/app/(app)/pharmacy/reports/page.tsx:180); src/app/(app)/pharmacy/finance/financial-statements.tsx:18-22; src/app/(app)/pharmacy/finance/page.tsx:56; src/app/(app)/pharmacy/finance/margin-comparison.tsx:25; src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:25 (CONFIRMED: each screen has its own formatter)
- Reproduced twice: yes

### 9. Accounting screens show internal code names and technical words instead of shop words
- Severity: CONFUSES
- Role, screens, 1440x900, light. One finding, list of places (seen in pass 3 and pass 4):
  - Accounts > Balance sheet: account names "GOODS_RECEIVED_ACCRUAL", "SALES_CLEARING", "COST_OF_GOODS_SOLD", "CASH_OVER_SHORT", "OPENING_BALANCE_EQUITY"; footer "Source: posted accounts; posted_entries_only". The Trial-balance screen names the same accounts in words ("Sales clearing", "Cash over or short").
  - Accounts > Account activity: the account picker lists "INVENTORY / PKR", "GOODS_RECEIVED_ACCRUAL / PKR", "LOYALTY_REDEMPTION / PKR".
  - Accounts > Posted cash coverage: status "UNAVAILABLE: NO LIABILITIES"; its CSV has "NO_RECORDED_LIABILITIES".
  - Reports > Supplier-credit follow-up: "Source: pharmacyPurchasing.purchaseReturns + pharmacyPurchasing.supplierCredits." and "Reads are not an atomic or historical snapshot".
  - Finance > True profit by item: "Fathomol E2E (medicine_pharmacy_counter_e2e_otc)": the internal record id is printed after the medicine name.
  - Day close: payment types in capitals as stored: "CASH", "CREDIT", "JAZZCASH", "LOYALTY". "CREDIT" here means khata; the rest of the product says Khata. (The printed close report further down the same file uses proper labels.)
  - Accounts > Posted cash coverage: "COVERAGE 0.0044" (it means cash covers 0.44 percent of the bills owed); the page path shows as "Liquidity-kpi" in the breadcrumb, and Supplier-credit follow-up shows as "Supplier-credit-follow-up", while the page titles use other words.
  - Finance, Profit and loss, Balance sheet: long caveats on every block ("This is not a statutory income statement or a claim of complete economic profit", "No matching postings is not proof of zero activity", "source-adapter coverage remain unknown", "COST COVERAGE: UNKNOWN"). A shop owner cannot tell from them whether the number can be trusted.
- What should have happened: plain names everywhere (the Trial-balance wording already exists), "Khata" for credit sales, no record ids.
- Screenshots: money-balance-sheet-gulberg-liabilities-1440-light.png, money-account-activity-codes-1440-light.png, money-supplier-credit-utc-times-1440-light.png, money-dayclose-reopened-cash-1440-light.png, money-finance-margin-comparison-zero-1440-light.png
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx:482 (`{row.type}` printed raw; line 830 uses `tenderTypeLabel`) (CONFIRMED); src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx (account code printed as stored) (GUESS for the line); src/app/(app)/pharmacy/reports/supplier-credit-follow-up/page.tsx:113-123 (CONFIRMED for the timestamp, see finding 11)
- Reproduced twice: yes

### 10. The cash coverage CSV gives amounts in paisa under technical column names
- Severity: COSMETIC
- Role, screen: owner, Accounts > Posted cash coverage > "Export KPI CSV", 1440x900, light
- Steps: 1. Open the screen for Gulberg, cutoff tomorrow. 2. Press "Export KPI CSV".
- What happened: the screen shows CASH 1052.00, BANK 6.00. The file has columns "cash_minor","bank_minor","numerator_minor","cutoff_exclusive_utc" and values "105200","600", cutoff "2026-12-01T19:00:00.000Z" (UTC). An owner or accountant opening it in a spreadsheet reads one hundred and five thousand.
- What should have happened: rupees with two decimals and plain headings, as the Reports CSV already does ("Sales","PKR 1,089.50").
- Evidence: scratchpad/money/dl/liq-gul-0-posted-cash-coverage-kpi.csv
- Likely file and line: src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx (GUESS)
- Reproduced twice: yes (downloaded 00:18:18 and 00:35:02; second file: "cash_minor" "116450" for 1164.50 on screen)

### 11. Supplier-credit follow-up prints times in UTC computer format on a screen that otherwise speaks Karachi time
- Severity: CONFUSES
- Role, screen: owner, Reports > Supplier-credit follow-up (/pharmacy/reports/supplier-credit-follow-up), 1440x900, light
- Steps: 1. Open the screen, choose Gulberg, press "Prepare draft".
- What happened: "0 records on this page. Page limit: 50. Observed: 2026-12-01T00:24:10.516Z." twice, next to "Prepared at: 1 Dec 2026, 5:24 AM PKT" on the same page. Between midnight and 05:00 Karachi time the UTC stamp shows the previous day's date.
- What should have happened: the same "1 Dec 2026, 5:24 AM PKT" style as the rest of the page.
- Screenshot: money-supplier-credit-utc-times-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/supplier-credit-follow-up/page.tsx:113 and :123 (CONFIRMED)
- Reproduced twice: yes (pass 3 00:24:12, pass 4 00:28:45, screenshot 00:27:42)

### 12. The auditor is shown the cost value of expiring stock on the Dashboard and Reports but not on Inventory
- Severity: CONFUSES
- Role, screen: auditor, Dashboard, Reports, Inventory. 1440x900, light
- Steps: 1. Sign in as qa.auditor. 2. Dashboard > Expiry exposure. 3. Reports, today. 4. Stock > Inventory, scroll to "Near-expiry and return windows".
- What happened: Dashboard "EXPIRY VALUE · 60 DAYS PKR 151,638", "· 90 DAYS PKR 501,891"; Reports "EXPIRING IN 90 DAYS PKR 501,890.85" (while Sales, Margin, Cash and Refunds on the same Reports page are hidden as "—"). Inventory for the same person shows "EXPIRES WITHIN 60 DAYS 1,060 units" with no rupee value (the owner sees PKR there).
- What should have happened: one rule. Either cost values are for people with financial access (then Dashboard and Reports should hide them from the auditor too) or they are not (then Inventory should show them).
- Screenshots: money-auditor-dashboard-expiry-value-1440-light.png, money-auditor-reports-expiry-value-1440-light.png, money-auditor-inventory-expiry-units-1440-light.png (Johar Town: "8,060 units" where the Dashboard says PKR 151,638)
- Likely file and line: src/server/routers/pharmacy-inventory.ts:2167 (Inventory shows cost only with `reports:financial`) against src/lib/pharmacy/reports.ts:125-152 (expiry value needs only `reports:operational`) (CONFIRMED)
- Reproduced twice: yes (00:21:55 to 00:22:32 and 00:34:43 to 00:34:55, fresh loads, both branches)

### 13. Day close for an earlier date warns about today's unpaid bills
- Severity: COSMETIC
- Role, screen: owner, Day close (/pharmacy/counter/close), 1440x900, light (same at 375x812)
- Steps: 1. Open Day close, branch Gulberg. 2. Set "Business date" to 30 Nov 2026 (a day with no drawers and no sales).
- What happened: "Expected 0.00, Counted 0.00, No drawers were opened for this date" and, in amber, "8 open bills are still unpaid and holding stock. Resume or void them from Open bills on the counter." All 8 open bills were started on 1 Dec (database: first 04:45, last 05:31 Karachi time on 1 Dec).
- What should have happened: the warning belongs to the day the bills were opened on (or should say "today"). On an old date it suggests that day still has unpaid bills.
- Screenshot: money-dayclose-30nov-open-bills-1440-light.png
- Likely file and line: src/components/pharmacy/counter/day-close-console.tsx:643-645 (shows the branch's open bills whatever date is picked) (GUESS: the count is not filtered by the chosen date)
- Reproduced twice: yes (00:25:43 "7 open bills", 00:36 at 375 wide and 00:37:29 "8 open bills")

### 14. With "All available" branches chosen, stock alerts read "Not calculated yet" although Gulberg alone shows 286
- Severity: CONFUSES
- Role, screen: owner, Reports (/pharmacy/reports) and Dashboard > Stock actions. 1440x900, light
- Steps: 1. Reports, From and To today, Branch "Gulberg Counter E2E": read STOCK ALERTS. 2. Change Branch to "All available". 3. Same on the Dashboard branch picker.
- What happened: Gulberg: "STOCK ALERTS 286", "RECOMMENDED ORDERS 0" (database: 286 open stock alerts at Gulberg). All available: "STOCK ALERTS Not calculated yet", "RECOMMENDED ORDERS Not calculated yet". Dashboard the same: Gulberg 286, All available "Not calculated yet ... Refresh them in Inventory." The reason is that Johar Town's alerts have never been worked out, and the total is withheld until every branch has been.
- What should have happened: an owner on the all-branches view (the view the Dashboard opens on) should not lose sight of 286 known alerts. Show "286 at Gulberg; Johar Town not calculated yet", or the known count with a note.
- Evidence: scratchpad/money/p3.js output (00:39:40 to 00:40:04); the Reports screenshot money-reports-glance-today-1440-light.png shows the "Not calculated yet" wording on the all-branches view.
- Likely file and line: src/lib/pharmacy/reports.ts:477-491 and :505 (the count is returned only when every selected branch has at least one stock alert on record; otherwise nothing) (CONFIRMED by reading the code; it is deliberate, see the definition text at :100)
- Reproduced twice: yes (00:39:40 to 00:39:48 and 00:39:50 to 00:39:57, then Dashboard 00:40)

### 15. The books record a different amount owed for a delivery than the supplier's invoice, because cost is rounded to whole paisa per tablet before it is multiplied back up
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

## Seen once

- Day close payment lines add up to 1,090.50 while sales were 1,089.50: the extra 1.00 is loyalty points taken on a bill that is still open (never completed), and Profit and loss already counts that 1.00 as "LOYALTY REDEMPTION" expense. It comes from the earlier automated test data; I could not reproduce it because I do not sell. Worth a look by the trade tester: paying part of a bill with points and then leaving it open puts money in the day's totals for a sale that does not exist yet.
- Dashboard "As of 12/1/2026, 12:15:17 AM · transactional pharmacy ledgers": month-first date, no time zone, taken from the browser's own clock setting, while every other screen says "1 Dec 2026, 5:15 AM PKT". The test browser runs in UTC so I cannot say what a Karachi computer shows. src/app/(app)/dashboard/pharmacy-dashboard-content.tsx:426 (`toLocaleString()` with no zone) (CONFIRMED in code, not confirmed on a Karachi machine).
- Finance role: the Reports page shows this person today's Sales, Margin, Cash and Refunds, but the Dashboard hides the "Today's trade" card from them and Finance / Accounts say "Permission required". Known, PR 2413; noted only because the same numbers are open on one screen and closed on another.
- Auditor on Inventory: the page shows the auditor working buttons such as "Allocate transfer" and "Issue recall and block stock" (visible in money-auditor-inventory-expiry-units-1440-light.png). I did not press them (read-only lane); the permissions tester should check whether they are refused.
- Reports with Supplier = "QA South Distributors" shows SALES PKR 0.00 for today (00:39:42, 00:39:52). Plausible, because today's bills were all for the seeded demo medicines whose lots name a supplier ("Fathom Distributors E2E") that is not in the supplier list, so no filter can ever select them; not checked further.
- Code reading only, not reproduced: the report totals are cast to a 32-bit whole number of paisa (`::int` in src/lib/pharmacy/reports.ts:397-398 and :422). A period's sales, cash or expiring-stock value above PKR 21,474,836.47 would make the query fail. Johar Town's 180-day expiry value is already PKR 958,991; a chain or a 31-day period could reach the limit. (GUESS: not tested, I cannot create that much data read-only.)

## What worked

- Sales, refunds, cash taken, gross profit and net profit agree to the paisa between Dashboard (after rounding), Reports, Compare branches, Finance, Profit and loss, Balance sheet, Trial balance, Cash flow and the database, in four passes, including while bills were being rung up.
- Day boundary: bills made at 04:44 Karachi time (23:44 UTC the day before) are counted on the Karachi day on every screen tested; asking for 30 Nov shows nothing.
- Totals equal the sum of rows: Day close drawers (26 rows), Cash flow (20 and 22 rows), Khata, Inventory lots (189 rows at Johar Town, 27 at Gulberg), Finance margin by batch and profit by item, Trial balance debits = credits, Balance sheet "Assets − liabilities − equity = PKR 0.00".
- Opening stock import at Johar Town reached the books at exactly units x cost (PKR 3,129,564.78) and the goods receipt at Gulberg reached Inventory and "goods received" at exactly the receipt value.
- Expiry values (30/60/90/180 days) agree between Dashboard, Reports, Inventory and the database for both branches.
- Khata balance, last payment date (Karachi date) and the repayment in Finance and Cash flow agree.
- Reports CSV matches the screen exactly; every screen states the dates it covers ("1 Dec · Gulberg Counter E2E", "1 Dec 2026, 12:00 AM PKT to 2 Dec 2026, 12:00 AM PKT (end exclusive)", "Retrieved ... PKT").
- Branch pickers: "All available" equals the sum of the two branches on Dashboard and Reports.
- Unpaid open bills: the counter header "Open bills (7)" (00:26:13), Day close "7 open bills are still unpaid" (00:23:49) and the database (7) agree; 8 later on both.

## Could not test

- Z-report after a close, and "counted / over or short" for a freshly closed day: I must not close the day. The stored close no. 1 was checked through Reports and the database only.
- Per-shift cash: no cash shifts exist in this workspace (table empty), and the counter's own shift/day summary needs an open drawer on my browser, which would change data. The counter page for the owner only offered "Open the cash drawer to start the shift".
- Tax: no tax profile is active, no sale carries tax, no screen shows a tax figure.
- Card payments: none in the data.
- Khata with a balance owing and overdue: the only account is fully repaid; no new khata sale had been made by 00:29.
- Supplier credits, purchase returns, debit notes, cheques, supplier expense invoices: none recorded, so AP aging, Cheques due, Supplier-credit follow-up and the Purchasing "credit outstanding" tile could only be checked at zero.
- Repeat purchasing and Replenishment reports: opened, no money figures to reconcile (no identified customers; replenishment needs a medicine chosen). Insights (/team/stats) is about staff tasks and has no money on it.
- PDF export: "Print / Save as PDF" opens the browser print window; nothing is downloaded.
- Other sizes and dark theme: numbers were compared at 1440x900 light. A quick check of 12 money screens (Dashboard, Reports, Compare branches, Day close, Finance, Profit and loss, Balance sheet, Trial balance, Cash flow, Posted cash coverage, Khata, Day close 30 Nov) at 375x812 light and 1440x900 dark found no sideways page scroll and one main heading each; I looked at two of those screenshots (Balance sheet at 375, Day close dark), both readable. Not checked: 768 and 1024 wide, keyboard, reduced motion.
- Finance and auditor on Finance / Accounts / Day close / Khata: "Permission required" / "Day close unavailable" / "Khata access required" (known, PR 2413 for finance).

## What I ran

- (pass6 at 00:46 was the last pass.)
- `scratchpad/money/pass.sh <name> [session]`: SQL before, `compare.js` (27 screens: Dashboard x3 branch choices, Reports x3, Compare branches, and per branch Day close, Finance, Profit and loss, Balance sheet, Trial balance, Cash flow, Posted cash coverage, AP aging, Purchasing, Goods in, Suppliers, Supplier-credit follow-up, Khata, Inventory), SQL after, diff. Owner: pass1 00:15, pass2 00:19, pass3 00:23, pass4 00:28, pass5 00:33, pass6 00:46. Finance role: passF 00:20. Auditor: passA 00:21, passA2 00:34 (Dashboard, Reports, Inventory only).
- `scratchpad/money/truth.sql`: one read-only SELECT returning sales, tenders, refunds, returns, drawers, closes, khata, stock, expiry, ledger and purchasing totals as JSON. Run 12+ times.
- `scratchpad/money/probe.js`: 19 screens for the day-boundary and default-date checks (00:25).
- `scratchpad/money/export.js`: 3 CSV downloads into scratchpad/money/dl (00:18) and again into scratchpad/money/dl2 (00:35); export buttons listed on 12 screens.
- `scratchpad/money/shots.js`: 17 screenshots into screenshots/money-*-1440-light.png (00:27); 21 with the auditor and 30 Nov ones.
- `scratchpad/money/small.js` (12 screens at 375x812 light and 1440x900 dark, 00:36), `aud.js` (3 auditor screenshots), `c30.js` (1 screenshot).
- `scratchpad/money/parse.py`: turns a pass folder into the figure tables above (scratchpad/money/pass*/table.txt).
- Code read: src/lib/pharmacy/reports.ts, business-day.ts, dashboard.ts; src/server/routers/pharmacy-reports.ts, pharmacy-inventory.ts; src/app/(app)/pharmacy/{reports,finance,accounts,khata,inventory}; src/app/(app)/dashboard/pharmacy-dashboard-content.tsx; src/components/pharmacy/counter/day-close-console.tsx.
- Dev server note: passes before 00:15 UTC ran on the crashing dev server and were discarded as evidence.
