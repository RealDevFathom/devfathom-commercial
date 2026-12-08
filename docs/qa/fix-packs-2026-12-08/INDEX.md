# QA 2471 fix packs: index

Coverage: all 184 OPEN rows are accounted for: 123 rows are fully or partly packed (133 pack items after merging duplicates and splitting some rows by file), 60 rows are excluded (57 excluded items after merging duplicates), and 1 row (v2:12) is split between the two. No row is dropped.

Source: the ten verification tables in this folder's parent (money, perm, stock, trade, authcode, branch2, v1, v2, v3, code-audit). 184 rows have an OPEN verdict (including "OPEN (part ...)", open part only). Duplicates are merged and keep every source id.

## Packs

M-sized items per pack: 01:2, 02:2, 03:2, 04:2, 05:3, 06:2, 07:1, 08:3, 09:3, 10:3, 11:3, 12:4. Pack 12 is the heaviest (bell panel, shell sizes, shared no-access card, team pages); its items are independent and can be dropped one by one. Rebase risk: pack 07 edits counter-console.tsx and counter-cart.tsx, which PRs 2392 and 2424 also edit (per the code-audit note); packs 05 (queue files, PR 2419) and 09 (dashboard content, PRs 2390 and 2437) have a smaller version of the same risk.

| Pack | Title | Items | Migration | Files owned |
|---|---|---|---|---|
| 01 | Accounts reports open on the right day, show names instead of codes, and read well on a phone | 10 | no | `src/app/(app)/pharmacy/accounts/account-activity-bridge/page.tsx`; `src/app/(app)/pharmacy/accounts/balance-sheet/balance-sheet-report.tsx`; `src/app/(app)/pharmacy/accounts/balance-sheet/page.tsx`; `src/app/(app)/pharmacy/accounts/branch-picker.tsx`; `src/app/(app)/pharmacy/accounts/cash-flow/page.tsx`; `src/app/(app)/pharmacy/accounts/journal-entry-lookup/page.tsx`; `src/app/(app)/pharmacy/accounts/journal-evidence-export/page.tsx`; `src/app/(app)/pharmacy/accounts/liquidity-kpi/page.tsx`; `src/app/(app)/pharmacy/accounts/profit-loss/page.tsx`; `src/app/(app)/pharmacy/accounts/trial-balance-control/page.tsx`; `src/lib/pharmacy/accounts/liquidity-kpi.ts`; `src/server/routers/pharmacy-finance.ts` |
| 02 | Finance page: margin comparison, section order, and clearer labels | 10 | no | `src/app/(app)/pharmacy/finance/financial-statements.tsx`; `src/app/(app)/pharmacy/finance/ledger-reports.tsx`; `src/app/(app)/pharmacy/finance/margin-comparison.tsx`; `src/app/(app)/pharmacy/finance/page.tsx`; `src/components/pharmacy/counter/day-end-hour-panel.tsx`; `src/components/pharmacy/counter/manual-payment-settings-panel.tsx` |
| 03 | Goods in and purchasing forms stop giving confusing errors and lost entries | 12 | no | `gs1-datamatrix.ts`; `src/app/(app)/pharmacy/purchasing/_components/action-form.tsx`; `src/app/(app)/pharmacy/purchasing/_components/branch-scope.tsx`; `src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx`; `src/app/(app)/pharmacy/purchasing/_components/form-controls.tsx`; `src/app/(app)/pharmacy/purchasing/_lib/console.ts`; `src/app/(app)/pharmacy/purchasing/receiving/page.tsx`; `src/lib/pharmacy/receiving.ts` |
| 04 | Approval authenticator: set-up, recovery codes and lock-out messages | 11 | no | `src/app/(app)/settings/approval-authenticator-section.tsx`; `src/app/(app)/settings/settings-content.tsx`; `src/app/approval-authenticator-setup/page.tsx`; `src/app/approval-authenticator-setup/setup-form.tsx`; `src/lib/password-reauthentication.ts`; `src/lib/totp.ts`; `src/server/routers/approval-authenticator.ts` |
| 05 | Prescription and controlled-medicine desk, till-drawer rules and dispensing screens | 11 | no | `back-in-stock.ts`; `purchase-approval.ts`; `sales.ts`; `src/app/(app)/pharmacy/purchasing/orders/page.tsx`; `src/components/pharmacy/controlled-register-console.tsx`; `src/components/pharmacy/counter/counter-open-drawer-step.tsx`; `src/components/pharmacy/counter/counter-rx-panel.tsx`; `src/components/pharmacy/dispensing/field.tsx`; `src/components/pharmacy/dispensing/pharmacist-queue-console.tsx`; `src/components/pharmacy/dispensing/prescriptions-console.tsx`; `src/components/pharmacy/dispensing/queue-actions.tsx`; `src/components/pharmacy/dispensing/substitution-console.tsx`; `src/lib/pharmacy/counter-messages.ts`; `src/lib/pharmacy/purchasing.ts`; `src/server/routers/pharmacy-sales.ts` |
| 06 | Day close, Z-report, receipt and khata-payment figures | 12 | no | `src/components/pharmacy/counter/cash-close-check-panel.tsx`; `src/components/pharmacy/counter/counter-khata-payment-panel.tsx`; `src/components/pharmacy/counter/day-close-console.tsx`; `src/lib/pharmacy/cash-close-check-operations.ts`; `src/lib/pharmacy/cash-close-check.ts`; `src/lib/pharmacy/counter-receipt-presentation.ts`; `src/lib/pharmacy/counter-receipt.ts`; `src/lib/pharmacy/day-close.ts`; `src/lib/pharmacy/settlement.ts` |
| 07 | Counter screen: plain words, bill display and keyboard/menu behaviour | 12 | no | `src/app/(app)/pharmacy/counter/page.tsx`; `src/components/pharmacy/counter/counter-cart.tsx`; `src/components/pharmacy/counter/counter-console.tsx`; `src/components/pharmacy/counter/counter-discount.tsx`; `src/components/pharmacy/counter/counter-open-bills.tsx`; `src/components/pharmacy/counter/counter-receipt-view.tsx`; `src/components/pharmacy/counter/counter-return-panel.tsx`; `src/components/pharmacy/counter/counter-search-results.tsx`; `src/components/pharmacy/counter/counter-tender-panel.tsx`; `src/components/pharmacy/counter/counter-void-dialog.tsx` |
| 08 | Inventory screen fixes, daily procedures for the one-pharmacist shop, and counter-computer screen | 11 | MIGRATION | `prisma/migrations/<new>_backfill_pharmacist_cashier_sop_grants/migration.sql`; `src/app/(app)/audit-logs/page.tsx`; `src/app/(app)/hr/page.tsx`; `src/app/(app)/pharmacy/inventory/page.tsx`; `src/app/(app)/team/stats/page.tsx`; `src/components/pharmacy/counter-computers.tsx`; `src/components/ui/section-card.tsx`; `src/lib/pharmacy/action-error-message.ts`; `src/lib/pharmacy/inventory-lot-page.ts`; `src/lib/vertical-catalog.ts` |
| 09 | Expiry board, stock ledger and dashboard numbers | 12 | no | `fbr-tier1-summary.tsx`; `src/app/(app)/dashboard/pharmacy-dashboard-content.tsx`; `src/app/(app)/pharmacy/accounts/provider-refunds/refund-workspace.tsx`; `src/app/(app)/pharmacy/inventory/break-pack-form.tsx`; `src/app/api/pharmacy/data-export/route.ts`; `src/components/pharmacy/inventory/expiry-board.tsx`; `src/lib/pharmacy/inventory-operations.ts`; `src/lib/pharmacy/owner-trading.ts`; `src/lib/pharmacy/reports.ts`; `src/server/routers/pharmacy-inventory.ts`; `transfer-card.tsx` |
| 10 | Medicine and stock import screens, customer orders and refills | 11 | no | `src/app/(app)/pharmacy/inventory/imports/page.tsx`; `src/app/(app)/pharmacy/medicines/page.tsx`; `src/components/pharmacy/customer-ordering-console.tsx`; `src/components/pharmacy/customer-portal-panel.tsx`; `src/components/pharmacy/medicine-import-template.tsx`; `src/components/pharmacy/medicine-reference-workbench.tsx`; `src/components/pharmacy/medicines/price-notices.tsx`; `src/components/pharmacy/owner-import-wizard.tsx`; `src/components/pharmacy/refill-program-console.tsx`; `src/components/pharmacy/staged-medicine-catalogue.tsx`; `src/components/pharmacy/staged-review-display.ts`; `src/lib/pharmacy/migration/import-template.ts`; `src/lib/pharmacy/migration/owner-import.ts`; `src/server/routers/pharmacy-ordering.ts` |
| 11 | Licence form, branch readiness and marketing screen wording | 12 | no | `src/app/(app)/pharmacy/marketing/page.tsx`; `src/app/(app)/pharmacy/regulatory/page.tsx`; `src/app/api/upload/route.ts`; `src/components/pharmacy/fbr-tier1-check.tsx`; `src/components/pharmacy/marketing/voucher-panel.tsx`; `src/components/pharmacy/onboarding-console.tsx`; `src/components/pharmacy/regulatory-profile-form.tsx`; `src/lib/pharmacy/approval-status.ts`; `src/lib/pharmacy/counter-setup.ts`; `src/lib/pharmacy/onboarding.ts` |
| 12 | Menu, top bar, page names and "no access" screens | 9 | no | `src/app/(app)/pharmacy/accounts/page.tsx`; `src/app/(app)/pharmacy/khata/page.tsx`; `src/app/(app)/pharmacy/loyalty/page.tsx`; `src/app/(app)/pharmacy/loyalty/prepaid/page.tsx`; `src/app/(app)/pharmacy/reports/loading.tsx`; `src/app/(app)/pharmacy/reports/page.tsx`; `src/app/(app)/settings/branches/page.tsx`; `src/app/(app)/team/[id]/member-detail-content.tsx`; `src/app/(app)/team/team-content.tsx`; `src/components/layout/sidebar.tsx`; `src/components/layout/topbar-breadcrumbs.tsx`; `src/components/layout/topbar.tsx`; `src/components/pharmacy/cameras/pharmacy-cameras-console.tsx`; `src/components/pharmacy/no-access-card.tsx (new)`; `src/lib/abac/pharmacy-sub-roles.ts`; `src/lib/pharmacy/plain-language.ts` |

Pack files: `pack-01.md` to `pack-12.md` in this folder. Packs are independent: no pack needs another to merge first. Where two packs use the same wording (the shared "no access" card), the card component is created in pack 12 and the other packs write the same sentence inline.

## Rule used for the overlap column

An item is EXCLUDED for overlap when the overlap column says a listed PR (2413, 2395, 2419, 2402, 2412, 2368, 2535, 2392, 2388, 2380) owns the topic, is adjacent, touches the same files, or may clash. Where the column only names a listed PR to say there is no overlap ("none (2402 is visual reports, not this rule)"), the item is kept and listed under "Kept although a listed PR number appears in the row" so you can veto it. No row names 2368, 2388 or 2380.

## EXCLUDED

### Overlap with a listed pull request (35)

- money:1: Finance stock value cannot be asked for today. PR 2412 (inventory value wording) owns the topic.
- money:3: Inventory rounds money to whole rupees. PR 2412 (inventory wording).
- perm:5: Inventory page shows links and forms the server refuses for the role. PR 2412 (inventory wording, same page).
- perm:6: "Repeat purchasing" button refused for Finance, Auditor, Owner/Operator. PR 2402 (visual reports page): possible file clash on reports/page.tsx.
- perm:12: Refusal wording shows permission keys, role codes, ids. PRs 2413 (finance role) and 2412 (inventory wording).
- perm:14, v1:9: Accounts pages show a working form instead of "no access"; Cash flow/dozen refusal sentences. PR 2413 (finance role and accounts access): very likely the same files.
- perm:18: No-permission state worded about thirty ways (shared panel). PRs 2412/2413 touch the same wording (also size L).
- stock:S04: Controlled goods-in: qualified-person list empty; draft cannot be posted or cancelled. PR 2395 (single-pharmacist controlled drugs) overlaps in part; also a permission choice.
- stock:S17: Roles stopped where the job needs them (5 sub-items). PR 2413 (item 3 in part); also permission choices.
- stock:S20, v2:3: Jargon on stock and purchasing screens. PR 2412 (inventory wording, DEV-1044) touches the Inventory strings.
- trade:B1: One Pharmacist + one Cashier cannot sell a prescription medicine. PR 2535 is the nearest topic; also a permission/legal choice.
- trade:B2: Pharmacist who rings up an Rx cannot sign it nor reach "sign it myself". PR 2419 touches the review queue (same files); PR 2395 is the controlled-drug twin.
- trade:B5: Signed Rx bill says "requires a prescription" again after resume/reload. PR 2535 touches this alert logic.
- trade:C2: Take payment goes grey after ~30 s. PR 2392 (stale bill, DEV-1040).
- trade:C3: Pack/Strip/Unit switch disappears after reload or search clear. PR 2392 (counter unit default, DEV-1041).
- trade:C7: Pharmacist queue: six buttons, Sign works with nothing checked. PRs 2535 (same decision logic) and 2419 (queue).
- trade:C8: Medicine added before patient: Rx block never clears. PR 2419 touches the same panel.
- trade:C10: Open and held bills show no medicine/patient, browser time zone. PR 2392 touches the nearby file.
- trade:C13: Owner cannot void an abandoned bill holding a controlled medicine. PR 2395 is the nearest topic; also a controlled-drug policy choice.
- trade:S5: Short stock: "record the shortage" with nothing to record it with. PR 2392 (lost-sale chips, DEV-1042).
- trade:D1: Resumed bill three days old: nothing warned the cashier. PR 2392 (stale bill, DEV-1040).
- v1:11: Accounts wording written for a ledger engineer. PR 2412 may collide on the "Perpetual valuation" line (and the item spans every Accounts page).
- v2:14: Dates, money and quantities written differently on Inventory. PR 2412 (inventory wording), partial.
- v3:V3-05: Reports: expiry advisor lists every batch, no paging. PR 2402 (visual reports) is adjacent; same file reports/page.tsx.
- v3:V3-09: Several screens describe themselves in non-shop words. PR 2402 is adjacent for repeat-purchasing and replenishment.
- code:C-03: Goods in and purchasing show codes for problems, storage places, approvals. PR 2412 (AWAITING_COAUTH on the Inventory page).
- code:C-20: Counter F-keys dead outside scan and quantity boxes; F5 reloads page. File counter-console.tsx is edited by PRs 2392/2424 (2392 is on the list).
- code:C-21: Wrong loyalty card code shows no message in the panel on a phone. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-22: Opening cash box hidden under payment bar at 200% zoom. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-24: Search results silent for a screen reader. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-27: Phones told to press F2 / Enter / F9 / F7. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-28: Phone: branch, till and status markers cut off. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-30: Three counter boxes have only placeholder text as visible name. File counter-console.tsx is edited by PRs 2392/2424.
- code:C-32: Full box or strip cannot be sold when older batch has only loose tablets. Near PR 2392 (break pack, DEV-1049); also size L and a permission choice.
- code:C-39: Selling a sealed box takes loose tablets off the books. Near PR 2392 (break pack).

### Needs an owner decision before coding (22)

- money:2: Dashboard "owe suppliers" says No data while goods-received accrual is owed. Question: When the dashboard says what you owe suppliers, should it include goods you have received but not yet been invoiced or paid for?
- money:5: "Cash" means four different amounts on four screens. Question: On the Reports screen, should the word "Cash" mean cash taken at the till before refunds, cash left in the drawer after refunds, or cash plus bank?
- money:6: "Sales" differs from "Sales revenue"; no gross/discount/refund/net view. Question: Which figure should be called "Sales" on the reports: the total before discounts, after discounts, or after discounts and refunds?
- money:12: Auditor sees expiring-stock cost value on Dashboard and Reports but not on Inventory. Question: Should the Auditor be able to see the cost value of expiring stock everywhere, or only people with financial access?
- money:15, stock:S07: Amount owed for a delivery differs from the invoice (unit cost rounded to a whole paisa). Question: When a delivery's cost per tablet does not divide into whole paisa, should the leftover paisa go on the last unit, onto a stock-adjustment line, or should cost per tablet be stored more finely (needs a database change)? Also size L.
- stock:S15: No way to hold a suspect lot unless it nears expiry or the owner issues a recall. Question: Who may place a hold on a suspect lot, and who may release it?
- trade:M2: Cash refund paid from a drawer the system believes is empty. Question: If a cash refund is more than the cash the system thinks is in the drawer, should the till block it, warn and allow it, or let the cashier pick another drawer?
- trade:C4: Cashier cannot open the drawer with cash; manager cannot either. Question: May a cashier declare the opening cash float themselves, or must a manager or owner approve it with a PIN?
- trade:C5: Manager sees working-looking Counter and Returns, refused on both. Question: Should the Manager role be able to sell and refund at the counter?
- trade:C11: New khata credit shown OVERDUE the same day. Question: How many days should new khata credit run before it shows as overdue (for example 7, 15 or 30, set by the owner)?
- trade:C12: Wrong approval PIN never called wrong. Question: Is it acceptable for the till to say "PIN not accepted" for a wrong PIN (this tells a guesser the person is allowed to approve), or must it stay vague?
- b2:B2-1: Owner cannot make a second Punjab branch able to sell. Question: What are the confirmed Punjab licence categories, schedules and pharmacist-presence rule, and when should DevFathom publish them? (The same answer unblocks the rule-set half of v2:9.)
- b2:B2-8: Recording the next version on provisional Punjab rules stops a selling branch. Question: When a branch is selling and the owner saves a new licence version on provisional rules, should the save be refused outright or allowed after the owner types a confirmation?
- code:C-10, v2:12: Inputs and buttons 28-36 px beside 44 px dropdowns (shared defaults). Question: Should the shared Button and Input defaults become 44 px for every product area, or only inside the pharmacy workspace? (Size L, about 50 files.) The per-screen parts of v2:12 are packed.
- code:C-16: Report end date counted on some screens, left out on others. Question: Should every Accounts and Finance end date include the end day, or stay "up to but not including" with plain wording?
- code:C-17: After "day ends at" changes, Finance and Accounts disagree. Question: Should the Accounts screens use the branch's business-day start (like Finance) or plain clock midnight?
- code:C-33: Refund of JazzCash, EasyPaisa, Raast or bank transfer moves no money. Question: When a refund is for a JazzCash, EasyPaisa, Raast or bank-transfer payment, should the till pay it out in cash from the drawer, or record an amount owed to the customer? (Also touches wallet providers.)
- code:C-34: No cash rounding; bills and change in paisa. Question: Should cash bills round to the nearest rupee, and who bears the rounding? (Needs a migration and a ledger line; size L.)
- code:C-35: Refund on an already-paid khata sale leaves three different balances. Question: When a khata sale that was already paid off is refunded, should the money become customer credit or be paid out?
- code:C-36: Stock count can never be cancelled; two counts take the shortage twice. Question: Who may discard (cancel) a stock count? (Needs a new CANCELLED state, so a migration.)
- v2:1: Medicine catalogue screen shows no catalogue; only edit offered is a rename. Question: Who may change a medicine's selling price or prescription flag, and does the change need a second person to approve? (Size L.)
- v3:V3-07: Cameras: owner told an "administrator" must set up a "gateway". Question: Who sets up cameras: DevFathom support, or the owner by self-service? (Also depends on a camera gateway, i.e. hardware.)

### Size L (0)

None.

### Urdu, university, restaurant, hotel, agency or general workspace (0)

None.

### Hardware, payment terminal, FBR or DRAP integration, wallet accounts, real customer data (0)

None.

Secondary reasons (the item is counted once, under its first reason): size L also applies to perm:18, code:C-32, code:C-34, code:C-10/v2:12 shared defaults, v2:1, money:15/stock:S07; owner decision also applies to stock:S04, stock:S17, trade:B1, trade:C13, code:C-32; hardware also applies to v3:V3-07; wallet accounts also apply to code:C-33. No row is out of scope by vertical (Urdu, university, restaurant, hotel, agency).

## Parts of packed items left out (owner questions)

- stock:S01 (Opening import on a branch that has already sold): Question: May a branch that has already started selling load opening stock for medicines it never stocked before?
- stock:S02 (Opening file refused when cost has more than 2 decimals): Question: How exact must the cost of one tablet be at opening: 2 decimals, 4 decimals, or entered per pack and divided? (Precision part is size L and may need a database change.)
- stock:S03 (Stock that has already expired cannot be recorded at opening): Question: Should already-expired stock be accepted at opening and held as expired (so it can be returned or destroyed), or refused?
- stock:S08 (Staged quantities in the medicine import never become stock): Question: Should the quantities typed in the medicine import ever become opening stock?
- trade:B4 (Controlled refusal: "PIN not accepted" reason): Question: Same as trade:C12 (is it acceptable to tell the user a PIN was wrong).
- trade:C14 (Z-report/Day close: threshold for a short drawer): Question: What shortfall should raise a day-close warning: the current "Rs 1,000 or 1%", a smaller amount, or a share of each drawer?
- auth:1 (Approver with no smartphone: let people work until they first approve): Question: May an approver work until their first approval before the authenticator app is required (a permission and legal choice)?
- auth:S1 (Turning the authenticator on: "start tomorrow / next sign-in"): Question: When the owner turns on the approval app, should it start immediately, tomorrow, or at each person's next sign-in?
- perm:7 (Auditor and the audit log): Question: Should the Auditor be able to read the who-did-what (audit) log?
- b2:B2-6 (Licence form: retention-year defaults 5/6/10): Question: What are the legal minimum retention years for each record type, so they can be shown as defaults?
- v2:9 (Regulatory profile: reviewed Punjab rule set): Question: Who confirms the Punjab rule set after legal review? (Same as b2:B2-1.)
- v1:8 (Statements longer than 92 days): Question: Do owners need a full tax-year (yearly) statement, which means raising the 92-day limit?
- money:8 (Inventory-page money format (inventory/page.tsx:2015)): Left out only because the Inventory page topic belongs to PR 2412; not an owner question.
- perm:17 (Which sop grants for the pharmacist-and-cashier role): Small decision with a safe default (sop:complete, sop:verify as written); kept in pack 08.

## Kept although a listed PR number appears in the row

- perm:4: names PR 2413 only "if it widens reports:financial; otherwise none"; the fix does not widen it (pack 03).
- perm:10 / auth:S8: column says "none (2392 edits counter console files: file clash risk)"; kept but limited to counter/page.tsx and counter-search-results.tsx, no edit to counter-console.tsx (pack 07).
- trade:M1: "none (2402 is visual reports, not this rule)" (pack 06).
- trade:B4: "none (2395 touches same function, not this message)"; PIN reason left out (pack 05).
- trade:C14: "none (2402 is reports visuals)"; threshold left out (pack 06).
- trade:C15: "2412 is inventory wording only, not these" (packs 05, 06, 07).
- v1:6: "none (2412 is inventory value only)" (pack 02).
- perm:20: names dashboard rebuild PRs 2390 and 2437, which are not on the exclusion list (packs 09 and 12).
- perm:19, perm:7 (panel): touch shared workspace pages (team, hr, audit log); kept as pharmacy-workspace fixes, flagged against the "agency / general workspace" rule (packs 08 and 12).
- code:C-01, C-02, C-06, C-23, C-25, C-29, C-31: column says "none"; counter-console.tsx is also edited by PRs 2392 and 2424 per the code-audit note, so expect merge conflicts (packs 05 and 07).

## Not packed: verdict FIXED with a residual (not an OPEN row)

- auth:7 (FIXED; three PIN-only strings in pharmacy-sub-roles.ts, one in the settings section, one in purchasing/_lib/console.ts:148)
- stock:S21 (FIXED; residual "N sealed + M loose" at inventory/page.tsx:1074)
- stock:S18 (FIXED; Inventory-page transfer form still shows the generic error, covered by stock:S13 in pack 08)
- perm:13 (FIXED for access; ids still shown, tracked under perm:12)
- v1:S1 (FIXED; "Dates use UTC" sentence at plain-language.ts:623 remains)
- v3:V3-03 (FIXED; jargon labels remain in src/lib/pharmacy/onboarding.ts)
- trade:C6 (FIXED; "workspace administrator" wording at day-close-console.tsx:125 is packed under trade:C15 in pack 06)
- code:C-02 prepaid page and v3:V3-09 Day-close/provider-refunds parts are already fixed in code

## Check: no source file owned by two packs

Result: PASS (checked by script on the generated pack files, not by eye).
- 128 distinct files are listed under "Files this pack owns" across the 12 packs; none appears in two packs (compared by file name, or by the last three path parts for generic names such as page.tsx, route.ts, console.ts).
- Every file named on an "Edits:" line is in its own pack's owned list.
- Every file path named anywhere in a pack's evidence text, note or fix (not only the owned list) is either owned by that same pack or owned by no pack; zero are owned by another pack. To get there, a few context-only path mentions were trimmed from evidence quotes (the quoted parts are still verbatim; only the unrelated clause was dropped).
- Paths cited in the input without a directory (for example `counter-messages.ts`, `gs1-datamatrix.ts`, `transfer-card.tsx`, `sales.ts`) are written as cited; the worker locates them by name. Bare mentions such as `page.tsx:56-57` carry no directory and always sit in the same item as the full path they belong to.
- Database migration: only pack 08 (a data backfill for the pharmacist-and-cashier role, no schema change). Pack 08 is marked MIGRATION. All other migration-needing rows (code-audit C-34, C-36, stock S07, trade C11) are excluded for owner decisions.
