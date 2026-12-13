# Replaying the QA findings

These Playwright tests check the behavior users should see. The two isolated diagnostics fail on `91d7df9a`. Preserve those failures until the product changes. Do not use any production or shared database.

## Local setup

Use the dependencies, test-only secrets, restricted PostgreSQL role and Chromium setup from [the browser CI job](../../../.github/workflows/qa.yml). Use a local nonstandard PostgreSQL port. Build once with `bun run build`. Set `AUTH_TRUST_HOST=true`, `PLATFORM_BASE_DOMAIN=localhost` and the local proxy setting used by your test server. In this run the server bound only to loopback and used `CLIENT_IP_HEADER=x-forwarded-for`. Keep external delivery and live payment providers disconnected.

For each replay use a newly provisioned database. The CI job's provision step prepares extensions, applies migrations, grants the restricted runtime role access and runs the standard seed. Use that sequence with a unique database name or clone a **disconnected, migrated and seeded local template**. The template should have the same grants and no previous journey records. The following example assumes local PostgreSQL command-line tools, a fixture-admin connection in `PGHOST`, `PGPORT`, `PGUSER` and the usual local authentication, and a restricted connection prefix `RUNTIME_BASE` ending at the port. Point both connections at the same disposable server. Never use the database administrator connection for the application.

```sh
# Pick a new name on every invocation. Use a template you created for local QA.
db="invoice_e2e_$(date +%s)"
createdb --template="$SEEDED_QA_TEMPLATE" --owner=gate_owner "$db"
export DATABASE_URL="${RUNTIME_BASE}/${db}"
export TEST_DATABASE_URL="$DATABASE_URL"
```

Keep browser traces, authentication state, video, raw logs and signed links private. They may contain the synthetic account credentials. Preserve the initial result and attach a sanitized readback to the corresponding journey row on a new SHA.

## WS03 · Agency invoice

Set the synthetic agency administrator email and password variables from the browser job. The dedicated config requires opt-in, a loopback database URL without query parameters, a disposable name containing the word `invoice`, and an unused local web port. The standard agency seed preserves payment history. Re-seeding an already exercised invoice does not make the test repeatable.

```sh
export AGENCY_E2E=1 AGENCY_E2E_DATABASE_URL="$DATABASE_URL"
export CI=1 PLAYWRIGHT_PORT=4831 SHARED_APP_HOSTS=127.0.0.1
bunx tsx scripts/preflight-agency-e2e.ts
bunx tsx scripts/seed-agency-e2e.ts
bunx playwright test --config=playwright.agency-invoice.config.ts \
  --workers=1 --retries=0 --trace off --reporter=list
```

The [invoice replay](../../../tests/agency-e2e/invoice-reconciliation.spec.ts) starts with no linked payment, refuses an excessive payment, enters USD 1,000 and opens Transactions before and after refresh. It tries to reduce the total below the recorded payment. Expect immediate transaction visibility, an actionable refusal and USD 1,500 still due with the payment retained. Check the server-side amount separately on a fix, including edits made concurrently with settlement. [Observed balance](evidence/workflow-readbacks.json)

## PH04 · Two receipt exceptions

Use a separate fresh clone, for example `receipt_e2e_$(date +%s)`. Repeat the setup commands with that name, then run the purchasing seed. Use the same working directory in both shells so the seed’s fixture handle belongs to this run. Do not run a second purchasing seed concurrently.

```sh
bunx tsx tests/e2e/pharmacy-purchasing-seed.ts
AUTH_URL=http://ph-pur-e2e.localhost:4824 HOSTNAME=127.0.0.1 PORT=4824 bun run start
```

In the second shell use the same restricted database URL and local test settings.

```sh
PHARMACY_E2E=1 PHARMACY_EXCEPTION_REPLAY=1 \
  PLAYWRIGHT_BASE_URL=http://ph-pur-e2e.localhost:4824 \
  bunx playwright test tests/e2e/journeys/pharmacy-exception-resolution.spec.ts \
  --project=chromium-desktop --workers=1 --retries=0 --trace off --reporter=list
```

The [exception replay](../../../tests/e2e/journeys/pharmacy-exception-resolution.spec.ts) creates a synthetic clerk, posts a short, repriced delivery and clicks the second visible settlement label. It continues after a focus failure to verify keyboard input, saved statuses and the note after reload. The intended row should be resolved and the other one should remain open. [Observed rows](evidence/resolution.json)

## Positive controls

- Use another fresh agency database with the normal CI settings and run `bun run test:e2e:agency --workers=1`. The 10 cases include a second workspace with empty lists before and after reload. The diagnostic invoice test has a separate configuration.
- For login use the normal seeded application on a shared local host such as `www.localhost` with `admin.localhost` on the same port. The app uses the restricted role. Only the Playwright fixture process needs the platform context to read the seeded review queue and create and remove a synthetic reviewer. With the disposable database above, run `PGOPTIONS='-c app.is_platform_admin=true' PLAYWRIGHT_BASE_URL=http://www.localhost:4828 bunx playwright test --config=tests/e2e/login-redesign.config.ts --workers=1 --retries=0 --trace off`. Keep this setting scoped to that one test command. The pharmacy submission and CRM download share the returned request ID. Clearing the reviewer session must deny another download.
- Against the same shared host, run `PLAYWRIGHT_BASE_URL=http://www.localhost:4828 bunx playwright test tests/e2e/auth-hero-scroll.spec.ts --project=chromium-desktop --workers=1 --retries=0 --trace off`. Verify the short-height overflow described in the [evidence index](evidence/index.md) separately.
