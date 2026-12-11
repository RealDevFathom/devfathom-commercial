# Lane branch2: getting the second branch (Johar Town) licensed, then transfers and a first sale there

Tester worked only at "Johar Town QA Branch" (branch_qa_second). Production build, 1 Dec 2026, about 00:45 to 01:30 UTC.
Sessions: branch2-owner (QA Owner), branch2-cashier2 (QA Cashier Branch Two).

## Short answer for the QA lead

- Johar Town could NOT be licensed through the screens. Steps 2 (transfers) and the sale in step 3 were therefore not possible.
- There are two separate blocks, and only the second one is the product's:
  1. TEST ENVIRONMENT, not a product fault: this QA server has no file storage switched on (no STORAGE_ADAPTER setting), so "Licence evidence" cannot be uploaded ("Uploads are unavailable."), and the form refuses to save without it. Nothing was saved (database: 0 profile rows for Johar Town before and after).
  2. PRODUCT, by design today: even with the form saved, a Punjab branch cannot sell. The only Punjab rule set in the product ("pk_pb_provisional_v1") is marked provisional, with an empty licence category list and an empty schedule list. The sale check refuses any branch whose rules are provisional (src/lib/pharmacy/regulatory.ts:246-254). The owner cannot change that. The screen says "Ask DevFathom support to review the province rule set". This is the missing feature of open pull request 1920 (DEV-99, Punjab rule set editor and confirm flow): known, PR 1920.
- The owner cannot finish alone. A DevFathom platform operator (SuperAdmin) is needed, by one of three routes found in the code (src/lib/platform/commands.ts:1748, :1809; src/lib/pharmacy/platform-approval.ts):
  a. publish a confirmed Punjab rule set (its start date must be in the future, so the next day at the earliest); the owner must then record a NEW profile version dated on or after that day, because a saved version stays tied to the rule set it was saved on;
  b. apply a "placeholder" profile to the branch (lets it sell; transfers still refuse a placeholder);
  c. approve the whole pharmacy (lets every branch sell with no profile; transfers still need a real licence on both branches).
- Why Gulberg works: its profile was put straight into the database by the test fixture on a made-up rule set "PHARMACY-COUNTER-E2E" (confirmed, categories ["PHARMACY"], schedules ["RX"], pharmacist hours 00:00-24:00 every day). No screen can produce that. A real Punjab pharmacy has no equivalent.
- One nuance worth knowing: transfers use a lighter check than sales (src/lib/pharmacy/branch-transfer-policy.ts:51-88). They need a saved, non-placeholder profile with licence number, evidence and valid dates at both branches, but they do NOT look at whether the province rules are confirmed. So on a server with file storage the owner could record Johar Town's licence alone and move stock, while still being unable to sell there.

## Findings

### 1. A second Punjab branch cannot be made able to sell by its owner; 187,650 units sit at a branch that can neither sell nor send stock out
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the root cause is known, PR 1920; listed because it is the answer to this lane's question and because of the stock consequence below)
- Role, screen, size, theme: owner, /pharmacy/regulatory (branch Johar Town) and cashier2, /pharmacy/counter; 1440x900 light
- Steps: 1. As owner open Settings > Regulatory profile, choose "Johar Town QA Branch — Lahore". 2. Read the form. 3. As cashier2 open the counter.
- What happened: the province box has one option, "Punjab (rules provisional)", with "These rules are still provisional, so this branch cannot operate on them yet." Licence category has one option, "Provisional — awaiting DevFathom rule review". Permitted schedules: "Nothing to choose yet". A yellow note says "Recording a profile does not approve them for production use." The counter says "This counter cannot sell yet ... This branch has no regulatory profile in force". Meanwhile the opening stock import was accepted for this branch: 189 lots, 187,650 units, PKR 3,129,564.78 at cost (figures from the money tester and the database). That stock cannot be sold (sale gate) and cannot be moved to Gulberg (transfer needs a licence at both branches).
- What should have happened: either the owner can record the real licence and start selling, or the product stops the owner earlier (before importing three million rupees of stock into a branch that cannot trade) and says in one place who must do what.
- Screenshot: screenshots/branch2-counter-cashier2-cannot-sell-1440-light.png , screenshots/branch2-counter-owner-cannot-sell-1440-light.png
- Likely file and line: src/lib/pharmacy/regulatory.ts:246-254 (provisional rules refuse), src/server/routers/pharmacy-onboarding.ts:223-253 (which rule set a profile is saved on), src/lib/pharmacy/branch-transfer-policy.ts:77-87 (CONFIRMED by reading the code)
- Reproduced twice: yes (screens loaded fresh four times)

### 2. Pressing "Save this version" with no licence evidence looks as if nothing happened
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/regulatory (Johar Town), 1440x900 light
- Steps: 1. Choose Johar Town. 2. Fill every box (storage description, licence number SYNTHETIC-QA-2, dates 2026-01-01 to 2030-12-31, qualified person SYNTHETIC-QP-2, roster, dates). Do not attach a file. 3. Scroll down and press "Save this version".
- What happened: the button flickers and the screen stays where it is, at the bottom of a long form. No message is in view. The only message, "Upload a scan or photograph of the licence as evidence.", appears next to the file box about one and a half screens higher (measured 92 px to 387 px above the top of the window). For other boxes the page jumps to the box in error; for this one it cannot, because the code tries to put the cursor in a hidden box.
- What should have happened: jump to the Licence evidence box, or show the message beside the Save button.
- Screenshot: screenshots/branch2-regulatory-save-missing-evidence-no-visible-error-1440-light.png
- Likely file and line: src/components/pharmacy/regulatory-profile-form.tsx:237-241 (focus looks for `[name="licenceEvidenceFileRef"]`, which is the hidden input at :709) (CONFIRMED by reading the code)
- Reproduced twice: yes (three fresh loads)

### 3. When the licence file fails to upload, the real reason is hidden behind an older message
- Severity: CONFUSES
- Role, screen, size, theme: owner, /pharmacy/regulatory (Johar Town), 1440x900 light
- Steps: 1. Fill the form, press "Save this version" without a file (message "Upload a scan or photograph of the licence as evidence." appears at the file box). 2. Now choose a PNG in "Licence evidence". The upload fails (here because this test server has no file storage; in a shop it would be a dropped connection or a file that is too large).
- What happened: the box still reads "No evidence attached yet." and "Upload a scan or photograph of the licence as evidence." The owner has just done exactly that. The true reason ("Uploads are unavailable.") is never shown, because the older message wins. On a fresh page (upload first, no earlier save) the true reason is shown. "Uploads are unavailable." itself gives no next step (try again? call someone?).
- What should have happened: after a failed upload show the upload's own failure and what to do; clear the older message when a new file is chosen.
- Screenshot: screenshots/branch2-regulatory-upload-unavailable-1440-light.png (fresh page, true reason shown)
- Likely file and line: src/components/pharmacy/regulatory-profile-form.tsx:693 (`errors.licenceEvidenceFileRef ?? uploadError`), :276-300 (the old message is cleared only on success); wording at src/app/api/upload/route.ts:110 (CONFIRMED by reading the code)
- Reproduced twice: yes
- Note: the upload failing at all is this test server's setup, not a product fault.

### 4. The counter tells the cashier to ask "your owner or manager", but a manager cannot open that screen and the owner cannot finish it
- Severity: CONFUSES
- Role, screen, size, theme: cashier2 and owner, /pharmacy/counter (branch Johar Town), 1440x900 light
- Steps: 1. Sign in as QA Cashier Branch Two; the counter opens on Johar Town.
- What happened: banner "This counter cannot sell yet", pill "BLOCKS SALES", "This branch has no regulatory profile in force, so it cannot sell yet. Ask your owner or manager to set this up." The reason is clear. The "who" is half wrong: the regulatory profile screen is for the workspace administrator only (a manager gets "This page is not available to you"). The owner gets a link "Add the branch regulatory profile" that opens the right branch, fills the long form, and only then learns from the next message that DevFathom support must act ("The province rules for this branch are still provisional ... Contact DevFathom support to confirm the province rules.", src/lib/pharmacy/counter-setup.ts:69-74).
- What should have happened: name the owner only; and for a province whose rules are provisional say at once that DevFathom must confirm the rules, so nobody fills a form that cannot help.
- Screenshot: screenshots/branch2-counter-cashier2-cannot-sell-1440-light.png , screenshots/branch2-counter-owner-cannot-sell-1440-light.png
- Likely file and line: src/lib/pharmacy/counter-setup.ts:56-59 and the "Ask your owner or manager" line in the counter banner component (GUESS for the second); src/server/routers/pharmacy-onboarding.ts:427 (`adminProcedure`) (CONFIRMED)
- Reproduced twice: yes

### 5. The owner's screens do not agree about Johar Town: two say it cannot trade, the home page says the pharmacy "can sell now", the rest say nothing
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

### 6. Questions on the licence form that an owner cannot answer with confidence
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

## Seen once

### A cashier can open the cash drawer for the day on a branch that cannot sell
- Severity: CONFUSES
- Role, screen: cashier2, /pharmacy/counter (Johar Town), 1440x900 light
- Steps: 1. Counter shows "This counter cannot sell yet". 2. Type 0 in "Opening cash", press "Open drawer".
- What happened: "SUCCESS. Cash drawer opened for this counter." and the pill "DRAWER OPEN", directly under the banner that says the counter cannot sell. No bill can be started (adding "Rosta Sachet 100mg" was refused, stock stayed 540). The owner's Day close screen for Johar Town now shows an open drawer to count for a day on which the branch could not trade. The cashier has no way to close the drawer again from the counter.
- What should have happened: do not offer "Open drawer" while the branch is blocked, or say that nothing can be sold yet.
- Screenshot: screenshots/branch2-counter-drawer-open-on-blocked-branch-1440-light.png
- Likely file and line: the licence check runs only on starting a bill, dispensing and taking payment (src/lib/pharmacy/sales.ts:384, :785, :832; src/lib/pharmacy/settlement.ts:698), not on opening a drawer (CONFIRMED by reading the code)
- Reproduced twice: no (one drawer per counter computer per day; I did not open a second one)

### Code reading only, not run: recording "the next version" for a Punjab branch that is selling today would stop it selling
- Severity: BLOCKS A SALE OR A LEGAL DUTY (if it happens)
- Why not run: it cannot be undone and Gulberg is in use by another tester; also nothing can be saved on this server (no file storage).
- What the code does: "Save this version" always ties the new version to the province's own rule set, and for Punjab the only one is the provisional set (src/server/routers/pharmacy-onboarding.ts:861-868, :223-253). Saving closes the version in force (:908-913). The sale check then reads the new version and refuses it because its rules are provisional (src/lib/pharmacy/regulatory.ts:246-254). A closed version cannot be reopened and a new one must start later (:894-906), so only a DevFathom operator can bring the branch back.
- Who is exposed: Gulberg in this workspace (its working version sits on a made-up rule set), and in real life any Punjab branch that sells on a platform "placeholder" profile: the screen itself tells that owner "Finish this profile ... record a version with your real licence and premises below to complete it" (src/components/pharmacy/regulatory-profile-form.tsx:423-431). The only warning on the form is the small hint "These rules are still provisional, so this branch cannot operate on them yet." A pharmacy approved by DevFathom as a whole is not affected (the branch check is skipped for it).
- Suggested check for whoever owns PR 1920: until Punjab rules are confirmed, refuse or loudly confirm a save that would replace a version that is in force.

### Code reading only, not run: saving Johar Town's licence would flip Step 4 back to "not done" for the whole pharmacy
- The home page's licence step looks only at the branch with the newest profile (src/lib/pharmacy/onboarding.ts:272-283, :303-305). Gulberg's starts 1 Sep 2026. A Johar Town version dated today would be newer, cannot operate (provisional rules), and so "Premises and licences" would show as outstanding although Gulberg is unchanged. The save message would say "Premises and licences is still outstanding".

## What worked
- Counter at an unlicensed branch: the reason is stated in plain words, at 1440, 768 and 375, light and dark; the owner's link opens the regulatory profile already on the right branch; adding a medicine is refused and stock does not move (540 before and after).
- Regulatory form: the branch's own address and city arrive filled in; an empty form names the first empty box and puts the cursor in it; every date and number box has a clear "this is required" message.
- The regulatory screen tells the owner up front, before any typing, that recording a profile will not let a Punjab branch operate.
- Nothing was half-saved by the failed attempts (0 profile rows, 0 uploaded files).

## Could not test
- Saving the Johar Town profile (licence SYNTHETIC-QA-2, qualified person SYNTHETIC-QP-2): the licence file cannot be uploaded on this server ("Uploads are unavailable.", /api/upload answers 503 because no file storage is configured). I did not change configuration.
- Step 2, transfers both ways, partial receipt, receiving as the sender, stock in transit: needs a saved licence at both branches. Not done. "Branch transfers" was OFF when I arrived and I never switched it.
- Step 3, a cash sale and receipt at Johar Town: refused by the licence check. Day close screen for Johar Town was looked at only (not closed).
- Whether a saved Johar Town profile would in fact allow transfers while sales stay blocked (my reading of branch-transfer-policy.ts): needs a server with file storage.
- The platform operator's side (publishing rules, placeholder, approval): out of this lane; read in the code only.

## What I ran
- 12 browser scripts in scratchpad/branch2 (a1-a5 regulatory, c1-c5 counter as cashier2, o1-o4 owner tour), 16 runs; sizes 1440x900 light, 768x1024 light, 375x812 dark.
- 11 screenshots named branch2-*.png in docs/qa/e2e-2026-12-01/screenshots.
- Read-only SELECTs: regulatory profiles, rule sets, branches, organization status and approval, stock balances at Johar Town, drawer sessions, uploaded files, transfer count, audit denials.
- Code read: src/lib/pharmacy/regulatory.ts, regulatory-profile-form.ts, regulatory-start.ts, platform-approval.ts, branch-transfer-policy.ts, counter-setup.ts, onboarding.ts (part), approval-status.ts; src/server/routers/pharmacy-onboarding.ts (regulatory, saveRegulatoryProfile); src/components/pharmacy/regulatory-profile-form.tsx; src/lib/platform/commands.ts (rule publish); src/lib/storage.ts; src/app/api/upload/route.ts; src/lib/uploads/registry.ts.

## State I left in the workspace
- One cash drawer OPEN at Johar Town for business day 1 Dec 2026, opening cash 0, opened 05:58 Karachi time by QA Cashier Branch Two on counter "Counter A4EC". It will ask for a count at Johar Town's day close. No money, no bill.
- One refused attempt to add a medicine at Johar Town (one "branch operation denied" line in the audit log, reason: no profile).
- Nothing else: no regulatory profile saved, no file uploaded, no transfer, no sale, stock unchanged (189 lots, 187,650 units), "Branch transfers" still OFF, Gulberg untouched.
- My browser sessions branch2-owner (counter last set to Johar Town) and branch2-cashier2 are scratch files only.
