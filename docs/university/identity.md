# University learner access and evidence review

## Configure sign-in and delivery

1. Activate the institution on its own tenant host and enable University Core. The portal accepts institutions in **Active** or **Grace** status. Enable Admissions for `/apply`, and the relevant academic, finance, service or research modules for records at `/student`. Both routes support `?lang=ur`.
2. Configure the application and jobs worker with the same deployment secrets. Set `AUTH_SECRET` to at least 32 random bytes. Set `PLATFORM_ENCRYPTION_KEY` to a protected 32-byte base64 key or 64 hexadecimal characters. Back up the key separately from the database. Replacing it requires a managed migration of encrypted identifiers, document parts and duplicate lookup keys. A simple replacement makes existing evidence unreadable.
3. For live delivery, set `EMAIL_DELIVERY_MODE=send`, `BREVO_API_KEY` and a verified `BREVO_SENDER_EMAIL`. Optionally set `BREVO_SENDER_NAME`. Confirm provider limits before a large intake. Run `bun run platform:jobs` every five minutes. Keep the web and worker credentials in the deployment secret store.
4. Test with an authorized mailbox. A learner enters an eight-digit code within 15 minutes. Five incorrect attempts exhaust that code. A successful sign-in consumes it and creates an eight-hour learner session. **Sign out on every device** expires the learner’s active sessions and outstanding codes. Staff use their separate staff sign-in. A verified staff link enables navigation between the two workspaces without granting staff privileges to the learner session.

For a disposable pilot only, use `EMAIL_DELIVERY_MODE=capture` with a private absolute `EMAIL_CAPTURE_FILE` path outside version control. This file contains working sign-in codes. Restrict access, remove it after testing and never attach it to a support ticket. The browser test uses the same capture settings as the server, the synthetic university seed and a disposable `UNIVERSITY_DEMO_PASSWORD`.

```sh
PLAYWRIGHT_BASE_URL=http://pilot.localhost:3000 \
  bunx playwright test tests/e2e/university-learner.spec.ts --project=chromium-desktop --workers=1
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` if using a system Chromium build.

## Verify an applicant

Check the current filename after replacing a document. Uploading an older, superseded copy again leaves the current file in place. To correct it, upload a new revision.

Compare the submitted qualification and equivalence reference with the staff assessment. Earlier assessments may predate separate storage of submitted values. Use the original evidence for those cases.

1. In **Faculties and staff access**, an institution administrator uses **Manage identity reviewers** to designate a different active admissions officer, registrar or university administrator. Record an appointment reference. Verify that the reviewer has the correct campus or department coverage and admissions access. Use the same action to revoke the designation when the assignment ends.
2. Every intake requires **Identity** and **Qualification**. Before approval, use **Set required intake evidence** to add **Equivalence**, **Supporting evidence** or both. Publication locks these requirements.
3. The applicant saves legal details and a qualification draft at `/apply`, submits during the intake period and uploads each file under its category. Use a PDF, JPEG or PNG of up to 5 MB. Re-select the same file to resume an interrupted upload. Four new files or 10 MB per 24 hours and 20 stored files per applicant are the current limits.
4. Open [Admissions documents](/university/admissions/documents) and locate the applicant. Enter a case reference or review reason before choosing **Inspect identification**. Each inspection records the actor, reason, time and evidence revision. Keep CNIC numbers and other private details out of free-text fields. Staff cannot inspect their own linked learner record.
5. Download the latest file for each required category, compare it with the information supplied and select **Verify selected file** or **Request replacement**. Do this within 30 minutes of inspection. Repeat the inspection if the window expires. Record the identity decision separately using **Verify identity** or **Request correction**.
6. Choose the correction message that describes what the applicant must fix. The learner sees it in English or Urdu. Internal review notes stay with staff. The learner can replace a file in the same category or resubmit corrected details. Recheck the latest files after an identity revision. **Matriculate** requires an accepted offer, verification of the current identity and approval of every latest mandatory document for that revision.

After matriculation, verified identity details are read-only for the learner. To correct a legal name or identification number, check the new evidence and request a correction. Verify the revised identity and review its documents again.

If a duplicate appears, inspect the matched record within your authorized coverage. Refer a match outside that coverage to an institution reviewer. CNIC, CRC and NICOP numbers share one national identity check. Passport matching uses the entered nationality and passport number. A second record cannot claim an identifier already verified by the same university. If this is a returning learner, recover access to the original record. For a mistaken identifier, request a correction. The system preserves both histories and never merges them automatically.

## Recover a learner account

1. The learner presents identity evidence to the registrar in person and supplies a new email address unused at this university.
2. In **Faculties and staff access**, an administrator selects **Request a learner email change**, chooses the original learner, confirms the address and records an in-person check reference.
3. A different administrator independently checks the evidence and pending request. In **Review a learner email change**, confirm the destination and choose **Approve** or **Reject**. Approval expires existing credentials and suspends sign-in at the old address during the recovery window.
4. The learner requests a fresh code at the new address and signs in within 24 hours of the original request. Only this step changes the address. Existing applications, academic records and balances stay with the same learner. A rejected or expired request leaves the original address in place. Start a new request after checking the evidence again.

## Send and monitor notices

Use **Publish a bilingual announcement** in **Faculties and staff access**. Enter both versions, choose applicants, active students or both groups, and confirm the audience. Keep personal details out of announcements. The office lists recipient, sent and read counts.

Learners see notices in the inbox on either portal page. Decisions, corrections, published results and changes to a section’s main time or room generate notices. The worker adds a reminder for positive outstanding balances due today or within three days, once per learner and due date in Pakistan time. It sends a separate bilingual email to each recipient directing them to sign in. Grades, amounts, identity numbers, attachments and free-text announcements stay in the portal.

Delivery runs in rotating groups of up to 12 eligible institutions and 100 notices per institution per pass. Demo tenants are skipped. An approved account recovery pauses notice delivery until the learner signs in at the new address or the request expires. A failed send leaves the inbox entry available and schedules retries starting at ten minutes, doubling up to 320 minutes. If sent counts stall, check the worker schedule, tenant status, licensed module, provider credentials and quota. Avoid republishing the announcement while the existing queue retries.
