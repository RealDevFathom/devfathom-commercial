# perm lane: roles and permissions (findings only)

Tester lane `perm`. Workspace "Fathom Pharmacy E2E", dev server http://pharmacy-counter-e2e.localhost:3100, commit ccae7a7.
All menus recorded at 1440x900 light by opening each menu with a click and reading the entries. I only read and navigated.

NOTE ON THE RUN: the dev server was killed by the machine's memory limit at about 00:08 UTC and replaced by a production build at 00:15 UTC. The menu table below was recorded at about 00:05 UTC and re-checked on the production build for owner, cashier, manager and finance (identical). Everything else in this file was captured on the production build after 00:15 UTC.

## 1. Role x menu (what the top menu shows), 1440x900 light

Every role lands on /dashboard after sign-in. Everyone also has: logo link (/dashboard), "Search workspace", theme switch, Notifications, account menu.

| Role (grants in the database) | Page title on /dashboard | Top menu, left to right (menus in brackets) |
|---|---|---|
| owner (workspace Admin; pharmacy:*, pharmacy:safety, reports, sop) | Owner command centre | Dashboard; Sell [Counter, Day close, Khata, Loyalty points, Marketing & growth]; Dispense [Prescriptions, Substitution, Controlled register, Procedures]; Stock [Inventory, Medicine catalog]; Purchasing; Reports [Reports & Insights, Cameras, Insights(/team/stats)]; Audit log: who did what (/audit-logs); Finance (/pharmacy/finance); Settings [Onboarding(/pharmacy), Regulatory profile, Branch assignments, Printer settings, Counter computers, Your PIN, Organization, Settings]; More [Team, HR] |
| owner-operator (Staff) | Owner command centre | Dashboard; Sell [Counter, Day close]; Dispense [Pharmacist queue, Prescriptions, Substitution, Controlled register, Procedures]; Stock [Inventory, Medicine catalog]; Purchasing; Reports & Insights; Settings [Your PIN, Settings]; Team |
| pharmacist (Staff) | Pharmacist home | Dashboard; Sell [Counter, Day close]; Dispense [Pharmacist queue, Prescriptions, Substitution, Procedures]; Medicine catalog; Settings [Your PIN, Settings]; Team |
| manager (Staff) | Your work today | Dashboard; Day close; Procedures; Inventory; Purchasing; Reports & Insights; Settings [Your PIN, Settings]; Team |
| cashier (Staff) | Your work today | Dashboard; Counter; Procedures; Settings [Your PIN, Settings]; Team |
| pharmacist-cashier (Staff) | Pharmacist home | Dashboard; Sell [Counter, Day close]; Dispense [Pharmacist queue, Prescriptions, Substitution]; Medicine catalog; Settings [Your PIN, Settings]; Team |
| procurement (Staff) | Your work today | Dashboard; Procedures; Purchasing; Settings [Your PIN, Settings]; Team |
| inventory (Staff) | Your work today | Dashboard; Procedures; Inventory; Settings [Your PIN, Settings]; Team |
| finance (Staff) | Owner command centre | Dashboard; Reports & Insights; Settings [Your PIN, Settings]; Team |
| auditor (Staff) | Owner command centre | Dashboard; Reports & Insights; Settings [Your PIN, Settings]; Team |
| cashier2 (Staff, Johar Town only) | Your work today | same as cashier |

hrefs: Counter /pharmacy/counter; Day close /pharmacy/counter/close; Khata /pharmacy/khata; Loyalty points /pharmacy/loyalty; Marketing & growth /pharmacy/marketing; Pharmacist queue /pharmacy/pharmacist-queue; Prescriptions /pharmacy/prescriptions; Substitution /pharmacy/substitution; Controlled register /pharmacy/controlled-register; Procedures /pharmacy/sop; Inventory /pharmacy/inventory; Medicine catalog /pharmacy/medicines; Purchasing /pharmacy/purchasing; Reports & Insights /pharmacy/reports; Cameras /pharmacy/cameras; Regulatory profile /pharmacy/regulatory; Branch assignments /pharmacy/settings/branches; Printer settings /pharmacy/settings/printers; Counter computers /pharmacy/settings/counters; Your PIN /pharmacy/settings/pin; Organization /organization; Settings /settings; Team /team; HR /hr.

Mobile drawer, 375x812 light (cashier and manager): same entries as the desktop menu, grouped under headings. Cashier: Dashboard; SELL Counter; DISPENSE Procedures; SETTINGS Your PIN, Settings; MORE Team. Manager: Dashboard; SELL Day close; DISPENSE Procedures; STOCK Inventory; BUY Purchasing; REPORTS Reports & Insights; SETTINGS Your PIN, Settings; MORE Team. Every row 44px high, "Close menu" 44x44, the drawer opens with Enter, keeps Tab inside it, closes with Escape and returns focus to "Open menu". No difference found. (A cashier's "Procedures" sits under the heading DISPENSE on the phone; on desktop it is a plain entry.)

Account menu (every role): name, email, "Workspace role: Admin|Staff", Profile, Switch organization, Sign out.

## 2. Role x route matrix (67 routes, 1440x900 light, production build)

How to read: `ok` full page; `ok!` full page that the role's menu hides (opened by typing the address); `RO` read-only page with a plain "only the owner/administrator can change this" line; `NO` a no-permission panel; `NO+form` the working form is drawn and a refusal sentence sits under it; `form` an empty working form with no refusal and no data (nothing is said about access); `hub` a list of links only; `till` the whole counter screen is drawn although the role cannot sell (search is refused only after typing); `shop` the customer-order storefront only (no staff queue); `→` redirect; `404` the plain "Page not found" page. `/p` = `/pharmacy`. Columns: owner, owner-operator, pharmacist, manager, cashier, pharmacist-cashier, procurement, inventory, finance, auditor.

| Route | own | own-op | pharm | mgr | cash | ph-cash | proc | inv | fin | aud |
|---|---|---|---|---|---|---|---|---|---|---|
| /p | ok | →/dashboard | →/p/pharmacist-queue | →/dashboard | →/p/counter | →/p/pharmacist-queue | →/dashboard | →/dashboard | →/dashboard | →/dashboard |
| /p/accounts | hub | hub | hub | hub | hub | hub | hub | hub | hub | hub |
| /p/accounts/account-activity-bridge | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/account-code-reference | ok | ok | NO | NO | NO | NO | NO | NO | ok | NO |
| /p/accounts/ap-aging | ok | form | form | form | form | form | form | form | form | form |
| /p/accounts/balance-sheet | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/cash-flow | ok | form | form | form | form | form | form | form | form | form |
| /p/accounts/cheque-maturity | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/fiscal-exceptions | ok | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form |
| /p/accounts/general-journal | ok | form | form | form | form | form | form | form | form | form |
| /p/accounts/journal-entry-lookup | ok | form | form | form | form | form | form | form | form | form |
| /p/accounts/journal-evidence-export | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/liquidity-kpi | ok | form | form | form | form | form | form | form | form | form |
| /p/accounts/profit-loss | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/provider-refunds | ok | form | NO | form | NO | NO | NO | form | form | form |
| /p/accounts/tax-profile-review | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/accounts/trial-balance-control | ok | form | form | form | form | form | form | form | form | form |
| /p/cameras | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/controlled-register | ok | ok | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/counter | ok | ok | ok | till | ok | ok | till | till | till | till |
| /p/counter/close | ok | ok | ok | ok | NO | ok | NO | NO | NO | NO |
| /p/finance | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/inventory | ok | ok | ok! | ok | ok! | ok! | ok! | ok | ok! | ok! |
| /p/inventory/drap-recalls | ok | ok | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/inventory/expiry | ok | ok | ok! | ok | ok! | ok! | ok! | ok | ok! | ok! |
| /p/inventory/import | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/inventory/imports | ok | ok | ok! | ok | ok! | ok! | ok! | ok | ok! | ok! |
| /p/inventory/labels | ok | ok | NO | ok | NO | NO | NO | ok | NO | NO |
| /p/inventory/transfers | ok | ok | NO | ok | NO | NO | NO | ok | NO | NO |
| /p/khata | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/loyalty | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/loyalty/prepaid | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/marketing | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/medicines | ok | ok | ok | NO | NO | ok | NO | NO | NO | NO |
| /p/medicines/prices | ok | ok | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/medicines/staged | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/orders | ok | ok | ok | ok | ok | ok | shop | shop | shop | shop |
| /p/orders/refills | ok | ok | NO | ok | ok | ok | NO | NO | NO | NO |
| /p/pharmacist-queue | NO | ok | ok | NO | NO | ok | NO | NO | NO | NO |
| /p/prescriptions | ok | ok | ok | NO | NO | ok | NO | NO | NO | NO |
| /p/purchasing | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/purchasing/orders | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/purchasing/price-lists | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/purchasing/receiving | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/purchasing/reorder | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/purchasing/returns | ok | ok | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/purchasing/suppliers | ok | ok | NO | ok | NO | NO | ok | NO | NO | NO |
| /p/regulatory | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/regulatory/fbr-tier-1 | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/reports | ok | ok | NO | NO | NO | NO | NO | NO | ok | ok |
| /p/reports/branch-comparison | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/reports/repeat-purchasing | ok | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form | NO+form |
| /p/reports/replenishment | ok | ok | NO | ok | NO | NO | NO | NO | ok | ok |
| /p/reports/supplier-credit-follow-up | ok | ok | NO | NO | NO | NO | NO | NO | ok | NO |
| /p/settings/branches | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/settings/cameras/privacy | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/settings/counters | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/settings/data-export | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/settings/one-pharmacist-per-shift | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/settings/pharmacist-check | ok | RO | RO | RO | RO | RO | RO | RO | RO | RO |
| /p/settings/pin | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| /p/settings/printers | ok | RO | RO | RO | RO | RO | RO | RO | RO | RO |
| /p/settings/provider-refunds | ok | NO | NO | NO | NO | NO | NO | NO | NO | NO |
| /p/sop | ok | ok | ok | ok | ok | NO | ok | ok | NO | NO |
| /p/substitution | ok | ok | ok | NO | NO | ok | NO | NO | NO | NO |
| /p/does-not-exist | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 | 404 |
| /dashboard | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |

Notes on the matrix
- No blank page, endless spinner or raw stack trace was found on any of the 670 role x route loads. Every page had exactly one h1 and no sideways page scroll at 1440.
- `/pharmacy/does-not-exist` gives a proper "Page not found" page (HTTP status is 200, not 404).
- Outside `/pharmacy`: `/audit-logs`, `/hr`, `/team/stats` silently send every non-owner to `/dashboard` (no message). `/organization` shows non-owners "Access unavailable: You do not have permission for this action. Ask a workspace administrator to grant you organization access." `/settings` shows every role only their own profile, password, two-factor, authenticator, sign-ins and appearance.
- Finance role cut off from Finance and the accounts pages: known, PR 2413 (one line as asked). The Owner / Operator role (Staff) gets the same refusals on Finance, Khata, Loyalty, Marketing, Regulatory profile, Branch assignments, Counter computers, data export and Import opening stock; its menu does not offer them.
- Day close for Pharmacist and Pharmacist-and-cashier (assigned to Gulberg only) lists both branches. The Role access panel calls that grant "Close the day for every branch", so this matches the description.
- Clinical data across branches: known, PR 2419; not tested further.
- The dashboard page title reads "Owner command centre" for Finance, Auditor and Owner / Operator. Dashboard content is being rebuilt (PR 2390, 2437), so this is not listed as a finding.

## 3. Branch scoping (cashier = Gulberg only, cashier2 = Johar Town only, procurement = Gulberg only)

| Screen | What an unassigned branch got |
|---|---|
| Counter | Other branch is not offered. Typing `?branchId=<other>` gives "Counter unavailable: This branch could not be verified for your account. Restore branch access before opening a saved payment." No other-branch data. |
| Khata | Owner only; cashiers are refused whatever the address says. |
| Inventory (by address) | Opens on the user's own branch; a requested other branch is ignored without a word (the Expiry board does say "The requested branch is not one of your inventory branches, so this board shows Johar Town QA Branch instead."). The other branch is named only as a transfer destination. |
| Customer orders | FINDING: opens on the first branch in the list, not the user's own; other-branch stock counts and prices are shown. See findings 1 and 2. |
| Refill program | FINDING: dead end for cashier2. See finding 1. |
| Goods in (procurement) | FINDING: offers the unassigned branch, then shows a load failure. See finding 9. |
| Procedures, Printer settings, Shelf labels, Expiry board, Dashboard, Team | Own branch only. |
| Accounts > Cash flow (by address) | Lists both branch names to a cashier before any check (no figures). See finding 14. |

---

# Findings

Severity counts: BLOCKS A SALE OR A LEGAL DUTY 1; WRONG MONEY OR STOCK 0; CONFUSES 16; COSMETIC 3 (20 findings).
All screenshots are in screenshots/. Every finding below was reproduced on at least two fresh page loads on the production build.

### 1. A cashier who works only at the second branch cannot open the Refill program at all
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: cashier2 (assigned only to Johar Town QA Branch), /pharmacy/orders/refills, 1440x900 light
- Steps: 1. Sign in as qa.cashier2. 2. Open Counter > Customer orders > Refill program (or type /pharmacy/orders/refills).
- What happened: the page shows only "Your role cannot manage refill subscriptions at this branch. Ask the owner for the customer orders permission and a branch assignment." There is no branch picker, so the cashier cannot move to their own branch. Adding `?branch=branch_qa_second` to the address changes nothing. The cashier has the customer orders permission and a branch assignment; the screen simply opened on Gulberg (the first branch in the list) and refused that.
- The same thing happens to a Gulberg-only cashier who picks "Johar Town QA Branch" in the Branch picker on this page: the whole page is replaced by that sentence, the picker is gone, and only a reload brings it back.
- Should be: open on a branch the person is assigned to, and offer only those branches.
- Screenshots: perm-cashier2-refills-dead-end-1440-light.png, perm-cashier-refills-branch-other-branch-1440-light.png
- Likely file and line: src/components/pharmacy/refill-program-console.tsx:104 (default is `branches[0]`) and :148 (the refusal replaces the picker) (CONFIRMED by reading the code)
- Reproduced twice: yes

### 2. Customer orders opens on another branch and shows that branch's stock and prices
- Severity: CONFUSES (other-branch data shown)
- Role, screen: cashier2 (Johar Town only) and cashier (Gulberg only), /pharmacy/orders, 1440x900 light. Also procurement, inventory, finance, auditor by typing the address.
- Steps: 1. Sign in as qa.cashier2. 2. Counter > Customer orders.
- What happened: "Fulfilling branch" is pre-set to "Gulberg Counter E2E · Lahore", a branch this cashier is not assigned to, and the catalogue shows Gulberg's stock and prices ("Fathomcof E2E, 3 PACKS, PKR 180.00", "Fathomol, 0 PACKS, PKR 250.00"). The staff parts of the page are missing with no explanation: no "Customer app requests" card, no "Ordering for customer" picker, and the queue is titled "Your orders" as if the cashier were a customer. Only after the cashier changes Fulfilling branch to Johar Town do "Ordering for customer" and "Branch fulfilment queue" appear.
- For the Gulberg cashier both pickers offer "Johar Town QA Branch". Picking it in the "Branch" picker of "Customer app requests" makes that whole card disappear without a message (the server answered "forbidden"); picking it under "Fulfilling branch" switches the catalogue to the other branch.
- Should be: start on the person's own branch; do not offer or show branches they are not assigned to, or say plainly "you are not assigned to this branch".
- Screenshots: perm-cashier2-orders-opens-on-other-branch-1440-light.png, perm-cashier-orders-branch-other-branch-1440-light.png, perm-cashier-orders-fulfillingbranch-other-branch-1440-light.png, perm-auditor-orders-by-address-1440-light.png
- Likely file and line: src/components/pharmacy/customer-ordering-console.tsx:224 (`selectedBranchId || branches[0]`) (CONFIRMED by reading the code)
- Reproduced twice: yes
- Not tested: whether "Place order" for the other branch is accepted (that would change data).

### 3. Manager is shown "Reports & Insights" in the menu, is told managers get reports, and is then refused
- Severity: CONFUSES
- Role, screen: manager, /pharmacy/reports, 1440x900 light (and the phone drawer)
- Steps: 1. Sign in as qa.manager. 2. Click "Reports & Insights" in the top menu.
- What happened: "Reports unavailable: You need the operational reports permission to view pharmacy reports. Ask your workspace administrator to grant it." Three other places say the opposite: the menu offers the entry; the manager's dashboard says "Owner reports stay with the owner and managers."; and Team > Role access > Manager lists, under "Manage their branches" (ticked), "Read the Reports centre, replenishment report, daily work pack and supplier list for their branches" and "Save their Reports centre dashboard layout". The Replenishment report itself (/pharmacy/reports/replenishment) does open for the manager, but the only link to it is on the refused page.
- Should be: either the manager gets the Reports centre for their branches, or the menu entry, the dashboard sentence and the role description are removed.
- Screenshots: perm-manager-reports-menu-entry-refused-1440-light.png, perm-manager-dashboard-says-reports-for-managers-1440-light.png, perm-owner-role-panel-manager-reads-reports-centre-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/page.tsx:113-121 (page lock asks only for `reports:operational`) (CONFIRMED by reading the code); menu entry src/components/layout/sidebar.tsx:409-417; description src/lib/abac/pharmacy-sub-roles.ts:546; dashboard sentence src/app/(app)/dashboard/pharmacy-staff-home.tsx:32
- Reproduced twice: yes

### 4. Purchasing tab "Returns & claims" is always shown but refuses Manager and Procurement
- Severity: CONFUSES
- Role, screen: manager, procurement; /pharmacy/purchasing > "Returns & claims" tab; 1440x900 light
- Steps: 1. Sign in as qa.procurement (or qa.manager). 2. Purchasing. 3. Click the tab "Returns & claims" (also the card "Returns & claims" on the overview).
- What happened: "You do not have purchasing access: Supplier returns, debit notes and supplier credit need both the procurement capability and financial report access. Ask a workspace administrator to add financial report access to your role. Nothing on this page has been hidden because of missing data — the surface itself is closed to your role." The title is wrong (they do have purchasing access; they are on a purchasing tab), and "procurement capability" and "surface" are not shop words.
- Should be: hide the tab for people who cannot use it, or name the real reason in the title.
- Screenshots: perm-procurement-returns-tab-refused-1440-light.png, perm-manager-returns-tab-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/_lib/console.ts:31 (tab listed for everyone) (CONFIRMED); src/app/(app)/pharmacy/purchasing/returns/page.tsx:111-121 (GUESS, from the code-reading note)
- Reproduced twice: yes

### 5. Inventory page shows links and forms that the server refuses for the role looking at it
- Severity: CONFUSES
- Role, screen: manager, inventory (from their menu); /pharmacy/inventory; 1440x900 light
- Steps: 1. Sign in as qa.inventory or qa.manager. 2. Inventory. 3. Click "Import opening stock" at the top. 4. Go back, scroll to "Recalls and quarantine", click "Review DRAP recall alerts".
- What happened: step 3 gives "Owner access required: A workspace administrator with Pharmacy Inventory enabled must import opening stock." Step 4 gives "Recall review permission required: Ask your administrator for pharmacy safety access." On the same card the form "Issue recall and block stock" is enabled for both roles, although the server keeps recalls for people with the safety permission (createRecall is on the safety gate in the code; I did not submit it).
- Should be: do not show an entry the role cannot use, or grey it with one line saying who can.
- Screenshots: perm-manager-inventory-links-to-refusals-1440-light.png, perm-manager-import-link-refused-1440-light.png, perm-manager-recall-link-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:670 and :740 (import link), :1492 (DRAP link) (CONFIRMED); src/server/routers/pharmacy-inventory.ts:2013 (`createRecall: regulatory`) (CONFIRMED)
- Reproduced twice: yes

### 6. Reports button "Repeat purchasing" is shown to Finance, Auditor and Owner / Operator and refuses all three
- Severity: CONFUSES
- Role, screen: finance, auditor, owner-operator; /pharmacy/reports > "Repeat purchasing"; 1440x900 light
- Steps: 1. Sign in as qa.auditor. 2. Reports & Insights. 3. Click "Repeat purchasing" at the top.
- What happened: the report's whole filter form is drawn, then under it "Repeat report unavailable: Owner financial-report access, an enabled pharmacy reports module and an authorized active branch are required. Contact your workspace administrator."
- Should be: hide the button for readers who are not the owner, or show a plain refusal instead of a working-looking form.
- Screenshots: perm-auditor-repeat-purchasing-link-refused-1440-light.png, perm-finance-repeat-purchasing-link-refused-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/reports/page.tsx:526-531 (button for every reader); src/server/routers/pharmacy-reports.ts:291-292 ("Owner access is required.") (CONFIRMED)
- Reproduced twice: yes

### 7. The Auditor has no audit log
- Severity: CONFUSES
- Role, screen: auditor, /audit-logs, 1440x900 light
- Steps: 1. Sign in as qa.auditor. 2. Look for "Audit log: who did what" (only the owner's menu has it). 3. Type /audit-logs.
- What happened: the page jumps to the dashboard with no message. The Auditor role holds one grant ("Use operational reports") and can read Reports and Replenishment only. A person named Auditor cannot see who did what.
- Should be: decide whether the Auditor reads the audit log; if not, say so on a refusal panel rather than bouncing silently. The same silent bounce happens for /hr and /team/stats for every non-owner.
- Screenshot: perm-auditor-audit-log-sends-to-dashboard-1440-light.png
- Likely file and line: src/app/(app)/audit-logs/page.tsx:18 (`redirect('/dashboard')`) (CONFIRMED)
- Reproduced twice: yes

### 8. Any member with a branch can open Inventory and the Expiry board by typing the address, with every stock form switched on
- Severity: CONFUSES (stock data shown to roles whose menu hides it; forms the server will refuse)
- Role, screen: cashier, pharmacist, pharmacist-cashier, procurement, finance, auditor; /pharmacy/inventory and /pharmacy/inventory/expiry; 1440x900 light
- Steps: 1. Sign in as qa.cashier (or qa.auditor). 2. Type /pharmacy/inventory.
- What happened: the full Inventory page for the person's branch: available units, every lot with medicine, batch number, supplier name, expiry and location. These controls are enabled for the cashier: 26 "Break pack" buttons, "Freeze count scope", "Co-authorize variance", "Record write-off" (with witness PIN box), "Allocate transfer" (to the other branch), "Issue recall and block stock", "Refresh signals". On the Expiry board the Auditor has "Draft return claim", "Draft supplier return" and "Quarantine units" enabled for each lot. I stopped at "the control is enabled" and submitted nothing. Reading the code, the server keeps all of these for people with the stock permission (so they would be refused after the person has filled the form). At the same time /pharmacy/inventory/labels and /pharmacy/inventory/transfers do refuse these roles ("Permission required: Ask a workspace administrator for pharmacy inventory access."), so the rule is not the same from one inventory screen to the next.
- Should be: the same refusal panel as Labels and Transfers, or a clearly read-only stock list without the forms.
- Screenshots: perm-cashier-inventory-by-address-1440-light.png, perm-cashier-inventory-write-forms-offered-1440-light.png, perm-auditor-inventory-by-address-write-forms-1440-light.png, perm-auditor-expiry-board-by-address-1440-light.png, perm-procurement-inventory-by-address-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/page.tsx:211-266 (only the module and a branch assignment are checked; only two blocks use `canControlInventory`, :893 and :1121) (CONFIRMED); server gates src/server/routers/pharmacy-inventory.ts:150, :1499, :1700, :1784, :3177 (CONFIRMED)
- Reproduced twice: yes

### 9. Goods in offers Procurement a branch they are not assigned to, then shows a load failure
- Severity: CONFUSES
- Role, screen: procurement (Gulberg only), /pharmacy/purchasing/receiving, 1440x900 light
- Steps: 1. Sign in as qa.procurement. 2. Purchasing > Goods in. 3. "Choose a branch" offers Gulberg Counter E2E and Johar Town QA Branch; click Johar Town.
- What happened: "This surface could not load. Receipts for this branch could not be read. This read failure does not confirm or undo earlier changes. Check their outcomes before retrying. No data was changed. [Try again]". It reads like a fault; the real reason is that the person is not assigned to that branch. "Try again" cannot help. The Reorder tab on the same console does it properly: "Reordering for Gulberg Counter E2E — the only branch you are assigned to."
- Should be: offer only assigned branches (as Reorder does), or say "You are not assigned to this branch".
- Screenshots: perm-procurement-goods-in-offers-unassigned-branch-1440-light.png, perm-procurement-goods-in-other-branch-error-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx (branch chooser lists every active branch) (GUESS); message in src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx:144
- Reproduced twice: yes

### 10. The counter opens as a working till for people who cannot sell
- Severity: CONFUSES (missing no-permission state)
- Role, screen: procurement, inventory (checked by typing); manager, finance, auditor (screen seen, typing not tried); /pharmacy/counter; 1440x900 light
- Steps: 1. Sign in as qa.procurement. 2. Type /pharmacy/counter. 3. Type "Fathom" in the search box (do not press Enter).
- What happened: the whole counter is drawn: branch, "Start a bill", Open bills, Returns, Customer orders, Voucher, Discount, Hold, Resume, Void. The only hint is a small grey line "Payments are taken by counter staff." After typing, a red line says "You do not have permission for this action." with the buttons "Retry search" and "Capture as unfulfilled demand". Retrying can never work.
- Should be: one panel on arrival: "You do not have counter access. Ask the owner."
- Screenshots: perm-procurement-counter-opens-without-counter-access-1440-light.png, perm-auditor-counter-by-address-1440-light.png
- Likely file and line: src/components/pharmacy/counter/counter-console.tsx:1790 (the hint line); the page has no access gate, src/app/(app)/pharmacy/counter/page.tsx (GUESS)
- Reproduced twice: yes (procurement twice, inventory once)

### 11. Notifications panel does not close with Escape or by clicking the page
- Severity: CONFUSES (accessibility basics; design contract section 9 "Dialogs and drawers trap/restore focus and close with Escape", section 6 "menus close on Escape, outside press")
- Role, screen: every role, bell in the top bar on every page; 1440x900 and 375x812, light
- Steps: 1. Sign in as anyone. 2. Tab to the bell, press Enter (or click it). 3. Press Escape. 4. Click anywhere on the page below the top bar.
- What happened: the panel stays open after Escape and after a click on the page; it closes only by clicking the bell again or clicking inside the top bar. While open it covers the right end of the menu row (the "More" menu at 1440). Keyboard focus is not moved into the panel and Tab walks past it. The panel has no role or name for a screen reader. The bell is 36x36 px while its neighbours are 44x44.
- Should be: close on Escape and on any outside click, move focus in and give it back, 44px target.
- Screenshots: perm-owner-notifications-stay-open-1440-light.png, perm-cashier-notifications-stay-open-375-light.png
- Likely file and line: src/components/layout/topbar.tsx:719-734 (hand-built toggle; the click-catcher `fixed inset-0` measures only the 75px top bar, 1394x75 at 1440 and 375x75 on the phone, because it sits inside the blurred top bar; no Escape handler) (CONFIRMED by reading the code and by measuring)
- Reproduced twice: yes (owner and cashier, both sizes)

### 12. Refusal messages use permission keys, role codes and system words
- Severity: CONFUSES
- Screens and exact wording (role that saw it):
  - /pharmacy/accounts/fiscal-exceptions (every non-owner): a field labelled "Active branch ID" with the hint "Use the branch ID from your workspace administrator", then "Evidence unavailable: Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required." Also "OFF disables integration; SANDBOX is non-production."
  - /pharmacy/finance (owner): "give that role the permission “Give discounts without manager approval” (pharmacy:discount) in a custom role". A permission key is printed, and the Role access panel calls the same thing "Give discounts" and lets the owner tick it on a ready-made role.
  - /pharmacy/reports/replenishment (manager, auditor): a status chip that says "REDACTED" above "Operational evidence is available. Planning requires financial report access; monetary results are withheld."
  - Purchasing tabs, Pharmacist queue, Prescriptions, Substitution, Controlled register (seven or more screens): "Nothing here failed to load — the surface itself is closed to your role." and "restricted to users with the procurement capability" / "users holding the dispensing permission".
  - /pharmacy/khata, /pharmacy/loyalty (non-owners): "An authorized owner and the Pharmacy counter package are required." / "…Pharmacy CRM package are required." with a link "Reset selection and retry" that leads back to the same refusal.
  - /pharmacy/pharmacist-queue (OWNER): "You do not have pharmacist review access … Ask a workspace administrator to add it to your role." The owner is the workspace administrator, and the Role access panel tells the owner "Another owner must edit this role because you hold it yourself."
  - /pharmacy/inventory/imports (any member): each row prints "Source: cmx3xccc600137y7dwpfdknbt | Import batch: cmx3xccca00147y7dqkxvn4y7 | Source row: 1 | Row ID: cmx3xcceu00157y7d58vzgkjg".
  - /pharmacy/medicines (cashier): "A workspace administrator must upload source files, inspect provenance, and publish reference assertions."
- Should be: one plain sentence: what you cannot open and who to ask.
- Screenshots: perm-cashier-fiscal-exceptions-technical-1440-light.png, perm-owner-finance-shows-permission-key-1440-light.png, perm-manager-replenishment-redacted-word-1440-light.png, perm-cashier-khata-refusal-dead-end-1440-light.png, perm-owner-pharmacist-queue-refused-for-owner-1440-light.png, perm-cashier-imported-stock-internal-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/accounts/fiscal-exceptions/query.ts:48 (CONFIRMED); src/app/(app)/pharmacy/khata/page.tsx:145-154 (CONFIRMED); src/app/(app)/pharmacy/purchasing/_components/console-chrome.tsx (the "surface" sentence) (CONFIRMED); the rest (GUESS: each page's own file)
- Reproduced twice: yes (sweep plus a second load of each)

### 13. "Imported stock" lists the whole workspace's import rows to any signed-in member
- Severity: CONFUSES
- Role, screen: every role including cashier and auditor; /pharmacy/inventory/imports; 1440x900 light
- Steps: 1. Sign in as qa.cashier. 2. Type /pharmacy/inventory/imports (it is also the "Imported stock references" link on Inventory).
- What happened: "IMPORTED MEDICINE ROWS 300 — All retained import reference rows in this workspace", searchable and paged; the page also opens for the Johar-only cashier. Each row carries internal record ids (see finding 12). The sister page "Import opening stock" correctly says "Owner access required".
- Should be: owner and stock roles only, without the internal ids.
- Screenshot: perm-cashier-imported-stock-internal-ids-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/inventory/imports/page.tsx; src/…/imported-stock.ts:31-57 (GUESS, from the code-reading note)
- Reproduced twice: yes

### 14. Accounts pages opened by address show a working form instead of "no access"
- Severity: CONFUSES (reached only by typing the address or from the Accounts list; no figures are shown)
- Role, screen: every non-owner role; /pharmacy/accounts and the pages under it; 1440x900 light
- What happened: /pharmacy/accounts lists 15 report links to a cashier ("Each page checks your access when it opens"); every one then refuses or shows an empty form. Supplier expense invoice aging, General journal vouchers, Journal entry lookup, Posted cash coverage and Trial-balance control draw their full form with an empty "Choose a branch" picker and the line "The branch selection narrows the request; it does not grant access to that branch." Nothing says the person has no access. Cash flow lists both branch names ("Gulberg Counter E2E", "Johar Town QA Branch") to a cashier assigned to one. Card provider refunds shows a bare branch picker to inventory, finance, auditor, manager and owner-operator.
- Should be: one refusal panel, the same as Balance sheet shows ("Permission required").
- Screenshots: perm-cashier-accounts-hub-links-all-refuse-1440-light.png, perm-cashier-journal-lookup-form-no-refusal-1440-light.png, perm-cashier-cash-flow-lists-other-branch-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/accounts/cash-flow/page.tsx:60 (branch names read before the access check; from the code-reading note) (GUESS for the others)
- Reproduced twice: yes

### 15. Manager holds "Handle customer orders" but has no way to reach Customer orders
- Severity: CONFUSES
- Role, screen: manager, top menu, 1440x900 light and phone drawer
- What happened: Customer orders opens only from the Counter (the "Customer orders" button there). The manager's menu has no Counter and no Customer orders entry. Typing /pharmacy/orders gives the manager the full order desk and Refill program for both branches. So the grant works but nothing leads to it.
- Should be: a menu entry for roles that hold the grant without the Counter.
- Screenshot: none (it is an absence; the manager's menu is in the table in section 1)
- Likely file and line: src/components/layout/sidebar.tsx:373-380 (Customer orders is only an `activePrefixes` of Counter) (CONFIRMED)
- Reproduced twice: yes

### 16. Role access panel says one thing, the screens another
- Severity: CONFUSES
- Role, screen: owner, Team > Role access, 1440x900 light. The panel is otherwise accurate and unusually detailed; these are the mismatches I could see:
  - Manager and reports: see finding 3.
  - Owner: "Record prescriptions", "Dispense prescriptions" and "Give discounts" are not ticked for the Owner role, yet the Owner's menu shows Prescriptions and the Owner opens the full Prescriptions workspace (capture form, new patient). The access comes from being workspace Admin; the panel does not say what Admin adds on top of the role.
  - Cashier, "Take payment": "View khata accounts and statements, sign customers up for khata, record repayments…". The Khata screen refuses a cashier ("An authorized owner … required"). If khata for cashiers lives only inside the counter, the line should say so. (I did not sell, so I did not open khata from inside a bill.)
  - Finance page versus panel on discounts: see finding 12.
- Screenshots: perm-owner-role-panel-manager-reads-reports-centre-1440-light.png, perm-owner-prescriptions-1440-light.png, perm-cashier-khata-refusal-dead-end-1440-light.png
- Likely file and line: src/lib/abac/pharmacy-sub-roles.ts (descriptions), src/app/(app)/team/role-access-panel.tsx (GUESS)
- Reproduced twice: yes

### 17. "Pharmacist and cashier" (the one-person-shop role) has no Procedures
- Severity: CONFUSES
- Role, screen: pharmacist-cashier, menu and /pharmacy/sop, 1440x900 light
- What happened: Pharmacist, Cashier, Manager, Procurement and Inventory all have Procedures. The combined role has no menu entry, and the address gives "Procedures are not available to you: Your workspace or your role does not include pharmacy procedures. Ask a pharmacy administrator if you need them." The Role access panel agrees (not ticked), so this is how the ready-made role is built, but a single-handed shop then has nobody who can do the daily checklists except the owner.
- Screenshot: perm-pharmacist-cashier-procedures-by-address-1440-light.png
- Likely file and line: src/lib/vertical-catalog.ts:1088-1096 (the role is missing from the procedure grants list) (CONFIRMED)
- Reproduced twice: yes

### 18. The no-permission state is worded about thirty different ways
- Severity: COSMETIC (design contract section 7 "Empty, loading, and error states: explain what happened, what remains safe, and the next available action"; section 11 step 4 lists permission-denied as a state)
- Titles seen on refusal panels: "Permission required" (9 screens, with 8 different sentences under it); "You do not have purchasing access" (7 screens, also used for the financial-access refusal in finding 4); "You do not have controlled-register / pharmacist review / prescription / substitution access"; "This page is not available to you" (3); "Financial report access required" (2); "Reports unavailable"; "Report unavailable"; "Repeat report unavailable"; "Replenishment reports unavailable"; "Comparison unavailable"; "Projection unavailable"; "Evidence unavailable"; "Cameras unavailable"; "Day close unavailable"; "Counter unavailable"; "Prepaid console unavailable"; "Khata access required"; "Loyalty access required"; "Marketing access required"; "Owner access required"; "Recall review permission required"; "Price review permission required"; "Review permission required"; "Catalog administration permission required"; "Only the pharmacy owner can export all data"; "Only the pharmacy owner can open this"; "Procedures are not available to you"; "Access unavailable" (/organization); and three screens with a sentence and no title (Counter computers, Refill program, Provider refund account).
- Who to ask, as written: "a workspace administrator", "your workspace administrator", "your administrator", "an organization administrator", "the owner", "a workspace owner", "pharmacy owners", "a pharmacy administrator", "the owner or a manager with administrator access", "a pharmacist with catalogue review permission", "your DevFathom account manager". The owner is shown as "Workspace role: Admin" in the top bar and "ROLE Admin" / "Employee" on profile pages, while staff are "Staff" in the top bar.
- "Unavailable" is used both for "you are not allowed" and for "it failed to load" (for example "Replenishment reports unavailable: Report access, your session or source data is unavailable. Retry…" with a "Retry report access" button shown to a cashier who will never get in).
- Good examples already in the product to copy: Printer settings ("Only a workspace administrator can change printer settings. You can still print a test page."), Download my data ("Only the pharmacy owner can export all data… Ask the owner to download it.").
- Screenshot: the refusals above; no extra file.
- Likely file and line: each page's own file; shared wording lives in src/lib/pharmacy/plain-language.ts (GUESS)
- Reproduced twice: yes (text captured from all 670 loads)

### 19. Staff profile pages in a pharmacy show agency words
- Severity: COSMETIC
- Role, screen: cashier, manager; /team and /team/<person>; 1440x900 light
- What happened: the Team list says "16 team members across 1 departments." Each card has two small icon counters ("0", "0") with no visible label. A colleague's profile shows "FIRM", "Shared projects (0)", "Tasks you can see", "ROLE Employee" (the top bar calls the same thing "Staff"). A person's own profile shows "Personal stats · this week", "OPEN TASKS", "MEETINGS", "PUNCTUALITY", "Leave balances · Vacation / Sick / Remote", "Performance Notes". None of these mean anything at a pharmacy counter.
- What non-owners can see or change about other staff: name, pharmacy role, department, start date, status and "last active"; no email or phone of others; no edit, invite or role controls. Only the owner has "Role access" and "Add Member".
- Screenshots: perm-cashier-team-profile-agency-words-1440-light.png, perm-cashier-team-other-member-1440-light.png
- Likely file and line: src/app/(app)/team/[id]/member-detail-content.tsx:191 ("FIRM") and following; src/app/(app)/team/team-content.tsx (GUESS for the counters)
- Reproduced twice: yes

### 20. Small touch targets in the shell and on the dashboard at phone width
- Severity: COSMETIC (design contract section 6: controls at least 44px in touch-heavy contexts)
- Role, screen: owner and cashier, /dashboard, 375x812 light
- What happened: shell: Notifications 36x36, logo link 40x40 (the other top-bar buttons are 44x44). Owner dashboard: eight "Open report" links 79x20, "Edit dashboard" 142x32, "Draft POs per distributor" 204x32. The dashboard is being rebuilt (PR 2390, 2437); listed only so the sizes are carried over.
- Screenshot: perm-owner-dashboard-small-targets-375-light.png
- Likely file and line: src/components/layout/topbar.tsx (bell `h-9 w-9`) (CONFIRMED for the bell); dashboard cards (GUESS)
- Reproduced twice: yes

## Accessibility basics on /dashboard (owner and cashier, 1440x900 and 375x812, light): what passed
- One h1 on each ("Owner command centre", "Your work today"); headings in order (h1 then h2).
- First Tab stop is "Skip to content"; Enter moves focus to the main area (visible ring) on /dashboard, /pharmacy/sop and /team.
- Tab order: skip link, logo, search, theme, bell, account, menu row left to right, then page content top to bottom. Owner 29 stops at 1440, cashier 12. No stop without a name; no stop off screen; every stop shows the 3px focus ring.
- Top menus open with Enter and Space, Tab goes into the open menu, Escape closes it and returns focus to the menu button. The account menu opens with Enter, focus lands on "Profile", Escape closes it.
- Phone: "Open menu" 44x44; the drawer opens with Enter, keeps focus inside, closes with Escape, focus returns.
- Failed: the Notifications panel (finding 11) and the target sizes (finding 20). The theme switch is not in the top bar at 375 (it is on Settings > Appearance).

## Code-reading candidates (notes-permissions.md): verdict
1 real (finding 3). 2 real (finding 6). 3 real (finding 4). 4 real (finding 5). 5 half verified: the target page refuses Procurement ("Permission required: Ask a workspace administrator for pharmacy inventory access."), but the "Print shelf labels" link appears only on a posted receipt and I did not receive stock; see Could not test. 7 real (finding 8). 8 real (finding 13). 9 real (findings 2 and 15). 10 real (inside finding 3). 11 not a defect: Printer settings is a proper read-only page for a cashier with a plain sentence and a working test print. 12 known, PR 2413. 13 real (finding 7). 14 real (finding 17). 15 real as behaviour (the Owner is refused on Pharmacist queue; the Owner's menu does not offer it); the wording is in finding 12. Cash-flow branch names: real (finding 14). Counter without a no-permission panel: real (finding 10). Invites: the invite form's role list leaves out Owner and Owner / Operator and does offer "Pharmacist and cashier" (so that half of the note is not real); whether invited people arrive as Staff was not tested.

## Seen once
- Team > Add Member (owner): the Department picker offers only "Leadership" for a pharmacy workspace. I opened the form once and closed it without sending.
- /pharmacy/finance (owner): an unsettled tender row reads "Receipt 409 · Jazzcash · MANUAL_MERCHANT · PKR 6.00" (a raw code). Belongs to the money lane; noted in passing.

## What worked
- Sign-in landing: every role lands on /dashboard; /pharmacy sends each role to its own first screen (cashier to Counter, pharmacists to Pharmacist queue, others to the dashboard).
- Desktop menu and phone drawer show the same entries (cashier, manager).
- Server-side refusals held everywhere I could check without changing data: counter search for roles without counter access; customer-app queue and refill program for an unassigned branch; Goods in for an unassigned branch; counter with another branch's id in the address.
- Counter, Khata, Procedures, Printer settings, Labels and the Expiry board never showed another branch's data to a single-branch cashier.
- Non-owners cannot see other staff's email or phone and have no controls over other staff; /organization and /settings are properly limited.
- The "Page not found" page, the read-only Printer settings and "Pharmacist check at each sale" pages, and the Download my data refusal are clear and plain.
- Skip link, focus rings, menu keyboard behaviour, drawer focus trap, single h1 (see the accessibility section).

## Could not test
- Whether the server really refuses the enabled forms in findings 5 and 8, and "Place order" for another branch in finding 2: that needs a submit, which this lane must not do. The server rules were read in the code instead.
- "Print shelf labels" link on a posted goods receipt as Procurement (candidate 5): needs a posted receipt; receiving stock is another lane's job.
- Whether an invited built-in role arrives as Staff (would send an invitation).
- Khata from inside a counter bill as a cashier (needs a sale).
- Dark theme, 1024 and 768 widths, and the phone drawer for the other eight roles: outside this lane's method (1440 light for the matrix, 375 for two roles).
- Time was lost to the dev-server crash and the switch to a production build; nothing captured before 00:15 UTC is used except the menu table, which was re-checked on four roles.

## What I ran
- Menu capture: 11 sessions (10 roles and cashier2) at 1440x900 light, each menu opened by click; 4 re-checked on the production build. Phone drawer: cashier and manager at 375x812.
- Sweep tool: `node sweep.mjs <role> <scratch>/sweep-<role> routes-all.txt 1440x900xlight` for all 10 roles, one at a time: 670 page loads, 0 failed loads. A second pass of my own (perm/textpass.mjs) re-visited the same 670 pages to record the final address and the first 1,500 characters of text. Raw per-route lines are in scratchpad/findings/perm-sweep-raw.md; the screenshots are in scratchpad/perm/sweep-<role>/.
- About 45 targeted scripts (scratchpad/perm/*.js): candidate checks per role, branch scoping for cashier and cashier2 (15 pages x 3 address forms each), branch pickers on Customer orders, Refill program and Goods in (pick only, no submit), control inventory on Inventory and the Expiry board, counter search without Enter, Team / Role access panel for 11 roles (read only), Add Member form (opened and closed), keyboard and target-size checks on /dashboard for owner and cashier at 1440 and 375.
- Database: three read-only SELECTs (role grants, branch assignments, departments). No writes of any kind; no form was submitted.
- Official screenshots: 43 files named perm-*.png.
