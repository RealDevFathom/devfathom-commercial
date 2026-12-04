# Lane: authcode (a pharmacy where approvals use an authenticator app, which is the default for a NEW pharmacy)

Workspace: "PH-PUR Acceptance Pharmacy" (http://ph-pur-e2e.localhost:3100), production build, 1 Dec 2026, 00:53 to about 01:25 UTC.
People: Rabia Receiver (receiver@ph-pur.test, workspace role Admin, title "Receiving pharmacist") and Adnan Approver (approver@ph-pur.test, Staff, title "Branch manager").
Design contract read: docs/design-system/DEVFATHOM-STUDIO.md.
The 6-digit codes were made by a small script in my scratch folder (RFC 6238, SHA-1, 30 s, 6 digits) from the setup key the screen showed. Keys and recovery codes are kept only in the scratch folder; screenshots in docs/ have the QR code, key and recovery codes blurred.

Short answers to the four questions asked:
1. A new approver sees ONE screen, "Set up your authenticator app", and can do nothing else: no selling, no goods in, no stock, no settings. They can sign out. The screen does not say what to do without a smartphone, and gives no contact.
2. Set-up is three steps (password, scan or type a key and enter a code, save 10 recovery codes) and works. The dead ends are listed below: a refresh quietly changes the key, every wrong code gets the same message, the recovery codes can be lost for good by closing the tab, and five password entries in 15 minutes lock the person out of the whole account.
3. In this workspace only ONE thing asks for an approval: a direct purchase (goods in with no purchase order). The receiver picks the approver's name and types the approver's 6-digit code on the receiver's own screen, once. Receiving against a sent purchase order, posting it with a shortage and resolving the exception ask for no approval at all. The counter cannot be used here (neither person has the right to sell and nobody can give it), so no counter approval could be tested.
4. No owner-level person exists in this workspace (the Admin is not treated as the owner), so nobody can see the switch here. I looked at it (without touching it) as the owner of the other workspace: it sits on the owner's personal Settings page inside the card "Authenticator for approvals".

## Findings

### 1. A new approver can do no work at all until an authenticator app is set up, and the screen offers nothing to someone without a smartphone
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Rabia Receiver and Adnan Approver, /approval-authenticator-setup (every other address sends them back to it), 1440x900 light and 375x812 dark
- Steps: 1. Sign in as receiver@ph-pur.test in a pharmacy where the authenticator switch is at its default (ON). 2. Try to open Dashboard, Sell (/pharmacy/counter), Goods in (/pharmacy/purchasing/receiving), Stock (/pharmacy/inventory), Settings, Team.
- What happened: every address goes to one screen, "Set up your authenticator app". The only buttons are "Continue" and "Sign out". Nothing can be sold, received or even looked at. The text says "Your account opens once the app is set up." It does not say what to do if the person has no smartphone, has a phone with no room or no data to install an app, or left the phone at home. There is no "ask your owner" line, no help link, and no contact. It does not show whose account this is or which pharmacy (no name, no email, no pharmacy name, no logo), and it does not say how long set-up takes.
- What should have happened: one line telling the person who to ask when they cannot install an app (the owner can switch the pharmacy to PINs), plus the signed-in name and the pharmacy name. Consider letting the person keep doing ordinary work that needs no approval (in this workspace receiving a purchase order needs none, see "What worked") and asking for the app only when they first approve something.
- Note: the repository's own purchasing browser test stops at this screen for the same reason.
- Screenshot: screenshots/authcode-setup-first-screen-375-dark.png
- Likely file and line: src/app/approval-authenticator-setup/page.tsx:31-51; the rule is src/lib/approval-authenticator-gate.ts:118-142 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver and approver, two separate browsers)

### 2. Five password entries in 15 minutes lock the person out of their whole account, with "Too many attempts. Try later." and no time given
- Severity: BLOCKS A SALE OR A LEGAL DUTY
- Role, screen: Adnan Approver, /settings then /approval-authenticator-setup, 1440x900 light
- Steps (what a manager who lost a phone would do): 1. Set up the app (password entry 1; a page refresh during set-up costs another, see finding 3). 2. Later open Settings, "Lost your phone? Use a recovery code". 3. Type a recovery code with a typing mistake, with the right password: "That recovery code is not valid or has already been used." 4. Type it as it might be copied from paper, in capitals with a space in place of the dash: same refusal. 5. Type it exactly: accepted, the app is removed and the person is sent to "Set up your authenticator app". 6. Enter the password and press Continue.
- What happened: "Too many attempts. Try later." Every later try gave the same line (I tried at 01:04, 01:05 and 01:08 UTC). Because the account is closed until the app is set up (finding 1), the person can do nothing at all: not approve, not receive, not even open Settings. The message does not say how long to wait (the code says 15 minutes from the first entry) and correct passwords count towards the limit just like wrong ones.
- What should have happened: a correct password should not use up attempts; the message should say when to try again ("Try again after 6:11 AM"); and a person who has just used a recovery code should not be shut out of the set-up that the recovery code exists for.
- Screenshot: screenshots/authcode-setup-too-many-attempts-1440-light.png
- Likely file and line: src/lib/password-reauthentication.ts:24-25 (limit of 5 per 15 minutes counted before the password is checked) and src/server/routers/approval-authenticator.ts:87-89 (the message) (CONFIRMED by reading the code)
- Reproduced twice: yes (three separate page loads over four minutes all refused)

### 3. Refreshing the page during set-up quietly changes the key, so the code from the phone is refused with no explanation
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup, 1440x900 light and 375x812 dark
- Steps: 1. Enter the password, press Continue: the QR code and "Setup key" appear. 2. Add the account in the phone app. 3. The page is refreshed (or the browser tab is reopened, or the phone screen locks and the page reloads). 4. The screen is back at "Your current password". Enter it again. 5. Type the 6-digit code the phone shows.
- What happened: "That code is incorrect. Try again." every time. The screen made a new key at step 4 and the phone still holds the old one. Nothing says the key changed or that the old entry in the app must be deleted and the new QR scanned. The person now also has a dead entry in their app with the same name as the working one.
- What should have happened: keep the same key until set-up is finished, or say plainly "This is a new key. Remove the earlier entry from your app and scan this one."
- Screenshot: screenshots/authcode-setup-old-key-refused-375-dark.png
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:30 (the step is kept only in the page's memory) and src/server/routers/approval-authenticator.ts:240-290 (GUESS for the exact line that makes a new key each time)
- Reproduced twice: yes (receiver, then approver)

### 4. Every refused code gets the same message, so a phone with the wrong time can never find out why
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup; receiver, /pharmacy/purchasing/receiving (direct purchase)
- Steps: at the set-up step "6-digit code from your app" I typed, one after another: a wrong code (000000), a code 5 minutes old, a code 90 seconds ahead (what a phone whose clock runs fast shows), and a code from the earlier key (finding 3).
- What happened: all four gave "That code is incorrect. Try again." A code up to one step old (30 to 59 seconds) is accepted, which is good. Nothing on the screen mentions the phone's clock. A phone whose time is off by more than about a minute will be refused for ever and the person cannot tell why. On the direct purchase form the same situation gives "An authorized approver must enter a valid PIN." (see finding 7). One more case found: the code a person uses to finish set-up is spent by the set-up itself, so if a colleague asks for an approval straight away and is given the code still showing on the phone, it is refused with that same PIN line (seen at 01:12 UTC, right after Adnan set up again; the next code, 30 seconds later, worked). Each code works once, and nothing on any screen says so.
- What should have happened: after a refusal, add one line: "Codes change every 30 seconds. Wait for a new one. If it keeps failing, set your phone's date and time to automatic."
- Screenshot: screenshots/authcode-setup-old-key-refused-375-dark.png (same message)
- Likely file and line: src/server/routers/approval-authenticator.ts:323 (CONFIRMED by reading the code)
- Reproduced twice: yes

### 5. The recovery codes are lost for good if the tab is closed on the last step, and there is no way to see them again or get new ones
- Severity: CONFUSES
- Role, screen: receiver and approver, /approval-authenticator-setup (last step) and /settings, 1440x900 light
- Steps: 1. Finish set-up up to "Save your recovery codes" (10 codes, shown as xxxxx-xxxxx). 2. Do NOT tick "I have saved my recovery codes"; close the tab or type another address. 3. Open the workspace again, go to Settings.
- What happened: the workspace opens normally (the tick box is not enforced once the tab is gone). Settings says "10 recovery codes left." and offers only "Lost your phone? Use a recovery code". There is no button to show the codes again or to make new ones, and the last step has no Copy, Print or Download button. A person who lost the codes only finds out on the day the phone is lost. Then the only way is "ask the owner or an administrator to reset it"; an administrator cannot reset themselves (finding 6).
- What should have happened: a "Make new recovery codes" button in Settings (asking for the password or a code), and Copy / Print on the last step.
- Screenshot: screenshots/authcode-setup-recovery-codes-375-dark.png and authcode-settings-no-way-to-see-recovery-codes-1440-light.png
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:170-211 and src/app/(app)/settings/approval-authenticator-section.tsx:449-484 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver, then approver)

### 6. Settings offers an administrator a "Reset" button for their own authenticator, takes the password, then refuses: "Ask the owner to reset your approval authenticator."
- Severity: CONFUSES
- Role, screen: Rabia Receiver (Admin), /settings, card "Authenticator for approvals", 1440x900 light
- Steps: 1. Under "Reset a member's authenticator" the only name listed is her own, with a "Reset" button. 2. Press Reset, enter the password, press "Confirm reset".
- What happened: "Ask the owner to reset your approval authenticator." The button was offered for something that is never allowed, and the password entry counted towards the limit in finding 2. In this workspace nobody is the owner, so there is no one to ask.
- What should have happened: do not list the signed-in person, or show the line "Only the owner can reset yours" in place of the button.
- Screenshot: screenshots/authcode-settings-reset-self-refused-1440-light.png
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:533-620 and src/lib/approval-authenticator.ts:298 (CONFIRMED by reading the code)
- Reproduced twice: yes (two separate visits to Settings)

### 7. Screens still say "PIN" while they need the 6-digit app code (grouped; likely covered by PR 2442/2377)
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

### 8. On the direct purchase form the approver's code is asked for in the middle of a long form, so it has usually expired by the time the form is sent
- Severity: CONFUSES (it stops the work until the approver reads out a second code)
- Role, screen: Rabia Receiver, /pharmacy/purchasing/receiving, "Direct purchase — no purchase order", 1440x900 light
- Steps: 1. Fill the form from top to bottom: reference, supplier, invoice number and dates, warranty, reason, "Approved by" = Adnan Approver, "Approver PIN" = the code Adnan reads out. 2. Carry on down the form: choose the medicine, then batch, expiry, precision, MRP, packs, price, shelf (eight more fields below the code). 3. Press "File direct purchase (draft)". I simulated a person who takes a minute and a half over step 2 by entering a code 95 seconds old.
- What happened: refused with "An authorized approver must enter a valid PIN." The page jumps back up to the red "Approver PIN" box, but the message itself is printed under the "File direct purchase (draft)" button about a thousand pixels lower, out of sight. The filled-in fields are kept (good), including the dead code. The approver has to be asked for a new code.
- What should have happened: ask for the code last, next to the button (or in a small box after pressing the button), show the refusal next to the code box, clear the dead code, and say "That code has expired, ask for the current one."
- Screenshot: screenshots/authcode-direct-purchase-stale-code-1440-light.png (the jump to the red box, no message in view) and authcode-direct-purchase-stale-code-message-1440-light.png (where the message is)
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1286-1294 (field placed before the line capture) (CONFIRMED by reading the code)
- Reproduced twice: yes

### 9. Two different "authenticator" set-ups sit side by side in Settings and nothing says they are separate
- Severity: CONFUSES
- Role, screen: receiver and approver, /settings, 1440x900 light
- Steps: 1. Finish the forced set-up. 2. Open Settings.
- What happened: the card "Two-Factor Authentication" ("enter a code from an app on your phone along with your password") shows a button "Enable two-factor authentication" as if nothing had been set up, right beside "Authenticator for approvals: SET UP". A person who has just scanned a QR code is asked to do what looks like the same thing again. If they do, their app holds two entries for the same pharmacy and they must know which code goes where.
- What should have happened: one sentence on each card saying what it is for ("for signing in" / "for approving refunds and discounts") and that they are separate; or one app entry for both.
- Screenshot: screenshots/authcode-settings-two-authenticators-1440-light.png
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:111-125 and the two-factor card on the same page (GUESS for the second file)
- Reproduced twice: yes (both people)

### 10. Setting up on the phone itself: the QR code cannot be scanned and the 32-letter key has no Copy button
- Severity: CONFUSES
- Role, screen: Adnan Approver, /approval-authenticator-setup step 2, 375x812 dark
- Steps: 1. Sign in on the phone (the only device many shop staff have). 2. Enter the password, Continue.
- What happened: the instructions say "Scan this QR code, or add an account with the setup key below." A phone cannot scan its own screen. The key is 32 letters and digits in one unbroken line of 12-pixel type, with no Copy button and no "Open in authenticator app" link; it has to be selected by a long press or copied by hand, and a refresh on the way back from the app changes it (finding 3). The instructions name Google Authenticator and Microsoft Authenticator but do not say where to get them or that they are free.
- What should have happened: a Copy button, the key shown in groups of four, and on a phone a button that opens the authenticator app directly.
- Screenshot: screenshots/authcode-setup-scan-step-375-dark.png (QR and key blurred by me)
- Likely file and line: src/app/approval-authenticator-setup/setup-form.tsx:131-141 (CONFIRMED by reading the code)
- Reproduced twice: yes (receiver at 1440, approver at 375)

### 11. After a direct purchase is saved, the form stays filled in with the purchase just saved, the approver's code included
- Severity: CONFUSES
- Role, screen: Rabia Receiver, /pharmacy/purchasing/receiving, "Direct purchase — no purchase order", 1440x900 light
- Steps: 1. Fill the direct purchase form and press "File direct purchase (draft)". 2. The green line "Direct purchase DP-QA-AUTH-1 drafted with a recorded bypass…" appears at the top. 3. Scroll down to the form.
- What happened: reference, invoice number, batch and the six characters in "Approver PIN" are all still in the boxes. A second press tries to file the same purchase again; a receiver starting the next purchase must overwrite every box and may leave the previous invoice number or batch in place. Same family as DEV-1069 (substitution form), on a different form.
- What should have happened: an empty form after a successful save.
- Screenshot: none in docs (the values were read from the boxes by the script)
- Likely file and line: src/app/(app)/pharmacy/purchasing/receiving/page.tsx:1200-1300 (GUESS)
- Reproduced twice: yes (DP-QA-AUTH-1 and DP-QA-AUTH-2)

## Seen once, or confirmed only by reading the code

### S1. Turning the authenticator ON takes one tap with no question asked, and it closes every approver's account, the owner's included, until each sets up an app
- Severity: BLOCKS A SALE OR A LEGAL DUTY (if it happens during trading hours)
- Role, screen: the owner, /settings, card "Authenticator for approvals", switch "Require authenticator for approvals"
- How I know: read in the code, NOT pressed. Pressing it in the shared workspace would have locked out every other tester's manager, pharmacist and owner; the authcode workspace has nobody who is treated as the owner. Turning it OFF asks for a code or the password and shows a red warning box. Turning it ON sends the change straight away: no "are you sure", no password, no list of who will be affected. From the next click, every person who can approve (the owner, managers, pharmacists) lands on the screen in finding 1 and can do nothing until they have set up an app.
- The description under the switch (seen on screen, screenshot below) reads: "On by default. Approvals take a code from each person's authenticator app, not a fixed PIN. Anyone who can approve must set up the app before their account works. Staff with no login keep their PIN. Off: everyone approves with their permanent PIN, and app codes are not accepted; apps stay set up for when you turn it back on." It does mention "before their account works", but in small grey type, without saying "this starts the moment you turn it on, and it includes you". The switch itself is small and sits on the owner's PERSONAL settings page between the password card and Appearance, although it changes the rule for the whole pharmacy.
- What should happen: turning it on should show who will be asked (names and count), warn that they cannot work until they finish, and offer "start tomorrow" or "ask at next sign-in".
- Screenshot: screenshots/authcode-owner-switch-description-1440-light.png (taken as owner of "Fathom Pharmacy E2E", nothing pressed)
- Likely file and line: src/app/(app)/settings/approval-authenticator-section.tsx:286-298 and src/server/routers/approval-authenticator.ts:496-552 (CONFIRMED by reading the code)

### S2. After an administrator resets someone's authenticator, neither screen says that person is now shut out
- Seen once: Rabia pressed Reset for Adnan Approver and saw "Reset. The member can set up a new authenticator." Adnan's next click landed on "Set up your authenticator app" with no word that an administrator had reset it, and he could do nothing else until he finished (finding 1). The reset box also gives no warning before "Confirm reset".

### S3. The approved direct purchase does not name who approved it
- Seen once: the receipt panel says "Bypass approved 1 Dec 2026, 6:00 AM PKT. Recorded permanently." with no name, although Adnan Approver was chosen and his code was taken.

### S4. Signing out from the set-up screen lands on a different address
- Seen once: "Sign out" on /approval-authenticator-setup went to http://devfathom.localhost:3100/login, not the pharmacy's own address. This may be how this test machine is set up (its sign-in address is configured to that host), so it is noted, not claimed.

### S5. The stock write-off form is shown to a person without stock rights and refuses only after it is filled in
- Seen once: Rabia Receiver filled "Adjustments and write-off custody" (1 unit, witness Adnan, a code) and got "You don't have inventory access — ask an owner." Nothing was written off (available stock stayed at 90 units).

### S6. Words a shop owner would not know, seen in passing in purchasing
- "Ordered 100 canonical units" (shortage exception), "Bypass approved", "draft predates verified approval", "Posting creates the batch lot, both dispositions and any match exception in one transaction".

### S7. A recovery code is refused unless typed exactly in small letters with the dash
- Severity: CONFUSES
- Role, screen: Adnan Approver, /settings, "Lost your phone? Use a recovery code", 1440x900 light
- Steps: 1. Open the recovery code box. 2. Type a valid code in capital letters with a space where the dash is (as it is easily copied from a handwritten note). 3. Enter the right password, press "Use code".
- What happened: "That recovery code is not valid or has already been used." The same code typed in small letters with the dash was accepted. Each refused try also uses up one of the five password entries in finding 2 and one of five recovery tries.
- What should have happened: ignore capitals, spaces and dashes.
- Screenshot: none (the box shows only the one-line message)
- Likely file and line: src/server/routers/approval-authenticator.ts:369-371 (the typed code is hashed as typed) (CONFIRMED by reading the code)
- Reproduced twice: no (tried once; the cause is confirmed in the code)

### S8. The counter opens for a person who may not sell, then answers "DANGER. You do not have permission for this action." to a search
- Severity: CONFUSES
- Role, screen: Rabia Receiver (Admin, no selling right), /pharmacy/counter, 1440x900 light
- Steps: 1. Open "Sell" in the top menu: the full counter opens with the search box, cart and pay button. 2. Type "Amox".
- What happened: two red boxes, "DANGER / You do not have permission for this action." and again under the search with buttons "Retry search" and "Capture as unfulfilled demand". Beside the pay button: "Payments are taken by counter staff." Nothing says which permission or who can give it. On Team the Admin cannot give it either: every tick is greyed with "You cannot change this: you cannot do it yourself." or "Only the owner can change this", and "Start from a ready-made role" has an empty list.
- What should have happened: do not show Sell to someone who cannot sell, or open with one plain line: "You cannot sell. Ask the owner for the Take payment right."
- Screenshot: none saved in docs (working screenshot only)
- Likely file and line: (GUESS) the counter page under src/app/(app)/pharmacy/counter
- Reproduced twice: no (one visit; the other lanes may have this from the other workspace)

## What worked
- Sign-in, then the forced set-up, for both people: password step refuses a wrong password with "Your current password is incorrect."; the code box takes digits only; a code one step old (30 to 59 s) is accepted; 10 recovery codes are shown; "Continue to the workspace" stays greyed until the box is ticked; the workspace then opens.
- No horizontal overflow on the set-up screen at 375 wide; dark theme is readable.
- Sign out from the set-up screen works (the session ends; the dashboard then asks for sign-in).
- While set-up is pending the server refuses other requests too ("Set up your authenticator app for approvals before continuing.").
- Receive against a sent purchase order with a shortage: opened PO-E2E-1-20261201001514, captured 7 of 10 packs, filed draft GRN-QA-AUTH-1, posted it ("Receipt posted with 1 match exception"), exception read "expected 100 units, observed 70", resolving with an empty note was refused ("How was this settled? is required."), resolved with a note; open exceptions back to 0; stock showed 70 units, 7 strips, in Front shelf. No approval was asked anywhere in this flow.
- Direct purchase with the approver's current app code typed on the receiver's screen: accepted once per code; draft DP-QA-AUTH-1 posted; stock rose from 70 to 90 units. A used code and an expired code are both refused.
- Lost-phone path with a recovery code: the code is spent, the app is removed and the person is sent to set-up again (then hit finding 2).
- Lost-phone path through an administrator: Rabia (Admin) reset Adnan's authenticator from Settings with her password ("Reset. The member can set up a new authenticator."); Adnan set up again and his new codes approved a second direct purchase (DP-QA-AUTH-2).
- Settings shows "10 recovery codes left."

## Could not test
- Every counter approval (open drawer, cash sale, discount approval, return or refund approval, how often a code is asked in one flow): neither person in this workspace may sell, the Admin cannot grant it (all ticks greyed), there are no ready-made roles to assign and no owner. Stated on screen as "You do not have permission for this action."
- The owner switch on screen in this workspace: nobody here is treated as the owner (the users table shows Rabia as ADMIN with two personal permissions and no owner role; Adnan as EMPLOYEE). Looked at, not pressed, in the other workspace.
- "Use permanent PINs instead" on the set-up screen: it is offered only to the owner; not shown to either person here.
- Stock write-off with a witness code, purchase order approval, supplier returns with a witness: the two people lack the rights or there was no such document; requisition to approved order was not walked for lack of time.
- A real phone and a real authenticator app (codes were generated by script), and a phone with a wrong clock (simulated with codes 90 s early and 5 min late).

## What I ran
- 26 browser scripts in (tester working files) authcode (01-…js to 26-…js) through run.mjs with sessions authcode-receiver, authcode-approver (and authcode-owner, a copy of the owner sign-in for the other workspace, used for ONE look at /settings with no clicks). Sizes: 1440x900 light for most, 375x812 dark for the approver's set-up.
- totp.mjs (RFC 6238 generator, checked against the RFC test value).
- Read-only SELECTs: organizations (switch value), users, user_permission_overrides, organization_roles, approval_authenticators, pharmacy_goods_receipts for the workspace.
- Code read: src/app/approval-authenticator-setup/*, src/lib/approval-authenticator*.ts, src/lib/password-reauthentication.ts, src/lib/rate-limit.ts, src/server/routers/approval-authenticator.ts, src/app/(app)/settings/approval-authenticator-section.tsx, purchasing receiving/orders/returns pages.
- 16 screenshots saved as screenshots/authcode-*.png.

## State left in the workspace "PH-PUR Acceptance Pharmacy"
- Both people now have an authenticator set up (Rabia once; Adnan four times in all: first set-up, after a recovery code, and twice after that, the last after an administrator reset). Each has 10 unused recovery codes. The current keys and Adnan's recovery codes are in my scratch folder only (secret-receiver.txt, secret-approver.txt, recovery-approver.txt). Rabia's recovery codes were not kept (finding 5); a scratch screenshot shows them.
- The repository's purchasing browser test will now get past the set-up screen as the receiver, because she is enrolled.
- Purchase order PO-E2E-1-20261201001514: 7 of 10 packs received (70 units), so 30 units remain outstanding. PO-E2E-1-20261201000132 untouched.
- Goods receipts: GRN-QA-AUTH-1 POSTED (70 units, batch BATCH-QA-AUTH-77); DP-QA-AUTH-1 POSTED (direct purchase, 20 units, batch BATCH-DP-QA-AUTH-1); DP-QA-AUTH-2 left as a DRAFT (direct purchase, 20 units, batch BATCH-DP-QA-AUTH-2, not in stock).
- One shortage exception raised and resolved with the note "Supplier confirmed a short ship of 3 packs; balance cancelled. QA synthetic."
- Stock at Saddar branch, Front shelf: 90 units of Amoxicillin 500mg capsule.
- The authenticator switch is unchanged (still ON here, still OFF in "Fathom Pharmacy E2E"). No roles, permissions or settings were changed. Nothing was pressed in "Fathom Pharmacy E2E".
- Harness files added: state-authcode-receiver.json, state-authcode-approver.json, state-authcode-owner.json in the qa scratch folder.
