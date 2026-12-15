# DevFathom — Security summary

> **Repo copy, sanitized 10 Nov 2026 (PKT).** Before this file was committed, identifiers were removed or replaced with placeholders: the AWS account ID, EC2 instance, volume and Elastic IP IDs, the public IP address, the load balancer DNS name, IAM user and role names, Secrets Manager secret names, snapshot names, contact email addresses and personal account names. **A second pass after the CTO's review (10 Nov 2026)** also removed stack, database and server names, the production image digest, secret name prefixes, every note on where credentials are kept, and an operational MFA note. The CTO holds the unredacted working copy.
>
> **Historical inventory.** Infrastructure observations, costs, ownership and policy decisions below date to November 2026. The December 15 review checked source code at `37c360d24` only. Confirm current settings and obtain approval before changing any account or service.
>
> **DRAFT – pending legal review.** A pharmacist or legal reviewer must confirm the guidance on DRAP rules and controlled medicines.

**Audience:** investors and a new CTO.
**Written:** 2026-11-10 (Asia/Karachi).
**Sources:** live AWS describe (read-only); repo `RealDevFathom/devfathom-commercial` develop tip `1906b530` (2026-11-07); GitHub repo settings read 10 Nov 2026; internal plan notes (Ask Fathom, HR roles, post-release backlog, security review logs).
**Convention:** **Built** = evidenced in running infra or current develop code paths reviewed for this doc. **Decided** = Saad/product decision recorded, implementation may be incomplete. **TO CONFIRM** = needs a fresh check.

---

## Plain-language summary

DevFathom is a multi-tenant pharmacy POS. Each pharmacy’s data is meant to stay inside that pharmacy. The database uses **Postgres Row Level Security (FORCE)** so even a buggy query should not cross tenants. Sensitive actions (dispense, safety, catalogue review) are **exact-grant only** — a wildcard admin grant does not get them. Platform SuperAdmin login expects **MFA (TOTP)** unless explicitly disabled.

Production sits in AWS Singapore: private RDS (encrypted, SSL required, not public), public ALB terminating TLS, Fargate tasks that only accept traffic from the load balancer. App secrets are kept outside the code (this document never prints values or says where they are kept).

**Key checks for the incoming owner.** Verify role assignments and access to regulated work, review production evidence and confirm recovery procedures. See [permissions](../dev/auth-and-permissions.md) and [key migration](01-infrastructure-and-access.md#44-key-migration).

**Compliance:** product targets **Punjab** pharmacy practice first. DRAP-related promotion rules were cleared with Saad (no drug names in campaigns). Formal DRAP licensing of the *software* as a medical device / national rollout paperwork is **not claimed here → TO CONFIRM with counsel**.

---

## 1. Tenant isolation (**Built**)

| Control | Status | Evidence |
|---|---|---|
| Postgres RLS + `FORCE ROW LEVEL SECURITY` on core and many domain tables | **Built** | Migration `20260728092000_row_level_security` and follow-ons; Ask Fathom plan notes `current_setting('app.current_organization_id')` + `createTenantDb` |
| App DB role is not superuser; runtime role prep in migrate path | **Built** (per deploy docs) | `docs/deploy/aws.md` migrate command includes `prepare-runtime-role.ts` |
| Host-based tenancy (`admin.` = platform; `{slug}.…` = tenant) | **Built** | `src/proxy.ts`: `/platform` pages only on the admin host; admin-host page requests redirect to `/platform` |
| Platform APIs only on platform host | **Built** for `/api/platform/*` | The guard is in `src/proxy.ts`: `/api/platform/*` returns 404 on any non-admin host (the cron worker endpoint is the only exception). There is **no** `PLATFORM_ONLY_DEPLOYMENT` setting. Other `/api/*` routes pass through the proxy on the admin host and rely on their own auth checks — **TO CONFIRM** that each refuses there |
| Uploads in private per-env S3 buckets | **Built** | TLS-only, versioned (per deploy docs) |
| Future: separate ECS service + DB per large tenant | **Decided direction** | Post-release backlog; Abbasi still on **shared** prod DB today |

---

## 2. Roles, permissions, separation of duties

### 2.1 Capability model (**Built**)

Pharmacy actions go through a central capability/`can()` style gate. Critical actions are **exact-grant only** (wildcards such as `pharmacy:*` do **not** grant them):

- `pharmacy:dispense`
- `pharmacy:prescriptions` (also covered by a dispense grant)
- `pharmacy:safety`
- `pharmacy:catalogue-review`
- `pharmacy:discount`
- `pharmacy:all-branches`
Other capabilities in active use include `pharmacy:counter`, `pharmacy:close`, `pharmacy:manage`, `pharmacy:procurement`, `pharmacy:inventory`, `pharmacy:orders`, plus report and inventory verbs. Maker/checker style co-approval (`coauth:approve`) exists for sensitive flows.

### 2.2 Role templates (**Built** base set; **Decided** expansions)

**Built templates** (from HR roles plan reading of develop): owner, owner-operator, pharmacist, manager, cashier, procurement, inventory, finance, auditor (names per `PHARMACY_ROLE_TEMPLATES`).

**Decided (Punjab HR plan, largely unbuilt or in flight — TO CONFIRM on latest develop):** Qualified Person, Pharmacy Technician Cat B, Dispenser, Delivery Rider, richer registration fields, PIN re-entry on role/QP changes, Phase-2 Rx blocking by registration.

### 2.3 Product policy decisions vs build status

| Policy | Status | Notes |
|---|---|---|
| Pharmacists can sell, take payment, open cash drawer | **Decided** (2026-11-01) | Enforcement **TO CONFIRM** against current develop |
| Marketing and cash controls | IMPLEMENTED checks | The server checks catalogue editing and review separately. Closing a drawer requires drawer manager access at the branch. Marketing checks `admin:access`, the pharmacy CRM licence and branch reach. See [permissions](../dev/auth-and-permissions.md). |
| Medicine catalogue | IMPLEMENTED checks | See `catalogueAccess` and the submission and review procedures in `pharmacy-medicine.ts`. |
| Clinical review and substitutions | IMPLEMENTED checks | Deciding a review and recording a substitution require `pharmacy:dispense`. Prescription record access alone grants neither action. The signer must qualify at the sale branch. The separate solo signing procedure checks eligibility and requires the pharmacist’s own PIN. |
| Refunds | IMPLEMENTED checks | `refundTender` confirms the actor’s refund rights and checks their own PIN. |
| Narcotics / controlled flag → pharmacist review | **Decided** (product intent) | The **controlled-drugs register is partly built**: register entries with consecutive serials per branch, recorder and witness must be different people (database check), entries must match the stock ledger, entries can't be edited or deleted, and an open incident blocks controlled dispensing (`src/lib/pharmacy/controlled-register.ts`, migration `20260902170000_…`). Whether every controlled line is routed to pharmacist review end-to-end — **TO CONFIRM** |
| Margins visible to Owner, Admin, Finance; Manager own branch | **Decided** | |
| WhatsApp: promote pharmacy / non-drug only; no drug names in campaigns; server enforce | **Decided** | Partial code paths exist; full Ask Fathom OTC/drug-name guards are a PR series |
| AI provider selection | IMPLEMENTED | A SuperAdmin can choose automatic routing, force Anthropic, OpenAI or Amazon Bedrock, or disable AI. The selected provider needs working configuration. Platform spending limits apply by provider. |
| Ask Fathom paid add-on; SuperAdmin sets per-pharmacy credits + WhatsApp limits; server enforce | **Decided** | Production `AiProvider=disabled` today |
| AI budgets: Claude $190 / OpenAI $190 / Bedrock $300 / month shared | **Decided** (caps) | |

---

## 3. Authentication and MFA

| Control | Status | Notes |
|---|---|---|
| Tenant login + optional TOTP | **Built** | Login forms and `/api/login` support `totp` |
| Platform SuperAdmin MFA enforced unless `PLATFORM_MFA_ENFORCE=false` | **Built** | `src/lib/platform/auth.ts` |
| Staging SuperAdmin MFA enrolled | **Done** (2026-10-22 journal) | Unblocked Abbasi org creation |
| MFA enrolment UX: QR beside setup key | **Decided / backlog** | Post-release backlog item |
| Refund approval | IMPLEMENTED | The initiator’s authorization and PIN are checked by `pharmacy-sales.ts`. |
| Rate limiting on login | **Built** (tests present) | |

**Handover action:** **force MFA re-enrolment** for every SuperAdmin at handover and issue fresh recovery codes.

---

## 4. Data protection, encryption, backups

### 4.1 Production database (**Built**, verified 2026-11-10)

| Control | Verified |
|---|---|
| Encryption at rest | Yes (`StorageEncrypted=true`) |
| Public accessibility | No |
| `rds.force_ssl` / verify-full for app | Documented in `docs/deploy/aws.md` (Prisma migrate engine encrypts but does not fully verify — known limitation, same as prior Azure) |
| Multi-AZ | **No** (single-AZ `db.t4g.micro`) — availability trade-off for cost |
| Backup retention | **7 days** automated (+ a manual pre-launch snapshot kept) |
| Deletion protection | On |
| PITR window | Standard RDS for retention period — exact restore drill date **TO CONFIRM** |

### 4.2 Application secrets & field encryption (**Built**)

- Keep credentials separate from data encryption keys and follow [key migration](01-infrastructure-and-access.md#44-key-migration) for retained data and backups.
- Keep recoverable copies of the keys for retained data and backups. Platform secrets and camera credentials use separate keys.
- **Never** store secret values in git, Linear, Slack, or these docs.

### 4.3 Develop EC2 gaps

| Issue | Status |
|---|---|
| Develop EC2 EBS root volume **not encrypted** | **Open finding** (verified) |
| SSH | **TO CONFIRM** with the infrastructure owner. |

### 4.4 Backups beyond RDS

- S3 upload versioning (30-day noncurrent per deploy docs).
- Nightly `pg_dump` to S3 for a future single-box layout is **planned**, not the current prod mechanism.
- A CloudTrail log bucket exists — whether a full org trail is enabled for all regions **TO CONFIRM**.

---

## 5. Network and platform hardening (**Built** unless noted)

- No NAT gateway; tasks in public subnets with **security group only from ALB:3000**; DB in private subnets.
- ALB: HTTPS listener, HTTP redirects / no plain HTTP app traffic once cert attached; TLS 1.2 minimum (per deploy docs).
- `TRUSTED_PROXY_HOPS` required for correct client IP / rate limits.
- Health: `/api/live` (ALB) vs `/api/ready` (deploy readiness).
- Fargate **Spot**: cheaper, can interrupt — acceptable for current scale, means brief admin/pharmacy blips.
- Cloudflare in front of DNS; if orange-cloud proxy is used, SSL mode must be Full (strict). Per-host proxy mode **TO CONFIRM**.

---

## 6. AI / WhatsApp / privacy controls

| Control | Status |
|---|---|
| PII scrubber before model calls (names, PK phones, CNIC, Rx/patient) | **Decided** + planned PRs; partial helpers exist (`mask-personal-data`) — full gate **TO CONFIRM** |
| Metric tools read-only via tenant DB + role/branch scope | **Decided** / in build |
| Writes are drafts until a human confirms | **Decided** |
| OpenAI `store:false` | **Decided** |
| Bedrock fallback uses the `global.anthropic.*` cross-region inference profiles, called from `ap-southeast-1` | **Built** (`src/lib/ai/model-defaults.ts`) |
| AI adapters | The Azure selector was removed in `27b6b0be1`. |
| AI spend report (`platformAIUsage.currentMonth`) | **Built**, SuperAdmin only. Signed-out callers get no data back, but they see an error page instead of a proper "not allowed" response. **Sev3** |
| WhatsApp opt-in + frequency/quiet hours (22:00–09:00 PKT decided) | **Decided**; enforcement completeness **TO CONFIRM** |
| Per-org WABA tokens encrypted | **Decided**; global env token still the older mainline pattern — migration **TO CONFIRM** |

---

## 7. Security reviews done

| Practice | Status |
|---|---|
| Codex automated security reviews on pharmacy branches / PRs | **Ongoing** — many review write-ups in the internal plan notes (Oct 2026 wave and later) |
| Claude second-opinion on PRs | **Process** (Saad rule) |
| CTO + Security approval before merge; Saad for production | **Process** |
| Launch blockers tracked (#518 Rx bypass, #355 recall reactivation, #631 rule-set confirm, #633 batch re-check, etc.) | Addressed or mitigated with SOPs for Abbasi-1 — residual risk depends on what reached the production image; **TO CONFIRM** post-launch patch level |
| Formal external penetration test / SOC2 | **Not claimed** — **TO CONFIRM** if any third-party assessment exists |
| CI checks | [Workflow inventory](../dev/testing-and-ci.md). Verify current status and required checks on the release commit. |
| Merge discipline | **#1240** was marked ready for review 52 seconds before it was merged (3 Nov 2026, 06:50 PKT), with no review and no checks |
| Dependency / container scanning in CI | Present in culture (QA machine “scans”); exact tools/pass rates **TO CONFIRM** |

---

## 8. Handover checks and historical concerns

1. Confirm catalogue submission and review permissions with the owner.
2. Check CRM access and the separate branch-specific drawer and day close permissions.
3. **DEV-735: input-tax bills with a PKR 0 claim are wrongly flagged** as missing NTN/STRN. **Sev2**, still live, no PR yet.
4. The repository defines four workflows. Confirm enablement and branch rules with the owner before relying on them. Workflow files alone cannot establish the live GitHub settings.
5. The Azure adapters and production promotion workflow were removed in `27b6b0be1` (DEV-755). The remaining `deploy-staging.yml` runs release checks only.
6. Check AWS target and release authorization with the CTO.
7. **#1240 was merged with no review and no checks** — marked ready 52 seconds before merge.
8. Test pharmacist sign-off and the solo pathway, including refusal of unauthorized requests.
9. **AI spend report** (`platformAIUsage.currentMonth`) — signed-out callers get no data, but see an error page instead of a proper "not allowed" response. **Sev3.**
10. **Develop EBS unencrypted.**
11. Verify refund authorization and PIN handling on the release candidate.
12. **Narcotic / controlled review flag** — the controlled-drugs register is partly built; end-to-end routing to pharmacist review **TO CONFIRM**.
13. **Other `/api/*` routes on the admin host** — the `src/proxy.ts` guard covers `/api/platform/*` only; confirm other routes refuse on the admin host.
14. **Shared prod DB for Abbasi + platform** — stronger isolation (dedicated DB/service) still backlog.
15. **Production AI disabled** — ensure provider keys never leak into client bundles; rotate any key that was ever shared outside the secrets store.
16. **QA/agent EC2 fleets** in eu-north-1 with large instance types — attack surface and cost; ensure SSM/IAM scoped.
17. **Day-close counted cash wiped on full remount** — QA filed **DEV-754** (Sev2); product bug, integrity of cash reconciliation.
18. **Email still capture mode in production** — reduces email-based reset risk but also means operational mail paths differ from staging plans.
19. Confirm current branch protections with the repository owner before promotion.

---

## 9. Compliance position (Punjab / DRAP)

| Topic | Position |
|---|---|
| Geographic focus | **Punjab first** (explicit in Ask Fathom and HR plans) |
| Qualified Person / Cat A pharmacist presence | **Decided** product direction; regulatory gate helpers exist (`regulatory.ts`); full shift roster + Rx block = **Phase 2** |
| Punjab Drugs Rules 2007 references | Used in research/planning; software does not replace a licence |
| Campaign / WhatsApp drug advertising | **Decided:** no drug names in promos; Saad noted DRAP clearance for *not* requiring approval-number checks on that rule set — **keep legal memo TO CONFIRM** |
| CNS Act / narcotics register | **Partly built** — controlled-drugs register with witness, consecutive serials and stock-ledger match; full legal fit **TO CONFIRM** with counsel |
| Patient / prescription data | Treated as sensitive; RLS + scrubber intent; retention schedule **TO CONFIRM** |
| Formal DRAP software certification / NDMA / PECA registrations | **Not asserted here** — counsel **TO CONFIRM** |
| Data residency | Primary data in **Singapore** AWS today (not Pakistan). Latency ~70 ms class to PK per cost plan. Whether contracts promise PK residency: **TO CONFIRM** |

---

## 10. Investor / new-CTO diligence checklist

1. Verify operator access and MFA recovery. Follow the [credential handover and key migration plan](01-infrastructure-and-access.md#44-key-migration).
2. Confirm Abbasi data restore: restore the manual pre-launch snapshot or latest automated snapshot into an isolated instance and compare row counts (**do not** overwrite prod).
3. Re-read latest develop for refund PIN, narcotics flag, and Ask Fathom provider PRs.
4. Commission an external pen-test focused on tenancy (cross-org IDOR), `/api` on admin host, and POS privilege escalation.
5. Get written legal note on DRAP/Punjab advertising + cross-border hosting in Singapore.
6. Encrypt or replace the develop EBS volume; keep secrets out of plan files.
7. Compare historical catalogue, marketing and tax concerns with the current release and QA evidence before requesting further work.

---

## 11. TO CONFIRM (security)

1. SuperAdmin MFA re-enrolment done at handover (staging + production).
2. That every non-platform `/api/*` route refuses on the admin host (the `src/proxy.ts` guard covers `/api/platform/*`).
3. Current develop code for refund PIN, and end-to-end controlled-drug routing to pharmacist review.
4. Last successful RDS restore test date.
5. CloudTrail / GuardDuty / Security Hub enablement.
6. External pen-test or audit reports, if any.
7. Legal memo on DRAP + data residency.
8. Request a redacted credential handover record, key migration decisions and restoration evidence.
9. Status of DEV-754 fix on a fresh head.
10. Meta WhatsApp production app review status and token storage model actually deployed.
11. develop's unit tests passing again at a new tip (Codex fix).
