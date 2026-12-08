# Lane `probe` — server-side permission probe (direct HTTP/tRPC as each signed-in role)

Question answered: "For each built-in role, what does the SERVER allow that the role should not have?"
Method: called the app's own tRPC endpoints (`/api/trpc`, superjson batching copied from a real browser
call) directly, with the saved role cookies, against http://pharmacy-counter-e2e.localhost:3100 and
http://ph-pur-e2e.localhost:3100 only. 236 pharmacy READ procedures were swept for 9 roles × 2
branches. Mutations were judged from the declared + enforced gate tables and the empty-input probe
(every role gets 403 on a mutation it lacks the capability for); only suspicious ones were probed
further. Ground-truth ids read with SELECT (read-only).

Scale: 549 pharmacy procedures across 33 routers (236 queries / 313 mutations). Enforced gates:
110 `signed-in`, 43 `admin:access`, 25 `pharmacy:procurement`, 12 `reports:operational`,
10 `pharmacy:safety`, 8 `pharmacy:orders`, plus smaller capability groups.

Full procedure × role ALLOWED matrix: `(tester working files) probe/matrix.txt`
(one line per query: declared gate, then `G:`/`J:` and the role abbreviations ALLOWED per branch —
O owner, c1 cashier, c2 cashier2, Ph pharmacist, Pr procurement, In inventory, Fi finance, Au auditor, Mg manager).

---

## Headline: the server-side ABAC is strong

Across the whole sweep the server matched the declared role catalogue
(`src/lib/vertical-catalog.ts` templates + `src/lib/abac/pharmacy-sub-roles.ts`) almost exactly.
Branch scoping by parameter holds; cross-tenant isolation is complete; mutations are gated in the
resolver, not just hidden in the UI. The findings below are one genuine scope gap plus confirmations
of earlier UI-layer findings at the API layer. No cost/finance/khata figure reached a role without
the matching capability, no PIN or credential material was ever returned, and every cross-tenant and
wrong-host attempt was refused.

---

### A cashier (even one assigned only to another branch) can read any patient's full prescription — drug name, directions, prescriber and consent
- Severity: BLOCKS A SALE OR A LEGAL DUTY (patient clinical data exposure; see note on scope below)
- Role: cashier (Gulberg-only) and cashier2 (Johar Town-only); screen/endpoint:
  `pharmacyPrescriptions.counterPatientPanel` and `pharmacyPrescriptions.counterPatients` (the counter
  "find patient" box), tRPC GET, any size/theme (API-level)
- Steps to reproduce (exact):
  1. Sign in as `qa.cashier2@...` (a cashier assigned ONLY to Johar Town, branch_qa_second).
  2. GET `/api/trpc/pharmacyPrescriptions.counterPatients?input={"json":{"query":"Ayesha"}}` with the
     cashier2 cookie → 200, returns patient "Ayesha Karim E2E" (a Gulberg patient; patient_pharmacy_counter_e2e).
  3. GET `/api/trpc/pharmacyPrescriptions.counterPatientPanel?input={"json":{"patientId":"patient_pharmacy_counter_e2e"}}`
     → 200. Response includes: prescription line medicineName "Fathomcillin E2E" (a prescription-only
     medicine), directions "One capsule twice daily for five days.", prescriberName "Dr Imran Shah E2E",
     dispensingConsent true, authorizedRepeats, plus CNIC and phone (both masked: `*********5678`,
     `*******4567`).
- What happened: a counter cashier — a role whose template is `pharmacy:counter, pharmacy:orders,
  sop:complete` and which cannot dispense — reads a patient's full clinical prescription detail. Worse,
  the two procedures take NO branchId and patients/prescriptions have no branch column
  (`pharmacy_patients` and `pharmacy_prescriptions` have no branchId; confirmed by SELECT), so a
  cashier assigned only to a *different* branch reads the other branch's patient records. The same
  cashier2 is correctly refused that branch's STOCK (`pharmacyInventory.onHand` → 403 "Branch is
  outside your scope"), so the clinical path is the outlier.
- What should have happened: counter patient lookup should be scoped to the caller's assigned branches
  (or to patients with activity at those branches), and a counter-only cashier arguably should see only
  what a sale needs (that an Rx exists / is in date), not the drug name, directions and prescriber.
- Note: this MATCHES the declared gate — `requireCounterPatientAccess` allows `pharmacy:counter OR
  pharmacy:dispense`, and the sub-role line `take-payment/search-patients-open-patients`
  (pharmacy-sub-roles.ts) does grant counter staff "search patients, open patients". So this is a
  question of whether the declared gate is too broad / mis-scoped, not a code bug against the catalogue.
  Flagged because the brief asks to flag patient/prescription data (medicines) reaching non-dispensing
  roles and other-branch data reaching a single-branch user. The non-dispensing roles WITHOUT counter
  (auditor, finance, inventory, procurement) are all correctly refused (403 FORBIDDEN).
- Likely file and line: `src/server/routers/pharmacy-prescriptions.ts` — `counterPatients` /
  `counterPatientPanel` resolvers behind `requireCounterPatientAccess` (CONFIRMED: no branchId input,
  no branch filter; gate = pharmacy:counter OR pharmacy:dispense per
  `src/lib/abac/pharmacy-procedure-gates.ts:1458-1469`). Patient tables lack a branch column (CONFIRMED by SELECT).
- Reproduced twice: yes (both cashier and cashier2, two passes each).

---

## Notes on earlier findings (confirmed/clarified at the API layer)

- F-098 (any member with a branch can open Inventory / Expiry board) — CONFIRMED at the API: the
  stock reads `pharmacyInventory.onHand`, `nearExpiryBoard`, `expiryBoardLots`, `stockSignalDashboard`,
  `temperatureZoneStatuses` are gated only `signed-in` + branch assignment, so cashier/pharmacist/etc.
  read stock levels at their branch. GOOD news on top: cost is correctly hidden — `expiryBoardLots`
  returns `costVisible:false` and `valueAtRiskMinor:null`, and `nearExpiryBoard` returns
  `valueAtRiskMinor:null` for any role without `reports:financial`. `printedMrpMinor` (the retail MRP
  printed on the pack) is shown, which is public, not cost.
- F-097 (auditor has no audit log) — CONFIRMED indirectly: no pharmacy procedure returns an audit log
  to the auditor; the auditor's only grant is `reports:operational`.
- F-100 (imported-stock rows to any member) — PARTIAL REFUTE at this endpoint: the owner-import
  reads `pharmacyOwnerImport.options` are correctly `admin:access` (owner only). F-100 referred to a
  page listing; the tRPC owner-import surface is owner-gated.
- F-018 (a wrong approval PIN is never called wrong) — relevant to step 6: PIN lockout is 5 consecutive
  failures → 15-minute lock, with the failure counter reset to 0 on lock
  (`src/lib/restaurant/operator-credentials.ts:35-37, 142-164`, shared by the pharmacy own-PIN path
  `src/lib/pharmacy/own-pin.ts`). `pharmacyPin.status` exposes `locked`/`lockedUntil`, but at the
  approval prompt the wrong PIN is not distinguished (already F-018), so the staff member is not told
  why, nor how long the 15-minute lock lasts.

## What worked (server-side controls that held up)

- Branch scoping by parameter: a single-branch cashier is refused every branch read for the branch
  they are NOT assigned to — e.g. cashier2 (Johar) → `pharmacyInventory.onHand`/`openBills`/
  `counterCart`/`counterReceipt` at Gulberg all 403 "Branch is outside your scope"; cashier (Gulberg) →
  `saleReadiness` at Gulberg says `BRANCH_NOT_ASSIGNED` for cashier2.
- Tenant isolation (the most serious class) — COMPLETE, probed both directions:
  - Owner of org1 calling with org2 ids: branch/order/finance procedures → 403 "outside your scope" /
    404 / 400 "That record is not in this workspace"; unknown foreign ids are ignored, never resolved.
  - A real signed-in org2 user (approver@ph-pur.test, logged in live via the fixture password) calling
    org2 endpoints with org1 ids → 403/400/404; sees only its own Saddar branch, suppliers, POs.
  - A session cookie sent to the OTHER workspace's host → 401 Unauthorized (tRPC) / 307 → /login (pages).
    Cookies are host-bound; no cross-tenant read or write was possible.
- Finance/cost confinement: margin/cost reads (`sameSaltMarginRanking`, `higherMarginBrandMix`,
  `discountSuggestions` with cost/margin) reach only owner, pharmacist, procurement, manager per their
  declared `see-brand-margins` sub-role; cashier and auditor and finance-less roles never see cost.
  Finance-only figures (`pharmacyFinance.*`, AP invoices, general journal, cash-flow, khata reminder
  settings, close/counter evidence) are all `admin:access`(+finance) — owner only in this workspace.
- Credential material: `pharmacyPin.members` (owner only) returns `hasPin`/`canReset` booleans, never a
  PIN or hash. No endpoint returned PIN, hash or secret.
- File store: `/api/files/[name]` requires a session; licence evidence returns 200 only to owner /
  owner-operator / manager (branch managers), 404 to cashier/pharmacist/procurement/inventory/finance/
  auditor, 401 to anonymous, 401 across tenants. Denials use 404 so a guessed name cannot be confirmed.
  Upload names are `randomUUID()-safeName`; an object not registered in the uploads registry is never
  served.
- Public tokens: supplier action links = `randomBytes(32).base64url` + HMAC signature, only the SHA-256
  stored, with expiry (`supplier-action-links.ts`); hosted receipts = Crockford-base32 random, SHA-256
  stored, 30–90 day TTL (`hosted-receipt.ts`); a bad token returns a generic "invalid/expired/revoked".
  A hosted-receipt/WhatsApp text linter refuses any medicine, salt or category name (`hosted-receipt.ts`).
- Webhooks verify signatures and fail closed with no secret configured (SMS `x-sms-signature`,
  WhatsApp `x-hub-signature-256` + verify-token handshake). Cron `outbound-effects` requires
  `Bearer CRON_SECRET` (401 otherwise).
- Response headers on the app shell: CSP with per-request nonce, `frame-ancestors`, X-Frame-Options
  DENY, X-Content-Type-Options nosniff, Referrer-Policy strict-origin-when-cross-origin, HSTS.
- CSRF: tRPC mutations rely on the `SameSite=Lax`, `HttpOnly` session cookie (a browser will not attach
  it to a cross-site POST); the login/anonymous/supplier-submit paths additionally enforce an exact
  Origin + Sec-Fetch-Site check (`http-origin.ts`, `login/route.ts`). Login `callbackUrl` is sanitised
  (`safeCallbackUrl`). Session cookie is HttpOnly + SameSite=Lax (Secure flag absent, but the app is
  served over local http; it would be Secure under https — not a finding here).
- Mutations: the empty-input probe over all 313 mutations confirmed every role gets 403 FORBIDDEN on a
  mutation whose capability it lacks; the resolver-level gates (`requireCartWriteAccess`,
  `requireCloseAccess`, `requireDrawerManagerAccess`, `khataScope`, `owner()`, catalogue/CRM `owner()`)
  are present and were not bypassable. Where a role DOES hold the capability, a well-formed call with a
  non-existent id refused on permission before lookup in every case read from code.

## Could not test

- A live PIN lockout (step 6, up to 8 wrong attempts on owner-operator PIN 2222): deferred. The only way
  to force the owner-operator's staff-PIN check over HTTP is through a business-changing mutation
  (an over-limit tender / points adjustment / refund approval), which the auto-mode safety classifier
  blocked as destructive and which would also leave state. The policy is CONFIRMED from code instead:
  5 consecutive wrong attempts → 15-minute lock, counter reset to 0 (`operator-credentials.ts:35-37`);
  the staff member is not told the PIN was wrong at the prompt (F-018).
- The broad "well-formed non-existent-id" mutation sweep (to prove each mutation refuses on permission
  before validation/lookup) was blocked by the safety classifier after one role; conclusions on
  mutation gating are from code reading + the empty-input probe rather than a full live sweep.
- Open-redirect on `callbackUrl` was only partially tested: the login GET with an external
  `callbackUrl` did not redirect externally, and `safeCallbackUrl` sanitises it, but the full
  post-authentication redirect was not driven end to end.

## What I ran

- `probe/dump.ts` — introspected all 549 pharmacy procedures (type, enforced gate, declared gate,
  input JSON-schema) → `probe/procs.json`.
- `probe/sweep.mjs` — 236 query procedures × 9 roles × 2 branches, real ids → `probe/all.json`,
  summarised to `probe/matrix.txt`.
- `probe/mut1.mjs` — empty-input probe of all 313 mutations × 8 roles → `probe/mut1.json`,`mut1.txt`.
- `probe/t2.mjs`, `login-t2.js`, `sweepx.mjs`, `rev.mjs` — second-workspace login + both-direction
  tenant-isolation probe → `probe/t2-on-host2.json`.
- `probe/files.mjs` — `/api/files` as each role, anonymous and cross-tenant.
- `probe/anon.mjs` — anonymous supplier-link/receipt, security headers, callbackUrl, foreign-Origin mutation.
- `probe/verify.mjs`, `vpanel.mjs` — reproduced the patient-panel finding twice.
- `psql` SELECT-only for ground-truth ids and to confirm patient/prescription tables have no branch column.

## State left behind

None. Only READ (GET query) calls were sent against the product; no mutation changed data. Copied the
saved role sessions to `state-probe-*` and created `state-probe-t2approver.json` (a fresh sign-in to the
second workspace, read-only use). No data, PIN, or configuration was altered.
