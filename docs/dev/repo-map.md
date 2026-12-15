# Repository map

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.

| Path | What's there |
|---|---|
| `src/app/(app)/` | Tenant pages: `pharmacy/`, `restaurant/`, `hotel/`, and agency/core areas (`dashboard`, `clients`, `projects`, `finance`, `team`, `hr`, `meetings`, `notes`, `chat`, `email`, `reviews`, `organization`, `settings`, `audit-logs`, `api-docs`). 140 pages in total. |
| `src/app/(terminal)/` | Restaurant POS and KDS terminals. |
| `src/app/platform/` | SuperAdmin console (`(console)/…`) and its login. |
| `src/app/api/` | HTTP handlers for authentication, platform, pharmacy, restaurant, integrations, jobs and health. |
| `src/app/supplier/po/[token]` | Tokenised supplier portal (no login). |
| `src/proxy.ts` | Host routing (platform host versus tenant hosts). |
| `src/server/trpc.ts` | Procedure builders, context, module and audit middleware. |
| `src/server/routers/` | tRPC procedures by area. See [registration](../../src/server/routers/_app.ts). |
| `src/server/authz.ts`, `*-scope.ts` | Resource and branch scope helpers. |
| `src/lib/abac/` | Capability matching, policies, deny-wins `can()`, owner access. |
| `src/lib/vertical-catalog.ts` | Per-vertical modules, capabilities and **role templates**. |
| `src/lib/module-catalog.ts` | tRPC path → licensed module mapping. |
| `src/lib/tenancy/` | `scoped-db.ts` (`withTenantDb`, `withPlatformDb`), host parsing, support sessions, demo isolation. |
| `src/lib/pharmacy/` | Pharmacy domain logic (sales, controlled register, purchasing, receiving, SOP adapter, supplier compliance, pack-label OCR, finance …). |
| `src/lib/restaurant/` | Restaurant domain logic, including the shared SOP engine. |
| `src/lib/ai/` | AI provider routing, tiers, spend, tools. |
| `src/lib/platform/` | Console commands (`commands.ts`), read policy, platform auth. |
| `src/components/` | UI by area (`pharmacy/`, `restaurant/`, `platform/`, `layout/`, `camera/` …). |
| `prisma/schema.prisma` | Prisma models and enums. |
| `prisma/migrations/` | Ordered SQL migrations, including tenant policies and grants. |
| `prisma/seed.ts`, `seed-demo.ts`, `seed-demo/`, `seeds/` | Seeds (see [migrations-and-seeds.md](migrations-and-seeds.md)). |
| `prisma/prepare-*.ts`, `fresh-database*.ts` | Database bootstrap: extensions, runtime role, fresh-database adapter. |
| `tests/` | Cross-cutting Vitest suites, database fixtures and Playwright tests in `tests/e2e`. |
| `scripts/` | E2E runners, preflights, jobs, print bridge, demo data, RLS verifier. |
| `docker/` | `camera-snapshot-gateway/`, `livekit/`. |
| `infra/aws/` | CloudFormation and CodeBuild files owned by the CTO. |
| `.github/workflows/` | QA, image build, development deployment and manual staging checks. See [testing and CI](testing-and-ci.md). |
| `docs/` | Documentation. `docs/dev/` is this handbook; `docs/admin-platform/` is the platform handbook. |
| `industry-specific-docs/` | Vertical notes (cameras, restaurants). |
| `qa/`, `qa-evidence/` | QA reports and evidence. |
| Root `*.md` | `AGENTS.md` and `CLAUDE.md` (agent rules), `README.md`, `SECURITY.md`, plus working notes (`BUGS.md`, `FIXES.md`, `HANDOFF.md`, `status.md` …) that aren't maintained docs. |
