# Running a Pakistani university on DevFathom

## Provision and open an intake

1. In the platform console, create an organization with the University vertical and the University Integrated package. Set its tenant host, PKR currency, Asia/Karachi time zone and staff and active-student allowances. The integrated package starts at 250 staff seats and 25,000 active students. Leave the organization in onboarding while its first administrator sets up the institution. Configure the organization’s transactional email sender before inviting applicants.
2. On the tenant host, open **University offices**. Invite staff with the appropriate university role. Under **Faculties and staff access**, assign explicit institution, campus or faculty/department coverage. Institution-wide coverage is required for admitting students against the commercial allowance, migration sign-off, financial close and census. Assign an institution-wide registrar, an independent finance approver and a grade moderator. Designate identity reviewers individually. Appoint signers for HEC evidence, university verification, payroll and the annual census with their authorization references. An administrator can replace or withdraw a signer.
3. The registrar creates the first campus with recognition evidence. Check that both mandatory items in Institution setup are complete and finish the activation checklist in the platform console. The registrar adds programs with PQR and accreditation references, and intakes with dates, seats, curriculum version, grading bands and course requirements. Assign programs to their academic departments. Record the applicable seat categories, qualification and admission-test weights, course tuition and elective or research requirements. Publish only approved intakes.
4. The finance approver or University administrator sets the collection account. The bursar issues fee challans and matches incoming payments. The public tenant paths are `/apply` and `/student`. Both support English and Urdu. Applicants sign in with a short-lived code sent to their verified email address. Staff review supporting documents through the Admissions office. The registrar matriculates an accepted offer, and the student registers for an eligible section.

Keep the authoritative HEC campus, qualification and policy references alongside the version the university adopted for each intake. Independently retain the academic and bank evidence required by the institution’s retention policy. [HEC policies](https://www.hec.gov.pk/english/policies/Pages/default.aspx) · [Pakistan Qualification Register](https://www.hec.gov.pk/english/services/universities/pqr/Pages/default.aspx)

## Daily operations

- Use the dashboard counts to open pending applications, accepted offers, waitlists, unmatched payments or refunds. Filter queues, search by name or reference and open a record to review its history and choose an action. Office access depends on the licensed modules, assigned coverage, system role and permissions. Support sessions cannot authorize University work.
- Follow [Identity and recovery](identity.md) for document corrections, independent reviews, mailbox changes and bilingual notices. Learners use the same portal throughout study and after graduation. Establish the required documents before approving an intake.
- Follow [Teaching and assessment](teaching.md) to define term windows, section meetings, credit limits and assessment weights before registration. Instructors have a teaching workspace with section rosters and scores. A separate reviewer can return work with a reason before publication. Resolve published-grade disputes through appeals.
- To check setup, an administrator can open **University offices** and look for an assigned instructor, an enrolled student, published course material and an institution-wide bursar and finance approver. These indicators describe records in this institution. They do not change activation requirements or confirm that an external provider is connected.
- Instructors use **Course materials** to publish lessons and assignments in their own sections. Enrolled students use **My courses** at `/student/courses` to submit work and read private feedback. See [Teaching and assessment](teaching.md#publish-lessons-and-review-assignments).
- Follow [Finance and operations](operations.md) for fee plans, installments, statement import and service fulfilment. Record approved awards and external attestations in Research and awards. Preparation creates a pending record. A different, currently appointed officer opens the pending record to sign. The payroll file is only released if the appointments still produce the reviewed digest.
- In Institutional reporting, compare each intake's active students, graduates and withdrawals against admissions. Check term registrations against published grades and attendance. Attendance includes late arrivals and excludes excused absences from expected meetings. Campus occupancy is for the current Pakistan day. Overdue amounts include only positive balances, grouped by challan due date. The approved annual census remains a separate frozen return.

## Reconcile external systems

The bursar can import bank statement lines from the Student Finance office. Use a stable bank transaction identifier, challan reference, PKR amount and value date. Unknown references enter the unmatched queue. A separate settlement records the bank value actually received. The accounting system returns the journal reference and amount for each student-subledger posting.

For automated providers, issue a scoped API token from organization settings and assign its exact event or command kinds in **Integration deliveries**. Assign the token to an institutional account with the office and coverage required for the operation. Keep LMS, bank and accounting credentials separate. When assigning an outbound event, use a single token with both `university:integrations:read` to poll and `university:integrations:write` to acknowledge delivery. An inbound command requires the write grant. Check that existing pollers can acknowledge events before the queue fills. Wildcard tokens cannot access these routes.

| HTTP interface                                          | Behavior                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/university/events?kind=student.registered` | Returns up to 100 pending events for the assigned kind. The receiver deduplicates by event ID before applying the change.                                                                                                                                                        |
| `POST /api/v1/university/events`                        | Accepts an event ID, kind, status and provider reference. Use `ACKNOWLEDGED` after successful delivery or `FAILED` for an exception. Staff can replay a failed event.                                                                                                            |
| `POST /api/v1/university/commands`                      | Accepts `version` 1, `kind`, a stable `externalId` and a typed `payload`. Supported commands are `grade.draft`, `bank.collection`, `bank.settlement` and `finance.gl-acknowledgment`. Money inputs use integer paisa. Reusing an ID with different evidence produces a conflict. |

Use `Authorization: Bearer <token>` on the provider requests. The following example records an acknowledged bank collection against an existing challan.

```json
{
  "version": 1,
  "kind": "bank.collection",
  "externalId": "statement-17-line-83",
  "payload": {
    "provider": "contracted-bank",
    "transactionId": "bank-transaction-83",
    "reference": "CHALLAN-83",
    "amountPaisa": 1250000,
    "valueDate": "2026-11-26"
  }
}
```

For 1BILL or Raast collections, obtain the institution’s merchant or biller agreement, implement the provider-specific authentication and mapping at the connector, and reconcile a test payment, settlement and refund before enabling that channel. A university signs off its own awards and records the externally issued HEC attestation reference. HEDR exports require the focal person to map the source figures to the current official return, submit through the authorized channel and retain the receipt. [SBP merchant onboarding](https://www.sbp.org.pk/our-subsidiaries/raast/join-raast) · [HEC attestation process](https://www.hec.gov.pk/english/services/students/das/Pages/Degree-Attestation.aspx)

## Cut over and operate

- **Migration.** In Historical Imports, obtain the manifest example, provide source IDs and the digest of the exact source text, and stage a representative cohort. Validate transcripts, participation dates, enrollment counts, opening debits/credits and references. Have independent academic and finance reviewers approve before finalizing. Cancel a staged batch to restart. Retain the signed source and prior system archive.
- **First cohort.** Compare accepted offers with matriculated people, section seats with acknowledged LMS rosters, challans with bank receipts, and settlements with GL journal references. Give every unresolved exception an owner.
- **Term close.** Publish moderated grades, resolve outstanding appeals, review holds and transfer credit, reproduce degree audits and issue transcripts. Confirm any thesis requirement, library clearance and award verification.
- **Institutional close.** Reconcile the student ledger to accounting, sign off the payroll exchange and sponsored expenditure, freeze a census revision, approve its CSV and record the authority’s acknowledgment. Preserve prior exports and transcript revisions.
- **Retention.** In Retention and Operations, record the institutional authority, record type, retention period and effective date. A second administrator approves the policy. Place any applicable legal holds before previewing a batch. A second reviewer approves the preview. Permanent deletion is disabled pending owner decisions on retention and legal holds. The five-minute platform worker removes expired applicant sign-in codes and sessions in tenant-scoped batches, preserving records covered by an active legal hold. The operations view reports outstanding deliveries and cleanup counts.
- **Recovery.** Pause incoming writes during restoration. Restore the database and encryption key material through the institution’s established backup process. Compare restored event IDs with connector receipts, replay outstanding deliveries, and reconcile student headcounts, financial balances and issued awards before resuming writes.

### Import controls

Each officer selects the exact same UTF-8 JSON file, source system and signed report reference. The browser checks file totals and duplicates before staging. The file can contain up to 100,000 students within 64 MB. It splits deterministically into parts with at most 50 students, 250 section records and 225 KB of student data. Review the file digest, people, active headcount, enrollments, transcripts and debit and credit totals against the signed source. Opening balances use signed integer paisa and distinct references. An existing person requires the matching email and an explicit verified person ID or prior source mapping.

The preparer stages the file, another registrar validates it, an independent finance officer signs the controls even for a zero balance, and a registrar finalizes it. Publication rechecks capacity, license limits and source conflicts in a transaction per part. Pausing or losing a connection leaves completed parts intact. Repeat the step with the unchanged file to resume. A cancelled part must be restaged with a higher revision using the single-batch controls. Reconcile finalized parts before correcting the remaining source. Never republish a new file containing students already finalized for an intake. Historic transcripts with incomplete course details stay archived and direct the learner to the registrar.

### Local verification

Use a dedicated PostgreSQL 16 database ending in `_test` on loopback. Prepare the platform extensions, deploy migrations and synchronize the commercial catalog as in the local setup guide. Grant the non-owner application role table and sequence privileges and set `DATABASE_URL` and `TEST_DATABASE_URL` to its connection string. Set a disposable `UNIVERSITY_DEMO_PASSWORD` of 16 or more characters. Use capture-mode transactional mail for local verification. Never use real applicant documents, bank details or provider keys.

```sh
node --conditions=react-server --import tsx scripts/university-demo.ts
# With the local app running and pilot.localhost mapped to it
node scripts/university-browser.mjs
PLAYWRIGHT_BASE_URL=http://pilot.localhost:3000 node_modules/.bin/playwright test tests/e2e/university-*.spec.ts --project=chromium-desktop --workers=1
```

The fixture creates a single pilot institution with separate staff accounts at `<role-key>@pilot.example.test` and 32 learners. Use a fresh database for a repeatable run. The browser script writes mobile and desktop screenshots to `test-results/university` and tests all twelve offices. Set `CHROMIUM_PATH` when using a system Chromium executable.

Run University tests with `bun run test src/lib/university`. Run `scripts/test-university-pg16.sh` to repeat the PGlite fixtures on a disposable PostgreSQL 16 cluster with restricted runtime roles. For the integrated pilot test, set `TEST_DATABASE_URL` to a migrated, catalog-synchronized disposable PostgreSQL database using its non-owner application role. Set `TEST_MIGRATION_DATABASE_URL` to the disposable setup role for the isolated academic role tests. The registration benchmark uses a separate local database ending in `_test` and a setup role permitted to create isolated test fixtures. Run `node --conditions=react-server --import tsx scripts/benchmark-university-registration.ts --run` there. It models 2,500 active sessions across a 25,000-student registry for ten minutes. Exercise the tenant web entry points and external providers on representative infrastructure before opening a registration window. Staff coverage, learner authentication, connector contracts and production load are separate acceptance checks.

### Authenticated registration load

Start a local production build with its normal application role on a migrated PostgreSQL database whose name ends in `_test`. Synchronize the catalog and provision an active university with a package that includes academic registration. Set `TEST_MIGRATION_DATABASE_URL` to that same disposable database using its fixture setup role.

Run the 30-second check against the server’s loopback origin. Replace `pilot` with the provisioned university slug and use the server’s listening port.

```sh
node scripts/benchmark-university-registration-http.mjs --run --origin=http://127.0.0.1:3000 --template=pilot
```

For the ten-minute acceptance run, restart the local production server and append `--seconds=600 --cold-server`. The flag records the operator-confirmed fresh server process. Six authorization checks precede timing. The workload starts with the first successful registration and includes initial queueing in its latency measurements. The transport and outstanding request limits each match the 2,500 learner sessions. The probe creates a dedicated test university with 25,000 student records and 2,500 learner sessions. At the default 100 requests per second, the ten-minute run sends 60,000 registrations through the tenant’s HTTP endpoint. It checks session isolation, origin validation, module revocation, receipts, committed enrollments, waitlists, capacity and replay behavior. A lost registration response triggers one retry. The report records first-attempt transport errors and successful recoveries alongside final per-submission outcomes. It includes HTTP p95 and p99 by minute and the time until an independent database connection first observes each new enrollment. Visibility sampling runs every 50 milliseconds. The probe removes the generated tenant and its fixtures after completion.

### Reproduce the two-worker load check

On a local, disposable database, finish the production build and stop any other process listening on port 3100. Run the application under the restricted database role. The rehearsal launcher binds only to loopback, starts two workers on one port and shares the same application configuration between them. Each worker has its own database connection pool. This launcher serves the API for load testing. Use the normal application launcher for browser checks and deployments.

```sh
PORT=3100 node scripts/start-university-registration-workers.mjs
# From another terminal, after both workers are ready
node scripts/benchmark-university-registration-http.mjs --run --origin=http://127.0.0.1:3100 --template=pilot --seconds=600 --cold-server
```

Record the worker count, CPU allocation, PostgreSQL version, application build and tail latency with the results. Check for transport retries and late commits. The first half of the run attempts 30,000 distinct registrations across twelve courses. At the configured capacity, 24,000 should enroll and 6,000 should be waitlisted. The second half repeats those requests. There must be 30,000 registration events, no over-capacity sections and no conflicting receipts. Run again on the deployment infrastructure at the planned worker and database pool sizes before opening a live enrollment window.

### Pilot verification results

These synthetic measurements used a local PostgreSQL 16 server, a non-owner runtime account without RLS bypass, and a Next.js 16.4.6 production build. The host had a four-CPU quota and 16 GiB of memory. Use them to reproduce the checks before onboarding, and size each deployment from its own load test.

| Check                                    | Observed result                                                                                                                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cutover                                  | 500 signed batches with 25,000 people, source links, active registrations, course enrollments, published grades and transcript snapshots each                                                                          |
| Opening balances                         | 5,000 challans and postings, PKR 308,625 debit and PKR 169,725 credit                                                                                                                                                  |
| Registration with two Node workers       | 2,500 authenticated sessions, 60,000 successful submissions at 100 requests per second over 600 seconds, with the last responses drained by 600.1 seconds                                                              |
| Response times from scheduled submission | Median 106.3 ms, p95 370.7 ms, p99 1,073 ms. The independent observer saw p95 commit visibility within 379.7 ms.                                                                                                       |
| Retry and capacity checks                | 19 reused connections reset and all 19 requests recovered on retry. There were 24,000 enrolled, 6,000 waitlisted, 30,000 events, zero conflicting receipts and zero over-capacity sections.                            |
| Access checks                            | Missing, unknown and wrong-tenant sessions were rejected. Cross-origin requests, missing sections and disabled academics were also rejected.                                                                           |
| Chromium                                 | Dashboard, twelve offices and teaching workspace checked at 375, 768, 1024 and 1440 pixels with both themes and motion preferences. Bilingual learner sign-in used captured email. Attendance persisted across reload. |

Single-worker trials reached the outstanding-request limit and failed the ten-minute gate. Use two workers as the starting point for the next rehearsal. Keep the provider handoffs in test mode until the institution verifies its own contracts, reconciles the opening data and completes acceptance checks.
