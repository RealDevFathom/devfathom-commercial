# Pharmacy staff roles: what confuses people and how to fix it

**Research snapshot from 8 December 2026.** The study used `develop` at `3c585f1`, a seeded two-branch pharmacy, research on other products and two independent redesign proposals. The screenshots and counts describe that study. The recommendations, roadmap and decision table remain proposals for owner review. This document changes no product behavior.

> **Finance correction, 15 December.** [#2413](https://github.com/RealDevFathom/devfathom-commercial/pull/2413) merged as `3821ed71b` and supersedes the Finance portion of D16. [The page check](../../src/lib/pharmacy/finance-access.ts) retains administrator entry and also admits a staff member with a usable session, matching tenant, the `pharmacy-finance` licence and `finance:read`. Data stays within [reachable active branches](../../src/lib/pharmacy/finance-branch-reach.ts). Transactions require `finance:manage`. The [Finance template](../../src/lib/vertical-catalog.ts) includes both grants. Explicit denials still apply. Financial reports and the ledger have their own checks.

## The short version

**What goes wrong**

1. **Access is decided in many places, and the owner edits only one of them.** Owners tick permissions on a role or a person. Whether that person can actually do the job also depends on their account level, their branches, the package, owner settings and, often, a second person's approval. None of these show beside the ticks.
2. **The same word means different things on different screens**, and one thing has many names. "Role", "Manager", "Owner" and "System role" each mean two or more things; the approval code has seven names.
3. **The permission screen is a wall of text**: 4,335 words under 22 ticks, about 10 screens of scrolling on a desktop and 20 on a phone.
4. **The ready-made roles leave everyday jobs stuck.** With them, nobody can finish a bill that contains a prescription-only medicine, only the owner can do a return, and an owner who is also the shop's pharmacist cannot give themselves dispensing.
5. **Blocked staff get no reason, no name and no way to ask.** Refusals name a role or "an administrator", not a person, and nothing lets staff ask the owner for access.

**What to do**

1. **Show every person as one Access card**: their job, where they work, any extras for them alone, and whether they have back-office access. Use the same card in the invite, on the person page and on a "Your access" page for staff.
2. **Use one name per idea** everywhere (section 4.3).
3. **Turn the 22 ticks into about 10 abilities** grouped by area of work, one plain sentence each, details on demand, and one marker for every ability that needs the owner's approval.
4. **Fix the dead ends first**: prescription bills, returns, the owner who dispenses, and branch choice in the invite.
5. **Give every refusal one shape**: what happened, what is needed, who at this branch can help, and a button to ask them.

The permission engine underneath stays as it is. Its safety rules (section 4.6) are kept. The first two weeks (section 5, Now) change only words, markers, links and dead-end messages. The places where a rule would change are listed as 20 decisions for you in section 6; four of them clear dead ends that no wording can fix.

**Two bugs found on the way**, both small fixes in the first two weeks:

- **Security:** an Admin who is not the owner can add a member through Organization settings and list them at any branch, skipping the owner-only branch-assignment check, and the audit row does not record the branches (N16).
- **Procedures:** switching the temperature log from its 4-hourly default to "Every day" keeps the number 240 and saves "every 240 days" (N18).

**Contents:** [1. Method](#1-how-this-review-was-done) · [2. How access works today](#2-how-access-works-today) · [3. What makes it confusing](#3-what-makes-it-confusing) · [4. The recommended design](#4-the-recommended-design) · [5. Roadmap](#5-roadmap) · [6. Decisions for you](#6-decisions-for-you) · [7. How we will know it worked](#7-how-we-will-know-it-worked) · [Appendix A: issue list](roles-ux-review/issues.md) · [B: the 18 layers](#appendix-b-the-18-layers-that-decide-access) · [C: patterns from other products](#appendix-c-patterns-from-other-products)

## 1. How this review was done

- **Eight review areas**, each read from the code and the on-screen copy by its own reviewer: the access model, the owner's staff screens, branches, joining and leaving, what blocked staff see, approvals, procedure checklists, and wording. With the re-check below, they found 177 issues ([Appendix A](roles-ux-review/issues.md)).
- **A second reviewer** then tried to disprove every claim in two areas, the access model and what blocked staff see, and corrected what it could not confirm (43 issues, 6 of them new). The re-check of the other six areas did not finish. For those, a final check tried to disprove the 41 claims this document relies on: 22 held as written, 19 needed a correction, and none was wrong outright. Counts were also re-run by hand where they matter. The text here is the corrected version, and Appendix A marks the issues those claims cover. Their remaining issues are marked "Not re-checked": treat them as leads to confirm before building.
- **The live app.** A disposable local copy (Next.js dev server, local PostgreSQL) with a seeded two-branch pharmacy: owner, two cashiers, two pharmacists, a manager, a purchasing clerk and an accountant. Screens were captured at 1440 px and 375 px as the owner, a cashier and a pharmacist. Eight of the 68 screenshots are in this document.
- **Other products.** Public help pages and design guidance from more than 40 sources: point-of-sale systems, pharmacy systems and admin consoles (Square, Shopify, Toast, Loyverse, Odoo, Kroll, McKesson, PioneerRx, Marg, GoFrugal, LOGIC ERP, Vyapar, Microsoft 365, Google Workspace, Atlassian, Slack and others). [Appendix C](#appendix-c-patterns-from-other-products) lists the patterns worth copying.
- **Our own restaurant and hotel staff screens**, for patterns the product already has.
- **Two independent redesigns**, one that fixes today's screens in place and one that rebuilds them around the person's job. Section 4 compares them and merges them into one recommendation.

Every new screen proposed here uses the DevFathom Studio contract (`docs/design-system/DEVFATHOM-STUDIO.md`): its tokens, `PageHeader`, `SectionCard`, `Button`, `SelectField`, `StatusPill`, `Dialog`/`Sheet` and table recipes, and its visual QA matrix.

**Who the review had in mind**

|     | Persona                                                                    |     | Job to be done                                                                        |
| --- | -------------------------------------------------------------------------- | --- | ------------------------------------------------------------------------------------- |
| P1  | Single-shop owner: not technical, on a phone, English as a second language | J1  | Add staff with the right access                                                       |
| P2  | Owner who is the shop's only pharmacist                                    | J2  | Change a role for everyone                                                            |
| P3  | Chain owner                                                                | J3  | One exception for one person                                                          |
| P4  | Branch manager                                                             | J4  | See what this person can do                                                           |
| P5  | Pharmacist                                                                 | J5  | A blocked staff member needs to know why and who can help                             |
| P6  | Cashier                                                                    | J6  | Set up a one-person pharmacy                                                          |
| P7  | Stock or purchasing clerk                                                  | J7  | Set up a chain                                                                        |
| P8  | Accountant                                                                 | J8  | Someone goes on leave or leaves                                                       |
| P9  | Auditor                                                                    | J9  | See who changed someone's access                                                      |
| P10 | DevFathom platform staff                                                   | J10 | Stay compliant: pharmacist on duty, controlled-medicine witness, separation of duties |

**Limits.** Nothing was tested with real pharmacy staff, so section 7 proposes a usability test. The authenticator-code approval, a manager recording a return, and the platform console were read in code but not captured on screen.

## 2. How access works today

### 2.1 In plain words

When a staff member tries to do something, the answer depends on a person's settings, the shop's settings and, sometimes, a second person. In code there are 18 separate layers (listed in [Appendix B](#appendix-b-the-18-layers-that-decide-access)). They fold into five questions:

| Question                               | What decides it today                                                                                                                                       | Where the owner sees it                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Who is this person?**                | Status (Active, On leave, Inactive); account level (Staff, Manager, Admin); one pharmacy role; personal extras and removals                                 | Team, the person page, Organization settings               |
| **Where do they work?**                | Branch assignments; "All branches" (a person only, never a role); owners reach every branch                                                                 | Pharmacy settings > Branches, after the invite is accepted |
| **What can this shop do?**             | The package (Essentials, Professional, Chain) turns whole areas on or off; seat limits                                                                      | Billing                                                    |
| **How has the owner set the shop up?** | Owner switches that change what a tick means: the pharmacist check at each sale, the authenticator for approvals, discount limits, one pharmacist per shift | Pharmacy settings, Settings                                |
| **Does someone else have to agree?**   | Approvals (discounts, khata over limit, cash shifts, purchase orders, catalog changes), witnesses (controlled medicines, write-offs), maker-checker         | Only at the moment of the action                           |

A person's pharmacy role is a set of **ticks**. The screens call them sub-roles: 22 of them, such as Take payment or Dispense prescriptions, each tied to exactly one permission in code. Changing a role's ticks changes everyone on that role. Ticking or unticking a box for one person adds a personal extra or removal; a removal always wins.

Four rules sit on top and must stay (section 4.6 lists all the safety rules the redesign keeps):

- **Six permissions are never part of "everything".** Dispense prescriptions, Record prescriptions, Controlled medicines and safety, Approve medicine catalog changes, Give discounts and All branches must each be given by name. A wildcard such as "all pharmacy permissions" never reaches them.
- **14 ticks carry weight.** Only the owner may give or remove them, and the owner types a fresh approval code each time.
- **Nobody changes their own access**, the owner included.
- **All branches is given to a person, never to a role.**

### 2.2 What each ready-made role gives

Every new pharmacy gets 10 ready-made roles plus the role the owner signed up with, "Organization administrator". Counted from the role templates in `src/lib/vertical-catalog.ts` with the same rule evaluator the permission engine uses (`decideFromRules`).

Legend: ✓ the role gives it · – it does not · **W** weighty (owner only, fresh approval code) · **X** must be given by name; "everything" never includes it.

| Tick (heading shown today)                                    |     | Sign-up role (Organization administrator) | Owner   | Owner / Operator | Pharmacist | Pharmacist and cashier | Manager | Cashier | Procurement | Inventory | Finance | Auditor |
| ------------------------------------------------------------- | --- | ----------------------------------------- | ------- | ---------------- | ---------- | ---------------------- | ------- | ------- | ----------- | --------- | ------- | ------- |
| Take payment (Cashier)                                        |     | ✓                                         | ✓       | ✓                | –          | ✓                      | –       | ✓       | –           | –         | –       | –       |
| Handle customer orders (Cashier)                              |     | ✓                                         | ✓       | ✓                | –          | ✓                      | ✓       | ✓       | –           | –         | –       | –       |
| Give discounts (Cashier)                                      | W X | –                                         | –       | –                | –          | –                      | –       | –       | –           | –         | –       | –       |
| Do procedure checklists (Cashier)                             |     | ✓                                         | ✓       | ✓                | ✓          | –                      | ✓       | ✓       | ✓           | ✓         | –       | –       |
| Close a cash shift (Cashier)                                  |     | ✓                                         | ✓       | ✓                | –          | ✓                      | ✓       | ✓       | –           | –         | –       | –       |
| Dispense prescriptions (Pharmacist)                           | W X | –                                         | –       | ✓                | ✓          | ✓                      | –       | –       | –           | –         | –       | –       |
| Record prescriptions (Pharmacist)                             | W X | ✓¹                                        | ✓¹      | ✓                | ✓          | ✓                      | –       | –       | –           | –         | –       | –       |
| Approve medicine catalog changes (Pharmacist)                 | W X | –                                         | –       | ✓                | ✓          | ✓                      | –       | –       | –           | –         | –       | –       |
| Close the day at assigned branches (Pharmacist)               | W   | ✓                                         | ✓       | ✓                | ✓          | ✓                      | ✓⁴      | –       | –           | –         | –       | –       |
| Manage their branches (cash, refunds and approvals) (Manager) | W   | ✓                                         | ✓       | ✓                | –          | –                      | ✓       | –       | –           | –         | –       | –       |
| Approve purchase orders (Manager)                             | W   | ✓                                         | ✓       | ✓                | –          | –                      | ✓       | –       | –           | –         | –       | –       |
| Set up procedures (Manager)                                   |     | ✓                                         | ✓       | ✓                | –          | –                      | ✓       | –       | –           | –         | –       | –       |
| Check procedure checklists (Manager)                          |     | ✓                                         | ✓       | ✓                | ✓          | –                      | ✓       | –       | –           | –         | –       | –       |
| Order and receive stock (Procurement)                         | W   | ✓                                         | ✓       | ✓                | –          | –                      | ✓       | –       | ✓           | –         | –       | –       |
| Manage stock (Inventory)                                      | W   | ✓                                         | ✓       | ✓                | –          | –                      | ✓       | –       | –           | ✓         | –       | –       |
| See accounts (Finance)                                        | W   | ✓                                         | ✓³      | ✓                | –          | –                      | –       | –       | –           | –         | ✓       | –       |
| Manage account transactions (Finance)                         | W   | ✓                                         | ✓³      | ✓                | –          | –                      | –       | –       | –           | –         | ✓       | –       |
| Use financial reports (Finance)                               | W   | ✓                                         | ✓       | ✓                | –          | –                      | –       | –       | –           | –         | ✓       | –       |
| Use operational reports (Auditor)                             |     | ✓                                         | ✓       | ✓                | –          | –                      | ✓⁴      | –       | –           | –         | ✓       | ✓       |
| Controlled medicines and safety (Owner)                       | W X | ✓                                         | ✓       | ✓                | –          | –                      | –       | –       | –           | –         | –       | –       |
| Suggest medicine catalog changes (Owner)                      |     | ✓                                         | ✓²      | ✓²               | –          | –                      | –       | –       | –           | –         | –       | –       |
| All branches (Owner)                                          | W X | ✓³                                        | ✓³      | –                | –          | –                      | –       | –       | –           | –         | –       | –       |
| **Ticks given**                                               |     | 17 (+2)                                   | 15 (+4) | 20               | 6          | 7                      | 9       | 4       | 2           | 2         | 4       | 1       |

¹ The December 8 table records the historical Admin fallback. ² The original Admin qualifier for suggesting catalogue changes does not apply to Finance. ³ The system Owner has an ownership fallback distinct from a role grant. ⁴ The Manager can perform this action through Manage their branches even when the individual tick is off.

"Owner" and "Owner / Operator" are not offered in the invite. They can be given only from a person's page, through "Start from a ready-made role".

What an owner would not predict from the names:

1. **No ready-made role includes Give discounts.**
2. **The owner cannot dispense.** Neither the sign-up role nor "Owner" includes Dispense prescriptions or Approve medicine catalog changes, and nobody can change their own access.
3. **Nobody holds "Owner".** The real owner sits on "Organization administrator". "Owner / Operator" has more ticks than "Owner" (20 against 15) but does not make anyone an owner.
4. **Pharmacist cannot take payment; Cashier cannot sell prescription medicines.** With only these two roles, nobody can finish a bill that contains a prescription-only or restricted medicine (section 3.5).
5. **Manager cannot use the till** (no Take payment), yet the returns screen tells the cashier to ask a manager (section 3.5). Its own tick, "Manage their branches (cash, refunds and approvals)", promises refunds it cannot make without the till. It also closes the day and reads reports with those ticks off.
6. **Pharmacist and cashier has neither procedure tick**, although Pharmacist and Cashier each have Do procedure checklists.
7. **Finance staff can open accounts.** The two account permissions cover reading and managing transactions separately. The person must still have branch access. See the December 15 correction above.
8. **The Auditor's only tick says it covers every branch**, but it reaches only the branches the person is assigned to.
9. **7 of the 9 roles offered in the invite need the owner's approval code**; only Cashier and Auditor do not.

### 2.3 Where one person's access lives

One staff member's access is spread over seven screens. None shows all of it.

| Screen                                                       | What it holds                                                                          |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Team (`/team`), with its Invite and Role access dialogs      | The invite (role, department, title); what each role gives                             |
| The person page (`/team/[id]`)                               | Status, account level, "What they can do" (ticks, extras, removals)                    |
| Organization settings (`/organization`)                      | People and access (System role, Custom role, Title, Status), Custom roles as raw rules |
| Pharmacy settings > Branches (`/pharmacy/settings/branches`) | Which branches each person works at                                                    |
| Pharmacy settings > Your PIN (`/pharmacy/settings/pin`)      | Each person's PIN status, reset                                                        |
| Settings (`/settings`)                                       | Two-factor sign-in, the authenticator for approvals, the owner's switch for approvals  |
| Audit log (`/audit-logs`)                                    | What changed, filtered by who did it, not by whom it was done to                       |

### 2.4 How much there is to read

Counted from the sub-role catalogue in `src/lib/abac/pharmacy-sub-roles.ts`, which both access screens render in full:

| Measure                                               | Count                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------- |
| Ticks (sub-roles)                                     | 22, under 8 headings named after roles                                  |
| Explanation lines under the ticks                     | 203                                                                     |
| Words in those lines                                  | 4,335 (27,878 characters)                                               |
| Longest tick                                          | Dispense prescriptions: 34 lines, 602 words                             |
| "(or PIN, if the owner turned the authenticator off)" | 37 times, on 34 lines                                                   |
| Role access dialog with Cashier selected, desktop     | about 10 screens of scrolling (8,540 px of content in an 868 px dialog) |
| The same dialog on a phone (375 px)                   | about 20 screens (15,800 px)                                            |
| Weighty ticks                                         | 14, of which only 6 carry the "Extra care" badge                        |

## 3. What makes it confusing

### 3.1 Most of what decides access is invisible where the owner edits it

The ticks screen shows only one of the five questions in section 2.1. The rest change the answer silently:

- **Admin access is easy to miss.** The study counted about 100 back-office actions outside the tick list. On the person page the level appeared only as a grey note. Finance now has its own access checks.
- **The package switches whole areas off**, but the ticks stay on and show no sign of it.
- **Owner switches change what a tick means.** With the pharmacist check at each sale switched off, anyone at the counter can sell prescription-only medicines that are not controlled, without Dispense prescriptions.
- **A block looks the same as "off".** Unticking a role's tick that came from a wildcard quietly writes a "not allowed" rule; the only sign is a grey note.

![Role access with the Cashier role selected](roles-ux-review/02-role-access-cashier.png)

_Role access, Cashier selected (1440 px), captured on December 8. The Finance hint shown here predates #2413. The red focus ring on the role picker reads as an error._

### 3.2 One word, many meanings

| Word on screen | What it means in one place                               | What it means in another                                                                         |
| -------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Role           | The pharmacy role, in the invite                         | The account level (Staff, Manager, Admin), on the person page                                    |
| Manager        | The ready-made Manager role, which runs branches         | The account level labelled "Manager", which gives no pharmacy power                              |
| System role    | The account level, in Organization settings              | A ready-made role that "cannot be modified"                                                      |
| Custom role    | A picker that also lists the ready-made roles            | The "(custom role)" label shown only on roles that are not ready-made                            |
| Owner          | The real owner, who sits on "Organization administrator" | A role called "Owner" that nobody holds; "Owner / Operator", which does not make anyone an owner |
| Admin          | An account level                                         | "Organization administrator", a role that makes the person a co-owner                            |
| PIN / code     | "Your PIN" for the owner's approval                      | The authenticator "approval code"; which one is asked for depends on an owner switch             |

![Organization settings, one person expanded](roles-ux-review/05-organization-person.png)

_Organization settings, People and access, a cashier expanded. Three role ideas sit side by side: "System role: Staff", "Custom role: Cashier" (a ready-made role labelled custom) and a free-text "Title". Status shows the raw value "ACTIVE"._

### 3.3 The ticks screen is a wall of fine print

Every tick shows every explanation line, always expanded: 4,335 words under 22 ticks. With Cashier selected, Role access is about 10 screens long on a desktop and about 20 on a phone. Lines cross-reference other ticks ("With Take payment, …"), and "(or PIN, if the owner turned the authenticator off)" repeats 37 times. The group headings are role names, which suggests that a tick under "Cashier" belongs to cashiers; no ready-made role actually holds "Give discounts", although it sits under Cashier. 14 ticks need the owner's approval code, but only 6 carry a badge ("Extra care"), so 8 of them give no warning until the code prompt appears.

![Role access on a phone](roles-ux-review/03-role-access-phone.png)

_The same dialog at 375 px. The first screen is mostly preamble; the full list is about 20 screens._

### 3.4 The owner is hidden, and an owner who is also the pharmacist is stuck

The owner signs up on "Organization administrator". Nothing on Team says "Owner": the owner's row reads "Admin · Organization administrator", exactly like a co-owner's. Inviting another "Organization administrator" quietly creates a co-owner.

That role includes neither Dispense prescriptions nor Approve medicine catalog changes, and nobody can change their own access. So an owner who is the shop's only pharmacist cannot sell a prescription-only medicine, and no screen offers a way out. The two workarounds are both bad: invite a second login as another "Organization administrator" to tick Dispense on the first (it uses a seat and creates a co-owner), or switch off the pharmacist check for everyone at the counter. Onboarding never asks whether the owner dispenses.

### 3.5 The ready-made roles leave everyday jobs stuck

- **Prescription bills.** The Pharmacist may sell the medicine but may not take payment. The Cashier may take payment but may not sell the medicine. Whoever takes payment must also be allowed to dispense, so with these two roles nobody can finish a bill that contains a prescription-only or restricted medicine. The till says to find someone with "Owner / Operator" or "Pharmacist and cashier", roles nobody holds by default; the invite does not even offer "Owner / Operator".
- **Returns.** The cashier is told "Ask a manager or owner to record this return … Who can: Managers and the owner". A refund needs both "Manage their branches" and the till, and the ready-made Manager has no till permission. With the ready-made roles, only the owner can record a return.
- **Refunds come in a bundle.** To let one cashier refund, the owner must give "Manage their branches", 24 lines that also let them reopen closed days, approve other people's discounts and khata over limit, and void other cashiers' bills.
- **Some role names promised work the role could not open in the study.** The Auditor lacked the audit log. The Manager lacked the counter and khata. The Finance finding was superseded by #2413.

Who can finish each of these jobs in a shop that uses only the ready-made roles (verified against the server checks):

| Everyday job                                                  | Who can do it with the ready-made roles                                                       | What the blocked person is told                                                           |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Finish a bill with a prescription-only or restricted medicine | Only someone on "Owner / Operator" or "Pharmacist and cashier", which nobody holds by default | The names of those two roles                                                              |
| Record a return and refund                                    | Only the owner                                                                                | "Ask a manager or owner to record this return"                                            |
| Sign off a prescription refill cycle                          | Only someone on "Owner / Operator" or "Pharmacist and cashier"                                | "Only a pharmacist can read and sign prescriptions for refill cycles."                    |
| Close a shift a cashier forgot to close                       | The owner, from the till; the Manager is allowed by the server but has no screen for it       | "…a manager or owner can close anyone's there."                                           |
| Read the audit log                                            | Only the owner (or another Admin)                                                             | Nothing: they are sent back to the Dashboard                                              |
| Open the Finance page | Administrators and eligible staff with the Finance licence and read access | Check the grant and branch reach. Posting transactions requires separate management rights. |
| Add someone to a branch                                       | Only the owner, or an Admin-level person the owner gave All branches                          | "Ask your owner or manager to assign you…"                                                |

![The return refusal a cashier sees](roles-ux-review/07-return-refusal.png)

_A cashier finds the receipt, then hits this card. It names a role, not people, and with the ready-made roles only the owner can do the return. The only button is "Got it"._

### 3.6 Approvals: one secret, seven names, nine places to set up

For almost every approval, one owner switch decides what the approver types: by default the 6-digit code from an authenticator app ("DevFathom Approvals"), or, with the switch off, a permanent PIN. The exception is a khata charge over its limit, which a sole owner or manager may also approve by re-entering their account password. The screens call the secret PIN, approval code, fresh PIN, permanent PIN, staff PIN, manager or owner PIN and approval PIN, and some fields, the invite's among them, ask for "Your PIN" while the server wants the app code. Every approver also needs a PIN on file, even when approvals use the app code, and in that default mode nothing tells them so. About 15 separate rules decide when someone may approve their own action because nobody else can, and they count different people: everyone, qualified approvers or only people with a PIN, at one branch or across the business. The owner sets approvals up in nine places. On an open till in the default code mode, the approver just types their code and the server works out who they are, so the discount sheet and the approval dialog show no names: the cashier is not told who could approve unless they tap "Choose the approver by name".

![Approve this discount](roles-ux-review/06-discount-approval.png)

_The discount approval at the till, captured with the owner's authenticator switch off. In that mode one dialog says both "a fresh PIN" and "the approver's permanent PIN". Focus starts on Cancel, and the approver picker is a native select, not the Studio one. In the default code mode the dialog asks for the approver's app code instead, and on an open till it hides the picker and starts in the code box._

![Staff PINs](roles-ux-review/08-staff-pins.png)

_Pharmacy settings, Staff PINs. Eight of nine staff show "NO PIN", with no action beside them: Reset appears only once a PIN exists. Nothing says that the Manager cannot approve anything until they have one, even when approvals use the app code. The till leaves people without a PIN off its approver list without saying why; only when nobody is left does it say anything, and in the default code mode that message points to the authenticator set-up, not the missing PIN._

### 3.7 Blocked staff get no way through

There are 249 permission refusals in the pharmacy code. By the reviewer's count, 53 of them are a bare code or a generic sentence ("You do not have permission for this action."), and no permission gate in the pharmacy routers passes its own wording. Others send staff to a "workspace administrator" (about 57 times in 38 files of the pharmacy code) or a "supervisor", a role that does not exist. Menus hide what a role cannot open, with no hint that it exists or who can open it; the audit log silently sends staff back to the Dashboard. Staff cannot see their own role: Settings shows "EMPLOYEE". There is no way to ask for access anywhere in the product. The till is the exception: its five approval kinds, such as a discount over the cashier's limit, let an approver type their code on the spot and, except on an open till in the default code mode, name the people who can approve; the refill and card-terminal messages also name people.

### 3.8 Screens break the Studio rules

- The invite form is a hand-built modal: no dialog role, focus trap or Escape; six of its nine labels not tied to their inputs (Department, Role and Your PIN are); the PIN field shown on every pharmacy invite; agency-only Bio and Skills fields; and Department required but not marked.
- Weighty ticks open a confirm box in the row titled "Give Give discounts?", which says "without a manager's PIN" even when approvals use the app code.
- Team never shows branches. On a standard pharmacy plan it is a "Pharmacy staff" list: name, access level and pharmacy role ("Staff · Cashier"), title, status and an Access button. A pharmacy that also has the HR module gets agency cards instead, with a department pill and project and task counters stuck at 0, and no pharmacy role at all.
- Organization settings lists every role, ready-made ones included, under "Custom roles" as raw rules ("ALLOW pharmacy:counter", "ALLOW *"), introduced by "Deny rules win. Use exact actions or namespace wildcards."

![Give Give discounts](roles-ux-review/04-give-give-discounts.png)

_Ticking a weighty permission for one person._

![Team page](roles-ux-review/01-team-page.png)

_Team (owner, 1440 px), as a pharmacy with the HR module sees it; the test pharmacy had HR switched on. Each card shows a job title and department, not the pharmacy role or branches; only the owner has a badge ("Admin"). Without HR, Team is a plain list that shows the pharmacy role but still no branches._

### 3.9 Where someone works is decided last, somewhere else

- **The invite has no branch field.** After the person accepts, the owner, or an Admin-level person the owner gave All branches, must find Pharmacy settings > Branch assignments and add them; All branches alone does not open that page. Nobody is told when an invite is accepted, so the new cashier's first screen says "You are not assigned to a branch yet."
- **Team never shows branches.** Branch assignments is a flat list of "Name at Branch" lines under a Branch / Member / Assign form, on a settings page that, for the owner, opens with the "How each branch closes" cash setting.
- **"All branches" does not mean all branches everywhere.** Purchasing, the controlled register, pharmacovigilance and procedures use their own branch rules, and the register, pharmacovigilance and procedures open only where the person is listed by name. Nobody can list themselves, so the owner can be shut out of those areas at a new branch.
- **Staff are pointed at the wrong person.** About 18 different sentences tell a blocked person who to ask about a branch; about 11 of them name someone who cannot help, such as a manager or "your workspace administrator".
- **Copy says administrators reach every branch.** Since a recent change they reach only the branches they are listed at, unless they hold All branches. Administrators who existed before the change were given an automatic "Work at every branch" exception, so until the owner keeps or removes it they still reach every branch at the counter and in sales, customer orders, cameras and stock: the copy is true for them and wrong for everyone added since.

### 3.10 Joining, leaving and history are unguided

- **Setup marks "Staff and roles" done on day one**, because the ready-made roles exist, before anyone can dispense or has a branch.
- **The invite asks nine questions, and only one decides access.** Name, email, job title, department, role, phone, bio, skills and "Your PIN", the inviter's own, which matters only when the role carries a weighty tick. The role is picked from an unexplained A–Z list in which 2 of the 9 roles have a description.
- **The new person's first day is a series of surprises**: an invitation email that says "Welcome to DevFathom", never names the pharmacy and talks about planning projects and running meetings; for every approver (managers, pharmacists, purchase approvers and administrators), an authenticator set-up before any page opens, whose reason ("You approve refunds, discounts or other actions for your team") fits a manager but not a pharmacist or a purchase approver; and a PIN that approving needs but nothing asks them to set.
- **Waiting invitations are hard to manage.** They show only in Organization settings, with an amber INVITED tag. There is no Resend or Cancel button (apart from "Resend invite" right after an email fails to send): the owner re-sends by inviting the same email again, and cancels by setting the person Inactive. Each one holds a seat, even after its 7-day link has expired.
- **"On leave" keeps sign-in, the till and customer orders** at the person's own branches, and nothing says so. It does stop them checking prescriptions, raising or approving purchase orders, approving anything with their code, being handed a till by a manager, and counting as the owner or as an All branches holder.
- **Removing someone is four clicks with no checks.** Setting Inactive does not warn about an open drawer, the only pharmacist at a branch, or the only approver; branch listings, extras and approval set-up stay behind.
- **Access history reads like a system log.** The list says "Roles and settings: Set member sub role · {name}"; the plain sentence ("Ticked … for …") appears only when an entry is opened. The page filters by who made a change, not by whose access changed (its search matches both, mixed together), although the server already accepts that filter.

### 3.11 Procedure checklists have a second role system

Procedures (Pharmacy Safety) has its own three per-branch roles, Pharmacy manager, Qualified person (pharmacist) and Pharmacy assistant, ticked in Procedures > Setup > People and roles. They must agree with the person's pharmacy role, and only one pairing is checked (Qualified person needs Dispense prescriptions): a Manager whose role allows checking gets no Review tab until someone also ticks them into a checking role at that branch, and a cashier ticked as Pharmacy manager still cannot check. Nobody may tick themselves into a checking role, and nobody may check their own work, so a one-person pharmacy can never get a checklist checked. In a shop with one pharmacist, the controlled-medicine count is by default done and checked by a Qualified person, so it cannot be checked either; the only way out is for someone else who sets up procedures to tick the pharmacist as Qualified person and schedule the count for another checklist team, which nothing suggests. "Pharmacist and cashier", the role meant for small shops, has no Procedures access at all.

### 3.12 Words do not match between menu, page, role and help

| Area   | Desktop menu            | Phone menu (heading > link) | Page heading            | Ready-made role               | Its permissions                                                  | Department  |
| ------ | ----------------------- | --------------------------- | ----------------------- | ----------------------------- | ---------------------------------------------------------------- | ----------- |
| Buying | Purchasing              | Buy > Purchasing            | Purchasing & receiving  | Procurement                   | Order and receive stock; Approve purchase orders                 | Procurement |
| Stock  | Stock > Inventory       | Stock > Inventory           | Inventory               | Inventory                     | Manage stock                                                     | Store       |
| Money  | Finance                 | Accounts > Finance          | Finance                 | Finance                       | See accounts; Manage account transactions; Use financial reports | Finance     |
| Audit  | Audit log: who did what | Audit log: who did what     | Audit log: who did what | Auditor, which cannot open it | Use operational reports                                          | Compliance  |

"Manager" has five meanings: the ready-made Manager role; the HR account level, which pharmacy screens label "Manager" and which gives no pharmacy power; anyone who holds "Manage their branches", whom the till's approval copy calls "a manager"; the procedures role "Pharmacy manager"; and the everyday job title. An administrator appears in seven forms ("workspace administrator", "organization administrator", "Pharmacy administrator", "workspace admin", "Admin", "an administrator" and, in the help guides, "shop administrator"). A blocked person is told to "ask" someone in about 30 different ways. The screen guides never explain roles, permissions or exceptions; the product guide has a short "Roles: who can do what" section, but it is out of date (it leaves out Pharmacist and cashier and uses the old Admin / Employee / HR names). Every staff screen is English only; Urdu appears only on what the patient takes home, such as labels, receipts and medication cards.

## 4. The recommended design

Two redesigns were written independently:

- **Fix in place** keeps today's ideas and pages (one role, 22 ticks, personal exceptions, branch assignments) and makes them clear: one name per idea, one home per fact, honest states and a next step on every dead end.
- **Job first** rebuilds the screens around how an owner thinks ("Ayesha is our cashier at Gulberg, and can give discounts until Eid"): one Access card per person, and the 22 ticks grouped into 10 abilities.

They agree on most of the work. They differ on how far to go. The recommendation takes the job-first model, but ships it in the fix-in-place order: words, markers and dead ends first, with no permission rule loosened, then the new screens.

|                          | Fix in place                                               | Job first                                                              | Recommended                                     |
| ------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------- |
| What a person is         | One role, its 22 ticks, extras and blocks                  | Job, where they work, extras, back-office access                       | Job first: the four-part Access card (4.2)      |
| The 22 ticks             | Kept and renamed "permissions", details collapsed          | 10 abilities with levels; each level writes exactly today's ticks      | Abilities (4.4). Ticks stay in the engine.      |
| Where people are managed | A Staff page with an Access sheet and a Jobs tab           | A Staff hub with People, Jobs, Who works where and Access history tabs | The Staff hub                                   |
| Branches                 | Chosen in the invite, written when the person joins        | The same, plus a Who works where tab                                   | The same                                        |
| Blocked staff            | One "You can't do this yet" card                           | The same card, plus a "Your access" page and Ask for access            | Both                                            |
| Rule changes             | Only two: the owner who dispenses, and returns at the till | 28 owner decisions, each with its risk                                 | The 20 in section 6, of which 4 clear dead ends |
| First two weeks          | Words, markers, labels, links; no rule loosened            | The same, plus two security fixes                                      | The same, plus the security fixes               |

### 4.1 The model, in four sentences

These sentences open the Staff page and the onboarding step about staff. They are short and use no idioms, so they translate cleanly into Urdu.

> Everyone who works here has one **job**. The job decides what they can do. You can **add** something for one person, or **remove** something for one person, without changing the job for anyone else. People work only at the **branches** you choose, and a few actions need a second person, an **approver**, to agree with their **approval code**.

Under the hood nothing new is invented. Each part of the card is an object the engine already has:

```
Person = Job  +  Where they work  +  Extras  +  Back office access
         |       |                   |          |
         |       |                   |          the account level: Admin = On, Staff = Off
         |       |                   |
         |       |                   personal ALLOW ("Added for Ayesha") and DENY
         |       |                   ("Removed for Ayesha") rows, with an optional end date
         |       |                   on additions only
         |       |
         |       branch assignments, plus "Every branch" (a personal grant, never on a job)
         |
         the one pharmacy role the person holds, and its rules
```

The card only reads and writes those objects. It never decides access itself: the engine still does, with deny-wins, exact grants and branch reach unchanged.

### 4.2 The Access card

Every screen that talks about a person draws the same card: the invite preview, the person page, a compact row on the Staff list, and a read-only "Your access" page for the person themselves.

```
+- Access ---------------------------------------------------------------------+
| JOB              Cashier                                            [Change] |
|                  Sells at the counter and closes their own cash shift.       |
|                  Cannot: prescription-only lines, refunds, discounts without |
|                  approval.                                                   |
| WHERE THEY WORK  Gulberg . DHA                                      [Change] |
|                  Checklist team at Gulberg: Routine checks.                  |
| EXTRAS           {Added for Bilal +}  Discounts without approval             |
|                  Lock: Owner approval . Until 31 Dec . Why: Eid rush [Remove]|
|                  [Add an extra]                                              |
| BACK OFFICE      Off. Settings and staff stay with the owner.                |
| ACCESS                                                              [Change] |
+------------------------------------------------------------------------------+
Last access change: 3 Dec, Usman Tariq added Discounts without approval for Bilal.
[See access history]
```

`{...}` is a `StatusPill`: always a word plus an icon, so colour is never the only signal.

- **Each row has one Change.** It opens a `Sheet`. Changing the job shows what the person gains and loses before saving, and asks what to do with their extras (today "Start from a ready-made role" clears all of the person's own ticks at once, with one line of help text as the only warning).
- **Changes are staged.** A bar shows "2 changes · 1 needs owner approval", and a review dialog lists each change in a sentence and asks for the approval code once (decision D11 in section 6; until it is approved, one code per weighty change, as today).
- **Side effects are said before saving**, from the same catalogue the server uses. For example: "Removing Dispense for Hina also closes the till for Hina."
- **Unticking a branch shows what breaks there**: an open cash drawer, prescriptions waiting for a check, "Bilal is the only person who can approve discounts at DHA".
- **An extra can end by itself.** "Until" exists on additions only. A removal stays until someone undoes it, so access never comes back on its own. The end date already exists in the database and the engine already ignores expired rows; the screens just never offered it.
- **Why is kept.** The owner picks a quick reason (Covering a shift, Busy season, Training) or types one. Today every exception is stored with a fixed reason, "Ticked on the team screen" or "Unticked on the team screen".

### 4.3 One name per idea

These are the only words the pharmacy screens use. Engine words (sub-role, override, ALLOW/DENY, ADMIN/EMPLOYEE, ON_LEAVE, capability keys) never appear. "Role" on its own is not used anywhere in pharmacy screens.

| Say                                                       | Meaning, as the help text puts it                                                                                                                                               | Stop saying                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Staff**                                                 | Everyone who works in this pharmacy and can sign in. Also the name of the page.                                                                                                 | Team, Members, People and access                                                             |
| **Job**                                                   | What a person is hired to do. Each person has one job.                                                                                                                          | Role, Pharmacy role, Custom role, System role, ready-made role                               |
| **Ready-made job** / **Your own job**                     | A job DevFathom provides and keeps up to date / a job you made                                                                                                                  | System role, template, custom role                                                           |
| **Ability**                                               | One kind of work, such as Counter or Prescriptions. Each has up to four levels.                                                                                                 | Sub-role, tick, permission, capability                                                       |
| **Owner approval** (lock icon)                            | Only the owner switches this, with a fresh approval code. All 14 get the same marker.                                                                                           | Weighty, "Extra care" (shown on 6 of the 14 today)                                           |
| **Given by name only**                                    | Back-office access never includes this; it must be given on its own.                                                                                                            | Exact-grant-only                                                                             |
| **Extra** / **Added for {name}** / **Removed for {name}** | A change for one person on top of their job. A removal always wins.                                                                                                             | Personal exception, override, direct exception, block                                        |
| **Where they work** (row label **Works at**)              | The branches this person is listed at. Nobody works at a branch where they are not listed.                                                                                      | Branch assignments, scope, "their branches"                                                  |
| **Every branch**                                          | Works at every branch, including new ones. The controlled register, pharmacovigilance and procedures still open only where the person is listed. Owner only, person only.       | All branches, all-branch access, work at every branch, organisation-wide (seven names today) |
| **Back office access**                                    | On or Off. Opens Settings, Staff, catalog drafts and day reopen. It does not add branches.                                                                            | Admin, Staff, Manager (as levels), System role, Access level, Workspace role                 |
| **Owner** (crown icon) / **Co-owner**                     | Full control of the pharmacy, including everyone's access / a second owner with the same powers                                                                                 | Organization administrator, workspace administrator, admin                                   |
| **Approver**                                              | The person who says yes. Always shown by name.                                                                                                                                  | Supervisor, manager or owner, administrator                                                  |
| **Approval code**                                         | The 6 digits under **DevFathom Approvals** in the authenticator app. When the owner chooses PINs instead, the field says **Approval PIN**. The label always names what to type. | Your PIN (when a code is wanted), fresh PIN, permanent PIN, staff PIN, manager PIN           |
| **Approves alone**                                        | Nobody else who can approve this is here, so you approve it yourself. It is recorded as self-approved.                                                                          | Solo exception, self-approval                                                                |
| **Witness**                                               | The second pharmacist for a controlled medicine, or the colleague for a stock write-off                                                                                         | Witness PIN                                                                                  |
| **Checklist team**                                        | Which procedure checklists reach someone at one branch: **Routine checks team**, **Pharmacist team**, **Branch lead team**                                                      | Pharmacy assistant, Qualified person, Pharmacy manager (as role names), role pool            |
| **Status**                                                | Active · On leave (still signs in) · Deactivated · Invited                                                                                                                      | ACTIVE, ON_LEAVE, INACTIVE shown raw                                                         |
| **Not in your package**                                   | What your pharmacy pays for does not include this                                                                                                                               | License ledger, module                                                                       |

The ready-made jobs get display names that match what they do. Keys in code and data stay the same, so nothing that reads them changes.

| Today                                         | New display name             | One line shown under it                                         |
| --------------------------------------------- | ---------------------------- | --------------------------------------------------------------- |
| Organization administrator (the sign-up role) | **Owner (full control)**     | Everything, including everyone's access.                        |
| Owner / Operator                              | **Pharmacist in charge**     | Runs the shop and dispenses. Not an owner.                      |
| Owner (held by nobody)                        | Hidden while nobody holds it | —                                                               |
| Manager                                       | **Branch manager**           | Runs the cash drawers, refunds and approvals at their branches. |
| Pharmacist                                    | Pharmacist                   | Checks and dispenses prescriptions.                             |
| Pharmacist and cashier                        | Pharmacist and cashier       | Dispenses prescriptions and takes payment.                      |
| Cashier                                       | Cashier                      | Sells at the counter and closes their own cash shift.           |
| Procurement                                   | **Buyer**                    | Orders and receives stock.                                      |
| Inventory                                     | **Stock clerk**              | Keeps stock right at their branches.                            |
| Finance                                       | **Accountant**               | Reports and branch-scoped accounts, subject to the relevant grants. |
| Auditor                                       | Auditor                      | Reads operational reports.                                      |

Each job also gets a short **Can / Cannot** card. Every "Cannot" line must be true today; for example, the Auditor card says "Cannot open the audit log", and the Branch manager card says "Cannot sell at the till, so cannot record returns there". Where a decision in section 6 would change a line, the card changes with it.

### 4.4 From 22 ticks to 10 abilities

The 22 ticks fold into 10 abilities in 7 areas of work. Each level writes exactly the ticks shown, through the same guarded functions, so the engine, the audit rows and the weight rules do not change.

| Area                 | Ability                                             | Levels (lock = owner approval)                                                 | Today's ticks it writes                                            |
| -------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Counter and sales    | **Counter**                                         | Off · Sell · Sell and close own shift                                          | Take payment + Handle customer orders; then Close a cash shift     |
| Counter and sales    | **Discounts without approval**                      | Off · On (lock)                                                                | Give discounts                                                     |
| Prescriptions        | **Prescriptions**                                   | Off · Record only (lock) · Dispense, includes Record (lock)                    | Record prescriptions; Dispense prescriptions                       |
| Prescriptions        | **Medicine catalog**                                | Off · Suggest changes · Approve others' changes (lock) · Both (lock)           | Suggest medicine catalog changes; Approve medicine catalog changes |
| Controlled medicines | **Controlled register, recalls and safety reports** | Off · On (lock)                                                                | Controlled medicines and safety                                    |
| Stock and buying     | **Stock and buying** (three switches)               | Order and receive (lock) · Manage stock (lock) · Approve others' orders (lock) | Order and receive stock; Manage stock; Approve purchase orders     |
| Running a branch     | **Running a branch** (two switches)                 | Run drawers, refunds and approvals (lock) · Close the day (lock)               | Manage their branches; Close the day                               |
| Procedures           | **Procedures**                                      | Off · Do checklists · Do and check others' · Do, check and set up              | Do procedure checklists; then Check; then Set up procedures        |
| Reports and accounts | **Reports** (two switches)                          | Operational reports · Financial reports (lock)                                 | Use operational reports; Use financial reports                     |
| Reports and accounts | **Accounts**                                        | Off · See accounts (lock) · See and record transactions (lock)                 | See accounts; Manage account transactions                          |

The 22nd tick, All branches, moves to **Where they work** as "Every branch", because it is about place, not work.

Rules that keep this safe without a data migration:

1. **A level is read from the real rows, never assumed.** If someone's rows match no level (for example Take payment on but Handle customer orders off), the ability shows **Custom mix** and lists the old tick names. Nothing is rewritten until the owner picks a level.
2. **Lowering a level below the job writes "Removed for {name}"**, exactly as unticking does today.
3. **Separate back office access from Accounts.** Check the licence, branch reach and the read or manage permission for Accounts. Keep the catalogue suggestion rule separate.
4. **Each ability shows one plain sentence.** The remaining detail sits behind "What this includes", at most five lines, with no repeated "(or PIN …)" asides: the approval method is said once, at the top.

### 4.5 Key screens

All screens use Studio parts: `PageHeader`, `SectionCard`, `Table`, `StatusPill`, `Sheet`, `Dialog`, `SelectField`, `Tabs`, `FilterChips`, `Skeleton` and `Button`, with 44 px targets and the contract's visual QA matrix. Three small additions are needed and must be added to `DEVFATHOM-STUDIO.md` in the same change: an optional icon on `StatusPill` (it has none today), a radio group drawn as choice cards, and a segmented control for levels. `src/components/ui` has neither of the last two.

**1. Staff (the People tab).** Moves from "More > Team" to the Settings menu as **Staff**, first item. A table replaces today's list (and the card grid that pharmacies with the HR module see):

```
Staff                                                            [[Add person]]
Who works here, what their job lets them do, and where they work.
[ People ] [ Jobs ] [ Who works where ] [ Access history ]
+- Gaps to fix (2) ------------------------------------------------------------+
| At DHA, nobody can finish a prescription bill.       [Give Sana the counter] |
| At Gulberg, only you can record returns.                       [See options] |
+------------------------------------------------------------------------------+
| NAME                  JOB                     WORKS AT        EXTRAS   APPROVALS     STATUS   |
| Usman Tariq {Owner}   Owner (full control)    Every branch    -        {Ready}       {Active} |
| Hina                  Pharmacist {Dispenses}  Gulberg         -        {Ready}       {Active} |
| Bilal                 Cashier                 Gulberg, DHA    1 added  -             {Active} |
| Sana {Dispenses}      Pharmacist and cashier  DHA             -        {Not set up}  {Active} |
| Zara                  Auditor                 {No branch yet} -        -             {Active} |
+- Waiting to join (1) ---------------------------------------------------------+
| Ali Khan   Cashier, will work at Gulberg   Sent 5 Dec  {Expires in 4 days}   |
|                                              [Send again] [Cancel invitation]|
+-------------------------------------------------------------------------------+
5 people . 1 waiting to join . 6 of 10 seats used
```

"Gaps to fix" is read from live staff and branch data, and each gap has one fix: nobody can finish a prescription bill here, nobody can dispense, only the owner can record returns, an approver has not set up their code, someone has no branch, someone joined and needs a branch. Waiting invitations get their own section with Send again and Cancel, because each one holds a seat even after its link expires; today they show only as an INVITED tag in Organization settings. At 375 px the table becomes a list of 44 px rows and the filters move into a bottom sheet.

**2. The person page.** The Access card (4.2), then "What {name} can do" in one line per area, a **Why can't {name}…?** checker that names the first thing in the way (job, removal, branch, package, owner setting) and who can fix it, the last access change, and **Stop access** for leaving.

**3. Add person**, a four-step page that replaces the invite modal:

1. **Who**: name and email only. Phone, title and department move under "More details (optional)"; department is taken from the job. Bio and Skills, agency fields, are not shown.
2. **Job**: grouped choice cards (Counter, Dispensary, Stock and buying, Office, Management, Your own jobs), each with its one line and its "Cannot" line, and a Compare button. Jobs not in the package are shown disabled with "Not in your package", never hidden. A second owner is added through "Add a co-owner", not the job list.
3. **Where they work**: branch checkboxes and Every branch. A one-branch shop sees a sentence, not a choice. The branches are saved on the invitation and written when the person joins, after re-checking that whoever chose them still may (decision D3).
4. **Check and send**: the Access card as a preview, what the person will be able to do in one sentence, what they must set up on first sign-in and why, and the approval code only when the job needs it. If inviting a second pharmacist ends a solo rule (for example the owner signing their own prescription checks), the page says so before sending.

**4. The blocked moment.** One card shape for every refusal, built from today's till card (`CounterNoPermission`), which already names approvers:

```
+- {Not in your job} ----------------------------------------------------------+
| You can't record returns yet                                                 |
| Returns are recorded by someone who runs this branch.                        |
|                                                                              |
| NEEDS          Running a branch: Run drawers, refunds and approvals          |
| YOUR JOB       Cashier at Gulberg                                            |
| WHO CAN HERE   Usman Tariq, the owner                                        |
|                                                                              |
| [[Ask the owner for access]]                                                 |
| Nothing was changed. The receipt is still open.           [See your access] |
+------------------------------------------------------------------------------+
```

"Who can here" comes from the same check the server runs, so it never names a manager who cannot actually do it. The refusal kind comes from a key the server sends with the error, so every page tells the same story: not in your job, removed for you, not listed at this branch, no branch yet, not in a checklist team here, not in your package, an owner setting (for example no pharmacist on duty), needs a second pharmacist, owner only. Names are shown only for the viewer's own branches. The audit log shows this card instead of sending staff to the Dashboard.

**Ask for access** sends the owner a notification that opens the person page with that ability highlighted, and three choices: add it for this person only, change the job for everyone, or decline. Nothing changes until the owner decides.

**5. Your access**, a page every staff member can open from Settings and the user menu: their own Access card (read-only), "You can", "Done by others at your branches" with names (for example "Returns and refunds: Usman Tariq, the owner"), their approval set-up, and Ask for access. Settings stops showing "Role: EMPLOYEE".

**6. Approval at the till.** One sheet for every approval: discounts, khata over limit, selling out of expiry order, cash shifts, vouchers, refill cycles and witnesses.

```
+- Approval needed: 15% off Panadol 500mg -------------------------------------+
| Discounts over your 10% maximum need someone who can approve discounts here. |
| WHO CAN APPROVE AT GULBERG                                                   |
|   Bilal Ahmed    {Ready}       on shift                                      |
|   Sana Riaz      {Not set up}                                                |
|   Usman Tariq    {Ready}       the owner                                     |
| Approver        <Bilal Ahmed v>                                              |
| Approval code   [ _ _ _ _ _ _ ]                                              |
|                 The 6 digits under DevFathom Approvals on Bilal's phone.     |
|                                          [Cancel]  [[Approve 15% off]]       |
+------------------------------------------------------------------------------+
```

People who cannot approve yet stay on the list with the reason, instead of silently disappearing. Focus starts on the approver, not on Cancel. "Approves alone" is offered only when the server says nobody else can, and never for controlled medicines. Wrong-code messages say how many tries are left before the approver is locked.

**7. The owner who dispenses.** Onboarding asks "How is your pharmacy run?" (Just me · Me and staff at one shop · Several branches) and then "Who dispenses here?". "I dispense prescriptions myself" gives the owner Dispense prescriptions after a registration number, a signed statement and their approval code (decision D1). The step says what stays true: while the pharmacist check is on, a controlled-medicine sale still needs a second pharmacist, and nobody approves their own catalog change. The onboarding "Staff" step is done only when each branch can sell, dispense and finish a prescription bill, read from live data, not when the ready-made roles exist.

**8. Who works where.** A tab on Staff with people by branch, Move, and "Add to branch" for several people at once. Unlisting shows the live impact, as on the Access card. Every page that refuses a missing branch uses the one "You are not listed at {branch}" card, which names the owner, never a manager. The Branches settings page keeps only cash closing and counter options.

**9. Checklist teams.** Procedures setup becomes "Who does checklists here": one row per person with a box per team and two pills, **Can do** and **Can check**, each with the reason when it is not true ("Needs Check procedure checklists in their job", "You can't add yourself to a checking team"). A suggested-teams button fills teams from each person's job. Where nobody else can check, the branch says "Cannot be checked here" instead of leaving work waiting forever. The temperature-log schedule bug is fixed at the same time (section 5, N18).

**10. Stop access.** One dialog with three honest choices (Left · On leave · Stop now), each saying what happens, plus a live list of what breaks: an open drawer, the only pharmacist at a branch, the only approver, procedure work that needs a new owner. A reason is required. Leaving ends branch listings and checklist teams as recorded removals; nothing is deleted. Today, setting someone Inactive warns about none of this.

### 4.6 What stays the same

The redesign changes screens and words. These rules stay exactly as they are; every screen above keeps them, and section 6 lists the few that a decision would change.

- **Deny wins.** A removal always beats a grant, and is shown as winning.
- **Six abilities are given by name only** (dispense, record prescriptions, controlled medicines and safety, catalog approval, discounts, every branch). Back office access never includes them.
- **The 14 weighty abilities stay owner-only**, each with a fresh approval code, through the same guard.
- **Nobody changes their own access** or lists themselves at a branch, the owner included (decision D1 is the only proposed exception).
- **Every branch** goes to a person, never a job, from the owner only. The controlled register, inspection pack, pharmacovigilance and procedures still open only where the person is listed.
- **At least one active owner** always remains, and nobody deactivates themselves.
- **Second-person checks stay**: a second pharmacist for every controlled-medicine sale, void and counter return while the owner's pharmacist check is on (the default), maker-checker on purchase orders, catalog changes and procedure checks, and refunds with the person's own code every time.
- **The prescription sale gate (#518) stays**: whoever takes payment for a prescription-only line must be allowed to dispense.
- **The pharmacist check fails closed.**
- **Every access change takes the organization lock and writes an audit row** with before and after. A role or status change signs the person out.
- **Branches stay inside their tenant**, and a refusal never reveals another tenant's branches or, to non-owners, other branches.
- **Seats, invitation expiry (7 days, single use) and the package limits are enforced** as today.
- **The menu stays hide-only**: it never offers what the server refuses, and the server still checks everything.
- **Procedures never block** opening, closing, dispensing or sales.
- **Ready-made jobs in existing pharmacies change only through a reviewed rollout**, never silently.

## 5. Roadmap

Effort: **S** up to 2 days, **M** 3 to 6 days, **L** more than 6 days, for one engineer with tests. IDs point to [the issue list](roles-ux-review/issues.md). Every item ships with the Studio visual QA matrix for the screens it touches.

### Now: 2 weeks. Words, markers, links and dead-end messages; no permission rule loosened

| #   | Item                                                                                                                                                                                                                                                               | Fixes                                                                  | Effort |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------ |
| N1  | One approval vocabulary on every field and message. The label names what to type, from the shop's approval method, so no field asks for "Your PIN" when the app code is wanted.                                                                                    | TS-06, AP-02, AP-08, AP-14, RM-A3                                      | M      |
| N2  | Delete the 37 "(or PIN, if the owner turned the authenticator off)" asides; say the method once at the top. A test fails if the phrase comes back.                                                                                                                 | RM-08, AP-08                                                           | S      |
| N3  | One "Owner approval" lock marker on all 14 weighty ticks, with a legend. Retire "Extra care".                                                                                                                                                                      | TS-05, RM-11                                                           | S      |
| N4  | Fix the confirm dialogs: no "Give Give discounts?", the same word as the tick, the side effect in one line (for example the 24 lines that come with Manage their branches), and a saved line with Undo.                                                            | TS-01, TS-08, TS-16, TS-17, RM-13                                      | S      |
| N5  | One plain sentence per tick, details collapsed under "What this includes", a "Show only what they can do" filter, real headings and 44 px rows.                                                                                                                    | TS-04, TS-24, TS-25, RM-08                                             | M      |
| N6  | Human status words, an honest On leave line ("can still sign in"), the "Back office access" label, and the HR level hidden in pharmacies.                                                                                                                          | TS-07, TS-09, RM-06, LC-09                                             | S      |
| N7  | Team becomes **Staff**, first in the Settings menu. Organization settings' People and access becomes a link to Staff for pharmacies. Onboarding links go to Staff. The Finance menu item is labelled Accounts, like its menu.                                      | TS-03, TS-22, RM-A2, SR-20                                             | S      |
| N8  | Correct the branch copy everywhere: back office access does not add branches; Every branch still needs a listing for the register, pharmacovigilance and procedures; "To add a branch, contact DevFathom support"; never send staff to a manager about branches.   | RM-03, RM-14, BR-01, BR-04, BR-06                                      | M      |
| N9  | Move the invite onto the shared `Dialog`: job required and grouped with one-liners, department taken from the job, Bio and Skills hidden, the code field only when the job needs it.                                                                               | TS-13, TS-14, RM-A3                                                    | M      |
| N10 | Show the person's job, not "EMPLOYEE", in Settings and the user menu.                                                                                                                                                                                              | SR-17                                                                  | S      |
| N11 | Make every dead-end message true and name people where the server knows them: prescription bills, returns, refill cycles, the forgotten cash shift, the audit log (a card instead of a silent redirect).                                         | SR-01, SR-02, ADD-01, ADD-02, SR-04, SR-05, SR-08, AP-03, AP-06, AP-10 | M      |
| N12 | A read-only "Gaps to fix" card on Staff and in the till's readiness panel: nobody here can finish a prescription bill, only the owner can record returns, an approver is not set up, someone has no branch.                                                        | SR-01, SR-02                                                           | M      |
| N13 | An "Access history" link on each person: the audit log filtered by the person who was changed (the server already accepts this filter), with readable descriptions instead of "Set member sub role".                                                               | TS-15, LC-11                                                           | S      |
| N14 | Display names and one-liners for the ready-made jobs (section 4.3); hide the "Owner" template while nobody holds it; show ready-made jobs read-only in Organization settings.                                                                                      | TS-12, RM-02, SR-05                                                    | S      |
| N15 | Approver readiness: approver lists keep everyone and show "Not set up" with the reason, instead of silently leaving people out.                                                                                                                                    | AP-01                                                                  | S      |
| N16 | **Security fix.** Adding a member through Organization settings writes their branch listings without the owner's assignment check, and the audit row does not record them. Route them through the same check as Branch assignments, or refuse them for pharmacies. | RM-A4, BR-20                                                           | S      |
| N17 | Refuse removing yourself from a branch on the server, as adding yourself already is.                                                                                                                                                                               | BR-03                                                                  | S      |
| N18 | **Bug fix.** In procedure scheduling, switching the temperature log from its 4-hourly default to "Every day" keeps 240 in "Repeat every" and saves "every 240 days". Reset the number when "How often" changes and show a live summary.                            | SOP-13                                                                 | S      |
| N19 | Procedures words: the three checklist team names, "checked by", the person notified, and a short "Who does and who checks" section in the guide.                                                                                                                   | SOP-03, SOP-16                                                         | S      |

### Next: 6 weeks. The new model

Order: X1, X2, X4, X6 first, then the rest. If time is short, X13 to X16 move to the start of Later without blocking the model.

| #   | Item                                                                                                                                                                             | Fixes                             | Effort |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------ |
| X1  | The person page with the Access card, abilities and levels, extras with Until and Why, and "Why can't {name}…?"                                                                  | RM-05, RM-12, RM-A1, TS-11, TS-19 | L      |
| X2  | The Staff list: a table with Job, Works at, Extras, Approvals and Status; Gaps to fix; the Owner pill and a Dispenses tag.                                                       | RM-02, BR-07                      | M      |
| X3  | Staff > Jobs: Can / Cannot cards, compare two jobs, and "change for everyone" with the count and names of the people affected.                                                   | RM-13, TS-16                      | M      |
| X4  | The Add person page, with branches saved on the invitation and written when the person joins (decision D3).                                                                      | RM-03, BR-08, LC-04               | L      |
| X5  | Staff > Who works where: people by branch, Move, Add to branch for several people, and the impact of unlisting.                                                                  | BR-07, BR-16                      | L      |
| X6  | The shared refusal card with a refusal key from the server, "who can help here", the Your access page, and Ask for access.                                                       | SR-03, SR-07, SR-09, SR-16, RM-A1 | L      |
| X7  | One approval sheet for every approval and witness, built from the same rule the server checks, with readiness on each name.                                                      | AP-04, AP-05, AP-06               | L      |
| X8  | One "Set up approvals" flow, including the PIN step that approvers need today without being told.                                                                                | AP-01                             | M      |
| X9  | The owner's Approvals page: the approval method, who approves what at each branch, gaps, pharmacist on duty and limits, in one place instead of nine.                            | AP-15, AP-17                      | M      |
| X10 | One owner helper used everywhere, the Owner pill, and "Add a co-owner" (decision D12).                                                                                           | RM-02, AP-16                      | M      |
| X11 | Onboarding: "How is your pharmacy run?", "Who dispenses here?" (decision D1), and a Staff step counted from live coverage (decision D14).                                        | RM-01, TS-02, LC-01, LC-02, AP-11 | M      |
| X12 | Staged changes reviewed together with one approval code (decision D11).                                                                                                          | TS-23                             | M      |
| X13 | Stop access: Left, On leave or Stop now, with the impact list, a required reason, and listings and checklist teams ended as recorded removals.                                   | LC-08, TS-10                      | L      |
| X14 | Waiting to join: see, send again and cancel invitations, with the seat count.                                                                                                    | LC-17                             | M      |
| X15 | Joining: a "{name} joined" notification for the owner, a join page that names the pharmacy (decision D20), and a first-day checklist with job-specific set-up reasons.           | LC-04, LC-10                      | M      |
| X16 | One "You are not listed at {branch}" answer on every page that refuses a missing branch; day close says when the cause is the branch, not the permission.                        | BR-06, LC-05, SR-14               | M      |
| X17 | Checklist teams: the readiness table with Can do and Can check, suggestions from each person's job, "Cannot be checked here", and a warning before a tick that would do nothing. | SOP-01, SOP-02                    | L      |
| X18 | If decision D2 is approved: returns approved on the cashier's till.                                                                                                              | SR-02, AP-07                      | L      |
| X19 | Guard tests for copy and refusals (no refusal without a key; no "(or PIN" literal), and a rewrite of the out-of-date roles section of the product guide.                         | SR-21, SOP-16                     | S      |

### Later

| #   | Item                                                                                                              | Depends on |
| --- | ----------------------------------------------------------------------------------------------------------------- | ---------- |
| L1  | Refunds as their own ability, if approving returns on the till (D2) is not enough                                 | D2         |
| L2  | Branch managers propose hires and changes for the owner to approve, then staff their own branches                 | D17        |
| L3  | Lockout kept on the approval app record, so approvers who use the app need no hidden PIN                          | —          |
| L4  | One "approves alone" rule across all the flows that have their own today                                          | D6         |
| L5  | Review Auditor access to the audit log. The Finance proposal is superseded by #2413. | D16        |
| L6  | Urdu and right-to-left, starting with the access and approval copy                                                | —          |
| L7  | Owners add branches themselves, and are listed at each new branch automatically                                   | D19        |
| L8  | One branch-reach rule for purchasing, the staff home and procedures setup                                         | D15        |
| L9  | Access reviews: extras older than 90 days, Every-branch holders, approvers not ready, and "ends tomorrow" notices | X1         |
| L10 | Prompts to update ready-made jobs in existing pharmacies                                                          | D4         |
| L11 | A procedures self-check for the only pharmacist, if compliance agrees                                             | D10        |
| L12 | Invites by phone or WhatsApp for staff without email                                                              | —          |
| L13 | A "Which branch are you at?" choice on the till for people who work at two or more branches                       | —          |
| L14 | A read-only Access card for DevFathom staff in the platform console                                               | X1         |

## 6. Decisions for you

Everything in Now, and most of Next, changes screens and words only. These changes would alter a permission or safety rule, so each needs a yes or no from you. The first four clear dead ends that wording cannot fix. Some also need a compliance view (DRAP and the provincial rules) before they ship; those are marked.

### Needed to clear dead ends

| #   | Decision                                            | What changes                                                                                                                                                                                                                                                                                                                                                        | Risk                                                                                                                                                       | Recommendation                                                                                                                       |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | **An owner who dispenses**                          | One exception to "nobody changes their own access": the only active owner may give themselves Dispense prescriptions (Record prescriptions comes with it), and optionally catalog approval, from "Who dispenses here?". It needs a registration number, a signed statement, a fresh approval code and an audit row, and is not offered while a second owner exists. | A non-pharmacist owner could claim to be one; DevFathom does not check the number. Needs compliance sign-off.                                              | Approve, with compliance. Until then, the screens say plainly that the owner needs a pharmacist or a co-owner to give them Dispense. |
| D2  | **Returns approved on the cashier's till**          | The cashier starts the return; a named person who runs the branch approves it on the cashier's till with their own code. The record shows both. Today the approver must do the whole return signed in as themselves, and the ready-made Branch manager cannot open the till at all.                                                                                 | Collusion between cashier and approver. Mitigations: single-use code, same-branch approver, only lines from a real receipt, audit, an optional amount cap. | Approve. A refund ability of its own (Later, L1) only if owners still ask for it.                                                    |
| D3  | **Branches chosen in the invite**                   | Branches are saved on the invitation and written when the person joins, after re-checking that whoever chose them still may. Needs two new optional columns on the invitation.                                                                                                                                                                                      | Someone who loses the right to assign between invite and join: the re-check leaves the person unlisted and tells the owner.                                | Approve.                                                                                                                             |
| D4  | **Updating ready-made jobs in existing pharmacies** | Today templates are copied only when a pharmacy is created. Existing shops would get an owner prompt such as "Update Pharmacist and cashier? This changes 2 people", approved with a code; never a silent change. First uses: Pharmacist and cashier gets procedure checklists, as Pharmacist and Cashier have; Branch manager gets the counter, if D2 is declined. | A weighty change for everyone on that job; tenants drift apart if owners say no.                                                                           | Approve the prompt; decide each template change on its own.                                                                          |

### Safety and compliance

| #   | Decision                                         | What changes                                                                                                                                                                                                                                                                           | Risk                                                                                      | Recommendation                                                                                      |
| --- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| D5  | **Keep the prescription sale gate**              | No change: whoever takes payment for a prescription-only line must be allowed to dispense. Reviewers floated letting a pharmacist co-sign at payment instead.                                                                                                                          | Co-signing would weaken the gate.                                                         | Keep it. "Gaps to fix" and a Counter extra for the pharmacist solve the bill without a rule change. |
| D6  | **One rule for "approves alone"**                | Today about 15 separate rules decide when someone may approve their own action. One rule instead: "only when nobody else who can approve it is active at this branch; people on leave don't count; people who haven't set up approvals still count". Controlled sales are never alone. | It allows self-approval in some flows and removes it in others.                           | Approve after compliance review; roll out flow by flow (Later, L4).                                 |
| D7  | **One approver for selling out of expiry order** | Scanned packs and shelf picks use the same right, Dispense prescriptions; today one uses Manage their branches.                                                                                                                                                                        | Branches where only managers approved scanned packs lose approvers. Check coverage first. | Approve. It is a medicine decision.                                                                 |
| D8  | **Who may witness a write-off**                  | Either (a) any colleague at this branch with their own code, or (b) a manager, pharmacist or the owner at this branch. Today the list offers people the check then refuses.                                                                                                            | (a) is weaker for loss control; (b) may leave a small shop with no witness.               | (b), with the list built from the same rule as the check.                                           |
| D9  | **Controlled-medicine witness**                  | The witness must work at the selling branch. Compliance should also say whether witnessing by phone is allowed.                                                                                                                                                                        | Tightens: chains with a remote pharmacist lose witnesses.                                 | Decide with compliance.                                                                             |
| D10 | **Procedure checks for the only pharmacist**     | An owner opt-in per branch, off by default: where exactly one person can check, they may check their own work with a fresh code, labelled "Self-checked (only pharmacist)" everywhere. Never for controlled-medicine counts.                                                           | Weakens independent checking; an inspector may not accept it.                             | Ship "Cannot be checked here" first (Next). Decide this with compliance, for Later.                 |

### Model clean-ups

| #   | Decision                            | What changes                                                                                                                                                                                                                                                                                         | Risk                                                                                       | Recommendation                                                                     |
| --- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| D11 | **One code for a reviewed batch**   | Up to 10 staged changes, each listed in a sentence, saved with one approval code and one audit row per change.                                                                                                                                                                                       | The owner approves an item they did not read.                                              | Approve, with the cap of 10.                                                       |
| D12 | **One owner definition**            | Five definitions in code become one: active, Admin level, full access and no removal. "Pharmacist in charge" (today Owner / Operator) stops counting as owner where it does today. The server refuses a removal on the last active owner; today a single "not allowed" rule silently ends ownership. | Shops that use Owner / Operator as their owner-approver lose that until moved.             | Approve, with a release note.                                                      |
| D13 | **What "On leave" means**           | (a) Keep today's meaning (still signs in and uses the till) with honest words, and add "Pause access until {date}", which signs the person out and reminds the owner. (b) Make On leave block sign-in, which changes everything that counts active staff.                                            | (b) touches many rules and reverses a deliberate regression test.                          | (a).                                                                               |
| D14 | **Onboarding counts real coverage** | The onboarding Staff step is done only when each branch can sell and finish a prescription bill, or the owner dispenses.                                                                                                                                                                             | Some new shops take longer to go live.                                                     | Apply to new pharmacies only; existing ones see "Gaps to fix" but are not blocked. |
| D15 | **One branch-reach rule**           | Purchasing, the staff home and procedures setup use the same rule as the rest of the product, so the owner and Every-branch holders reach them everywhere. Doing and checking procedures, the register and pharmacovigilance stay on direct listing.                                                 | Every-branch holders gain purchasing at every branch (approval still needs maker-checker). | Approve. "Every branch" already promises it.                                       |

### Scope

| #   | Decision                                          | What changes                                                                                                                                                                                                                        | Risk                                                                                                                     | Recommendation                                                                                 |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| D16 | **Finance superseded by #2413** | Licensed staff can already open Finance with read access at reachable branches. The Auditor and Pharmacist proposals remain separate owner decisions. | The audit log covers other people’s actions and the register contains patient details. | Review each remaining proposal independently. |
| D17 | **Branch managers hire and staff their branches** | First, managers propose a hire or a change and the owner approves the exact proposal. Later, an owner-given ability to add and remove Cashiers at the branches they run, never themselves.                                          | A new route to granting access. It must never grant before approval.                                                     | Later, only if chain owners ask. Until then no screen sends staff to a manager about branches. |
| D18 | **Staff see "Your access", not the staff list**   | People without back office access stop opening Staff and see their own access and the names of colleagues at their branches.                                                                                                        | Staff lose a contact directory.                                                                                          | Approve.                                                                                       |
| D19 | **Owners add branches**                           | An owner-only "Add branch", modelled on the restaurant one, that also lists each active owner at the new branch as a system action, so the owner can open the register and procedures there. Today only DevFathom creates branches. | Billing and package limits; a branch without a licence profile must be obvious; branches are deactivated, never deleted. | Approve for Later.                                                                             |
| D20 | **Name the pharmacy on the join page**            | The invitation page and email say "Join {pharmacy} as Cashier at Gulberg". Today the page deliberately names no organization.                                                                                                       | Anyone holding the link learns which pharmacy sent it; the link is single-use and expires in 7 days.                     | Approve.                                                                                       |

**Tightenings that need no decision**, because they restore or extend an existing rule: refuse removing yourself from a branch (N17); route branch listings in Organization settings' member creation through the owner's assignment check (N16); warn before a checklist-team tick that would do nothing (X17).

## 7. How we will know it worked

### Task tests

Moderated sessions on a 375 px phone with 6 to 8 people per round: single-shop owners who read English as a second language, one chain owner, two cashiers and one pharmacist. Run one round before Now ships, one after Now, and one after Next.

| Task                                                           | Who     | Pass when                                                                              | Target after Next                 |
| -------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------- | --------------------------------- |
| Add a cashier who works at Gulberg and can start today         | Owner   | They can sell at Gulberg the first time they sign in                                   | 90% with no help, under 3 minutes |
| Let one cashier give discounts until the end of the month      | Owner   | One extra with an end date, and the job unchanged for everyone else                    | 85%                               |
| Say what a pharmacist can and cannot do, from the screen alone | Owner   | Correct on "take payment" and "refunds"                                                | 90%                               |
| Set up a shop where the owner is the only pharmacist           | Owner   | A prescription bill is finished, with no extra login and the pharmacist check still on | 90% (after D1)                    |
| A customer wants a refund: what does the cashier do?           | Cashier | Names the person who can do it, or gets it approved on the till (after D2)             | 90%                               |
| Find out why something is blocked and ask for it               | Cashier | Opens Your access or the refusal card and sends a request                              | 85%                               |
| Find who changed Ayesha's access last week                     | Owner   | Finds the change and who made it                                                       | 80%                               |
| Someone is leaving tomorrow: stop their access safely          | Owner   | Stops access with no open drawer and no branch left without an approver                | 80%                               |

### Numbers to watch

Take a baseline for two weeks before Now ships.

| Measure                                                                     | Target                          |
| --------------------------------------------------------------------------- | ------------------------------- |
| Support tickets about roles, access or approvals, per 100 active pharmacies | Down 40% within 8 weeks of Next |
| Days from sign-up to the first prescription bill, single-branch shops       | Down by half                    |
| New staff whose first screen is "not assigned to a branch"                  | Under 5%                        |
| Refusals shown at the till per active cashier per week                      | Down 30%                        |
| Ask for access requests answered by the owner within a day                  | Over 70%                        |
| Approval sheets opened but not completed                                    | Down 30%                        |
| Shops where "Gaps to fix" shows "nobody can finish a prescription bill"     | Gaps fixed within a day         |

### Checks in the build

- No "(or PIN" phrase left in the code.
- No permission refusal without a refusal key, so every refusal renders the shared card.
- A copy test that fails on "administrator" or "manager" in any sentence telling staff who adds them to a branch.
- Every changed screen passes the Studio visual QA matrix: 375, 768, 1024 and 1440 px; light and dark; reduced motion; keyboard only; and its loading, empty, error and permission-denied states.

## Appendix A. Issue list

All 177 issues, by area and severity, with whether a second reviewer re-checked each one: [roles-ux-review/issues.md](roles-ux-review/issues.md).

## Appendix B. The 18 layers that decide access

Re-checked against the code. "Beside the ticks" says whether the owner can see the layer on the screen where they edit access.

| Layer                    | What it decides                                                                                                           | What the owner sees it called                                                                                | Where the owner sees or edits it                                                | Beside the ticks?                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 1. Status                | Sign-in; only Active people approve or count as owner                                                                     | Active / On Leave / Inactive, and raw "ON_LEAVE" in one header                                               | Person page                                                                     | No                                                                  |
| 2. Account level         | Admin opens about 100 back-office actions and several fallbacks, makes the person an approver and lets them close the day | Role (Staff / Manager / Admin); badge "Admin", "HR" or "Employee"; Access level; System role; Workspace role | Person page; Organization settings; a help line in the invite                   | A grey note only                                                    |
| 3. Pharmacy role         | One bundle of ticks per person (11 at sign-up)                                                                            | Role, Pharmacy role, Custom role, ready-made role                                                            | Team invite; "Start from a ready-made role"; Role access; Organization settings | In the header line                                                  |
| 4. Role rules            | The ALLOW and DENY rules on a role, including wildcards                                                                   | Ticks; rule lines; Advanced permission rules                                                                 | Role access (edits ready-made roles); Organization settings (refuses to)        | As ticks; a block looks like "off"                                  |
| 5. Personal exceptions   | An ALLOW or DENY for one person                                                                                           | Added / Removed for this person                                                                              | The person's "What they can do"                                                 | Yes                                                                 |
| 6. Matching rules        | Deny wins; six actions need an exact grant; old aliases; Finance permissions and branch reach                                               | "A refusal always wins"; "Included with …"                                                                   | Nowhere                                                                         | Only in refusals                                                    |
| 7. Built-in fallbacks    | What an Admin gets without a tick                                                                                         | "Full", "access-only" and "role-only" administrator notes                                                    | The person's "What they can do"                                                 | As a note, out of date for non-owners                               |
| 8. Who is the owner      | At least five definitions in code                                                                                         | the owner; Owner; Owner / Operator                                                                           | Nowhere explicit                                                                | Only "Owners already work at every branch. This cannot be changed." |
| 9. Sub-roles             | 22 labels, one action each                                                                                                | Ticks                                                                                                        | Team dialogs                                                                    | Yes                                                                 |
| 10. Weight               | 14 ticks are owner-only and need a fresh code                                                                             | "Carries extra weight"; "Extra care" (on 6 only); "Your PIN" / "Your approval code"                          | Tick screens; invite                                                            | Partly                                                              |
| 11. Who may edit whom    | Lock reasons and refusals                                                                                                 | Lock notes                                                                                                   | At save time                                                                    | A lock note per tick                                                |
| 12. Branch reach         | The owner rule, All branches, branch assignments, converted access                                                        | Branch assignments; All branches; Work at every branch; Keep access                                          | Pharmacy settings > Branches; a notice on Team                                  | Only the All branches tick                                          |
| 13. Package              | Whole areas on or off                                                                                                     | Essentials / Professional / Chain                                                                            | Billing                                                                         | No                                                                  |
| 14. Owner switches       | What a tick means, for example the pharmacist check at each sale and the authenticator for approvals                      | The switch names                                                                                             | Pharmacy settings, Settings                                                     | No; 37 asides in the fine print                                     |
| 15. Workflow controls    | Witnesses, maker-checker, approver set-up                                                                                 | "another pharmacist's code", "someone else raised"                                                           | At the moment of the action                                                     | In text only                                                        |
| 16. Seats                | The user limit                                                                                                            | "N of M licensed seats"                                                                                      | Organization settings, billing                                                  | No                                                                  |
| 17. Department and title | Nothing at all                                                                                                            | Department; Job Title                                                                                        | The Team invite, where Department is required                                   | No                                                                  |
| 18. Old dotted grants    | Some till paths                                                                                                           | Raw names                                                                                                    | Organization settings                                                           | No                                                                  |

## Appendix C. Patterns from other products

Eighteen patterns from point-of-sale systems, pharmacy systems and admin consoles. Each source below was read on the page; the research notes also hold snippet-only and unconfirmed items, which are left out here. Public documentation for Pakistani and Indian pharmacy software is thin: none of it documents witnessing or a clear refusal-and-approval experience, which is a chance to stand out.

| #   | Pattern                                                                             | How it applies here                                                       | Seen in                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Starter roles shaped like jobs, each with a plain card of what it can and cannot do | Job cards in the invite and on the person page                            | [Shopify predefined roles](https://help.shopify.com/en/manual/your-account/users/roles/predefined-roles), [McKesson role types](https://portal.mckesson.ca/static/PTS/Rx/Content/Security/Role%20Types.htm), [GitHub repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) |
| 2   | One protected owner; "also works at the till" is a setting, not another role        | One Owner, plus "I dispense prescriptions myself"                         | [Loyverse access rights](https://help.loyverse.com/help/how-manage-access-rights-employees), [Slack role types](https://slack.com/help/articles/360018112273-Types-of-roles-in-Slack), [QuickBooks user roles](https://quickbooks.intuit.com/community/help-articles-128/user-roles-and-access-rights-in-quickbooks-online-284649)                                                                      |
| 3   | Several jobs per person, working as one job at a time; no self-approval             | A later option to replace combined roles such as "Pharmacist and cashier" | [Toast: limit POS permissions to the clocked-in job](https://support.toasttab.com/en/article/Limit-POS-Permissions-to-the-Clocked-in-Job), [Bank of America merchant roles](https://merchanthelp.bankofamerica.com/User_Roles_in_Restaurant_Solution)                                                                                                                                                   |
| 4   | Abilities in plain verbs, grouped by area, with a few levels                        | 22 ticks become about 10 abilities with levels                            | [Loyverse](https://help.loyverse.com/help/how-manage-access-rights-employees), [McKesson user access](https://portal.mckesson.ca/static/PTS/Rx/Content/Security/Setting%20Up%20User%20Access.htm), [Odoo access rights](https://www.odoo.com/documentation/master/applications/general/users/access_rights.html)                                                                                        |
| 5   | Three states per ability: Allowed, Needs approval, Not allowed                      | Matches "cashiers can refund, but only with me"                           | [Shopify POS permissions](https://help.shopify.com/en/manual/your-account/users/roles/permissions/pos-permissions), [Oracle Xstore security](https://docs.oracle.com/en/industries/retail/retail-xstore/21.0/rbxug/configuring-oracle-retail-xstore-point-service-security.htm)                                                                                                                         |
| 6   | Limits instead of yes or no                                                         | "Up to 5% yourself" for discounts                                         | [Dynamics 365 POS pricing](https://learn.microsoft.com/en-us/dynamics365/commerce/pos-pricing-functions), [LOGIC ERP discount approval](https://kb.logicerp.com/logic-erp-in-action-a-feature-overview/retail/loyalty-and-coupon-management/manual-discount-entry-approval-through-mobile-app-or-otp)                                                                                                   |
| 7   | The approver is a named person with their own credential                            | "Approved by Ayesha" on the receipt and in the audit                      | [Shopify: securing your POS](https://help.shopify.com/en/manual/sell-in-person/getting-started/securing-your-pos-setup), [Square passcodes](https://squareup.com/help/us/en/article/8357-require-passcodes-at-point-of-sale)                                                                                                                                                                            |
| 8   | Approve in person, from the approver's phone, or by parking the sale                | A later "Ask for approval" request                                        | [Paladin remote approval](https://portal.paladinpos.com/knowledge-base/remote-manager-approval/), [STORIS](https://www.storis.com/?p=29153), [GoFrugal hold bill](https://community.gofrugal.com/portal/en/kb/gofrugalretaileasyoncloud/sales-management/item-wise-discount-entry-approval/articles/item-wise-discount-entry-15-6-2026)                                                                 |
| 9   | Explain a block where it happens: what is needed, who can help, what to do next     | One "You can't do this yet" card                                          | [PatternFly empty states](https://www.patternfly.org/components/empty-state/design-guidelines), [NN/g error messages](https://www.nngroup.com/articles/error-message-guidelines/), [UK DfE no-access design](https://design-histories.education.gov.uk/connect-families-to-support/designing-no-access)                                                                                                 |
| 10  | Ask for access instead of a dead end                                                | "Ask the owner" from every refusal                                        | [Atlassian access requests](https://support.atlassian.com/user-management/docs/approve-or-deny-product-access-requests/), [Slack app requests](https://slack.com/help/articles/222386767)                                                                                                                                                                                                               |
| 11  | Branch scope is a separate dimension; business-wide abilities are marked            | "Where they work" next to the job everywhere                              | [Square permissions](https://squareup.com/help/us/en/article/5822), [Shopify POS permissions](https://help.shopify.com/en/manual/your-account/users/roles/permissions/pos-permissions), [Microsoft Entra admin units](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/admin-units-assign-roles)                                                                              |
| 12  | Per-person exceptions that are visible and reversible                               | "Added for Ayesha" and "Removed for Ayesha" extras, each with Undo        | [Toast user access](https://support.toasttab.com/en/article/Assigning-User-Access-Permissions), [McKesson user access](https://portal.mckesson.ca/static/PTS/Rx/Content/Security/Setting%20Up%20User%20Access.htm)                                                                                                                                                                                      |
| 13  | Compare roles, and preview as a role                                                | Job cards side by side in the invite                                      | [Microsoft 365: compare roles](https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/assign-admin-roles), [Vyapar permissions](https://vyaparapp.in/blog/user-roles-permissions-vyapar/)                                                                                                                                                                                                      |
| 14  | "Why can, or can't, this person do this?"                                           | A checker on the person page                                              | [Microsoft 365 admin roles](https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/about-admin-roles), [GitHub custom organization roles](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/about-custom-organization-roles)                                                                                                                    |
| 15  | Mark sensitive abilities and add friction when granting and using them              | One lock marker for all 14 weighty ticks                                  | [Microsoft Entra privileged roles](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/privileged-roles-permissions), [Kroll privacy and security](https://page.telushealth.com/hubfs/Pharmacy/support/kroll/Privacy_and_Security_Features.pdf)                                                                                                                                  |
| 16  | The two-person rule is a rule, not a role                                           | Witness and maker-checker stay; their wording gets one vocabulary         | [Oracle Xstore](https://docs.oracle.com/en/industries/retail/retail-xstore/21.0/rbxug/configuring-oracle-retail-xstore-point-service-security.htm), [Google multi-party approval](https://knowledge.workspace.google.com/admin/security/multi-party-approval-for-sensitive-actions)                                                                                                                     |
| 17  | Time-limited access that ends by itself                                             | "Until" on extras; locum cover                                            | [Kroll](https://page.telushealth.com/hubfs/Pharmacy/support/kroll/Privacy_and_Security_Features.pdf), [Entra PIM settings](https://learn.microsoft.com/en-us/entra/id-governance/privileged-identity-management/pim-how-to-change-default-settings)                                                                                                                                                     |
| 18  | Guardrails, plus a light periodic access review                                     | Always keep an owner; warn before lockout                                 | [Toast](https://support.toasttab.com/en/article/Assigning-User-Access-Permissions), [Google custom admin roles](https://knowledge.workspace.google.com/admin/users/create-edit-and-delete-custom-admin-roles)                                                                                                                                                                                           |

The product's own restaurant vertical already has the best per-person editor in the codebase. `StaffJobRolesDialog` (`src/components/restaurant/staff-job-roles-dialog.tsx`) labels every permission "Inherited from role", "Direct exception" or "Denied for person" with a `StatusPill`, stages changes and saves them once with a count ("Save N changes"). Reuse that legend and save model; keep pharmacy's plain labels, which are already better than restaurant's raw keys.
