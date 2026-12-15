# Testing and CI

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.

## Test types

| Kind | Files | Run with | Needs |
|---|---|---|---|
| Unit / component | `*.test.ts(x)`, mostly next to the source | `bun run test` (Vitest 5); `bun run test:watch`; `bun run test:coverage` | Nothing external |
| Database | `*.db.test.ts` | Included in `bun run test`. They **skip themselves** when their database URL isn't set, so a green local run may not have run them. | A migrated Postgres. Set `TEST_DATABASE_URL`, or the suite-specific URL named at the top of the file, to a **non-superuser runtime role** so RLS actually applies. |
| RLS / tenant isolation | `scripts/verify-tenant-isolation.ts` | `bun run test:rls` | A migrated database. It creates its own NOLOGIN role. |
| Browser (E2E) | `tests/e2e/*.spec.ts`; configs `tests/e2e/{platform-control-plane,restaurant-acceptance,restaurant-growth,time-to-first-sale,login-redesign}.config.ts` | `test:e2e:platform-control-plane`; `test:e2e:agency`; `test:e2e:restaurant-integrated`; `test:e2e:pharmacy-counter` | A built app, a database and Chromium (`bunx playwright install chromium`). The runners in `scripts/run-*-e2e.ts` provision their own fixtures. There's no root `playwright.config.ts`, so plain `bun run test:e2e` runs without a config. Use the named scripts or `--config`. |
| AI provider smoke | `scripts/ai-provider-smoke.ts` | `bun run ai:smoke` | A configured provider. Not part of CI. |

Static checks: `bun run typecheck` (`tsc --noEmit`; give it memory with `NODE_OPTIONS=--max-old-space-size=8192` or more), `bun run lint` (ESLint on `src/`), `bun run format:check` (Prettier on `src/`).

### Writing tests

- Every authorization change needs a refusal test: wrong capability, wrong branch, wrong tenant, and the `*`-admin-without-exact-grant case for regulated pharmacy actions.
- Every new tenant table needs an RLS test that a second organization can't read or write it.
- Money and stock changes need a `*.db.test.ts` that runs on a real database, not only mocks.
- Use fixtures and demo organizations. **Never use real customer data or logins.**

## CI (GitHub Actions)

The repository defines four workflows. Confirm enablement and branch rules with the owner before relying on them. Workflow files alone cannot establish the live GitHub settings.

Use the exact candidate commit for checks. Record any skipped database or browser suites and the reason. Verify required status checks and branch rules before merging. Escalate missing or obsolete requirements to the repository owner.

| Workflow | Trigger | What it does |
|---|---|---|
| [qa.yml](../../.github/workflows/qa.yml) | Pushes to `develop` or `restaurantv2`, selected PR events with `ci-ready` targeting `integration/**`, `develop`, `staging` or `main`, and manual runs | Automated and browser jobs cover migrations, role grants, Vitest, RLS, lint, type checking, builds and selected Playwright suites. Check the job conditions and artifacts for the specific commit. |
| `image-build.yml` | PRs with `ci-ready` | Builds the container image on native amd64. Pushes nothing. |
| [deploy-develop.yml](../../.github/workflows/deploy-develop.yml) | Completion of QA on `develop` or manual dispatch, subject to job conditions | Can change the AWS development environment. Confirm authorization before triggering it. |
| [deploy-staging.yml](../../.github/workflows/deploy-staging.yml) | Manual | Release checks only. It has no deploy job. |

Before you open a PR, run at least `typecheck`, `lint`, `format:check` and `test`, plus `test:rls` and the relevant DB and E2E suites for the area you changed.
