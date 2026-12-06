// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const boundary = vi.hoisted(() => ({
  actor: vi.fn(),
  scoped: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: boundary.actor }));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: async () => ({ enabledModules: ['pharmacy-counter'] }),
  hasModule: (view: { enabledModules: string[] }, key: string) => view.enabledModules.includes(key),
}));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  rateLimit: async () => ({ ok: true }),
}));
vi.mock('@/lib/tenancy/scoped-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/scoped-db')>()),
  withTenantDb: boundary.scoped,
}));

const origin = 'https://d13.example.test';
const url = `${origin}/api/pharmacy/counter/bind`;
const bindAction = 'pharmacyOffline.bindCounterBrowser';
const missingSecret = () => `pcd_${randomBytes(32).toString('base64url')}`;
const rollback = new Error('Rollback D13 fixtures, including append-only audit rows');

function setActor(organizationId: string, actorId: string, support = false) {
  boundary.actor.mockResolvedValue({
    organization: { id: organizationId },
    session: {
      user: { id: actorId, organizationId, role: 'EMPLOYEE', status: 'ACTIVE' },
    },
    support: support ? { id: 'd13-synthetic-support' } : null,
  });
}

let route: typeof import('@/app/api/pharmacy/counter/bind/route');
let scoped: typeof import('@/lib/tenancy/scoped-db');
let devices: typeof import('@/lib/pharmacy/offline-devices');
let database: typeof import('@/lib/db');

async function post(secret: string) {
  return route.POST(
    new Request(url, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ secret }),
    })
  );
}

async function refusal(response: Response) {
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(response.headers.get('cache-control')).toBe('no-store');
  return { status: response.status, body: await response.json() };
}

async function seedBusiness(tx: ScopedDb, organizationId: string) {
  await tx.$executeRaw`
    INSERT INTO organizations
      (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
    VALUES
      (${organizationId}, ${organizationId}, 'D13 test business', 'D13 test business',
       'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
  `;

  return scoped.withOrganizationDefaults(tx, organizationId, async (db) => {
    await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
    const address = { addressLine: '1 Test Road', city: 'Test City', provinceCode: 'PB' };
    const assigned = await db.pharmacyBranch.create({
      data: { code: 'ASSIGNED', name: 'D13 assigned', ...address },
    });
    const other = await db.pharmacyBranch.create({
      data: { code: 'OTHER', name: 'D13 other', ...address },
    });
    const managerRole = await db.organizationRole.create({
      data: {
        key: 'd13-manager',
        name: 'D13 manager',
        permissions: { create: { capability: 'admin:access', effect: 'ALLOW' } },
      },
    });

    async function seedUser(organizationRoleId?: string) {
      const user = await db.user.create({
        data: {
          name: 'D13 fixture user',
          email: `d13-${randomUUID()}@example.test`,
          department: 'PHARMACY',
          title: 'Fixture',
          status: 'ACTIVE',
          role: 'EMPLOYEE',
          organizationRoleId,
        },
      });
      await db.pharmacyBranchAssignment.create({
        data: { branchId: assigned.id, userId: user.id },
      });
      return user.id;
    }

    const managerId = await seedUser(managerRole.id);
    const employeeId = await seedUser();
    const enroll = (branchId: string) =>
      devices.enrollPharmacyCounter(
        db,
        { organizationId, branchId, actorId: managerId },
        {
          name: 'D13 counter',
        }
      );
    return {
      organizationId,
      managerId,
      employeeId,
      assigned: await enroll(assigned.id),
      other: await enroll(other.id),
    };
  });
}

type Business = Awaited<ReturnType<typeof seedBusiness>>;
const snapshot = async (db: ScopedDb, organizationId: string) =>
  scoped.withOrganizationDefaults(db, organizationId, async (tenant) => ({
    devices: await tenant.pharmacyRegisteredDevice.findMany({ orderBy: { id: 'asc' } }),
    audits: await tenant.auditLog.findMany({
      where: { organizationId, action: bindAction },
      orderBy: { id: 'asc' },
    }),
  }));

async function fixture(
  run: (context: {
    tx: ScopedDb;
    home: Business;
    foreign: Business;
    snapshotBoth: () => Promise<unknown>;
  }) => Promise<void>,
  allowAudit = false
) {
  boundary.actor.mockReset();
  boundary.scoped.mockReset();
  try {
    await scoped.withPlatformDb(async (tx) => {
      const home = await seedBusiness(tx, `d13-${randomUUID()}`);
      const foreign = await seedBusiness(tx, `d13-${randomUUID()}`);
      const businessIds = [home.organizationId, foreign.organizationId];

      // Reuse the rollback transaction while installing the production tenant scope.
      // Refusal cases also block audit writes if a guard under test regresses.
      boundary.scoped.mockImplementation(
        (organizationId: string, work: (db: ScopedDb) => Promise<unknown>) => {
          expect(businessIds).toContain(organizationId);
          return scoped.withOrganizationDefaults(tx, organizationId, (tenant) =>
            work(
              allowAudit
                ? tenant
                : new Proxy(tenant, {
                    get(target, key, receiver) {
                      if (key === 'auditLog') {
                        throw new Error('Refusal unexpectedly reached the audit write boundary');
                      }
                      return Reflect.get(target, key, receiver);
                    },
                  })
            )
          );
        }
      );

      await run({
        tx,
        home,
        foreign,
        snapshotBoth: async () => [
          await snapshot(tx, home.organizationId),
          await snapshot(tx, foreign.organizationId),
        ],
      });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

describe.skipIf(!databaseUrl)('D13 pharmacy counter bind REST handlers', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    devices = await import('@/lib/pharmacy/offline-devices');
    database = await import('@/lib/db');
    route = await import('@/app/api/pharmacy/counter/bind/route');

    const [role] = await scoped.withPlatformDb(
      (tx) => tx.$queryRaw<
        { superuser: boolean; bypass: boolean; ownsDatabase: boolean; version: number }[]
      >`
      SELECT runtime.rolsuper AS superuser, runtime.rolbypassrls AS bypass,
             runtime.oid = owner.oid AS "ownsDatabase",
             current_setting('server_version_num')::int / 10000 AS version
      FROM pg_roles runtime, pg_database db JOIN pg_roles owner ON owner.oid = db.datdba
      WHERE runtime.rolname = current_user AND db.datname = current_database()
        AND NOT owner.rolsuper AND NOT owner.rolbypassrls
    `
    );
    expect(role).toEqual({ superuser: false, bypass: false, ownsDatabase: false, version: 16 });
  });

  afterAll(async () => {
    await database?.db.$disconnect();
  });

  it('POST refuses a different business exactly like a missing device and leaves both businesses unchanged', async () => {
    await fixture(async ({ tx, home, foreign, snapshotBoth }) => {
      const before = await snapshotBoth();
      setActor(foreign.organizationId, foreign.managerId);
      // Confirm RLS hides the foreign fixture before letting the handler look it up.
      const visible = await scoped.withOrganizationDefaults(tx, foreign.organizationId, (db) =>
        devices.resolvePharmacyCounterBySecret(db, home.assigned.secret)
      );
      expect(visible).toBeNull();
      const missing = await refusal(await post(missingSecret()));
      expect(missing).toEqual({ status: 401, body: { error: 'unauthorized_device' } });
      expect(await refusal(await post(home.assigned.secret))).toEqual(missing);
      expect(await snapshotBoth()).toEqual(before);
    });
  });

  it('POST refuses an unassigned branch with no cookie or durable change', async () => {
    await fixture(async ({ home, snapshotBoth }) => {
      setActor(home.organizationId, home.managerId);
      const before = await snapshotBoth();
      const response = await refusal(await post(home.other.secret));
      expect(response).toEqual({ status: 401, body: { error: 'unauthorized_device' } });
      expect(await snapshotBoth()).toEqual(before);
    });
  });

  it('POST uses the same refusal for unavailable, unassigned and missing devices', async () => {
    await fixture(async ({ tx, home, snapshotBoth }) => {
      setActor(home.organizationId, home.managerId);
      await scoped.withOrganizationDefaults(tx, home.organizationId, async (db) => {
        await db.pharmacyBranch.update({
          where: { id: home.assigned.device.branchId },
          data: { active: false },
        });
      });
      const before = await snapshotBoth();
      const missing = await refusal(await post(missingSecret()));
      expect(missing).toEqual({ status: 401, body: { error: 'unauthorized_device' } });
      expect(await refusal(await post(home.other.secret))).toEqual(missing);
      expect(await refusal(await post(home.assigned.secret))).toEqual(missing);
      expect(await snapshotBoth()).toEqual(before);
    });
  });

  it('POST refuses an assigned employee without admin:access before disclosing device existence', async () => {
    await fixture(async ({ home, snapshotBoth }) => {
      setActor(home.organizationId, home.employeeId);
      const before = await snapshotBoth();
      const missing = await refusal(await post(missingSecret()));
      expect(missing).toEqual({ status: 403, body: { error: 'forbidden' } });
      expect(await refusal(await post(home.assigned.secret))).toEqual(missing);
      expect(await snapshotBoth()).toEqual(before);
    });
  });

  it('POST refuses support before opening a tenant transaction', async () => {
    await fixture(async ({ home, snapshotBoth }) => {
      setActor(home.organizationId, home.managerId, true);
      const before = await snapshotBoth();
      const missing = await refusal(await post(missingSecret()));
      expect(missing).toEqual({ status: 401, body: { error: 'unauthorized' } });
      expect(await refusal(await post(home.assigned.secret))).toEqual(missing);
      expect(boundary.scoped).not.toHaveBeenCalled();
      expect(await snapshotBoth()).toEqual(before);
    });
  });

  async function successfulBind(home: Business) {
    const response = await post(home.assigned.secret);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toMatch(/^df_pharmacy_counter_device=/);
    expect(await response.json()).toEqual({
      device: {
        id: home.assigned.device.id,
        name: home.assigned.device.name,
        branchId: home.assigned.device.branchId,
        organizationId: home.organizationId,
      },
    });
  }

  it('POST writes one bind audit row on the first authorized call', async () => {
    await fixture(async ({ tx, home }) => {
      setActor(home.organizationId, home.managerId);
      await successfulBind(home);
      expect((await snapshot(tx, home.organizationId)).audits).toHaveLength(1);
    }, true);
  });

  it('POST retries the same authorized bind with one audit row per hand-off', async () => {
    await fixture(async ({ tx, home }) => {
      setActor(home.organizationId, home.managerId);
      const before = await snapshot(tx, home.organizationId);
      await successfulBind(home);
      await successfulBind(home);
      const after = await snapshot(tx, home.organizationId);
      expect(after.devices).toEqual(before.devices);
      expect(after.audits).toHaveLength(2);
      for (const audit of after.audits) {
        expect(audit).toMatchObject({ actorId: home.managerId, targetId: home.assigned.device.id });
      }
    }, true);
  });

  it('DELETE repeats the same cookie clear and leaves both businesses unchanged', async () => {
    await fixture(async ({ home, snapshotBoth }) => {
      const before = await snapshotBoth();
      setActor(home.organizationId, home.employeeId);
      const clear = () =>
        route.DELETE(
          new Request(url, {
            method: 'DELETE',
            headers: { origin, cookie: `df_pharmacy_counter_device=${home.other.secret}` },
          })
        );
      const first = await clear();
      const second = await clear();
      for (const response of [first, second]) {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ cleared: true });
        expect(response.headers.get('set-cookie')).toMatch(
          /^df_pharmacy_counter_device=;.*Max-Age=0/i
        );
      }
      expect(second.headers.get('set-cookie')).toBe(first.headers.get('set-cookie'));
      expect(boundary.actor).not.toHaveBeenCalled();
      expect(boundary.scoped).not.toHaveBeenCalled();
      expect(await snapshotBoth()).toEqual(before);
    });
  });
});
