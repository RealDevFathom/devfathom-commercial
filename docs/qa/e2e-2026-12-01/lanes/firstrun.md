# Lane: firstrun (a brand-new pharmacy, from nothing to its first sale)

Production build at port 3100, 8 Dec 2026. Journey clock started 14:27 UTC.
New workspace made by this lane: "QA First Run Pharmacy" (see "State left behind").
Design contract read in full: docs/design-system/DEVFATHOM-STUDIO.md.

## Summary of the journey

- How far it got: all the way to a paid first sale (Receipt 1, PKR 339.50 cash, "Counter 1", 8 Dec 2026 19:55 PKT), but NOT by the road the screens describe. Two things had to be stepped around: (1) Onboarding step 8 cannot be finished by an owner (FR-1), so DevFathom staff approved the pharmacy "without these checks"; (2) the first medicine scanned, a box of tablets, cannot be sold in any unit (FR-7), so the first sale was a sachet box and a syrup.
- Time: platform sign-in 14:27 UTC; pharmacy created 14:29; owner's first sign-in 14:29; licence saved 14:32; medicines created 14:36; opening stock in 14:37; supplier ready 14:39; three people invited and accepted 14:44; all owner steps but step 8 done 14:45; DevFathom approval 14:47; first scan refused 14:50; first sale paid 14:55:45. That is 28 minutes 45 seconds, driven by scripts that type instantly and with every document already to hand. A person would need the licence, the qualified person's registration, a medicine file and a stock count ready, and would wait for DevFathom twice (creation and approval).
- The repository's "time to first sale" test (tests/e2e/time-to-first-sale.spec.ts) has NO time or click budget written in it: it only writes the click count and the wall time into the test report ("time-to-first-sale vertical=... clicks=... wallTimeMs=...") and fails only if any request is refused (a 4xx answer). My run had refused requests on the way (the approval without a PIN, the invitation without a code, three refused scans), so by that test's own rule this journey fails.
- Size of the job for the owner: about 14 different screens, roughly 60 presses and 45 boxes typed before the first sale, plus about 27 presses to invite three people and give each the branch. DevFathom staff: 3 screens, one form of 21 boxes, then 3 presses to approve.
- What needs DevFathom, and is the owner told? Creating the pharmacy (yes, obviously). Approval (yes: dashboard banner and Onboarding say "DevFathom approves a pharmacy by hand"; but no "sent", no progress, no contact, and the wording about what DevFathom can do is wrong, FR-6). The "production deployment" line (no: only DevFathom sees it). The province rules (no: see "Could not test").
- Approval authenticator (ON by default): it forces the owner and every person who can approve (here the Pharmacist and the second administrator) to set up an authenticator app at their first sign-in, before any screen opens. The Cashier is not asked. It is then asked for: approving the owner's own medicine import (with a PIN also required to exist, FR-3) and inviting a Pharmacist or an administrator (box labelled "Your PIN"). It was NOT asked for: the licence profile, stock location, opening stock commit, supplier authorisation and licence, branch assignment, counter enrolment, opening the drawer with 0, or a plain cash sale.

## Journey log (step by step)

| # | Step | Screens / presses | What the owner must already know or have | Where they are stopped, sent away, or asked twice |
|---|------|-------------------|------------------------------------------|---------------------------------------------------|
| P1 | DevFathom: first sign-in to the console | 1 screen, 4 presses | An authenticator app | Set-up shows a key only (no QR). Reloading gives a new key each time. |
| P2 | DevFathom: create the pharmacy | 2 screens, 21 boxes, 2 presses | Legal name, address, city, province, owner's name and email, a temporary password to pass on | Package pre-set to "Pharmacy Chain · 2500 seats" (FR-12). Province list offers 7; only Punjab (provisional) and Sindh (test row) have rules in this database. |
| 1 | Owner: first sign-in | 3 screens, 3 presses | The pharmacy's web address and the temporary password, both from DevFathom by some other channel (no email is sent) | After the forced password change the browser goes to another address where the new password is refused (FR-2). Page says "Welcome back". |
| 2 | Authenticator set-up | 1 screen in 3 stages, 4 presses | A smartphone with an authenticator app | Forced before anything else opens. Owner alone is offered permanent PINs instead. |
| 3 | Dashboard, then Onboarding | 2 screens, 1 press | - | Dashboard banner names the open steps and links to Onboarding (good). Onboarding opens on "How each branch closes" (FR-8). |
| 4 | Step 1 Organization type | 2 presses, 1 box | "Where the evidence is recorded" | Free text, anything passes (FR-4). |
| 5 | Step 2 Legal business | 4 presses, 1 box | The registered legal name | Sent to Organization, which does not show the legal name and has no link back (FR-5). |
| 6 | Steps 3 and 4 Licence profile | 1 screen, 11 boxes, 1 file, 5 presses | Licence number and dates, a photo of the licence, the pharmacist's registration number and dates, "coverage roster", storage description | Worked first time; address was pre-filled; "Back to your setup steps" link present. Then step 3 asks for the province decision again as free text (FR-4). |
| 7 | Step 5 Stock location | 1 screen (Inventory, 4 screens tall), 2 boxes, 5 presses | What a "location code" is | A new pharmacy has no stock location; must be made before stock can be imported. No link back. Step itself is free text. |
| 8 | Create a PIN | 1 screen, 3 boxes, 3 presses | - | Needed although the app is set up (FR-3). 1234 refused as too easy (clear message). |
| 9 | Step 8 Medicines | 1 long screen, 1 file, 8 presses, 1 code | How to fill the template; what "Packs" vs "Units" means | "Catalogue review" does not exist (FR-9); app code refused until a PIN exists (FR-3); step 8 never turns Done (FR-1). |
| 10 | Step 9 Opening stock | 1 screen in 3 stages, 1 file, 9 presses | A SECOND file, in single units, with cost per tablet (F-042, F-041) | Worked. No approval asked. Result shows a 70-character "Session" code. Step 9 turned DONE. |
| 11 | Step 10 Supplier | 1 screen, 8 boxes, 6 presses | Supplier's licence type, number, authority, dates | Worked; a single owner may tick "I have checked this licence". Step 10 turned DONE. |
| 12 | Invite three people | 1 screen, 6 presses and 4 boxes each | Each person's email and phone; an app code for Pharmacist and administrator | Panel title hidden (FR-11). Link points to another address (FR-2). Email failed, link shown (fine here). Then a separate screen to give each person the branch (Seen once). |
| 13 | Printer and counter computer | 2 screens, 1 box, 1 press | Paper size; for a thermal printer, a "print bridge" and a printer address such as tcp://address:9100 | Printer defaults to "Thermal 80 mm" already "SAVED". Enrolling this computer worked ("Counter 1"). Wording is for a technician (FR-8 list). |
| 14 | Steps 11 and 12 | 4 presses, 2 boxes | What a "parallel run" is | Free text, anything passes; I typed "No parallel run done" and it was accepted (FR-4). |
| P3 | DevFathom: approve | 2 screens, 3 presses | - | Sees PASSED / NOT STARTED only (FR-6). Had to tick "Approve without these 2 checks". |
| 15 | First sale | 1 screen: opening cash 0, Open drawer, scan, F9, Enter | A barcode scanner or the medicine's name | Before approval the counter says clearly "This counter cannot sell yet" with a link (good). After approval the first scan is refused (FR-7); a second medicine sells. |

## Findings

### FR-1. Onboarding step 8 "Medicine catalog readiness" never turns Done for an owner who adds medicines the way the screen tells them to
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the owner's screen says DevFathom approves the pharmacy only "once every step below is done")
- Role, screen: new owner, /pharmacy (Onboarding) and /pharmacy/medicines, 1440x900 light
- Steps: 1. New pharmacy, owner signed in. 2. Onboarding, step 8, press "Set up medicines and packs". 3. On Medicine catalogue use the first thing offered, "Medicine import template": upload a 10-row file made from the template (names, pack sizes, MRP, barcodes). 4. Choose "Packs", "Stage for review", "Ask to create 10 medicines", approve it, "Create medicines". The screen says "10 medicines in this file · 10 created · 0 still to create · ALL MEDICINES CREATED". 5. Go back to Onboarding.
- What happened: step 8 still says "NEEDS YOU: Publish a medicine, then attach the barcode printed on its pack so opening stock can be imported by barcode." There is no "Publish" button anywhere the owner has been. The database has the 10 medicines, all marked saleable, each with its barcode. The step only counts a medicine that came through a different, hidden route: the collapsed "Medicine reference connectors" panel at the very bottom of the page, which wants a different file (columns productName, brandName, manufacturer, drapRegistrationNumber, strength, dosageForm, pack, barcode, alias, rx, restricted, controlled, rowSourceKey), then "Preview normalized rows", "Run 1 rows now", "Confirm reference proposal", "Publish assertions". The repository's own first-sale test has to use that route, and to get through it the test owner must first invite a SECOND administrator whose only job is to tick "Approve medicine catalogue changes" on the owner, because an owner cannot be given that right by themselves.
- Tried the hidden route as the owner: after uploading one row and pressing "Run 1 rows now", the panel says "Confirming connector proposals needs the pharmacy:catalogue-review permission granted to your role by name. Wildcard grants such as * or pharmacy:* do not include it." There is nothing to press. So an owner working alone cannot finish step 8 at all, and is shown a permission code instead of a reason. Step 9 (opening stock, imported by barcode) turned DONE while step 8 still said a barcode was needed "so opening stock can be imported by barcode".
- How the journey got past it: DevFathom staff ticked "Approve without these 2 checks" (see FR-6). After that the owner's Onboarding still shows step 8 open under "BLOCKED" (earlier finding F-108).
- What should have happened: medicines created from the import template (the route the page puts first and describes as enough to sell) should complete step 8; or step 8 should say in plain words what else is needed and link to it.
- Screenshot: screenshots/firstrun-step8-still-needs-you-1440-light.png, firstrun-medicines-all-created-1440-light.png, firstrun-connector-permission-key-shown-1440-light.png
- Likely file and line: src/lib/pharmacy/onboarding.ts:324-354 (medicineCatalogReady counts only pharmacy_medicine_publication_entries in a PUBLISHED batch; the import creates none) (CONFIRMED by reading the code and by SQL: 10 saleable medicines, 10 barcodes, 0 publication entries)
- Reproduced twice: yes (state checked after creation and again after later steps and a fresh sign-in)

### FR-2. Signing out, changing the first password and accepting an invitation all throw the person out to a different web address, where their password is refused
- Severity: CONFUSES (on this test server it also stops an invited worker getting in at all unless somebody tells them the pharmacy's address; see the note for the developer)
- Role, screen: new owner (/change-password), invited Cashier and Pharmacist (/invite/...), any signed-in worker (account menu, "Sign out"), 1440x900 light
- Steps (three ways in, one result): A. Owner signs in at the pharmacy's own address http://qa-first-run.localhost:3100/login with the temporary password, fills "Change your password", presses "Change password". B. Owner invites a Cashier; the "Invite link" shown starts with http://devfathom.localhost:3100/invite/ (not the pharmacy's address); the cashier opens it, sets a password, presses "Create account". C. A signed-in cashier opens the account menu and presses "Sign out".
- What happened: in all three the browser lands on http://devfathom.localhost:3100/login. That page is dressed as "AGENCY WORKSPACE - Sign in to continue your client and project work", says nothing about a pharmacy, and does not say "password changed" or "account created". Typing the correct email and password there gives "Invalid email or password. Please try again." (tried by the owner with the new password and by the cashier with the password set a moment before). The invitation page itself never names the pharmacy either: "Welcome, QA - Set a password to activate your DevFathom account", so an invited cashier has no way to learn the address http://qa-first-run.localhost:3100. At that address the same email and password work.
- What should have happened: stay on the pharmacy's own address (invitation link, after "Create account", after a password change, after "Sign out"), with a one-line confirmation.
- Note for the developer: the links use one global address (AUTH_URL / NEXT_PUBLIC_APP_URL). On this server that address is itself another company's workspace, which is why the password is refused; on a live server the main address may be able to find the right workspace, but the person is still moved off their pharmacy's address and shown a non-pharmacy face. The repository's first-sale test steps around it ("Password rotation may return to the runtime's canonical host").
- Screenshot: screenshots/firstrun-after-password-change-other-address-1440-light.png, firstrun-invite-page-no-pharmacy-name-1440-light.png, firstrun-after-invite-accept-other-address-1440-light.png
- Likely file and line: src/lib/auth/sign-out.ts:49 (signOut with a relative '/login'); src/app/change-password/change-password-form.tsx:17; src/server/routers/team.ts:392 (invite link built from appUrl(), not the workspace's address) (CONFIRMED by reading the code)
- Reproduced twice: yes (owner after password change; cashier and pharmacist after accepting; cashier on Sign out)

### FR-3. The owner must set up BOTH an authenticator app and a PIN on day one; the PIN is demanded but never typed
- Severity: CONFUSES (stops the owner in the middle of the medicine import)
- Role, screen: new owner, /approval-authenticator-setup, /pharmacy, /pharmacy/medicines, /pharmacy/settings/pin, 1440x900 light
- Steps: 1. First sign-in: forced to "Set up your authenticator app" before any screen opens (done). 2. Onboarding then shows a card "BEFORE YOU CONTINUE - Create your PIN ... Several steps ask you to approve with your own PIN, starting with confirming your medicine import." 3. Skip it (the pharmacy uses app codes, so a PIN looks unnecessary). 4. Import medicines, "Ask to create 10 medicines". 5. In "Catalogue edits awaiting approval" type the current 6-digit app code in "Your approval code (for self-approval)" and press "Approve edit".
- What happened: "You have not set up your PIN yet. Create it in Settings, Your PIN, then try again." The owner goes to "Your PIN", types the account password and a PIN twice (first choice 1234 is refused as too easy), comes back, and approves with the APP CODE again. The PIN just created is never asked for. The "Your PIN" page says "Approvals ask for your own PIN: confirming your medicine import, approving catalogue edits, discounts and refunds ..." which is not true in a pharmacy that uses the app. The waiting notice on the import says "the owner approves it with their own PIN" while the box under it asks for "the current 6-digit code from your authenticator app".
- What should have happened: one secret for approvals. If the PIN record is needed behind the scenes, do not make the owner create and remember a PIN that no screen will accept.
- Screenshot: screenshots/firstrun-app-code-refused-no-pin-1440-light.png
- Likely file and line: tests/e2e/fixtures/pharmacy-first-sale.ts:553-561 describes the rule ("The approval verifier tracks lockout on this credential in both modes"); wording in src/app/(app)/pharmacy/settings/pin (GUESS for the page file)
- Reproduced twice: yes (approve refused before the PIN existed, accepted with an app code after)
- Related: F-031, F-033 (wording); this entry is about the owner being made to do two set-ups.

### FR-4. Six of the twelve onboarding steps are a text box "Where is the evidence recorded?" that accepts anything, and the questions are not ones a shop owner can answer
- Severity: CONFUSES
- Role, screen: new owner, /pharmacy (Onboarding), 1440x900 light
- Steps: 1. Step 1 "Organization type: Confirm this workspace operates as a pharmacy, and record where that decision is written down." Press "Confirm this step". 2. A box appears: "WHERE IS THE EVIDENCE RECORDED? A step you confirm yourself is only counted when it names its evidence - an inspection reads this." Hint inside the box: "e.g. Board minute 2026-09-02, or a link to the signed document". 3. Type "yes it is a pharmacy", press "Mark as done".
- What happened: the step turns DONE ("Recorded as a pharmacy workspace."). The same box is the whole of steps 1, 2, 3, 5, 11 and 12. Step 3 "Launch jurisdiction" asks the owner to "record the decision" about the province although DevFathom staff chose the province when the pharmacy was created and the licence form already shows it (asked twice). Step 12 asks for "the parallel-run result"; step 11 for where "counters, printers and document templates" are "listed". A one-shop owner has no board minutes and does not know what a parallel run is. Because any words pass, the six steps check nothing, yet they hold up approval.
- What should have happened: drop the steps the product already knows (pharmacy type, province), turn the others into plain yes/no questions with an example a shopkeeper would recognise, or tick them from what the owner has actually done (a printer set up, a counter computer added, a test sale made).
- Screenshot: screenshots/firstrun-step1-evidence-box-1440-light.png
- Likely file and line: src/lib/pharmacy/onboarding.ts (attested steps) and src/lib/pharmacy/onboarding-checklist.ts:112-135 (step wording) (CONFIRMED the wording; the rule by use)
- Reproduced twice: yes (steps 1, 2, 3 and 5 all took free text)

### FR-5. Step 2 sends the owner to "confirm the registered legal name" on a page that does not show the legal name
- Severity: CONFUSES
- Role, screen: new owner, /pharmacy step 2 -> /organization, 1440x900 light
- Steps: 1. Onboarding step 2 "Legal business: Confirm the registered legal name and business details on the organization page, then record the reference." 2. Press "Open organization".
- What happened: the Organization page shows display name, timezone, locale, contact, invoice address and tax ID. The legal name DevFathom staff typed ("QA First Run Pharmacy (Synthetic) Pvt Ltd") is nowhere on the page, so it cannot be confirmed or corrected. The page is long and mostly not for a shop owner: "Custom roles ... ALLOW pharmacy:counter · ALLOW pharmacy:orders · ALLOW sop:complete", "ROLE KEY", "Identity and SCIM", "Publish the TXT record exactly", "PROVIDER CONFIGURATION JSON". There is no link back to Onboarding; the owner must find "Onboarding" in the menu and then press "Confirm this step" there.
- What should have happened: show the legal name (read-only, with "ask DevFathom to correct it") and a "Back to your setup steps" link, as the licence page has.
- Screenshot: screenshots/firstrun-organization-no-legal-name-1440-light.png
- Likely file and line: src/app/(app)/organization/page.tsx (GUESS)
- Reproduced twice: yes


### FR-6. The owner is told "nobody can wave it through", while DevFathom's screen offers "Approve without these checks"; and DevFathom staff see only "PASSED", not what the owner typed or uploaded
- Severity: CONFUSES (owner), and a legal-duty risk on the DevFathom side: the approval that lets a pharmacy sell is given without seeing the licence
- Role, screen: owner /pharmacy (Activation status); platform operator /platform/approvals and /platform/organizations/<id>, 1440x900 light
- Steps: 1. As the owner finish eleven steps (see the journey log; four of them with throw-away evidence text such as "yes it is a pharmacy" and "No parallel run done: new shop, nothing to run beside"). 2. Read the owner's "Activation status" card. 3. As the platform operator open "Pharmacy approvals" and the organization page.
- What happened: (a) the owner's card says "DevFathom approves a pharmacy by hand once every step below is done - nobody can wave it through." The operator's page says "You can approve this pharmacy past the checks it does not meet" with a tick box "Approve without these 2 checks", and that is what I had to use (see FR-1). (b) The operator's list shows each step only as PASSED or NOT STARTED. The words the owner typed as evidence, the licence number, the qualified person and the uploaded licence photo are not on the approvals queue or on the organization page (searched the page: none present). The only "Review" link for a step jumps to the same PASSED / NOT STARTED list. (c) The operator has one more unmet line, "Add a ready production deployment", which is DevFathom's own job; the owner's screen never mentions it, so the two screens disagree on how many things are outstanding (owner: 1, operator: 2). (d) The owner is never told that the request has reached DevFathom, who to call, or how long it takes: after the last step the page still only says BLOCKED.
- What should have happened: the owner's wording should match what DevFathom can really do; the operator should see, beside each step, the evidence text, who confirmed it and when, and a link to the licence file; the owner should see "Sent to DevFathom for approval on <date>" once their steps are done.
- Screenshot: screenshots/firstrun-owner-activation-status-1440-light.png, firstrun-operator-readiness-passed-no-evidence-1440-light.png, firstrun-operator-approve-without-checks-1440-light.png
- Likely file and line: owner wording in src/lib/pharmacy/approval-status.ts or the Onboarding page component (GUESS); operator list in the platform organization page "Pharmacy readiness" section (GUESS)
- Reproduced twice: yes (owner card read on two visits; operator pages loaded twice)

### FR-7. The first scan at the counter is refused: a box of tablets brought in by the opening-stock file cannot be sold, and the counter shows "70 boxes" where there are 7
- Severity: BLOCKS A SALE OR A LEGAL DUTY (first sale of a new pharmacy; may share its cause with the loose-unit work in PR 2392 / 2424, so check before fixing twice)
- Role, screen: owner, /pharmacy/counter, 1440x900 light
- Steps: 1. New pharmacy. Medicine created from the import template row "Qavex Tablet 10mg, Units per pack 100, Strips per box 10, Pack type Box, MRP 77.00, barcode 8964000007919". 2. Opening stock file: 700 single units of it (7 boxes), committed ("6589 single units posted"). 3. Pharmacy approved. Counter: opening cash 0, "Open drawer". 4. Scan 8964000007919 and press Enter (what a scanner does).
- What happened: no line is added. A warning appears: "This quantity does not match how the batch sits on the shelf. Sell the open loose units first, or break a pack in Inventory before selling strips or loose units." The result row reads "Qavex Tablet 10mg - Form: 100 - Pack: 100 units - Stock: 70 boxes (700 units)". The books hold 7 sealed boxes and 0 loose tablets (read-only SQL on pharmacy_stock_balances: onHandUnits 700, sealedPacks 7, looseUnits 0), so "70 boxes" is wrong and "Form: 100" is not a form. The counter appears to treat the box as 10 units (the number of strips in it) and then refuses because 10 tablets cannot be taken from sealed boxes. A bill was opened and left empty ("BILL OPEN - 0 LINES", "Open bills (1)").
- What should have happened: one box at PKR 77.00 on the bill.
- Screenshot: screenshots/firstrun-first-scan-refused-1440-light.png
- Likely file and line: src/lib/pharmacy/migration/staged-creation.ts:205-219 (the import writes BOX = number of strips, STRIP = tablets per strip) against the counter's reading of a box as 10 units (src/lib/pharmacy/stock-breakdown.ts:59-77 prints what it is given) (GUESS; the database rows are CONFIRMED: BOX 10 over STRIP 10, lot unitsPerPack 100)
- More: the same medicine is refused as a strip (F4) and as a single tablet (F5) with the same sentence (server answer INVALID_ARRANGEMENT on pharmacySales.addLine each time). Medicines with no strips sell normally: "Qavex Sachet 100mg" (box of 20) and "Qavex Syrup 50mg" went on the bill and were paid (Receipt 1). In the 10-row file 4 of 10 medicines (the tablets and capsules) were given the same box-over-strip set-up; I tried one of them. If the others behave the same, every tablet and capsule from a template import is unsellable.
- Reproduced twice: yes (two separate page loads; pack, strip and unit all refused)

### FR-8. The Onboarding screen opens on a day-close setting, the steps start below the first screenful, and it does not say what to do first
- Severity: CONFUSES
- Role, screen: new owner, /pharmacy, 1440x900 light and 375x812 dark
- Steps: 1. New owner, first visit to Onboarding.
- What happened: the first card is "How each branch closes" (a choice between "Single day" and "Cash shifts", with advice about offline counters and open card payments), which a new owner cannot judge and does not need before the first sale. The second card is "Create your PIN" (see FR-3). The third, "Activation status - BLOCKED", lists the ten open steps. Only then comes "Your setup steps", which lists all twelve again. On a 1440x900 screen the step list starts 798 px down a 721 px view (2,647 px page; 3,567 px on day one); on a phone it starts 1,158 px down. Nothing marks one step as "start here"; step 1 is a text box (FR-4) and the first step with real work is step 4. The step list also does not say that the owner will need a second person or DevFathom at any point.
- Words on this screen a shop owner would not follow: "Launch jurisdiction", "Commercial package", "Owner and role templates", "Parties and balances ... so purchasing and returns have a counterparty", "review the dry-run diff, and commit it so the ledger starts from a counted position", "Readiness and parallel run", "record where that decision is written down".
- What should have happened: steps first, in the order they must be done, with the next one marked; the day-close choice belongs in Settings (it is already on Branch assignments).
- Screenshot: screenshots/firstrun-onboarding-first-screen-1440-light.png
- Likely file and line: src/app/(app)/pharmacy/page.tsx (GUESS); step wording src/lib/pharmacy/onboarding-checklist.ts:60-140 (CONFIRMED for the wording)
- Reproduced twice: yes (every visit)
- Related: F-105 (words in general). New screens to add to that list, all on the owner's first day: Organization ("ALLOW pharmacy:counter", "ROLE KEY", "SCIM", "PROVIDER CONFIGURATION JSON"), Medicine catalogue ("Staged means unverified source evidence", "SHA256 e014... manual-columns/3;barcode=9,batch=12", "Preview normalized rows", "MED-06 / CONTROLLED INTAKE"), Printer settings ("ESC/POS", "queue:///name", "tcp://address:9100", "/dev/ path", "print bridge"), Counter computers ("credential is rotated", "signed price list"), opening stock result ("Session: owner_9a615929c887..." 70 characters long).

### FR-9. After "Ask to create medicines" the owner is told to go to "Catalogue review", which does not exist; the approval is lower down the same page under another name
- Severity: CONFUSES
- Role, screen: new owner, /pharmacy/medicines, 1440x900 light
- Steps: 1. Stage a medicine file. 2. Press "Ask to create 10 medicines".
- What happened: the card changes to "WAITING FOR APPROVAL - A different reviewer approves this request in Catalogue review. When nobody else can review, the owner approves it with their own PIN." No link. There is no screen or menu entry called "Catalogue review". The place to approve is further down the same page, in a card called "Catalogue edits awaiting approval", with a box "Your approval code (for self-approval)" and a button "Approve edit" (it is not an edit, it is the new file). After approving, nothing is created yet: the owner must scroll back up and press "Create medicines". Five presses and two scrolls for one file: Stage for review, Ask to create, type code, Approve edit, Create medicines.
- What should have happened: for a single owner, one confirmation in place ("Create these 10 medicines? Type your code"), or at least a link "Approve it below" that jumps to the box.
- Screenshot: screenshots/firstrun-app-code-refused-no-pin-1440-light.png (shows the card and box)
- Likely file and line: the medicines page components under src/components/pharmacy/ (GUESS)
- Reproduced twice: yes

### FR-10. The person who owns the pharmacy is not given the "Owner" role, and "Owner" cannot be chosen for anyone
- Severity: CONFUSES
- Role, screen: owner, /organization ("Custom roles") and /team ("Invite a colleague"), 1440x900 light
- Steps: 1. New pharmacy created by DevFathom with one administrator. 2. Open Organization, "Custom roles". 3. Open Team, "Invite a colleague", open the Role list.
- What happened: the list shows "Owner - 0 members" and "Owner / Operator - 0 members"; the owner sits under "Organization administrator - 1 members". The Role list for an invitation offers Auditor, Cashier, Finance, Inventory, Manager, Organization administrator, Pharmacist, Pharmacist and cashier, Procurement: not Owner, not Owner / Operator. So the built-in Owner role is never held by anyone in a new pharmacy, and the real owner's rights are "everything" except the one right needed for step 8 (see FR-1). Screens then say "Only the owner can give one" and "the owner approves it", meaning a role nobody has.
- What should have happened: the first administrator of a pharmacy should hold the Owner role (or the Owner role should be removed and the screens should say "administrator").
- Screenshot: none; the role list was read from the Organization page text, the invitation Role list and read-only SQL (see "What worked")
- Likely file and line: src/lib/vertical-catalog.ts:951-963 (bootstrap admin gets "*" plus pharmacy:safety; Owner is a separate template) (CONFIRMED by reading the code and by SQL)
- Reproduced twice: yes (page and SQL)

### FR-11. "Invite a colleague" opens a panel whose title is hidden behind the top bar, under three different names
- Severity: COSMETIC
- Role, screen: owner, /team, 1440x900 light
- Steps: 1. Team, press "Invite a colleague".
- What happened: the panel's heading "Add Team Member" sits at 64 px from the top, behind the 76 px top bar, so the panel starts at "Full Name" with no title. The button says "Invite a colleague", the hidden title "Add Team Member", the confirm button "Send Invite". The panel is not announced as a dialog to a screen reader (no dialog role; design contract section 9). After a refused send (no approval code for a Pharmacist) the reason appears at the very top of the panel, partly under the same bar.
- Screenshot: screenshots/firstrun-invite-dialog-title-hidden-1440-light.png
- Likely file and line: the Team invite component (GUESS)
- Reproduced twice: yes

### FR-12. DevFathom's side: four things on the operator's screens that are wrong for a pharmacy
- Severity: CONFUSES (operator)
- Role, screen: platform operator, /platform/organizations/new and /platform/organizations/<id>, 1440x900 light
- What happened: (a) "Onboard an organization" for a Pharmacy pre-selects "Pharmacy Chain · 2500 default seats"; an operator who does not change it gives a one-shop pharmacy the chain package. (b) The new pharmacy's page shows a red notice "SOP ENTITLEMENT CONFIGURATION - Configuration fault: neither sop.templates.max nor restaurant-core.sop.templates.max is set. Set an explicit non-negative value; zero deliberately disables new templates." It names a restaurant setting on a pharmacy and gives the operator nothing to press. (c) Before approval the page offered "EARLY ONBOARDING CORRECTION - This organization ... owns no branches ... so the type may still be corrected to Agency", with a button "Correct type to Agency", although the pharmacy had a branch from the moment it was created and by then had medicines and stock (button not pressed). (d) Open steps are shown with code names, "Medicine catalog readiness (MEDICINE_CATALOG_READINESS)".
- Screenshot: screenshots/firstrun-operator-sop-config-fault-1440-light.png, firstrun-operator-approve-without-checks-1440-light.png
- Likely file and line: platform organization page (GUESS)
- Reproduced twice: yes for (a), (b), (d) (two page loads each); (c) seen on two loads before approval, button not pressed

## Seen once
- A newly invited Cashier cannot sell until the owner goes to a different screen (Settings, Branch assignments) and assigns the pharmacy's only branch. The invitation panel does not ask for a branch and Team says nothing afterwards; only the small print on Organization does. Until then the cashier's home shows a button "Open Counter", no "Counter" in the menu, and "You are not assigned to a branch yet. Ask your owner or manager". Seen for one cashier.
- The counter's own name changed between visits ("Counter F859", "Counter UC6B", "Counter 79C4") although the owner enrolled the computer as "Counter 1"; the receipt says "Counter 1". Most likely my test browser losing part of its storage between scripts, not the product.
- The on-screen receipt for an over-the-counter sale shows, under every line, "Print Rx labels · 50 × 30 mm - Load a settled receipt and sourced Rx directions before printing labels."
- The pharmacy sign-in page greets a first-time owner with "Welcome back".
- "Invite email failed for cashier@qa-firstrun.invalid - The invitation was created, but the email could not be sent. Copy the link ..." (expected here: no mail server; the message is clear).

## Notes on earlier findings
- F-025 CONFIRMED in a fresh pharmacy, with detail: the owner and the invited Pharmacist are both sent to "Set up your authenticator app" before ANY screen opens (Dashboard, Onboarding, Settings, Team all redirect). The Cashier is not (no approval rights). New: the owner alone is offered "You are the owner. You can use permanent PINs for approvals instead" (opens a red box asking for the password and a tick; not pressed).
- F-031 CONFIRMED: Team's invitation box is labelled "Your PIN" and takes the app code; "Your PIN" page and the import notice say PIN where the app code is used. See FR-3 for the new part (a PIN must exist although it is never typed).
- F-042 CONFIRMED: the template's opening quantity, batch and expiry created no stock; a second file in single units was needed.
- F-043 CONFIRMED: after "ALL MEDICINES CREATED" every row still says "NOT REVIEWED YET" and five columns say "Not supplied as text".
- F-065 ADDITION: "Fiscal status" on the licence form is pre-set to "Registered for sales tax" for a new pharmacy (I left it; the first sale carried no tax line).
- F-103 CONFIRMED by SQL: "Pharmacist and cashier" has no procedure grants in a fresh pharmacy (it matches the catalogue, so it is by design there).
- F-108 CONFIRMED and explained: "BLOCKED - Activation is refused until this step is done: Medicine catalog readiness" directly above "DevFathom has approved QA First Run Pharmacy. It can sell now." It appears whenever DevFathom approves past an open step, which FR-1 makes the normal case.
- F-111 / F-112 CONFIRMED: Dashboard "As of 12/8/2026, 2:30:50 PM" and "Uploaded Dec 8, 2026, 2:33 PM" are UTC while the receipt says "2026-12-08 19:55 PKT"; Counter computers says "Credential valid until 1/7/2027", which a Pakistani reader takes as 1 July.
- Known, not reported: "No second pharmacist has an active staff PIN" banner on the counter (PR 2395); "Pharmacy approved" card staying on the dashboard (DEV-1068).

## What worked
- Platform console: first sign-in with authenticator enrolment and recovery codes; creating a Pharmacy organization (Sindh, Karachi, Pharmacy Professional, 10 seats); "Use shared deployment"; "Approve pharmacy" with a note (status went to ACTIVE, the unmet check and the note are kept on the page and in the record); the approvals queue emptied afterwards.
- Owner: forced password change (apart from where it lands, FR-2); authenticator set-up in three stages; PIN creation with a clear refusal of 1234.
- Dashboard banner "This pharmacy is still onboarding, so it cannot sell yet" with the open steps and a link; it shortened correctly as steps were done; the counter said the same before approval, with a link.
- Licence profile: address pre-filled from what DevFathom typed, licence photo uploaded (200), "Version 1 saved. Premises and licences is now marked done on your setup steps.", step 4 DONE.
- Stock location created; 10-row medicine template staged (0 exceptions, the NARCOTICS row marked controlled) and 10 medicines created with barcodes; opening stock dry run "10 of 10 valid rows · 6589 counted single units · PKR 59871.11" and commit; steps 9 and 10 turned DONE by themselves.
- Supplier added, authorised and licensed by a single owner ("READY TO ORDER").
- Invitations: Cashier with no code; Pharmacist and administrator correctly asked for the owner's code; all three accepted; branch assignment "Assignment saved."; counter computer enrolled.
- First sale: opening cash 0, two lines, F9, cash pre-filled with the balance, Enter, "Receipt 1 · Counter 1", total PKR 339.50, change 0.00, payment CASH.
- Role templates in a fresh pharmacy: all ten built-in pharmacy roles are present and their grants match src/lib/vertical-catalog.ts exactly (read-only SQL on organization_roles and organization_role_permissions): Owner (pharmacy:*, pharmacy:safety, both reports, 3 procedure grants), Owner / Operator (18 grants), Pharmacist (dispense, catalogue-review, close, 2 procedure grants), Manager (8), Cashier (counter, orders, complete procedures), Pharmacist and cashier (5, no procedures), Procurement (2), Inventory (2), Finance (4), Auditor (1); plus "Organization administrator" (everything + pharmacy:safety) held by the owner and the second administrator. See FR-10 for who holds what.
- What each invited person first sees: Cashier: Dashboard "Your work today", menu Dashboard / Procedures / Settings, the onboarding banner ending "Ask your owner or manager to finish these steps", and "You are not assigned to a branch yet"; after assignment "Counter" appears and the counter opens with a clear note about opening cash. Pharmacist: "Set up your authenticator app" first, then "Pharmacist home" with Pharmacist queue and Prescriptions, menu Dashboard / Day close / Dispense / Medicine catalog / Settings.
- Layout: no sideways page scroll on eleven day-one screens at 375 (dark), 768 (light), 1024 (dark) and 1440 (light); one H1 on each.

## Could not test
- A province with no confirmed rules. This database already holds a Sindh rule row (id e2e_first_sale_sd: licence category "RETAIL", schedule "G", not provisional) put there by the repository's test preparation script by SQL. With it, the licence step worked. Without it (a real server today) Sindh would have no rules; I could not see what the owner's screen says then, and I may not change the database. Punjab's row is provisional (known, PR 1920). The other five provinces in the list have no row at all.
- Step 8 by the hidden route with a second administrator ticking "Approve medicine catalogue changes" on the owner (the repository test's way): not run for time; the owner alone is refused (FR-1).
- "Use permanent PINs instead" on the authenticator screen: not pressed (would change how every later step is approved).
- Thermal printer, print bridge, test print, "Prepare this counter for offline": no printer here; pages read only.
- The purchase-order round trip that needs two people (the reason the repository test invites a colleague): not run; opening stock made receiving unnecessary for the first sale.
- Selling the controlled medicine or a prescription medicine in the new pharmacy: not tried (known area, PR 2395).
- Real invitation email: no mail server here; the screen says so and shows the link.
- "Correct type to Agency" on the operator page: not pressed.
- Motion and keyboard-only checks: not done.

## What I ran
- Platform console: 9 scripts (sign-in and enrolment, create organization, readiness and approvals queue twice, shared deployment + approve, recheck).
- Owner: 36 scripts from first sign-in to the paid receipt, then four-size layout sweep (11 screens x 375 dark, 768 light, 1024 dark, 1440 light).
- Cashier, Pharmacist, second administrator: 6 scripts in three separate browser sessions.
- Harness: cd (tester working files) qa && VP=1440x900xlight node run.mjs firstrun-<who> <script> with sessions firstrun-platform, firstrun-owner, firstrun-cashier, firstrun-pharmacist, firstrun-colleague. Scripts are in (tester working files) firstrun (01-...js to 83-...js), working screenshots in (tester working files) firstrun/shots (about 110).
- Read-only SQL: about 14 SELECTs (rule sets, platform user, packages and modules, organization, medicines, barcodes, publication entries, onboarding step states, pack levels, lots, stock balances, roles and grants, users, sales).
- Code read: tests/e2e/fixtures/pharmacy-first-sale.ts, tests/e2e/time-to-first-sale.spec.ts, scripts/prepare-pharmacy-first-sale.ts, src/lib/pharmacy/onboarding.ts, src/lib/auth/sign-out.ts, src/app/change-password/change-password-form.tsx, src/app/approval-authenticator-setup/setup-form.tsx, src/lib/approval-authenticator-gate.ts, src/lib/password-reauthentication.ts, src/lib/vertical-catalog.ts (roles), src/lib/pharmacy/migration/staged-creation.ts, src/lib/pharmacy/stock-breakdown.ts, src/lib/pharmacy/counter-messages.ts, src/server/routers/team.ts.
- 18 screenshots saved as screenshots/firstrun-*.png (keys and codes blurred or absent).

## State left behind
- New workspace "QA First Run Pharmacy": http://qa-first-run.localhost:3100, organization id cmxesovsg007w707ddjnhj1b3, package Pharmacy Professional, 10 seats (4 used), status ACTIVE, approved by the platform operator at 14:47 UTC on 8 Dec with one unmet check recorded (Medicine catalog readiness) and a note saying it is a QA run. Approval authenticator ON.
- Branch "Saddar Main Branch" (Karachi, Sindh), licence profile version 1 (synthetic licence SYNTHETIC-QA-FR-001, one uploaded synthetic image), location "Front store" STORE-1, counter computer "Counter 1", printer setting untouched (Thermal 80 mm).
- 10 synthetic medicines (Qavex / Zentro), opening stock 6,589 units (PKR 59,871.11), one connector proposal row "Fathex Tablet 500mg" left unconfirmed, supplier "QA South Distributors" (authorised, synthetic licence).
- One completed sale (Receipt 1, PKR 339.50 cash: 1 box Qavex Sachet 100mg, 1 Qavex Syrup 50mg). The owner's drawer on Counter 1 is OPEN with opening cash 0 and the day is not closed.
- Users (all synthetic): owner@qa-firstrun.invalid (administrator; authenticator and PIN set), colleague@qa-firstrun.invalid (administrator; authenticator set, no PIN), pharmacist@qa-firstrun.invalid (Pharmacist; authenticator set, no PIN), cashier@qa-firstrun.invalid (Cashier). All four assigned to the branch.
- Platform operator account: an authenticator is NOW ENROLLED on it (it was not before). Anyone using the platform console on this database needs the key: it is in (tester working files) firstrun/platform-totp-key.txt, with the ten recovery codes inside (tester working files) firstrun/platform-recovery-raw.txt. TOTP helper: (tester working files) firstrun/totp.mjs.
- Other secrets kept only in (tester working files) firstrun: creds.json (the four tenant passwords), key-owner.txt, key-pharmacist.txt, key-colleague.txt (authenticator keys), recovery-*.txt, invite-*.txt (used links). Owner PIN was the one in the repository fixture.
- Saved sign-ins: state-firstrun-platform.json, state-firstrun-owner.json, state-firstrun-cashier.json (signed out), state-firstrun-pharmacist.json, state-firstrun-colleague.json in (tester working files) qa.
- Nothing was changed in "Fathom Pharmacy E2E" or "PH-PUR Acceptance Pharmacy". No database writes outside the app's own screens.
