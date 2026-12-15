# Auth and permissions

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.
>
> **DRAFT – pending legal review.** A pharmacist or legal reviewer must confirm the guidance on DRAP rules and controlled medicines.

## 1. Two separate identity systems

| | Tenant users | Platform (SuperAdmin) users |
|---|---|---|
| Model | `User` (belongs to one `Organization`) | `PlatformUser` (no tenant) |
| Sign-in | next-auth on the tenant host (`/login`, `/api/auth/*`), optional SSO and SCIM | Separate login on the admin host (`/platform/login`), separate session (`PlatformSession`) |
| Second factor | Tenant two-factor settings | Platform MFA defaults to required for SUPER_ADMIN, OPERATIONS and SUPPORT. Individual requirements also apply. See [platform authentication](../../src/lib/platform/auth.ts). |
| Roles | Legacy `Role` enum (`ADMIN`, `EMPLOYEE`, `HR`) plus a tenant `OrganizationRole` with capability grants | `PlatformRole`: `SUPER_ADMIN`, `OPERATIONS`, `SALES`, `FINANCE`, `SUPPORT`, `AUDITOR` |
| Entering a tenant | An authorized tenant session | Use a time-limited, audited [support session](../admin-platform/identity-access.md). Clinical actions may refuse support sessions. |

A platform session never works as a tenant session, and the reverse is also true.

## 2. Capabilities (ABAC)

- A **capability** is a `namespace:action` string, for example `pharmacy:counter` or `restaurant:pos`. Grants come from the user's `OrganizationRole` permissions plus per-user `permissionOverrides`, which can expire.
- A grant may be exact (`pharmacy:orders`), a namespace wildcard (`pharmacy:*`) or `*`.
- **Deny wins.** `can()` evaluates every matching rule, and any DENY beats any ALLOW. A wildcard DENY still revokes exact-only actions.
- **Exact-grant-only actions.** `EXACT_GRANT_ONLY_ACTIONS` in `src/lib/abac/capabilities.ts`:
  - `pharmacy:dispense`
  - `pharmacy:prescriptions`
  - `pharmacy:safety`
  - `pharmacy:catalogue-review`
  - `pharmacy:discount`
  - `pharmacy:all-branches`

  Wildcard grants cannot confer these actions. A `pharmacy:dispense` rule also applies to `pharmacy:prescriptions`. The reverse does not hold. See [capability matching](../../src/lib/abac/capabilities.ts).
- **Owner access.** `hasAllCapabilityAccess` is true only for the system `owner` role, or for an `ADMIN` with a live `*` grant. The legacy `role === 'ADMIN'` flag on its own no longer counts.
- **Procedure builders** (`src/server/trpc.ts`): use `capabilityProcedure('ns:action')` for one capability, or `denyByDefaultProcedure` with `meta({ capabilities: [...] })`. A new procedure without a capability fails closed. **Don't add new `publicProcedure`s** for tenant or platform data. One exists today (`platformAIUsage.currentMonth`, which checks the SuperAdmin session itself; listed in [known issues](known-issues.md)).
- **Module check.** Separately from capabilities, every tRPC path must map to a licensed module in `src/lib/module-catalog.ts`. When you add a router, add its module mapping.
- **Navigation follows access.** The pharmacy menu comes from the `pharmacyAccess` router (`src/server/routers/pharmacy-access.ts`), so a link only appears when the user's capabilities and modules admit the page.

## 3. Branch and property scope

Capabilities say *what* a user may do; scope says *where*.
- **Pharmacy.** [Branch admission](../../src/lib/pharmacy/branch-admission.ts) checks active assignments, owner authority or a qualifying personal all-branches grant. Check each procedure’s additional requirements, including support-session restrictions.
- **Restaurant:** `src/server/restaurant-branch-scope.ts`. **Hotel:** `src/server/hotel-property-scope.ts`.

## 4. Pharmacy role templates

Use [PHARMACY_ROLE_TEMPLATES](../../src/lib/vertical-catalog.ts) to check the initial permissions. These examples describe selected grants. Personal overrides, branch access and licences also affect what a staff member can do.

| Template | Grants (summary) |
|---|---|
| Owner | Check owner authority separately from grants for clinical actions. |
| Owner / Operator | Includes procurement approval. The solo approval path has additional checks. |
| Pharmacist | `dispense`, `catalogue-review`, `close` |
| Manager | Check management, orders and procurement grants separately. |
| Cashier | Counter, shift close and orders. Closing a drawer requires drawer manager access. |
| Finance | Operational and financial reports plus Finance read and management grants. |

Check the file for the exact lists; they change often.

## 5. Separation of duties (SoD)

These rules stop one person from both doing and approving the same regulated work. **Keep them when you change these areas, and add a test for each new rule.**

| Area | Rule | Where |
|---|---|---|
| **Dispense** | Deciding a review and recording a substitution require `pharmacy:dispense`. Prescription record access alone grants neither action. The signer must qualify at the sale branch. The separate solo signing procedure checks eligibility and requires the pharmacist’s own PIN. Overriding a refusal also needs the safety permission. | [decideReview and recordSubstitution](../../src/server/routers/pharmacy-dispensing.ts) |
| **Safety** | Batch state changes (quarantine, release), recalls, price-notice confirmation and side-effect (PV) reporting need the exact `pharmacy:safety` grant. A `*` admin without it is refused. | `pharmacy-safety.ts`, `pharmacy-inventory.ts` (`regulatory`), `pharmacy-medicine.ts` (`priceNotices`, `confirmPrices`) |
| **Catalogue** | Editing requires catalogue authority. Review has separate eligibility checks. | [catalogueAccess](../../src/server/routers/pharmacy-medicine.ts) |
| **Purchasing** | Requester ≠ approver. A receipt that bypasses an approved PO must be approved by someone other than the receiver. | `purchase-approval.ts`, `receiving.ts` |
| **Solo-owner exception** | When the owner is the **only** active person at the branch, they may approve their own purchase or receiving bypass by re-entering their PIN. This is recorded with policy `PHARMACY_SOLO_OWNER_PIN`. An unqualified second staff member still counts as a person, so the exception switches off as soon as anyone else is active at the branch. | `soloOwnerApprovalAllowed()` in `purchase-approval.ts` |
| **Refunds** | The server checks branch receipt access, refund authority and the initiating manager or owner’s own PIN. | [refundTender](../../src/server/routers/pharmacy-sales.ts) |

**Review signing.** Use the separate `selfSignReview` procedure for an eligible solo pharmacist. Support sessions cannot sign clinical decisions. Check the review state, the sale line and its branch before presenting actions.

## 6. Restaurant and hotel

Restaurant staff act through job roles and `restaurant:*` capabilities. Sensitive POS steps (voids, comps, refunds, cash) take an operator PIN (`src/lib/restaurant/operator-credentials.ts`). Hotel uses `hotel:*` capabilities plus property scope.

## 7. Never

- Never put credentials, tokens, SCIM secrets or demo logins in docs, code comments, tests or screenshots.
- Never widen `EXACT_GRANT_ONLY_ACTIONS` matching, or make `*` imply a regulated pharmacy action.
