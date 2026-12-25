# Modules, Packages, Contracts, and Limits

## Effective entitlement precedence

`resolveOrganizationEntitlements` computes a tenant snapshot from separate tenant and control-plane transactions:

1. The active catalog supplies shared entries and the organization's own specialist entries.
2. Enabled package links establish defaults.
3. Live contracts add modules, seats, limits and expiry dates.
4. Organization overrides decide the final optional grants, including explicit disable.
5. Module limits use the module key as a prefix. The largest active seat allowance applies, subject to the configured Hospitality user cap.

For optional modules, an organization override takes precedence over a live contract, followed by package defaults. Without a grant, the module stays disabled. Built-in modules stay enabled even if an old override says otherwise.

Catalog and contract reads use `withPlatformDb`. Tenant reads stay in tenant scope. The resolver never weakens RLS to join both halves.

## Shared module compatibility

These rules apply to Agency, Restaurant, Pharmacy, Hospitality, University and future workspaces.
The catalog in `src/lib/module-catalog.ts` assigns shared keys a null owner. Only baseline entries are
automatic. Enabling a module still requires an active catalog entry and a grant. User permissions,
record membership, branch or property reach and API token scopes continue to apply.

| Module keys                               | Availability and boundaries                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard`, `admin`, `notifications`     | Baseline. Invitations and personal settings remain available. Dashboard activity and notification preferences follow source grants.   |
| `chat`, `meetings`, `notes`               | Independent grants. Each workflow uses a scoped people picker without requiring the full HR directory.                                |
| `hr`, `reviews`                           | Independent grants. Team analytics omit unlicensed activity. Reviews retain local staff and property restrictions.                    |
| `projects`, `clients`                     | Independent grants for tasks and boards, and for clients and contracts. Related data requires its own grant.                          |
| `finance`                                 | Independent invoices, payments, transactions, recurring entries and summaries. Optional client and project links respect live grants. |
| `audit`                                   | Included for Pharmacy and University. Optional for other workspaces.                                                                  |
| `api`, `webhooks`                         | Optional. API tokens also need the requested scope and source module.                                                                 |
| `branding`, `domains`, `identity`, `scim` | Independently licensed. SSO and provisioning have separate grants. Administrators retain credential revocation.                       |
| `email`, `data`                           | Shared catalog entries. The paused inbox and future tenant data controls are outside the shipped workflow coverage.                   |

### Provisioning and future verticals

Assign a package matching the organization type, add selected modules through a contract, or set
an organization override. Creating a contract leaves all unrelated grants and explicit overrides
untouched. The ownership migration preserves module IDs and existing grants. Review legacy
contract-generated overrides separately if a grant appears unexpectedly disabled.

New verticals inherit the shared entries as soon as they register in the vertical catalog.
Define their own specialist modules and access rules there. Shared modules require no new allowlist.
The compatibility suite in `tests/shared-module-compatibility.test.ts` iterates the catalog and a
synthetic vertical. It exercises baseline, package, contract, enabled, disabled and expired grants,
plus stale specialist grants and route, procedure and API mappings. Run it with
`bunx vitest run tests/shared-module-compatibility.test.ts tests/operational-finance.test.ts`.
A future vertical still needs its own end-to-end verification once its implementation lands.

### Finance and source reports

An invoice accepts either a licensed `clientId` or a standalone `billingName` and optional
`billingEmail`. A recipient name is captured on the invoice so historical bills remain readable
after Clients is disabled. The migration leaves CRM contact addresses in Clients.

The Finance page shows month-to-date branch activity separately from the workspace ledger.
Restaurant uses the existing closed-day sales, refund, tender and purchasing reports. Cash counts
and variance appear only with complete counts. Pharmacy reads posted journal lines by currency,
including signed reversals. Both require source grants, report permissions and an accessible branch.
These summaries create no transactions. Hospitality and University use the shared ledger independently.
Reservations, folios and student fee statements do not create workspace invoices automatically.

## Restaurant route and procedure map

`ROUTE_MODULES` / `moduleForPath` own the route → module contract for all verticals. Navigation
derives module ownership from this catalog. The
restaurant surfaces map as follows (plan §3):

| Surface                         | Route                                                                   | Effective module                                                         |
| ------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Dashboard                       | `/dashboard`                                                            | `dashboard` for every organization                                       |
| POS register                    | `/pos`                                                                  | `restaurant-pos`                                                         |
| KDS                             | `/kds`                                                                  | `restaurant-pos`                                                         |
| Floor / orders / money          | `/restaurant/floor`, `/restaurant/orders`, `/restaurant/money`          | `restaurant-pos`                                                         |
| Inventory                       | `/restaurant/inventory`                                                 | `restaurant-inventory`                                                   |
| Purchasing                      | `/restaurant/purchasing`                                                | `restaurant-purchasing`                                                  |
| SOP board and admin             | `/restaurant/sop`, `/restaurant/sop/admin`                              | `restaurant-sop` (admin adds an authorization check, not an entitlement) |
| Customers & loyalty             | `/restaurant/loyalty`                                                   | `restaurant-loyalty`                                                     |
| Insights                        | `/restaurant/insights`                                                  | `restaurant-insights`                                                    |
| Catalog / menus                 | `/restaurant/catalog`, `/restaurant/menus`                              | `restaurant-menu`                                                        |
| Staff / devices / notifications | `/restaurant/staff`, `/restaurant/devices`, `/restaurant/notifications` | `restaurant-core`                                                        |
| Any other `/restaurant/*`       | —                                                                       | `restaurant-core` (the vertical catalog owns the `/restaurant` prefix)   |

The dashboard is always available. Its cards and data sources depend on the licensed modules.

tRPC procedure namespaces follow the same keys: `restaurantCustomers` and `restaurantLoyalty`
both gate on the combined `restaurant-loyalty` product module (there is no `restaurant-customers`
key in the catalog), and `restaurantInventory` / `restaurantPurchasing` gate on
`restaurant-inventory` / `restaurant-purchasing`, not on POS. The `dashboard` procedure namespace
uses the shared baseline grant.

## Terminal entitlement boundary

`/pos` and `/kds` are device-authenticated surfaces outside the tenant AppShell, so navigation
hiding never protects them. `src/lib/restaurant/terminal-auth.ts` therefore enforces the
**effective** `restaurant-pos` entitlement (package → contract → override, via
`resolveOrganizationEntitlements`) on every `withDeviceAuth` and `withTerminalAuth` request,
inside the request's tenant transaction. A disabled module answers `403` before the handler runs
and before the device/session check-in is recorded; because the snapshot is resolved fresh per
request, disabling POS takes effect on a terminal's very next call, even mid-session.

## Package vertical metadata

Every package records one organization vertical. Production bootstrap creates Agency Suite and
the specialist packages defined in the vertical catalog.
Package assignment must match the organization vertical.

Restaurant package rows, module links, and provisional D10 limits are catalog metadata only. They
do not seed restaurant tenant data or claim that linked restaurant features are implemented.

## Enforcement layers

- Sidebar items are hidden through `EntitlementsProvider`.
- `ModuleBoundary` prevents direct navigation to a disabled page.
- tRPC middleware maps procedures to modules and rejects disabled access.
- REST authentication maps API scopes to modules before handlers run.
- Terminal (POS/KDS) device and session authentication requires the effective `restaurant-pos` module and answers 403 when it is disabled.
- Organization admin actions require the relevant module and tenant admin capability.
- Jobs are created only from authorized platform commands and validate required state again during execution.

Client visibility is not an authorization boundary.

## Seats

Active seat usage counts tenant users in `ACTIVE`, `ON_LEAVE`, or `INVITED`. JIT and administrator member changes call `assertSeatAvailable`. The highest active allowance determines the effective seat limit.

When the ceiling is reached:

- new JIT users are rejected;
- tenant/member workflows cannot consume another licensed seat;
- existing users remain visible so an administrator can deactivate or resolve the contract.

## Dates and grace

Package defaults have no contract date. A contract contributes only when:

- status is `ACTIVE`, `GRACE`, or `RENEWAL_DUE`;
- `startDate <= now`; and
- `endDate >= now` or `graceUntil >= now`.

The entitlement snapshot exposes module and contract expiry. Organization lifecycle `GRACE` remains accessible; `SUSPENDED`, `TERMINATED`, `PURGING`, and `PURGED` block tenant access.

## Limits and usage

Numeric limits can come from package JSON, contract-module JSON, organization-module JSON, or `OrganizationLimit`. Values are normalized to non-negative integers.

`OrganizationUsageCounter` stores operator-visible usage. Limit removal restores inherited state. Expired organization limits are ignored automatically.

The platform can record custom usage/limit keys without a schema migration, but enforcement code must explicitly consume a key before it becomes a hard product limit.

## Operator workflow

1. Define catalog modules and packages.
2. Attach package modules and defaults.
3. Create the organization with a package and seat ceiling.
4. Record the signed contract, modules, dates, grace, and value.
5. Use organization overrides only for exceptions.
6. Review the effective module list in both control plane and tenant administration.
7. Reset an override to return to contract/package inheritance.

Every platform change records the operator, organization, target, and result.
