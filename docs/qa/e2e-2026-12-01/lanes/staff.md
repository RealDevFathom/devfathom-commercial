# Staff and Settings lane (deep pass, 8 Dec 2026)

Tester lane `staff`. Workspace "Fathom Pharmacy E2E". Owner session `staff-owner`.

## Findings

### The owner cannot add a single member of staff: "Seat limit reached (16/10). Increase the organization license before inviting another member."
- Severity: BLOCKS A SALE OR A LEGAL DUTY (a shop that cannot add a pharmacist or a cashier cannot staff its counter)
- Role, screen: owner, Team (/team) > Add Member, 1440x900 light
- Steps: 1. Sign in as the owner. 2. Team > Add Member. 3. Fill name "QA Staff Cashier", email staff.cashier@qa-staff.invalid, job title, department Leadership, role Cashier. 4. Send Invite. (Second time: role Manager, with the owner PIN 1111 in "Your PIN".)
- What happened: a red box at the top of the form: "Seat limit reached (16/10). Increase the organization license before inviting another member." Nothing else. The form stays filled in. The same on both tries.
- What is wrong for the owner:
  - "Seat", "organization license" are software-seller words. A shop owner needs "Your plan allows 10 staff sign-ins and you have 16. Call <support number> to add more, or switch off a person who has left."
  - The owner cannot "increase the organization license" anywhere. Organization (/organization) says "Your platform operator controls package, contract, seat ceiling, and expiry." with no name, phone, email or button.
  - The screen does not offer the one thing the owner CAN do: switch off someone who has left to free a place.
  - Nothing warns before the form is filled in. Team says "16 team members across 1 departments." and offers "Add Member" as normal; only Organization shows "SEATS 16/10" and "16 of 10 licensed seats are currently occupied", with no warning colour or sentence that the shop is over.
  - While the workspace sat at 16 of 10 (the overrun itself came from the test set-up, not from the product, so it is not the fault reported here), no screen gave any notice: no banner on the Dashboard or Team, no warning colour on Organization, nothing in Notifications. The first the owner hears of it is the refusal after filling in the form.
  - (The QA lead then raised the limit to 40 in the test set-up so the rest of this lane could run.)
- Should have happened: a plain sentence saying how many people the plan allows, who to call, and a link to the list of people to switch one off; and the Add Member button should say so before the form is filled in.
- Screenshot: screenshots/staff-invite-seat-limit-1440-light.png
- Likely file and line: src/lib/member-invitation.ts:122 (message), src/app/(app)/team/team-content.tsx:116-124 (no warning before the form), src/app/(app)/organization/organization-admin-content.tsx:548 (CONFIRMED by reading the code)
- Reproduced twice: yes

### A person invited as "Procedures Manager" can never start work: Procedures says "ask an administrator to assign you to a branch", and the owner's Branch assignments screen does not list them
- Severity: BLOCKS A SALE OR A LEGAL DUTY (the daily procedure checks are the shop's record that the fridge, the controlled cupboard and so on were checked; the person hired to run them cannot open them)
- Role, screen: new "Procedures Manager" (staff.procedures-manager@qa-staff.invalid), /dashboard and /pharmacy/sop; owner, /pharmacy/settings/branches; 1440x900 light
- Steps: 1. Owner: Team > Add Member, role "Procedures Manager" (offered in the list, no PIN needed). 2. The new person opens the link, sets a password and lands on "Your work today". 3. They open Procedures. 4. Owner opens Settings > Branch assignments > Member.
- What happened: the new person's home page says "No pharmacy tools assigned. No counter, purchasing or inventory work is available to your role in this workspace yet. Ask your owner or manager to update your role." Procedures says "You are not assigned to a pharmacy branch. Procedures are run per branch. Ask an administrator to assign you to a branch in Branch assignments, then come back." The owner's Member list on Branch assignments has 25 names; "QA Staff Procedures Manager" (and the person invited with "No pharmacy role") are not in it, with no note saying why. So the owner cannot do what the screen tells the member to ask for. The same for the role "No pharmacy role".
- The seeded "Procedures Manager E2E" works only because the set-up script gave it a branch directly; it is also missing from the owner's list of who works where.
- Should have happened: anyone the owner can invite should be assignable to a branch, or the role should not be offered.
- Screenshot: screenshots/staff-procedures-manager-no-branch-1440-light.png
- Likely file and line: src/server/routers/pharmacy-branch-assignments.ts:51-58 (only roles holding a "pharmacy:" right are listed; Procedures Manager holds only procedure rights) (CONFIRMED by reading the code)
- Reproduced twice: yes (new Procedures Manager and new no-role person; owner list checked twice)

### Branch assignment does not limit the Dashboard or Reports: a person with no branch, or with only Johar Town, sees Gulberg's stock alerts and stock value
- Severity: CONFUSES (an owner who assigns an auditor or a book-keeper to one branch will believe the other branch is hidden; Inventory says "Stock is shown only for branches you are assigned to")
- Role, screen: new Auditor, new Finance, new Administrator (none assigned to any branch), /dashboard; new Cashier assigned only to Johar Town after the owner ticked "Use operational reports" for her, /pharmacy/reports; 1440x900 light
- Steps: 1. Owner invites an Auditor and assigns no branch. 2. The auditor signs in. 3. Second case: owner ticks "Use operational reports" on a cashier who is assigned only to Johar Town; the cashier opens Reports, chooses Branch "Gulberg Counter E2E", Apply filters.
- What happened: the unassigned auditor lands on "Owner command centre" with Branch "All available / Gulberg Counter E2E / Johar Town QA Branch" and figures such as "EXPIRY VALUE 90 DAYS PKR 508,500", "QUARANTINED UNITS 63". The Johar-only cashier sees for Gulberg "STOCK ALERTS 286 · EXPIRING IN 30 DAYS PKR 1,328.60 · EXPIRING IN 90 DAYS PKR 21,926.25". (Sales, margin and cash show "—" for her with no explanation.) On Inventory the same unassigned people are told "Branch assignment required".
- Should have happened: either reports follow the branch list, or Branch assignments and the "Use operational reports" line say plainly "reports cover every branch".
- Screenshots: screenshots/staff-new-auditor-no-branch-sees-all-1440-light.png, staff-johar-cashier-sees-gulberg-report-1440-light.png
- Likely file and line: src/lib/pharmacy/reports.ts (branch scope for report readers) (GUESS)
- Reproduced twice: yes

