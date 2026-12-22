// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  loadPrescriptionFile,
  persistPrescriptionFile,
  prescriptionFileId,
} from '@/lib/pharmacy/prescription-files';

// Opt in with matching PostgreSQL server and client binaries on PATH. Never inherit connection
// settings, use an existing cluster, or contact object storage.
describe.runIf(process.env.RUN_POSTGRES_RECOVERY === '1')('local PostgreSQL recovery', () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let started = false;
  let archive: string;
  const source = 'pharmacy';
  const target = 'devfathom_restore_fixture';
  const tenants = ['fixture_a', 'fixture_b'];
  const images = new Map<string, Buffer>();

  function run(
    command: string,
    args: string[],
    options: Record<string, string> = {},
    input?: string
  ) {
    return execFileSync(command, args, {
      env: { ...env, ...options },
      input,
      encoding: 'utf8',
      timeout: 20_000,
    }).trim();
  }

  function sql(user: string, database: string, input: string) {
    return run(
      'psql',
      ['-XwqAt', '-v', 'ON_ERROR_STOP=1'],
      { PGUSER: user, PGDATABASE: database },
      input
    );
  }

  function restore(database: string, destination: string) {
    return spawnSync(
      'bash',
      [resolve('scripts/backup/restore-postgres.sh'), archive, destination],
      {
        env: { ...env, PGUSER: 'drill', PGDATABASE: database, ALLOW_DISPOSABLE_RESTORE: '1' },
        encoding: 'utf8',
        timeout: 20_000,
      }
    );
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-recovery-'));
    env = {
      NODE_ENV: 'test',
      PATH: `${root}:${process.env.PATH}`,
      HOME: root,
      TMPDIR: root,
      PGDATA: join(root, 'data'),
      PGHOST: root,
      PGPORT: '5432',
      PGPASSFILE: join(root, 'empty'),
      BACKUP_S3_URI: 's3://fixture.invalid/postgres',
    };
    writeFileSync(env.PGPASSFILE!, '', { mode: 0o600 });
    writeFileSync(
      join(root, 'aws'),
      `#!/bin/bash
set -eu
case "$1 $2" in
  's3 cp') cp "$3" "$HOME/$(basename "$4")" ;;
  's3api get-object') cp "$HOME/$(basename "$6")" "$7"; echo 'AES256 None' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 }
    );

    expect(run('bash', ['-c', 'command -v aws'])).toBe(join(root, 'aws'));
    run('initdb', [
      '-U',
      'fixture_admin',
      '--auth-local=trust',
      '--auth-host=reject',
      '--no-locale',
      '-E',
      'UTF8',
    ]);
    appendFileSync(
      join(root, 'data/postgresql.conf'),
      `\nlisten_addresses = ''\nunix_socket_directories = '${root.replaceAll("'", "''")}'\n`
    );
    run('pg_ctl', ['-l', join(root, 'server.log'), '-w', 'start']);
    started = true;
    sql(
      'fixture_admin',
      'postgres',
      `
      CREATE ROLE fixture_owner LOGIN;
      CREATE ROLE drill LOGIN CREATEDB;
      CREATE ROLE runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      CREATE DATABASE pharmacy OWNER fixture_owner;
      CREATE DATABASE other_pharmacy OWNER fixture_owner;
    `
    );

    vi.stubEnv('STORAGE_ADAPTER', 'local');
    vi.stubEnv('LOCAL_UPLOADS_DIR', join(root, 'uploads'));
    sql(
      'fixture_owner',
      source,
      `
      CREATE TABLE _prisma_migrations (finished_at timestamptz, rolled_back_at timestamptz);
      INSERT INTO _prisma_migrations VALUES (now(), NULL);
      CREATE TABLE pharmacy_prescriptions (
        id text PRIMARY KEY, "organizationId" text, "patientId" text, "sourceFileRef" text
      );
      ALTER TABLE pharmacy_prescriptions ENABLE ROW LEVEL SECURITY;
      CREATE POLICY tenant ON pharmacy_prescriptions
        USING ("organizationId" = current_setting('app.current_organization_id', true));
      GRANT SELECT ON pharmacy_prescriptions TO runtime;
    `
    );
    for (const org of tenants) {
      const bytes = await sharp({
        create: {
          width: 2,
          height: 2,
          channels: 3,
          background: org === 'fixture_a' ? 'red' : 'blue',
        },
      })
        .png()
        .toBuffer();
      images.set(org, bytes);
      const { sourceFileRef } = await persistPrescriptionFile(org, 'fixture_user', {
        patientId: org + '_patient',
        contentType: 'image/png',
        dataBase64: bytes.toString('base64'),
      });
      sql(
        'fixture_owner',
        source,
        `
        INSERT INTO pharmacy_prescriptions VALUES
          ('${org}_rx', '${org}', '${org}_patient', '${sourceFileRef}');
      `
      );
    }
    run('bash', [resolve('scripts/backup/backup-postgres.sh')], {
      PGUSER: 'fixture_owner',
      PGDATABASE: source,
    });
    const dumps = readdirSync(root).filter((name) => name.endsWith('.dump'));
    expect(dumps).toHaveLength(1);
    archive = `${env.BACKUP_S3_URI}/${dumps[0]}`;
  }, 60_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (started) run('pg_ctl', ['-m', 'fast', '-w', 'stop']);
    if (root) rmSync(root, { recursive: true, force: true });
  }, 30_000);

  it('rejects an intact archive from a different database before creating the target', () => {
    const result = restore('other_pharmacy', 'devfathom_restore_wrong');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout).toBe(1);
    expect(result.stderr).toContain('archive source');
    expect(
      sql(
        'drill',
        source,
        "SELECT count(*) FROM pg_database WHERE datname='devfathom_restore_wrong'"
      )
    ).toBe('0');
  }, 30_000);

  it('recovers tenant records and separately restored prescription images under a restricted login', async () => {
    const result = restore(source, target);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('successful Prisma migrations: 1');
    expect(
      sql(
        'drill',
        target,
        `
      SELECT pg_get_userbyid(datdba), tableowner, rowsecurity,
        has_table_privilege('runtime', 'pharmacy_prescriptions', 'SELECT')
      FROM pg_database, pg_tables WHERE datname = current_database()
        AND schemaname = 'public' AND tablename = 'pharmacy_prescriptions';
    `
      )
    ).toBe('drill|drill|t|f');
    // --no-privileges intentionally omits source ACLs. Only grant the fixture read access.
    sql('drill', target, 'GRANT SELECT ON pharmacy_prescriptions TO runtime;');
    expect(
      sql(
        'runtime',
        target,
        `
      SELECT current_user, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
      FROM pg_roles WHERE rolname = current_user;
      SELECT count(*) FROM pharmacy_prescriptions;
    `
      )
    ).toBe('runtime|f|f|f|f\n0');

    const recovered = join(root, 'recovered');
    vi.stubEnv('LOCAL_UPLOADS_DIR', recovered);
    for (const org of tenants) {
      const row = sql(
        'runtime',
        target,
        `
        SET app.current_organization_id = '${org}';
        SELECT id, "organizationId", "patientId", "sourceFileRef" FROM pharmacy_prescriptions;
      `
      );
      const [id, tenant, patient, ref] = row.split('|');
      expect(row.split('\n')).toHaveLength(1);
      expect([id, tenant, patient]).toEqual([org + '_rx', org, org + '_patient']);
      await expect(loadPrescriptionFile(org, ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      cpSync(join(root, 'uploads', org), join(recovered, org), { recursive: true });
      const object = join(
        recovered,
        org,
        'pharmacy-prescriptions',
        prescriptionFileId(ref) + '.json'
      );
      const original = readFileSync(object);
      const other = tenants.find((tenant) => tenant !== org)!;
      // A valid image with the wrong bytes must fail the application's stored digest check.
      writeFileSync(
        object,
        JSON.stringify({
          ...JSON.parse(original.toString()),
          dataBase64: images.get(other)!.toString('base64'),
        })
      );
      await expect(loadPrescriptionFile(org, ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      writeFileSync(object, original);
      await expect(loadPrescriptionFile(other, ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const file = await loadPrescriptionFile(org, ref);
      expect(file.patientId).toBe(patient);
      expect(file.bytes).toEqual(images.get(org));
    }
  }, 30_000);
});
