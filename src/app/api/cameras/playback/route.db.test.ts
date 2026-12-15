// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verticalForModuleKey } from '@/lib/module-catalog';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../../../tests/disposable-rls-database';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  modules: vi.fn(),
  settings: vi.fn(),
  recordings: vi.fn(),
  list: vi.fn(),
  segment: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/lib/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: mocks.modules,
}));
vi.mock('@/lib/cameras/camera-gateway-runtime', () => ({
  cameraGatewayRuntime: {
    available: true,
    mode: 'mediamtx',
    transport: { recordingSettings: mocks.settings, recordings: mocks.recordings },
  },
}));

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('recorded moments on disposable PostgreSQL, synthetic recorder', () => {
  const organizationId = randomUUID(),
    branchId = randomUUID(),
    sibling = randomUUID();
  const owner = randomUUID(),
    cashier = randomUUID(),
    gatewayId = randomUUID();
  const device = randomUUID(),
    counter = randomUUID(),
    till = randomUUID();
  const audit = randomUUID(),
    sale = randomUUID(),
    other = randomUUID();
  const at = new Date('2026-03-04T10:02:03.000Z');
  const endpoint = 'https://synthetic.example.test/api/cameras/playback';
  const organization = {
    id: organizationId,
    vertical: 'PHARMACY',
    isDemo: false,
    timezone: 'Asia/Karachi',
  };
  const as = (id: string) => ({
    organization,
    session: {
      user: {
        organizationId,
        id,
        role: id === owner ? 'ADMIN' : 'EMPLOYEE',
        name: 'Synthetic viewer',
      },
    },
  });
  let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  let route: typeof import('./route');
  const run = <T>(work: (db: ScopedDb) => Promise<T>) =>
    tenant(organizationId, work, { skipDrain: true });
  function post(input: Record<string, unknown> = { source: 'audit', id: audit }) {
    return route.POST(
      new Request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Playback': '1' },
        body: JSON.stringify(input),
      })
    );
  }
  const views = () =>
    run((db) => db.auditLog.findMany({ where: { organizationId, action: 'camera.playback' } }));
  beforeAll(async () => {
    assertDisposableRlsDatabase(url!, {});
    vi.stubEnv('DATABASE_URL', url);
    ({ withTenantDb: tenant } = await import('@/lib/tenancy/scoped-db'));
    await assertRlsEnforcingRole((work) => run(work));
    route = await import('./route');
    await run(async (db) => {
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          displayName: 'Synthetic',
          legalName: 'Synthetic',
          vertical: 'PHARMACY',
        },
      });
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      for (const id of [owner, cashier]) {
        const role = await db.organizationRole.create({
          data: {
            organizationId,
            key: id === owner ? 'owner' : 'cashier',
            name: id,
            isSystem: true,
            permissions: {
              create: { organizationId, capability: 'pharmacy:counter', effect: 'ALLOW' },
            },
          },
        });
        await db.user.create({
          data: {
            id,
            organizationId,
            email: id + '@example.test',
            name: 'Synthetic',
            title: 'Staff',
            department: 'LEADERSHIP',
            role: id === owner ? 'ADMIN' : 'EMPLOYEE',
            status: 'ACTIVE',
            organizationRoleId: role.id,
          },
        });
      }
      for (const id of [branchId, sibling]) {
        await db.pharmacyBranch.create({
          data: {
            id,
            organizationId,
            code: id,
            name: 'Branch',
            addressLine: 'Test',
            city: 'Test',
            provinceCode: 'PB',
          },
        });
        await db.pharmacySale.create({
          data: {
            id: id === branchId ? sale : other,
            organizationId,
            branchId: id,
            status: 'COMPLETED',
            completedAt: at,
            receiptDeviceId: device,
            createdByUserId: owner,
          },
        });
      }
      await db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId, userId: cashier, active: true },
      });
      await db.auditLog.create({
        data: {
          id: audit,
          organizationId,
          actorId: cashier,
          createdAt: at,
          category: 'SALE',
          source: 'TRPC',
          operation: 'CREATE',
          action: 'pharmacySales.pay',
          metadata: { branchId, saleId: sale },
        },
      });
      await db.cameraGateway.create({
        data: {
          id: gatewayId,
          organizationId,
          branchId,
          name: 'Synthetic',
          baseUrl: 'https://upstream.example.test/',
          gatewaySecretHash: randomUUID(),
        },
      });
      const credential = await db.cameraCredential.create({
        data: { organizationId, sealedValue: 'unused' },
      });
      for (const id of [counter, till]) {
        await db.camera.create({
          data: {
            id,
            organizationId,
            branchId,
            gatewayId,
            name: id === counter ? 'Counter' : 'Till',
            credentialId: credential.id,
            sourceRef: 'private-path',
            enabled: true,
            preset: id === counter ? 'COUNTER' : null,
          },
        });
      }
    });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue(as(owner));
    mocks.modules.mockResolvedValue({
      organizationId,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core', 'pharmacy-counter', 'audit'],
    });
    mocks.settings.mockImplementation(({ cameraId }) => ({
      configured: true,
      clockOffsetSeconds: 9,
      counterDeviceId: cameraId === till ? device : undefined,
    }));
    mocks.recordings.mockReturnValue({
      listRecordings: mocks.list,
      getRecordingSegment: mocks.segment,
    });
    mocks.list.mockResolvedValue([
      { id: 'internal', startedAt: '2026-03-04T10:01:00Z', durationSeconds: 180 },
    ]);
    mocks.segment.mockResolvedValue(Buffer.from('synthetic only'));
  });
  // Audit rows are retention-protected. As in the audit suites, fixtures
  // have unique tenant IDs and live only for the disposable database's life.
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  it('derives the time and till from the audit, releases a bounded private response and records the viewer', async () => {
    const response = await post();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.status).toBe(200);
    expect(mocks.recordings).toHaveBeenCalledWith(
      {
        organizationId,
        branchId,
        cameraId: till,
        gatewayId,
        baseUrl: 'https://upstream.example.test/',
        vertical: 'pharmacy',
      },
      at
    );
    const data = await response.formData();
    expect(JSON.parse(String(data.get('moment')))).toEqual({
      at: at.toISOString(),
      cameraId: till,
      choices: [
        { id: till, name: 'Till' },
        { id: counter, name: 'Counter' },
      ],
      timeZone: 'Asia/Karachi',
      offset: 9,
      seconds: 90,
      marker: 30,
    });
    expect(data.get('moment')).not.toMatch(/upstream|private-path|internal/);
    expect(await (data.get('video') as Blob).text()).toBe('synthetic only');
    expect((await views()).filter((view) => view.actorId === owner)).toMatchObject([
      {
        actorId: owner,
        targetId: till,
        metadata: { branchId, source: 'audit', sourceId: audit, seconds: 90 },
      },
    ]);
    await post({ source: 'audit', id: audit, cameraId: counter });
    expect((await views()).filter((view) => view.actorId === owner)).toHaveLength(2);
  });
  it('hides playback branches from a support session acting as the owner', async () => {
    const request = () => route.GET(new Request(endpoint + '?source=audit'));
    expect(await (await request()).json()).toEqual({
      branches: expect.arrayContaining([branchId]),
    });
    mocks.actor.mockResolvedValueOnce({ ...as(owner), support: {} });
    expect(await (await request()).json()).toEqual({ branches: [] });
    expect(mocks.recordings).not.toHaveBeenCalled();
  });
  it('denies unregistered cameras, arbitrary times, demo, support, cross-tenant and missing module', async () => {
    expect((await post({ source: 'audit', id: audit, cameraId: randomUUID() })).status).toBe(403);
    expect((await post({ source: 'audit', id: audit, at: at.toISOString() })).status).toBe(403);
    for (const actor of [
      null,
      { ...as(owner), support: {} },
      { ...as(owner), organization: { ...organization, isDemo: true } },
      { ...as(owner), organization: { ...organization, id: randomUUID() } },
    ]) {
      mocks.actor.mockResolvedValueOnce(actor);
      expect((await post()).status).toBe(403);
    }
    mocks.modules.mockResolvedValueOnce({
      organizationId,
      vertical: 'PHARMACY',
      enabledModules: ['audit'],
    });
    expect((await post()).status).toBe(403);
    expect(mocks.recordings).not.toHaveBeenCalled();
  });
  it('keeps restaurant audit playback on its own branch and gateway tables', async () => {
    const vertical = verticalForModuleKey('restaurant-integrations')!;
    const org = randomUUID(),
      branch = randomUUID(),
      viewer = randomUUID(),
      entry = randomUUID();
    await tenant(
      org,
      async (db) => {
        await db.organization.create({
          data: {
            id: org,
            slug: org,
            legalName: 'Synthetic',
            displayName: 'Synthetic',
            vertical,
          },
        });
        await seedDepartments(db, [org], ['LEADERSHIP']);
        const role = await db.organizationRole.create({
          data: { organizationId: org, key: 'owner', name: 'Owner', isSystem: true },
        });
        await db.user.create({
          data: {
            organizationId: org,
            id: viewer,
            role: 'ADMIN',
            email: viewer + '@example.test',
            name: 'Owner',
            status: 'ACTIVE',
            department: 'LEADERSHIP',
            title: 'Staff',
            organizationRoleId: role.id,
          },
        });
        await db.restaurantBranch.create({
          data: { organizationId: org, id: branch, name: 'Branch' },
        });
        await db.restaurantCameraGateway.create({
          data: {
            id: gatewayId,
            organizationId: org,
            branchId: branch,
            name: 'Gateway',
            baseUrl: 'https://upstream.example.test/',
            gatewaySecretHash: randomUUID(),
          },
        });
        const credential = await db.restaurantCameraCredential.create({
          data: { organizationId: org, sealedValue: 'unused' },
        });
        await db.restaurantCamera.create({
          data: {
            organizationId: org,
            id: counter,
            name: 'Counter',
            branchId: branch,
            gatewayId,
            credentialId: credential.id,
            preset: 'COUNTER',
            sourceRef: 'private-path',
          },
        });
        await db.auditLog.create({
          data: {
            id: entry,
            organizationId: org,
            actorId: viewer,
            action: 'restaurantOrders.pay',
            source: 'TRPC',
            category: 'SALE',
            metadata: { branchId: branch },
            createdAt: at,
          },
        });
      },
      { skipDrain: true }
    );
    mocks.actor.mockResolvedValue({
      organization: { ...organization, id: org, vertical },
      session: { user: { id: viewer, organizationId: org, role: 'ADMIN', name: 'Owner' } },
    });
    mocks.modules.mockResolvedValue({
      organizationId: org,
      vertical,
      enabledModules: ['restaurant-integrations', 'audit'],
    });
    const response = await post({ source: 'audit', id: entry });
    expect(response.status).toBe(200);
    const moment = (await response.formData()).get('moment');
    expect(JSON.parse(String(moment)).choices).toEqual([{ id: counter, name: 'Counter' }]);
    expect(moment).not.toMatch(/upstream|private-path|internal|gatewaySecretHash/);
    expect(mocks.recordings).toHaveBeenCalledWith(
      {
        organizationId: org,
        branchId: branch,
        cameraId: counter,
        gatewayId,
        baseUrl: 'https://upstream.example.test/',
        vertical: 'restaurant',
      },
      at
    );
    expect((await post({ source: 'audit', id: audit })).status).toBe(403);
    expect((await post({ source: 'sale', id: sale })).status).toBe(403);
  });
  it('uses the default counter without a till mapping and refuses a disabled camera', async () => {
    mocks.settings.mockReturnValue({ configured: true });
    mocks.list.mockResolvedValue([]);
    expect((await (await post()).json()).cameraId).toBe(counter);
    await run((db) => db.camera.update({ where: { id: till }, data: { enabled: false } }));
    try {
      expect((await post({ source: 'audit', id: audit, cameraId: till })).status).toBe(403);
      expect(mocks.recordings).toHaveBeenCalledTimes(1);
    } finally {
      await run((db) => db.camera.update({ where: { id: till }, data: { enabled: true } }));
    }
  });
  it('honours an explicit playback denial even for an owner', async () => {
    const deny = await run((db) =>
      db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: owner,
          capability: 'camera:playback',
          effect: 'DENY',
          reason: 'Synthetic',
        },
      })
    );
    try {
      expect((await post()).status).toBe(403);
      expect(mocks.recordings).not.toHaveBeenCalled();
    } finally {
      await run((db) => db.userPermissionOverride.delete({ where: { id: deny.id } }));
    }
  });
  it('distinguishes a coverage gap, expiration and a gateway outage without reflecting upstream errors', async () => {
    mocks.list.mockResolvedValueOnce([]);
    expect((await (await post()).json()).message).toMatch(/no footage/);
    mocks.list.mockRejectedValueOnce(new Error('private-path'));
    const outage = await (await post()).json();
    expect(outage.message).toMatch(/recorder is unavailable/);
    expect(JSON.stringify(outage)).not.toContain('private-path');
    mocks.settings.mockReturnValue({ configured: true, retentionDays: 1 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(at.getTime() + 2 * 86400000));
    try {
      expect((await (await post()).json()).message).toMatch(/retention/);
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.segment).not.toHaveBeenCalled();
  });
  it('requires an explicit cashier grant for the assigned sale, and rechecks after a slow read', async () => {
    mocks.actor.mockResolvedValue(as(cashier));
    async function visibility() {
      return (await route.GET(new Request(endpoint + '?source=sale'))).json();
    }
    expect(await visibility()).toEqual({ branches: [] });
    const input = { source: 'sale', id: sale };
    expect((await post(input)).status).toBe(403);
    const grant = await run((db) =>
      db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: cashier,
          capability: 'camera:playback',
          effect: 'ALLOW',
          reason: 'Synthetic',
        },
      })
    );
    expect(await visibility()).toEqual({ branches: [branchId] });
    expect((await post({ source: 'sale', id: other })).status).toBe(403);
    expect((await post()).status).toBe(403);
    expect(mocks.recordings).not.toHaveBeenCalled();
    expect((await post(input)).status).toBe(200);
    const before = await views();
    mocks.segment.mockImplementationOnce(async () => {
      await run((db) => db.userPermissionOverride.delete({ where: { id: grant.id } }));
      return Buffer.from('withheld');
    });
    expect((await post(input)).status).toBe(403);
    expect(await views()).toEqual(before);
  });
});
