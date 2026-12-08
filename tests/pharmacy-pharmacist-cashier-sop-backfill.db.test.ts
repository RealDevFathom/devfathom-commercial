// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const url = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const client = new pg.Client({ connectionString: url });
const suffix = randomUUID().replaceAll('-', '');
const old = `qa08_${suffix}_old`;
const already = `qa08_${suffix}_already`;
const custom = `qa08_${suffix}_custom`;
const restaurant = `qa08_${suffix}_restaurant`;
const migration = readFileSync(
  'prisma/migrations/20261208005000_backfill_pharmacist_cashier_sop_grants/migration.sql',
  'utf8'
)
  .replace(/^BEGIN;$/m, '')
  .replace(/^COMMIT;$/m, '');

const roleId = (organizationId: string) => `${organizationId}_role`;

async function grants(organizationId: string) {
  const rows = await client.query<{ capability: string; effect: string; id: string }>(
    `SELECT id,capability,effect FROM organization_role_permissions WHERE "organizationRoleId"=$1 ORDER BY capability`,
    [roleId(organizationId)]
  );
  return rows.rows;
}

(url ? describe : describe.skip)('pharmacist-and-cashier procedure grants backfill', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(url!);
    await client.connect();
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.is_platform_admin','true',true)`);
    for (const [organizationId, vertical, isSystem, caps] of [
      [old, 'PHARMACY', true, ['pharmacy:dispense', 'pharmacy:counter']],
      [already, 'PHARMACY', true, ['pharmacy:counter', 'sop:complete', 'sop:verify']],
      [custom, 'PHARMACY', false, ['pharmacy:counter']],
      [restaurant, 'RESTAURANT', true, ['pharmacy:counter']],
    ] as const) {
      await client.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',$2,now(),now())`,
        [organizationId, vertical]
      );
      await client.query(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'pharmacist-cashier','Pharmacist and cashier',$3,now())`,
        [roleId(organizationId), organizationId, isSystem]
      );
      for (const capability of caps)
        await client.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [`${organizationId}_${capability}`, organizationId, roleId(organizationId), capability]
        );
    }
  }, 60_000);
  afterAll(async () => {
    await client.query('ROLLBACK');
    await client.end();
  });

  it('adds both grants to an existing role and keeps what it had', async () => {
    const before = await grants(old);
    expect(before.map((g) => g.capability)).toEqual(['pharmacy:counter', 'pharmacy:dispense']);
    await client.query(migration);
    const after = await grants(old);
    expect(after.map((g) => g.capability)).toEqual([
      'pharmacy:counter',
      'pharmacy:dispense',
      'sop:complete',
      'sop:verify',
    ]);
    expect(after.every((g) => g.effect === 'ALLOW')).toBe(true);
    for (const row of before) expect(after).toContainEqual(row);
  });

  it('leaves a role that already has both grants unchanged', async () => {
    expect(await grants(already)).toEqual([
      { id: `${already}_pharmacy:counter`, capability: 'pharmacy:counter', effect: 'ALLOW' },
      { id: `${already}_sop:complete`, capability: 'sop:complete', effect: 'ALLOW' },
      { id: `${already}_sop:verify`, capability: 'sop:verify', effect: 'ALLOW' },
    ]);
  });

  it('does not touch an owner-made role or another vertical', async () => {
    expect((await grants(custom)).map((g) => g.capability)).toEqual(['pharmacy:counter']);
    expect((await grants(restaurant)).map((g) => g.capability)).toEqual(['pharmacy:counter']);
  });

  it('writes rows into the role organization and is safe to run again', async () => {
    const mismatched = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM organization_role_permissions p JOIN organization_roles r ON r.id=p."organizationRoleId" WHERE r."organizationId" IN ($1,$2,$3,$4) AND p."organizationId"<>r."organizationId"`,
      [old, already, custom, restaurant]
    );
    expect(mismatched.rows[0]!.n).toBe(0);
    const before = await grants(old);
    await client.query(migration);
    expect(await grants(old)).toEqual(before);
  });
});
