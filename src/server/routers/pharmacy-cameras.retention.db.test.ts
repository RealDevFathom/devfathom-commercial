// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import type { TRPCContext } from '../trpc';

// Only the configured mode is needed here. No gateway transport runs in this suite.
vi.mock('@/lib/cameras/camera-gateway-runtime', () => ({
  cameraGatewayRuntime: { available: true, mode: 'mediamtx' },
}));

vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('configured pharmacy camera retention on PostgreSQL', () => {
  const suffix = randomUUID();
  const organizationId = `camera-retention-${suffix}`;
  const userId = `camera-manager-${suffix}`;
  const assignedBranch = `assigned-${suffix}`;
  const otherBranch = `other-${suffix}`;
  const activeGateway = `active-${suffix}`;
  const revokedGateway = `revoked-${suffix}`;
  const otherGateway = `other-gateway-${suffix}`;
  const initialDays = 7;
  const manager = {
    id: userId,
    organizationId,
    email: `${userId}@example.test`,
    name: 'Synthetic camera manager',
    role: 'EMPLOYEE',
    department: 'LEADERSHIP',
    title: 'Camera manager',
    status: 'ACTIVE',
  } as const;

  let organization: NonNullable<TRPCContext['organization']>;
  let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  let makeCaller: (ctx: TRPCContext) => {
    pharmacyCameras: ReturnType<
      (typeof import('./pharmacy-cameras'))['pharmacyCamerasRouter']['createCaller']
    >;
  };

  function tenant<T>(run: (db: ScopedDb) => Promise<T>) {
    return withTenantDb(organizationId, run, { userId, skipDrain: true });
  }

  beforeAll(async () => {
    assertDisposableRlsDatabase(databaseUrl!, {});
    vi.stubEnv('DATABASE_URL', databaseUrl);
    ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    const { router } = await import('../trpc');
    const { pharmacyCamerasRouter } = await import('./pharmacy-cameras');
    makeCaller = router({ pharmacyCameras: pharmacyCamerasRouter }).createCaller;
    await assertRlsEnforcingRole(tenant);

    organization = await tenant(async (db) => {
      const org = await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
        },
      });
      await seedDepartments(db, [organizationId], [manager.department]);
      const role = await db.organizationRole.create({
        data: {
          organizationId,
          key: 'camera-manager',
          name: manager.title,
          permissions: { create: { organizationId, capability: 'admin:access', effect: 'ALLOW' } },
        },
      });
      await db.user.create({ data: { ...manager, organizationRoleId: role.id } });
      await db.pharmacyBranch.createMany({
        data: [assignedBranch, otherBranch].map((id) => ({
          id,
          organizationId,
          code: id,
          name: 'Synthetic branch',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        })),
      });
      await db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId: assignedBranch, userId, active: true },
      });
      await db.cameraGateway.createMany({
        data: [
          { id: activeGateway, branchId: assignedBranch, revokedAt: null },
          { id: revokedGateway, branchId: assignedBranch, revokedAt: new Date() },
          { id: otherGateway, branchId: otherBranch, revokedAt: null },
        ].map((gateway) => ({
          ...gateway,
          organizationId,
          name: 'Synthetic gateway',
          gatewaySecretHash: randomUUID(),
          baseUrl: 'https://camera.example.test/',
          status: 'ACTIVE',
          retentionDays: initialDays,
        })),
      });
      return org;
    });
  }, 60_000);

  afterAll(async () => {
    try {
      if (organization) {
        await tenant(async (db) => {
          await db.cameraGateway.deleteMany({ where: { organizationId } });
          await db.pharmacyBranch.deleteMany({ where: { organizationId } });
          await db.organization.delete({ where: { id: organizationId } });
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function setRetention(branchId: string, days: number, support: TRPCContext['support'] = null) {
    return tenant((db) =>
      makeCaller({
        db,
        organization,
        entitlements: {
          organizationId,
          enabledModules: ['pharmacy-core'],
          modules: [],
          limits: {},
          seatLimit: 1,
          activeSeats: 1,
        },
        session: {
          expires: '2099-01-01T00:00:00.000Z',
          user: {
            ...manager,
            organizationSlug: organization.slug,
            organizationStatus: organization.status,
            ...(support && { isSupportSession: true, supportSessionId: support.supportSessionId }),
          },
        },
        support,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      }).pharmacyCameras.setRetention({ branchId, days })
    );
  }

  function retentionDays(id: string) {
    return tenant(async (db) => {
      const gateway = await db.cameraGateway.findUniqueOrThrow({
        where: { id },
        select: { retentionDays: true },
      });
      return gateway.retentionDays;
    });
  }

  it('updates only the active, unrevoked gateway at the assigned branch', async () => {
    await expect(setRetention(assignedBranch, 14)).resolves.toEqual({ days: 14, gateways: 1 });
    await expect(retentionDays(activeGateway)).resolves.toBe(14);
    await expect(retentionDays(revokedGateway)).resolves.toBe(initialDays);
    await expect(retentionDays(otherGateway)).resolves.toBe(initialDays);
  });

  it('refuses a manager without an assignment to the requested branch and leaves retention unchanged', async () => {
    await expect(setRetention(otherBranch, 30)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Branch is outside your scope.',
    });
    await expect(retentionDays(otherGateway)).resolves.toBe(initialDays);
  });

  it('refuses a support session at an assigned branch and leaves retention unchanged', async () => {
    const before = await retentionDays(activeGateway);
    await expect(
      setRetention(assignedBranch, 30, {
        supportSessionId: `support-${suffix}`,
        organizationId,
        platformUserId: `operator-${suffix}`,
        tenantUserId: userId,
        tenantUserRole: manager.role,
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        reason: 'Synthetic support session',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(retentionDays(activeGateway)).resolves.toBe(before);
  });
});
