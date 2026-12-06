import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { finished } from 'node:stream/promises';
import pg from 'pg';

const prefix = 'pharmacy_e2e_f10_';
const runnerName = /^pharmacy_e2e_f10_[0-9a-f]{24}$/;
const day = 86_400_000;

function target(key) {
  let url;
  try {
    url = new URL(process.env[key]);
  } catch {
    throw new Error('Invalid ' + key);
  }
  const host = url.hostname.toLowerCase();
  const local =
    host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'));
  const name = url.pathname.slice(1);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !local ||
    !url.username ||
    !url.port ||
    ['5432', '6432'].includes(url.port) ||
    url.search ||
    url.hash ||
    !/^[a-z0-9_-]+$/i.test(name) ||
    !/(^|[_-])(test|e2e)([_-]|$)/i.test(name) ||
    name.toLowerCase().startsWith(prefix)
  ) {
    throw new Error(
      key +
        ' must name a separate loopback test/e2e maintenance database on an isolated port without URL options.'
    );
  }
  return url;
}

if (
  process.env.PHARMACY_E2E !== '1' ||
  process.env.STAGING_DEMO_SEED === '1' ||
  process.env.PLAYWRIGHT_BASE_URL
) {
  throw new Error('Local pharmacy journey opt-in required.');
}
const maintenance = target('MIGRATION_DATABASE_URL');
const app = target('PHARMACY_E2E_DATABASE_URL');
if (
  maintenance.host !== app.host ||
  maintenance.pathname !== app.pathname ||
  decodeURIComponent(maintenance.username) === decodeURIComponent(app.username)
) {
  throw new Error('Use separate owner and runtime logins on the same disposable database.');
}
const client = new pg.Client({ connectionString: maintenance.href });
try {
  await client.connect();
  await client.query('SET search_path TO pg_catalog');
  const {
    rows: [maintenanceDb],
  } = await client.query(
    `SELECT oid FROM pg_database WHERE datname = current_database() AND datname = $1
       AND EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND NOT rolsuper AND NOT rolbypassrls)`,
    [maintenance.pathname.slice(1)]
  );
  if (!maintenanceDb)
    throw new Error(
      'The migration owner must be NOSUPERUSER NOBYPASSRLS on the maintenance database.'
    );

  // The lease and marker are scoped to this maintenance database. Re-read the catalog
  // after acquiring the lease, since another runner may already have reaped a candidate.
  async function lock(name) {
    const {
      rows: [row],
    } = await client.query(
      "SELECT pg_try_advisory_lock(hashtext('pharmacy_e2e_f10'), hashtext($1)) AS acquired",
      [name]
    );
    return row.acquired;
  }
  async function identity(name) {
    const {
      rows: [row],
    } = await client.query(
      `SELECT oid, datdba, shobj_description(oid, 'pg_database') AS marker,
              floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now
         FROM pg_database WHERE datname = $1 AND datname <> current_database()
          AND NOT datistemplate AND datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
      [name]
    );
    return row;
  }
  function marker(name, row, created) {
    return ['pharmacy-journeys-f10', maintenanceDb.oid, name, row.oid, row.datdba, created].join(
      ':'
    );
  }
  async function drop(name, expectedMarker) {
    if (!runnerName.test(name)) return;
    const row = await identity(name);
    const created = row?.marker?.split(':').at(-1);
    if (expectedMarker && row?.marker !== expectedMarker)
      throw new Error('Journey database identity changed before cleanup.');
    if (!created || !/^[1-9][0-9]{12}$/.test(created) || row.marker !== marker(name, row, created))
      return;
    if (!expectedMarker && Number(row.now) - Number(created) <= day) return;
    await client.query('DROP DATABASE ' + pg.escapeIdentifier(name) + ' WITH (FORCE)');
  }
  if (process.argv[2] === 'reap') {
    const { rows } = await client.query(
      'SELECT datname FROM pg_database WHERE starts_with(datname, $1)',
      [prefix]
    );
    for (const { datname } of rows) {
      if (!runnerName.test(datname) || !(await lock(datname))) continue;
      try {
        await drop(datname);
      } finally {
        await client.query(
          "SELECT pg_advisory_unlock(hashtext('pharmacy_e2e_f10'), hashtext($1))",
          [datname]
        );
      }
    }
  } else if (process.argv[2] === 'create') {
    const name = prefix + randomBytes(12).toString('hex');
    if (!(await lock(name))) throw new Error('Could not acquire the journey database lease.');
    const db = pg.escapeIdentifier(name);
    await client.query('CREATE DATABASE ' + db + ' TEMPLATE template0');
    const row = await identity(name);
    const stamp = marker(name, row, row.now);
    await client.query('COMMENT ON DATABASE ' + db + ' IS ' + pg.escapeLiteral(stamp));
    try {
      console.log(name);
      // The shell keeps stdin open until the spec and its subprocesses finish.
      process.stdin.resume();
      await finished(process.stdin, { readable: true, writable: false });
    } finally {
      await drop(name, stamp);
    }
  } else {
    throw new Error('Unknown journey database operation.');
  }
} finally {
  await client.end();
}
