// @vitest-environment node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Use an isolated PostgreSQL 16 server with f10b_test owned by the restricted
// CREATEDB login. TEST_DATABASE_URL uses a separate, restricted runtime login.
const runtime = process.env.TEST_DATABASE_URL;
describe.skipIf(
  !runtime || process.env.PHARMACY_E2E !== '1' || !process.env.MIGRATION_DATABASE_URL
)('journey database lifecycle', () => {
  let catalog: pg.Client;
  const helper = 'scripts/journey-database.f10b.mjs';
  const env = { ...process.env, PHARMACY_E2E_DATABASE_URL: runtime };

  beforeAll(async () => {
    const maintenance = new URL(process.env.MIGRATION_DATABASE_URL!);
    const app = new URL(runtime!);
    for (const url of [app, maintenance]) {
      expect(['127.0.0.1', '[::1]']).toContain(url.hostname);
      expect(url.pathname).toBe('/f10b_test');
      expect(url.search + url.hash).toBe('');
      expect(url.port).toMatch(/^[1-9][0-9]*$/);
      expect(['5432', '6432']).not.toContain(url.port);
    }
    expect(app.host).toBe(maintenance.host);
    expect(app.username).not.toBe(maintenance.username);
    for (const url of [app, maintenance]) {
      const client = new pg.Client({ connectionString: url.href });
      await client.connect();
      try {
        const { rows } = await client.query(
          "SELECT rolsuper, rolbypassrls, current_setting('server_version_num') AS version FROM pg_roles WHERE rolname = current_user"
        );
        expect(rows[0]).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          version: expect.stringMatching(/^16\d{4}$/),
        });
      } finally {
        await client.end();
      }
    }
    catalog = new pg.Client({ connectionString: maintenance.href });
    await catalog.connect();
  });
  afterAll(async () => {
    await catalog?.end();
  });

  async function reap(connection: NodeJS.ProcessEnv = env) {
    const child = spawn(process.execPath, [helper, 'reap'], { env: connection, stdio: 'inherit' });
    expect((await once(child, 'exit'))[0]).toBe(0);
  }
  async function fixture() {
    const child = spawn(process.execPath, [helper, 'create'], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exit = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    const [name] = await Promise.race([
      once(lines, 'line'),
      exit.then(() => {
        throw new Error('Fixture creation failed');
      }),
    ]);
    lines.close();
    expect(name).toMatch(/^pharmacy_e2e_f10_[0-9a-f]{24}$/);
    return { child, name: String(name), exit };
  }
  async function identity(name: string) {
    const { rows } = await catalog.query(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1",
      [name]
    );
    return rows[0];
  }
  async function mark(name: string, value: string | null) {
    await catalog.query(
      'COMMENT ON DATABASE ' +
        pg.escapeIdentifier(name) +
        ' IS ' +
        (value === null ? 'NULL' : pg.escapeLiteral(value))
    );
  }

  it('force-drops its own database with a leftover owner connection on normal exit', async () => {
    const { child, name, exit } = await fixture();
    const url = new URL(process.env.MIGRATION_DATABASE_URL!);
    url.pathname = '/' + name;
    const leftover = new pg.Client({ connectionString: url.href });
    leftover.on('error', () => {}); // FORCE terminates this session.
    try {
      await leftover.connect();
      child.stdin.end();
      expect((await exit)[0]).toBe(0);
      expect(await identity(name)).toBeUndefined();
    } finally {
      child.stdin.end();
      await leftover.end();
    }
  });

  it('reaps only aged orphans with intact identity, preserving active leases and recent or unproven databases', async () => {
    const { child, name, exit } = await fixture();
    const original = (await identity(name)).marker as string;
    const created = Number(original.split(':').at(-1));
    const hoursAgo = (hours: number) =>
      original.replace(/\d+$/, String(created - hours * 3_600_000));
    const aged = hoursAgo(25);
    try {
      await mark(name, aged);
      await reap();
      expect(await identity(name)).toEqual({ marker: aged });
      child.kill('SIGKILL'); // Simulate a runner exiting before cleanup.
      await exit;
      for (const value of [
        original,
        hoursAgo(23),
        null,
        aged + 'unknown',
        aged.replace(name, 'another_fixture'),
      ]) {
        await mark(name, value);
        await reap();
        expect(await identity(name)).toEqual({ marker: value });
      }
      await mark(name, aged);
      await reap({
        ...env,
        MIGRATION_DATABASE_URL: runtime,
        PHARMACY_E2E_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
      });
      expect(await identity(name)).toEqual({ marker: aged });
      await reap();
      expect(await identity(name)).toBeUndefined();
    } finally {
      child.stdin.end();
      await exit;
      if (await identity(name)) {
        await mark(name, aged);
        await reap();
      }
    }
  }, 30_000);
});
