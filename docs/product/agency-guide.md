# DevFathom for agencies: a plain-language guide

> **Internal draft for CTO review.** For agency owners, managers and staff.
> **Status: IMPLEMENTED (repository scope).** Source-checked against code at `6e425380` (see [repository evidence](#repository-evidence)). This is not a deployment or plan-availability claim. Anything marked **TODO(confirm)** still needs checking in the running app.
> **TODO(confirm):** language. This guide is in English only. Do we also need Urdu or Roman Urdu? (Open question 6 in the docs survey.)

Words in *italics* are explained in the [agency glossary](agency-glossary.md).

---

## 1. What DevFathom does for an agency

An agency is a business that does work for clients, for example design, software or marketing work. **TODO(confirm):** which kinds of agency we sell to.

DevFathom gives an agency one place to run the business:

- **Clients**, and the **projects** you do for them
- **Boards and tasks** to plan the work, and **time entries** to record time spent
- **Invoices, payments and expenses** to bill clients and track money
- **Your team**: staff list, leave, performance reviews and resignations
- **Meetings, notes, chat and email**

DevFathom also has products for pharmacies and restaurants. They run on the same platform, but this guide covers only the agency product. Hotel features are not covered.

**Who can see your data?** Your access to clients, projects and invoices depends on your permissions and project membership in this organization. Authorized platform staff can open a limited [support session](#5-roles-who-can-do-what). See section 5 for the notification, timing and restrictions.

---

## 2. A map of the main areas

| Area | What it is for | Notes |
|---|---|---|
| **Dashboard** | A quick view of assignments and activity | Figures vary with access |
| **Clients** | Your list of clients, their contacts and contracts | Changes require administrative access |
| **Projects** | Projects, *boards* and *tasks* | Check project membership if a board is missing |
| **Finance** | *Invoices*, *payments*, income and expenses, recurring expenses, budget vs actual, and a profit-and-loss report | Requires administrative access |
| **Team** | Your staff list and team statistics | The team-wide view requires additional access |
| **HR** | *Leave requests*, performance *reviews*, *resignations* | |
| **Meetings** | Schedule meetings and track attendance | Audio/video recording is deferred |
| **Notes** | Written notes, with version history and sharing | A note can be linked to a client or a project |
| **Chat** | Team *channels* and messages, updated live | |
| **Email** | Connect your own Gmail or Outlook mailbox and read, send and reply from inside DevFathom | Each person connects their own mailbox |
| **Reviews** | Staff performance reviews | Staff fill in the reviews assigned to them |
| **Organization** | Settings for the whole organization, roles and permissions | Usually for admins |
| **Settings** | Your own profile and preferences, plus your organization's plan details | TODO(confirm): exactly which settings each role sees |
| **Audit logs** | A history of recorded actions | Restricted access |
| **API docs** | For technical staff who connect other tools | Admins manage *API tokens* and *webhooks* |

---

## 3. Getting started

### Step 1: Get your organization created
The DevFathom platform team creates organizations and decides which *modules* each organization has, and any limits that apply.
- **TODO(confirm):** whether agencies can sign up on their own.
- **Agency Core** is required. **Projects**, **Clients** and **Finance** have separate controls. Shared features such as Chat, Meetings, HR, Email, API access and Audit logs also depend on enabled modules. **TODO(confirm)** Check pricing and seat limits before quoting a package.

### Step 2: The first admin signs in
- The platform team creates the first admin with a temporary password. The admin must change it on first sign-in. **TODO(confirm):** the approved way to deliver that temporary password.
- Never share a login with anyone, and never write a password in a document or chat.

### Step 3: Turn on two-step sign-in
Follow your organization’s sign-in requirements. DevFathom supports *two-step sign-in (2FA)* with an authenticator app and recovery codes. Keep your recovery codes private.
- **TODO(confirm):** where the option sits on screen, and whether an admin can require it for everyone.

### Step 4: Invite your team
1. An Admin sends each person an *invitation*.
2. Choose the role and active department for each person. Check [section 5](#5-roles-who-can-do-what) before granting administrative access.
3. If someone forgets their password, use the approved recovery process for that person’s sign-in method.

Larger agencies may be able to use *SSO* (sign in with your company account) and *SCIM* (add and remove users automatically). **TODO(confirm):** which plans include SSO and SCIM.

### Step 5: Add your work
1. Ask someone with administrative access to add your clients.
2. Create a project for each piece of client work.
3. Check that each person can open the right project and find their assignments. Confirm access before importing any existing boards.

### Step 6 (optional): Connect other tools
An Admin can create *API tokens* and *webhooks* so other systems can talk to DevFathom, when those modules are enabled. The **API docs** area explains how.

### Setup checklist
- [ ] Organization created and modules switched on
- [ ] First admin signed in
- [ ] Two-step sign-in set up
- [ ] Team invited, each person with the right role
- [ ] Clients added
- [ ] Projects created and membership checked

---

## 4. Daily workflows

These are the everyday jobs in the agency product. Exact button and screen names still need checking. **TODO(confirm):** add screenshots (see [section 7](#7-notes-and-limits)).

### Start the day
1. Open the **Dashboard** to see what needs attention.
2. Check **Chat** for messages from your team.

### Run a project
1. Open the project and check the client.
2. On the project *board*, add *tasks* and give each one to a team member.
3. Move tasks across the board as the work moves forward.
4. Record the date and hours worked as a *time entry*. If you identify a task, choose one from that same project.

### Bill a client
Billing requires administrative access.
1. In **Finance**, create an *invoice* for the client. You can also generate a draft from a contract with a positive value. The draft uses the contract value and currency. Check both against the agreement even if you have logged time.
2. Check for an existing invoice for the same work. Review the recipient, amount and due date before sending. Creating the draft alone does not send the bill.
3. When the client pays, record the *payment* against the invoice. Unpaid invoices past their due date can be marked overdue.

### Meetings and notes
1. Plan the meeting in **Meetings**.
2. Write down what was decided in **Notes**.

### Talk to the team
Use **Chat** *channels* for team conversations. Check the audience before sharing client material.

### Leave and other HR tasks
1. An employee asks for time off with a *leave request*.
2. HR or an Admin approves or declines it. Staff can see their leave balance and a team leave calendar.
3. Staff can complete assigned performance *reviews*. Resignation review requires the appropriate HR or administrative access.

### Find anything
Use **search** to find projects, tasks, clients and notes.

### Check what happened
An Admin can open **Audit logs**, when that module is enabled, to see who changed what, and when.

---

## 5. Roles: who can do what

These are common starting points for agency staff.

The table assumes the relevant modules are enabled. Project membership, custom roles and permission overrides can change the actions available to a particular person.

| Role | What they can do |
|---|---|
| **Admin** | Manage staff access, client records, contracts and billing where authorized. |
| **HR** | Review leave and handle staff matters. The default HR role alone does not grant access to Finance. |
| **Employee** | Work on assigned projects, record time, request leave and complete assigned reviews. |

Check the individual’s permissions before changing their role. An agency job title such as designer or account manager does not determine project access.

**Fine-tuning access.** Your organization can also:
- create **custom roles** with their own list of *permissions*, and
- give or remove a permission for **one person** with a *permission override*.

**Support access.** DevFathom staff use separate platform accounts. An authorized operator must give a reason before opening a *support session* as an eligible agency administrator. The window lasts 5 to 60 minutes and can allow changes to agency data.

Administrators who are active or on leave receive an in-app notification with the operator’s name, reason and expiry time. The notification informs them that access has started. It does not ask them to approve access. The platform audit log records when a session starts, when it is launched and when it is explicitly ended or revoked.

The [support rules](../../src/lib/tenancy/support-session-rule.ts) restrict changes to identities, permissions, sign-in details, device enrollment and integration secrets. They also restrict access to connected mailboxes and whole-business exports. If a notice is unexpected, contact the agency owner through a known channel and include the time and stated reason.

---

## 6. Reports and growth features

Use the reports available to you and check the period before comparing figures.
- **Dashboard** gives an overview of work and upcoming deadlines.
- **Team statistics** summarize recorded activity such as open and completed tasks.
- **Finance** includes invoices, payments, budget comparisons and a profit-and-loss report.
- **Audit logs** show recorded actions for users with access.

**Still to confirm:**
- **TODO(confirm):** whether reports can be exported (for example, to a spreadsheet).
- **TODO(confirm)** Check the [living status ledger](../status-ledger.md) and confirm availability with the product owner before promising growth or marketing features.
- DevFathom's own sales CRM (leads, opportunities) belongs to the DevFathom platform team and lives in the separate platform area, not in your agency workspace.

---

## 7. Notes and limits

- The guide omits screenshots until a demonstration workspace is approved. Keep customer records and sign-in details out of screenshots.
- **Not covered here:** hotel features (out of scope), and the pharmacy and restaurant products (they have their own guides).
- **TODO(confirm)** Verify the approved support contact and any contractual consent requirements before customer distribution.

---

## Related docs

- [Docs index](../README.md)
- [Developer handbook](../dev/README.md)
- [Agency glossary](agency-glossary.md)
- [Restaurant administrator guide](restaurant-administrator-guide.md)
- [Identity, authentication and authorization](../admin-platform/identity-access.md) (technical)
- [Modules, packages, contracts and limits](../admin-platform/entitlements.md) (technical)

## Repository evidence

The original source check is recorded above. Access, support and billing guidance was revisited against source snapshot `00ae190570cf`. These references describe repository behavior only.

- [Agency modules, departments, role templates and limit keys](../../src/lib/vertical-catalog.ts), [shared module controls](../../src/lib/module-catalog.ts) and [entitlement resolution](../../src/lib/entitlements.ts).
- [Organization provisioning and first-admin access](../../src/lib/platform/commands.ts), with coverage in [agency onboarding regression tests](../../tests/agency-onboarding-regression.test.ts) and [organization creation tests](../../src/lib/platform/commands.organization-create.test.ts).
- [Baseline role policies](../../src/lib/abac/policies.ts), [custom permissions and overrides](../../src/lib/abac/index.ts), [procedure access checks](../../src/server/trpc.ts), [audit-log access](../../src/server/routers/audit.ts), [API tokens](../../src/server/routers/api-tokens.ts) and [webhooks](../../src/server/routers/webhooks.ts).
- [Team invitations](../../src/server/routers/team.ts), [department management](../../src/server/routers/organization-admin.ts), [invitation acceptance](../../src/server/routers/invitations.ts), [password resets](../../src/server/routers/password-reset.ts), [two-step sign-in](../../src/server/routers/two-factor.ts) and [support sessions](../../src/lib/tenancy/support-session.ts), with [support-access notification and audit tests](../../tests/support-session-hardening.test.ts).
- [Meeting scheduling and attendance](../../src/server/routers/meetings.ts) and [deferred recording scope](../meetings/000-product-scope.md#d5--launch-topology-is-deliberately-small).
- [Agency workflows](../../tests/agency-e2e/agency-acceptance.spec.ts), [clients and contracts](../../src/server/routers/clients.ts), [projects and time entries](../../src/server/routers/projects.ts), [finance](../../src/server/routers/finance.ts), [team statistics](../../src/server/routers/team-stats.ts) and [resignations](../../src/server/routers/resignations.ts).
