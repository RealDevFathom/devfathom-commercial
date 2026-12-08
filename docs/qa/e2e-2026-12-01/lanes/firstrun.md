# Lane: firstrun (a brand-new pharmacy, from nothing to its first sale)

Production build at port 3100, 8 Dec 2026. Journey clock started 14:27 UTC.
New workspace made by this lane: "QA First Run Pharmacy" (see "State left behind").
Design contract read in full: docs/design-system/DEVFATHOM-STUDIO.md.

## Journey log (step by step)

(running notes; tidied at the end)
- 14:27 Platform sign-in. First sign-in forces authenticator: key only (no QR), 10 recovery codes. Reload gives a new key each time.
- Platform "Onboard an organization": 2 screens (type, then one form of 21 boxes). Default package is "Pharmacy Chain" (2,500 seats); I chose Pharmacy Professional (all 9 pharmacy modules), 10 seats, Sindh, Karachi. Created org id cmxesovsg007w707ddjnhj1b3, slug qa-first-run, status ONBOARDING. Operator page at once offers "Approve without these 11 checks".
- Owner: /login says "Welcome back". Temp password -> /change-password -> after change the browser is sent to http://devfathom.localhost:3100/login (ANOTHER address, "Agency workspace" face); correct new password there = "Invalid email or password". Had to type the pharmacy address again by hand.
- Owner 2nd sign-in -> every address goes to /approval-authenticator-setup (authenticator forced before ANYTHING, incl. Onboarding). Owner alone is offered "Use permanent PINs instead". Set up app: 3 steps.
- Dashboard: banner "This pharmacy is still onboarding, so it cannot sell yet" + list of 10 open steps + link.
- /pharmacy Onboarding: page is 5 screens tall at 1440x900 (3567 px). First card = "How each branch closes" (Single day / Cash shifts), second = "Create your PIN" (though authenticator was just set up), third = Activation status BLOCKED with the 10 steps, fourth = the 12 steps again.
- Step 1 Organization type: "Confirm this step" -> box "Where is the evidence recorded?" (hint "Board minute 2026-09-02, or a link to the signed document"). Typed "yes it is a pharmacy": accepted, DONE.
- Step 2 Legal business -> /organization: legal name is NOT on that page. No link back to Onboarding.
- Step 3/4 -> /pharmacy/regulatory. Sindh offered: licence category only "RETAIL", schedules only "G" (these come from a rule row a test fixture put in the database, id e2e_first_sale_sd; Punjab row is provisional). Address prefilled from what the operator typed. Upload of licence photo worked (200). "Version 1 saved. Premises and licences is now marked done on your setup steps."

## Findings

### FR-1. Onboarding step 8 "Medicine catalog readiness" never turns Done for an owner who adds medicines the way the screen tells them to
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the owner's screen says DevFathom approves the pharmacy only "once every step below is done")
- Role, screen: new owner, /pharmacy (Onboarding) and /pharmacy/medicines, 1440x900 light
- Steps: 1. New pharmacy, owner signed in. 2. Onboarding, step 8, press "Set up medicines and packs". 3. On Medicine catalogue use the first thing offered, "Medicine import template": upload a 10-row file made from the template (names, pack sizes, MRP, barcodes). 4. Choose "Packs", "Stage for review", "Ask to create 10 medicines", approve it, "Create medicines". The screen says "10 medicines in this file · 10 created · 0 still to create · ALL MEDICINES CREATED". 5. Go back to Onboarding.
- What happened: step 8 still says "NEEDS YOU: Publish a medicine, then attach the barcode printed on its pack so opening stock can be imported by barcode." There is no "Publish" button anywhere the owner has been. The database has the 10 medicines, all marked saleable, each with its barcode. The step only counts a medicine that came through a different, hidden route: the collapsed "Medicine reference connectors" panel at the very bottom of the page, which wants a different file (columns productName, brandName, manufacturer, drapRegistrationNumber, strength, dosageForm, pack, barcode, alias, rx, restricted, controlled, rowSourceKey), then "Preview normalized rows", "Run 1 rows now", "Confirm reference proposal", "Publish assertions". The repository's own first-sale test has to use that route, and to get through it the test owner must first invite a SECOND administrator whose only job is to tick "Approve medicine catalogue changes" on the owner, because an owner cannot be given that right by themselves.
- What should have happened: medicines created from the import template (the route the page puts first and describes as enough to sell) should complete step 8; or step 8 should say in plain words what else is needed and link to it.
- Screenshot: screenshots/firstrun-step8-still-needs-you-1440-light.png and firstrun-medicines-all-created-1440-light.png
- Likely file and line: src/lib/pharmacy/onboarding.ts:324-354 (medicineCatalogReady counts only pharmacy_medicine_publication_entries in a PUBLISHED batch; the import creates none) (CONFIRMED by reading the code and by SQL: 10 saleable medicines, 10 barcodes, 0 publication entries)
- Reproduced twice: yes (state checked after creation and again after later steps and a fresh sign-in)

### FR-2. After the forced password change the owner is thrown out to a different web address, where the new password is refused
- Severity: CONFUSES (first five minutes of the product; looks like the new password did not work)
- Role, screen: new owner, /change-password, 1440x900 light
- Steps: 1. Sign in at the pharmacy's own address (http://qa-first-run.localhost:3100/login) with the temporary password from DevFathom. 2. "Change your password": type the temporary one, a new one twice, press "Change password".
- What happened: the browser lands on http://devfathom.localhost:3100/login, which is not the pharmacy's address. The page is dressed as "AGENCY WORKSPACE - Sign in to continue your client and project work", not as a pharmacy. Typing the email and the NEW password there gives "Invalid email or password. Please try again." Nothing says "your password was changed" and nothing says "go back to your pharmacy's address". The owner has to remember and retype the pharmacy address; there the new password works.
- What should have happened: after the change, return to the same pharmacy address with a line "Password changed. Sign in with your new password."
- Note: on this test server the main address happens to be another company's workspace. On a live server the main address would be DevFathom's own, so the face would differ, but the jump away from the pharmacy's address is the same code. The repository's first-sale test works around it ("Password rotation may return to the runtime's canonical host").
- Screenshot: screenshots/firstrun-after-password-change-other-address-1440-light.png
- Likely file and line: src/app/change-password/change-password-form.tsx:17 with src/lib/auth/sign-out.ts:49 (signOut with a relative '/login' goes to AUTH_URL) (CONFIRMED by reading the code)
- Reproduced twice: see the sign-out check in the journey log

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


## Seen once

## Notes on earlier findings

## What worked

## Could not test

## What I ran

## State left behind
