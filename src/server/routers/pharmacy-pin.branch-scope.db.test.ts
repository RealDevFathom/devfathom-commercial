/**
 * @vitest-environment node
 *
 * X5: a manager granted staff management resets another member's pharmacy PIN only when
 * they share an active branch with that member; the tenant owner is organisation-wide. A
 * caller without the grant gets the same refusal whether or not the target exists.
 *
 * Requires TEST_DATABASE_URL for a disposable, migrated PostgreSQL database accessed as the
 * restricted runtime role (no SUPERUSER, no BYPASSRLS): every query runs under tenant
 * row-level security.
 */
import { randomBytes } from 'node:crypto';
import { hash } from 'bcryptjs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements')>()),
  hasModule: () => true,
}));

import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { router, type TRPCContext } from '@/server/trpc';
import { pharmacyPinRouter } from '@/server/routers/pharmacy-pin';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const app = router({ pharmacyPin: pharmacyPinRouter });
const suffix = randomBytes(6).toString('hex');
const organizationId = `x5pin_${suffix}`;
const PASSWORD = 'Member-original-passphrase-1';
const PIN = '583917';

const u = (name: string) => `${organizationId}_${name}`;
const ids = {
  owner: u('owner'),
  manager: u('manager'),
  ungranted: u('ungranted'),
  here: u('here'),
  elsewhere: u('elsewhere'),
  absent: u('absent'),
};
const branchA = u('branch_a');
const branchB = u('branch_b');

let client: pg.Client;

function context(db: ScopedDb, actorId: string, role: string): TRPCContext {
  return {
    db,
    entitlements: {
      organizationId,
      enabledModules: ['admin', 'hr', 'restaurant-core', 'pharmacy'],
      modules: [],
      activeSeats: 1,
      seatLimit: 20,
      limits: { 'restaurant.operators.max': 50 },
    },
    session: {
      expires: 'later',
      user: { id: actorId, organizationId, role, status: 'ACTIVE', department: 'ENGINEERING' },
    },
    organization: { id: organizationId, isDemo: false },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
}

const as = <T>(
  actorId: string,
  run: (caller: ReturnType<typeof app.createCaller>) => Promise<T>,
  role = 'EMPLOYEE'
) => withTenantDb(organizationId, (db) => run(app.createCaller(context(db, actorId, role))));

const reset = (actorId: string, userId: string, role = 'EMPLOYEE') =>
  as(
    actorId,
    (caller) => caller.pharmacyPin.resetForMember({ userId, currentPassword: PASSWORD }),
    role
  );

const setPin = (userId: string) =>
  as(userId, (caller) =>
    caller.pharmacyPin.setMine({ currentPassword: PASSWORD, pin: PIN, confirmPin: PIN })
  );

const livePins = async (userId: string) =>
  (
    await client.query(
      `SELECT count(*)::int AS n FROM restaurant_operator_credentials c
         JOIN restaurant_staff_profiles p ON p.id = c."staffProfileId"
        WHERE c."organizationId" = $1 AND p."userId" = $2 AND c."revokedAt" IS NULL`,
      [organizationId, userId]
    )
  ).rows[0].n as number;

async function insertUser(id: string, role: string, roleId: string | null) {
  await client.query(
    `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password, role,
       department, title, status, "updatedAt")
     VALUES ($1, $2, $3, $1, $4, $5, $6, 'ENGINEERING', 'Member', 'ACTIVE', now())`,
    [id, organizationId, roleId, `${id}@test.invalid`, await hash(PASSWORD, 4), role]
  );
}

async function assign(branchId: string, userId: string) {
  await client.query(
    `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
     VALUES ($1, $2, $3, $4, now())`,
    [`${branchId}_${userId}`, organizationId, branchId, userId]
  );
}

describe.skipIf(!databaseUrl)('X5 pharmacy PIN reset needs a shared branch (PostgreSQL)', () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const role = await client.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await client.query("SELECT set_config('app.is_platform_admin', 'true', false)");
    await client.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", "seatLimit", "updatedAt")
       VALUES ($1, $1, $1, $1, 20, now())`,
      [organizationId]
    );
    await client.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'ENGINEERING', 'Engineering', now())`,
      [u('department'), organizationId]
    );
    const ownerRole = u('owner_role');
    await client.query(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ($1, $2, 'owner', 'Owner', true, now())`,
      [ownerRole, organizationId]
    );
    await client.query(
      `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability, effect)
       VALUES ($1, $2, $3, '*', 'ALLOW')`,
      [`${ownerRole}_all`, organizationId, ownerRole]
    );
    for (const [branch, code] of [
      [branchA, 'A'],
      [branchB, 'B'],
    ] as const)
      await client.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES ($1,$2,$3,$3,'1 Test Road','Lahore','PB',now())`,
        [branch, organizationId, code]
      );
    await insertUser(ids.owner, 'ADMIN', ownerRole);
    for (const id of [ids.manager, ids.ungranted, ids.here, ids.elsewhere])
      await insertUser(id, 'EMPLOYEE', null);
    await client.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1, $2, $3, 'staff:manage', 'ALLOW', 'branch manager', now())`,
      [u('staff_manage'), organizationId, ids.manager]
    );
    await assign(branchA, ids.manager);
    await assign(branchA, ids.here);
    await assign(branchB, ids.elsewhere);
    await assign(branchA, ids.ungranted);
  });

  afterAll(async () => {
    if (!client) return;
    try {
      for (const table of [
        'restaurant_operator_credentials',
        'restaurant_staff_profiles',
        'pharmacy_branch_assignments',
        'user_permission_overrides',
      ])
        await client.query(`DELETE FROM ${table} WHERE "organizationId" = $1`, [organizationId]);
    } finally {
      await client.end();
    }
  });

  it('manager: a member on a shared branch is reset', async () => {
    await setPin(ids.here);
    expect(await livePins(ids.here)).toBe(1);
    await expect(reset(ids.manager, ids.here)).resolves.toEqual({ reset: true });
    expect(await livePins(ids.here)).toBe(0);
  });

  it('manager: a member who works only at another branch is refused and keeps the PIN', async () => {
    await setPin(ids.elsewhere);
    await expect(reset(ids.manager, ids.elsewhere)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await livePins(ids.elsewhere)).toBe(1);
  });

  it('owner: organisation-wide, resets a member at any branch', async () => {
    await expect(reset(ids.owner, ids.elsewhere, 'ADMIN')).resolves.toEqual({ reset: true });
    expect(await livePins(ids.elsewhere)).toBe(0);
  });

  it('caller without the grant: identical refusal for an absent and an existing member', async () => {
    await setPin(ids.here);
    const refusals = [];
    for (const target of [ids.absent, ids.here, ids.ungranted]) {
      const error = await reset(ids.ungranted, target).catch((caught: unknown) => caught);
      refusals.push({
        code: (error as { code?: string }).code,
        message: (error as { message?: string }).message,
      });
    }
    expect(refusals[0]).toMatchObject({ code: 'FORBIDDEN' });
    expect(refusals[1]).toEqual(refusals[0]);
    expect(refusals[2]).toEqual(refusals[0]);
    expect(await livePins(ids.here)).toBe(1);
  });
});
