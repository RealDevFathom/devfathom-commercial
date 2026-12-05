#!/usr/bin/env bash
# Run from a disposable checkout with dependencies, Chromium and a current production build.
# PHARMACY_E2E=1, PHARMACY_E2E_DATABASE_URL (restricted app login) and MIGRATION_DATABASE_URL
# (migration owner with CREATEDB) are required. Use the same existing local test/e2e database
# on an isolated port for both URLs. It is the maintenance connection, never the reset target.
# Each spec gets a new, randomly named database. Use synthetic sign-in credentials only.
set -euo pipefail
cd "$(dirname "$0")/.."

refuse() { echo "$*" >&2; exit 2; }
[[ ${PHARMACY_E2E:-} == 1 ]] || refuse 'PHARMACY_E2E=1 is required.'
[[ ${STAGING_DEMO_SEED:-} != 1 && -z ${PLAYWRIGHT_BASE_URL:-} ]] ||
  refuse 'Use the local pharmacy seed and runner-managed application.'
: "${PHARMACY_E2E_DATABASE_URL:?Set the restricted pharmacy test URL.}"
: "${MIGRATION_DATABASE_URL:?Set the local database owner URL.}"

# Validate both complete targets before any connection. Do not pass through routing options.
node --input-type=module <<'JS'
import { isIPv4 } from 'node:net';
function target(key) {
  let u;
  try { u = new URL(process.env[key]); } catch { throw new Error('Invalid ' + key); }
  const host = u.hostname.toLowerCase();
  const local = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'));
  if (!['postgres:', 'postgresql:'].includes(u.protocol) || !local || !u.username ||
      !u.port || ['5432', '6432'].includes(u.port) || u.search || u.hash ||
      !/^\/[a-z0-9_-]+$/i.test(u.pathname) || !/test|e2e/i.test(u.pathname)) {
    throw new Error(key + ' must name a loopback test/e2e database on an isolated port without URL options.');
  }
  return u;
}
const owner = target('MIGRATION_DATABASE_URL');
const app = target('PHARMACY_E2E_DATABASE_URL');
if (owner.host !== app.host || owner.pathname !== app.pathname || owner.username === app.username)
  throw new Error('Use separate owner and runtime logins on the same disposable database.');
JS

shopt -s nullglob globstar
specs=(tests/e2e/journeys/**/*.spec.ts)
(( ${#specs[@]} )) || refuse 'No journey specs found under tests/e2e/journeys.'

maintenance=$MIGRATION_DATABASE_URL
app=$PHARMACY_E2E_DATABASE_URL
export STAGING_DEMO_SEED=0 PHARMACY_E2E_GRANTS_ONLY=0
export PHARMACY_E2E_ADMIN_EMAIL=${PHARMACY_E2E_ADMIN_EMAIL:-admin@journey.example.test}
export PHARMACY_E2E_ADMIN_PASSWORD=${PHARMACY_E2E_ADMIN_PASSWORD:-$(openssl rand -hex 20)}
export AUTH_SECRET=${AUTH_SECRET:-$(openssl rand -hex 32)}
export PLAYWRIGHT_PORT=${PLAYWRIGHT_PORT:-4319}
[[ $PLAYWRIGHT_PORT =~ ^[1-9][0-9]{0,4}$ ]] && (( PLAYWRIGHT_PORT <= 65535 )) ||
  refuse 'Invalid local application port.'
export AUTH_URL="http://127.0.0.1:$PLAYWRIGHT_PORT" AUTH_TRUST_HOST=true
export SHARED_APP_HOSTS=127.0.0.1,www.localhost PLATFORM_BASE_DOMAIN=localhost
export TRUSTED_PROXY_CIDRS=127.0.0.1/32
report=$(mktemp)
created=''
db_sql() {
  F10_CONNECTION="$1" F10_ACTION="$2" F10_DATABASE="$database" node --input-type=module <<'JS'
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.F10_CONNECTION });
const db = pg.escapeIdentifier(process.env.F10_DATABASE);
const app = pg.escapeIdentifier(decodeURIComponent(new URL(process.env.PHARMACY_E2E_DATABASE_URL).username));
try {
  await client.connect();
  switch (process.env.F10_ACTION) {
    case 'create': {
      const { rows: [owner] } = await client.query(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      if (!owner || owner.rolsuper || owner.rolbypassrls)
        throw new Error('The migration owner must be NOSUPERUSER NOBYPASSRLS.');
      await client.query('CREATE DATABASE ' + db + ' TEMPLATE template0');
      break;
    }
    case 'grants':
      await client.query('REVOKE ALL ON DATABASE ' + db + ' FROM PUBLIC');
      await client.query('GRANT CONNECT, TEMPORARY ON DATABASE ' + db + ' TO ' + app);
      await client.query('GRANT USAGE ON SCHEMA public TO ' + app);
      await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ' + app);
      await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ' + app);
      break;
    case 'drop':
      await client.query('DROP DATABASE ' + db);
      break;
  }
} finally { await client.end(); }
JS
}
cleanup() {
  rm -f "$report"
  if [[ -n $created ]]; then db_sql "$maintenance" drop; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_spec() {
  local spec=$1
  database="pharmacy_e2e_f10_$(openssl rand -hex 12)"
  # Both validated URLs end in the database component and have no query or fragment.
  export MIGRATION_DATABASE_URL="${maintenance%/*}/$database"
  export PHARMACY_E2E_DATABASE_URL="${app%/*}/$database"
  export DATABASE_URL=$PHARMACY_E2E_DATABASE_URL TEST_DATABASE_URL=$PHARMACY_E2E_DATABASE_URL
  stage=create
  db_sql "$maintenance" create || return 1
  created=$database
  stage=setup
  db_sql "$MIGRATION_DATABASE_URL" grants || return 1
  EXTENSION_ADMIN_DATABASE_URL="$MIGRATION_DATABASE_URL" bun prisma/prepare-extensions.ts || return 1
  bunx prisma migrate deploy || return 1
  bunx tsx scripts/preflight-pharmacy-e2e.ts || return 1
  stage=seed
  bunx tsx scripts/seed-pharmacy-e2e.ts || return 1
  stage=journey
  # The root config in CI starts a new server and refuses to reuse another application's port.
  # A single desktop project and no retries give each spec exactly one seeded run.
  local pattern
  pattern=$(node -e 'process.stdout.write(process.argv[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$")' "$spec") || return 1
  CI=1 MIGRATION_DATABASE_URL="$DATABASE_URL" PLAYWRIGHT_JSON_OUTPUT_FILE="$report" \
    bunx playwright test --config=playwright.config.ts --project=chromium-desktop \
      --workers=1 --retries=0 --reporter=list,json "$pattern" || return 1
  node -e 'const {stats} = JSON.parse(require("node:fs").readFileSync(process.argv[1]));
    if (!stats.expected) { console.error("No journey tests passed."); process.exit(1); }' "$report"
}

results=()
status=0
for spec in "${specs[@]}"; do
  : > "$report"
  if run_spec "$spec"; then results+=(PASS); else results+=("FAIL ($stage)"); status=1; fi
  if [[ -n $created ]]; then
    if ! db_sql "$maintenance" drop; then
      echo "Could not remove $created" >&2
      results[${#results[@]}-1]="FAIL (cleanup)"
      status=1
    fi
    created=''
  fi
done
printf '\n%-16s %s\n' RESULT JOURNEY
for i in "${!specs[@]}"; do printf '%-16s %s\n' "${results[i]}" "${specs[i]}"; done
exit "$status"
