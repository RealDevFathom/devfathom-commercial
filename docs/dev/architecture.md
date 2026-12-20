# Architecture overview

> Checked against `develop` at `1906b530` (7 Nov 2026). Related: [repo map](repo-map.md) · [auth and permissions](auth-and-permissions.md) · [data model](data-model.md)

DevFathom is **one multi-tenant Next.js application**. It serves four business verticals and one platform control plane from a single codebase, a single tRPC API and a single PostgreSQL database:

| Vertical (`Organization.vertical`) | Status                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `PHARMACY`                         | Pharmacy POS, dispensing, inventory, purchasing, reporting and compliance.              |
| `RESTAURANT`                       | Built; demo tenants.                                                                    |
| `AGENCY`                           | Built (the original "agency core": clients, projects, finance, team).                   |
| `HOSPITALITY` (hotel)              | Foundations only (properties, rooms, rates, function spaces). Hotel building is paused. |
| Platform / SuperAdmin              | A separate console at `src/app/platform/(console)` with its own login.                  |

## Stack

| Layer                     | Technology (from `package.json`)                                            |
| ------------------------- | --------------------------------------------------------------------------- |
| Runtime / package manager | Bun 1.4.2 (`packageManager`); Node ≥ 22.20 for tooling                      |
| Web                       | Next.js 16.4.6 (App Router), React 19.2.7, Tailwind 4                       |
| API                       | tRPC 11, Zod 4                                                              |
| Database                  | PostgreSQL with Prisma 7 (`prisma-client` generator)                        |
| Auth                      | next-auth 5 (beta) for tenants; a separate session for the platform console |
| AI                        | Vercel AI SDK with Anthropic, OpenAI and Amazon Bedrock adapters            |
| Realtime / meetings       | Ably (optional), LiveKit (optional)                                         |
| Tests                     | Vitest 5, Playwright 1.64                                                   |

## Request flow

```
Browser / pharmacy counter / restaurant POS and KDS
        │
        ▼
src/proxy.ts  ── host routing: admin host = platform console, {slug}.<base domain> = tenant
        │
        ▼
Next.js App Router (src/app)
  ├─ (app)/…           tenant workspace (pharmacy, restaurant, hotel, agency core)
  ├─ (terminal)/…      restaurant POS and KDS
  ├─ platform/…        SuperAdmin console
  └─ api/*             route handlers (trpc, auth, platform, pharmacy, restaurant, v1, cron, health …)
        │
        ▼
tRPC (src/server/trpc.ts)
  procedure builders: publicProcedure, protectedProcedure, auditedProtectedProcedure,
  adminProcedure, capabilityProcedure(action), denyByDefaultProcedure (capabilities in meta)
  + module entitlement check (src/lib/module-catalog.ts) + audit
        │
        ▼
80 routers in src/server/routers (mounted in _app.ts)
        │
        ▼
Tenant-scoped Prisma: withTenantDb / createTenantDb (src/lib/tenancy/scoped-db.ts)
  sets app.current_organization_id per transaction; platform work uses withPlatformDb
        │
        ▼
PostgreSQL with FORCE ROW LEVEL SECURITY (policies live in migrations only)
```

## Tenancy

1. **Every tenant is an `Organization`.** Tenant tables carry `organizationId`.
2. **Row-level security in the database.** Policies filter on `current_setting('app.current_organization_id')`, set transaction-locally by `withTenantDb`. Tables use `FORCE ROW LEVEL SECURITY`, so even the table owner is filtered. The baseline is migration `20260728092000_row_level_security`, plus follow-ons.
3. **A non-owner runtime role.** The app connects as a restricted role (`prisma/prepare-runtime-role.ts`). Migrations run with a separate migration URL. A production process refuses to start as a superuser or with `BYPASSRLS`.
4. **Branch scope inside a tenant.** Pharmacy uses `PharmacyBranchAssignment` (helpers in `src/lib/pharmacy/branch-scope.ts`, `src/server/pharmacy-procurement-scope.ts`, and the inventory router's `admittedScopeFor`). Restaurant uses `src/server/restaurant-branch-scope.ts`. Hotel uses `src/server/hotel-property-scope.ts`.
5. **Modules (entitlements).** Each tRPC path maps to a module in `src/lib/module-catalog.ts`. A tenant without that module gets refused before the procedure runs.

**Check isolation.** Verify tenant and branch boundaries on a disposable database with a restricted role. See [testing](testing-and-ci.md).

## Background work

- **Platform jobs** (`PlatformJob`, `scripts/process-platform-jobs.ts`, `/api/platform/jobs/process`): provisioning, domains, exports, camera snapshots and retention, and pharmacy procedure auto-scheduling (an hourly parent job that fans out per-branch child jobs).
- **Outbound effects** (`OutboundEffect`, `/api/cron/outbound-effects`): a per-tenant outbox drain. TODO(confirm): what schedules it outside `vercel.json`.
- **Restaurant jobs** (`scripts/run-restaurant-jobs.ts`) and the restaurant print bridge (`scripts/print-bridge.ts`).

## AI (Ask Fathom and AI features)

A SuperAdmin can choose automatic routing, force Anthropic, OpenAI or Amazon Bedrock, or disable AI. The selected provider needs working configuration. Platform spending limits apply by provider. See [routing](../../src/lib/ai/router.ts) and [SuperAdmin settings](../../src/server/routers/ai-settings.ts). The Azure adapters and production promotion workflow were removed in `27b6b0be1` (DEV-755). The remaining `deploy-staging.yml` runs release checks only.

## Cameras

The shared camera code is in `src/lib/cameras/`. Restaurant and pharmacy both use an owner-run MediaMTX gateway. Live view goes through `/api/<vertical>/cameras/[cameraId]/stream`, which re-checks every request. Evidence stills come from `docker/camera-snapshot-gateway`. **No camera hardware has passed acceptance yet.** See `docs/pharmacy/hardware-acceptance-matrix.md`.
