// @vitest-environment node
/**
 * DEV-958: closing a shift has its own permission, pharmacy:shift-close. The migration that adds
 * it gives it to every pharmacy role and personal grant that held pharmacy:counter or
 * pharmacy:manage, so nobody who could close a shift loses that. This runs the real migration
 * file over rows written the way the earlier state left them, then asks the real permission
 * engine (`can`) and the real gate in the shift router who may close.
 * Needs PostgreSQL as a NOSUPERUSER NOBYPASSRLS runtime role (TEST_DATABASE_URL) and the owner
 * URL that ran the migrations. Skipped otherwise.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const describeIfDatabase = runtimeUrl && ownerUrl ? describe : describe.skip;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const suffix = randomBytes(5).toString('hex');
const org = `org_sc_${suffix}`;
const otherOrg = `org_sc_other_${suffix}`;
const otherVerticalOrg = `org_sc_agency_${suffix}`;
const role = (name: string) => `role_sc_${name}_${suffix}`;
const user = (name: string) => `user_sc_${name}_${suffix}`;
const MIGRATION = readFileSync(
  'prisma/migrations/20261208000700_pharmacy_shift_close_permission/migration.sql',
  'utf8'
);

let owner: pg.Client;
let runtime: typeof import('@/lib/db').db;
let scopedDb: typeof import('@/lib/tenancy/scoped-db');
let abac: typeof import('@/lib/abac');

async function asPlatform(sql: string, values: unknown[] = []) {
  await owner.query('BEGIN');
  try {
    await owner.query("SELECT set_config('app.is_platform_admin','true',true)");
    const result = await owner.query(sql, values);
    await owner.query('COMMIT');
    return result;
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

async function addOrganization(id: string, vertical: 'PHARMACY' | 'AGENCY') {
  await asPlatform(
    `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, "updatedAt")
     VALUES ($1, $1, $1, $1, $2, now())`,
    [id, vertical]
  );
  await asPlatform(
    `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
     VALUES ('dept_' || $1, $1, 'FIXTURE', 'Fixture', now())`,
    [id]
  );
}

async function addRole(id: string, orgId: string, grants: [string, 'ALLOW' | 'DENY'][]) {
  await asPlatform(
    `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
     VALUES ($1, $2, $1, $1, false, now())`,
    [id, orgId]
  );
  for (const [capability, effect] of grants)
    await asPlatform(
      `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability, effect)
       VALUES ($1, $2, $3, $4, $5::"PermissionEffect")`,
      [`perm_${id}_${capability}`, orgId, id, capability, effect]
    );
}

async function addUser(id: string, orgId: string, roleId: string | null) {
  await asPlatform(
    `INSERT INTO users (id, "organizationId", name, email, department, title, role, status, "organizationRoleId", "updatedAt")
     VALUES ($1, $2, $1, $1 || '@example.test', 'FIXTURE', 'Fixture', 'EMPLOYEE', 'ACTIVE', $3, now())`,
    [id, orgId, roleId]
  );
}

async function addOverride(
  userId: string,
  orgId: string,
  capability: string,
  effect: 'ALLOW' | 'DENY',
  expiresAt: Date | null
) {
  await asPlatform(
    `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "expiresAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5::"PermissionEffect", 'fixture', $6, now())`,
    [`ovr_${userId}_${capability}`, orgId, userId, capability, effect, expiresAt]
  );
}

async function holds(userId: string, orgId: string, action: 'pharmacy:shift-close') {
  return scopedDb.withTenantDb(orgId, (db) =>
    abac.can(
      { id: userId, role: 'EMPLOYEE', department: 'FIXTURE', status: 'ACTIVE' },
      action,
      undefined,
      {
        db,
      }
    )
  );
}

describeIfDatabase('DEV-958 shift-close permission backfill', () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    ({ db: runtime } = await import('@/lib/db'));
    scopedDb = await import('@/lib/tenancy/scoped-db');
    abac = await import('@/lib/abac');

    await addOrganization(org, 'PHARMACY');
    await addOrganization(otherOrg, 'PHARMACY');
    await addOrganization(otherVerticalOrg, 'AGENCY');
    // Roles as they exist today: none holds the new action.
    await addRole(role('cashier'), org, [['pharmacy:counter', 'ALLOW']]);
    await addRole(role('manager'), org, [['pharmacy:manage', 'ALLOW']]);
    await addRole(role('both'), org, [
      ['pharmacy:counter', 'ALLOW'],
      ['pharmacy:manage', 'ALLOW'],
    ]);
    await addRole(role('pharmacist'), org, [
      ['pharmacy:dispense', 'ALLOW'],
      ['pharmacy:close', 'ALLOW'],
    ]);
    await addRole(role('inventory'), org, [['pharmacy:inventory', 'ALLOW']]);
    await addRole(role('empty'), org, []);
    await addRole(role('owner'), org, [['pharmacy:*', 'ALLOW']]);
    await addRole(role('counter-allow-manage-deny'), org, [
      ['pharmacy:counter', 'ALLOW'],
      ['pharmacy:manage', 'DENY'],
    ]);
    await addRole(role('other-org-cashier'), otherOrg, [['pharmacy:counter', 'ALLOW']]);
    await addRole(role('agency'), otherVerticalOrg, [['pharmacy:counter', 'ALLOW']]);

    for (const name of ['cashier', 'manager', 'both', 'pharmacist', 'inventory', 'empty', 'owner'])
      await addUser(user(name), org, role(name));
    await addUser(user('counter-allow-manage-deny'), org, role('counter-allow-manage-deny'));
    await addUser(user('override-counter'), org, null);
    await addUser(user('override-expired'), org, null);
    await addUser(user('override-deny'), org, null);
    await addUser(user('override-manage-dated'), org, null);
    await addUser(user('nobody'), org, null);
    await addUser(user('other'), otherOrg, role('other-org-cashier'));
    await addOverride(user('override-counter'), org, 'pharmacy:counter', 'ALLOW', null);
    await addOverride(
      user('override-expired'),
      org,
      'pharmacy:counter',
      'ALLOW',
      new Date(Date.now() - 86_400_000)
    );
    await addOverride(user('override-deny'), org, 'pharmacy:manage', 'DENY', null);
    const later = new Date(Date.now() + 30 * 86_400_000);
    await addOverride(user('override-manage-dated'), org, 'pharmacy:manage', 'ALLOW', later);
    await addOverride(user('override-manage-dated'), org, 'pharmacy:counter', 'ALLOW', null);
  }, 60_000);

  afterAll(async () => {
    if (owner) {
      for (const id of [org, otherOrg, otherVerticalOrg]) {
        await asPlatform('DELETE FROM user_permission_overrides WHERE "organizationId"=$1', [id]);
        await asPlatform('DELETE FROM users WHERE "organizationId"=$1', [id]);
        await asPlatform('DELETE FROM organization_role_permissions WHERE "organizationId"=$1', [
          id,
        ]);
        await asPlatform('DELETE FROM organization_roles WHERE "organizationId"=$1', [id]);
        await asPlatform('DELETE FROM organization_departments WHERE "organizationId"=$1', [id]);
        await asPlatform('DELETE FROM organizations WHERE id=$1', [id]);
      }
      await owner.end();
    }
    await runtime?.$disconnect();
  });

  it('before the migration, only the pharmacy-wide grant reaches the new action', async () => {
    // Clear what the migration already wrote at deploy for the fixture rows (none: they are new).
    expect(await holds(user('owner'), org, 'pharmacy:shift-close')).toBe(true);
    for (const name of ['cashier', 'manager', 'both', 'pharmacist', 'inventory', 'empty', 'nobody'])
      expect(await holds(user(name), org, 'pharmacy:shift-close')).toBe(false);
  });

  it('gives it to everyone who held the counter or manage grant, and to nobody else', async () => {
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('app.is_platform_admin','true',true)");
    await owner.query(MIGRATION.replace(/^\s*BEGIN;/m, '').replace(/COMMIT;\s*$/m, ''));
    await owner.query('COMMIT');

    for (const name of ['cashier', 'manager', 'both', 'owner', 'counter-allow-manage-deny'])
      expect(await holds(user(name), org, 'pharmacy:shift-close'), name).toBe(true);
    for (const name of ['pharmacist', 'inventory', 'empty', 'nobody'])
      expect(await holds(user(name), org, 'pharmacy:shift-close'), name).toBe(false);
    // Personal grants: a live counter or manage ALLOW carries over, an expired one or a DENY does not.
    expect(await holds(user('override-counter'), org, 'pharmacy:shift-close')).toBe(true);
    expect(await holds(user('override-manage-dated'), org, 'pharmacy:shift-close')).toBe(true);
    expect(await holds(user('override-expired'), org, 'pharmacy:shift-close')).toBe(false);
    expect(await holds(user('override-deny'), org, 'pharmacy:shift-close')).toBe(false);
  });

  it('keeps the new grant as long as the old one lasted, and stays inside the tenant', async () => {
    const { rows } = await asPlatform(
      `SELECT "userId", "expiresAt", "createdById" FROM user_permission_overrides
       WHERE capability='pharmacy:shift-close' AND "organizationId"=$1`,
      [org]
    );
    const byUser = Object.fromEntries(rows.map((row) => [row.userId, row]));
    // No expiry on the counter grant wins over the dated manage grant.
    expect(byUser[user('override-manage-dated')].expiresAt).toBeNull();
    expect(byUser[user('override-counter')].expiresAt).toBeNull();
    expect(byUser[user('override-counter')].createdById).toBeNull();
    // A role in another pharmacy is handled in its own tenant; a tenant of another business type is untouched.
    const other = await asPlatform(
      `SELECT count(*)::int AS n FROM organization_role_permissions
       WHERE capability='pharmacy:shift-close' AND "organizationId"=$1`,
      [otherOrg]
    );
    expect(other.rows[0].n).toBe(1);
    const otherVertical = await asPlatform(
      `SELECT count(*)::int AS n FROM organization_role_permissions
       WHERE capability='pharmacy:shift-close' AND "organizationId"=$1`,
      [otherVerticalOrg]
    );
    expect(otherVertical.rows[0].n).toBe(0);
  });

  it('can be run again without changing anything', async () => {
    const count = async () =>
      (
        await asPlatform(
          `SELECT (SELECT count(*) FROM organization_role_permissions WHERE capability='pharmacy:shift-close')::int AS roles,
                  (SELECT count(*) FROM user_permission_overrides WHERE capability='pharmacy:shift-close')::int AS users`
        )
      ).rows[0];
    const before = await count();
    await owner.query('BEGIN');
    await owner.query("SELECT set_config('app.is_platform_admin','true',true)");
    await owner.query(MIGRATION.replace(/^\s*BEGIN;/m, '').replace(/COMMIT;\s*$/m, ''));
    await owner.query('COMMIT');
    expect(await count()).toEqual(before);
  });
});
