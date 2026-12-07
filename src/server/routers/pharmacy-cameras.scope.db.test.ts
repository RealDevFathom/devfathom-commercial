// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import type { TRPCContext } from '../trpc';

// Configured mode only; no gateway transport runs in this suite.
vi.mock('@/lib/cameras/camera-gateway-runtime', () => ({
  cameraGatewayRuntime: { available: true, mode: 'mediamtx' },
  cameraGatewayPublicState: () => ({ available: true, mode: 'mediamtx' }),
}));

vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('configured pharmacy camera scope on PostgreSQL', () => {
  const suffix = randomUUID();
  const organizationId = `camera-scope-${suffix}`;
  const foreignOrganizationId = `camera-scope-foreign-${suffix}`;
  const managerId = `scope-manager-${suffix}`;
  const adminId = `scope-admin-${suffix}`;
  const ownerId = `scope-owner-${suffix}`;
  const holderId = `scope-holder-${suffix}`;
  const branchA = `branch-a-${suffix}`; // manager is assigned here
  const branchB = `branch-b-${suffix}`; // sibling, manager is not assigned
  const branchClosed = `branch-closed-${suffix}`; // inactive
  const foreignBranch = `branch-foreign-${suffix}`;
  const absentBranch = `branch-absent-${suffix}`;
  const gatewayA = `gateway-a-${suffix}`;
  const gatewayB = `gateway-b-${suffix}`;
  const gatewayClosed = `gateway-closed-${suffix}`;
  const foreignGateway = `gateway-foreign-${suffix}`;
  const cameraA = `camera-a-${suffix}`;
  const cameraB = `camera-b-${suffix}`;
  const cameraClosed = `camera-closed-${suffix}`;
  const foreignCamera = `camera-foreign-${suffix}`;
  const absentCamera = `camera-absent-${suffix}`;
  const grantB = `grant-b-${suffix}`;

  const person = (id: string, role: 'EMPLOYEE' | 'ADMIN') =>
    ({
      id,
      organizationId,
      email: `${id}@example.test`,
      name: 'Synthetic camera user',
      role,
      department: 'LEADERSHIP',
      title: 'Camera user',
      status: 'ACTIVE',
    }) as const;
  const manager = person(managerId, 'EMPLOYEE');
  // OW3: role ADMIN alone reaches only assigned branches; the owner and the holder of the
  // personal all-branches grant reach every active one.
  const admin = person(adminId, 'ADMIN');
  const owner = person(ownerId, 'ADMIN');
  const holder = person(holderId, 'EMPLOYEE');
  const support = {
    supportSessionId: `support-${suffix}`,
    organizationId,
    platformUserId: `operator-${suffix}`,
    tenantUserId: managerId,
    tenantUserRole: 'EMPLOYEE',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    reason: 'Synthetic support session',
  } as const;

  let organization: NonNullable<TRPCContext['organization']>;
  let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  let makeCaller: (ctx: TRPCContext) => {
    pharmacyCameras: ReturnType<
      (typeof import('./pharmacy-cameras'))['pharmacyCamerasRouter']['createCaller']
    >;
  };
  type Api = ReturnType<typeof makeCaller>['pharmacyCameras'];

  const tenant = <T>(run: (db: ScopedDb) => Promise<T>, id = organizationId) =>
    withTenantDb(id, run, { userId: managerId, skipDrain: true });

  beforeAll(async () => {
    assertDisposableRlsDatabase(databaseUrl!, {});
    vi.stubEnv('DATABASE_URL', databaseUrl);
    ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    const { router } = await import('../trpc');
    const { pharmacyCamerasRouter } = await import('./pharmacy-cameras');
    makeCaller = router({ pharmacyCameras: pharmacyCamerasRouter }).createCaller;
    await assertRlsEnforcingRole((run) => tenant(run));

    for (const id of [organizationId, foreignOrganizationId]) {
      await tenant(
        (db) =>
          db.organization.create({
            data: {
              id,
              slug: id,
              legalName: 'Synthetic pharmacy',
              displayName: 'Synthetic pharmacy',
              vertical: 'PHARMACY',
            },
          }),
        id
      ).then((org) => {
        if (id === organizationId) organization = org;
      });
    }
    await tenant(async (db) => {
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      const role = await db.organizationRole.create({
        data: {
          organizationId,
          key: 'camera-user',
          name: 'Camera user',
          permissions: { create: { organizationId, capability: 'admin:access', effect: 'ALLOW' } },
        },
      });
      const ownerRole = await db.organizationRole.create({
        data: {
          organizationId,
          key: 'owner',
          name: 'Owner',
          isSystem: true,
          permissions: { create: { organizationId, capability: 'admin:access', effect: 'ALLOW' } },
        },
      });
      for (const user of [manager, admin, owner, holder])
        await db.user.create({
          data: { ...user, organizationRoleId: user.id === ownerId ? ownerRole.id : role.id },
        });
      await db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: holderId,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW',
          reason: 'OW3 personal all-branches grant',
        },
      });
      await db.pharmacyBranch.createMany({
        data: [branchA, branchB, branchClosed].map((id) => ({
          id,
          organizationId,
          code: id,
          name: id === branchA ? 'A branch' : id === branchB ? 'B branch' : 'Closed branch',
          active: id !== branchClosed,
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        })),
      });
      await db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId: branchA, userId: managerId, active: true },
      });
      await seedCameras(db, organizationId, [
        [branchA, gatewayA, cameraA],
        [branchB, gatewayB, cameraB],
        [branchClosed, gatewayClosed, cameraClosed],
      ]);
      await db.cameraStreamGrant.create({
        data: {
          id: grantB,
          organizationId,
          cameraId: cameraB,
          viewerId: adminId,
          expiresAt: new Date('2099-01-01T00:00:00Z'),
        },
      });
    });
    await tenant(async (db) => {
      await db.pharmacyBranch.create({
        data: {
          id: foreignBranch,
          organizationId: foreignOrganizationId,
          code: foreignBranch,
          name: 'Foreign branch',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
      await seedCameras(db, foreignOrganizationId, [
        [foreignBranch, foreignGateway, foreignCamera],
      ]);
    }, foreignOrganizationId);
  }, 60_000);

  async function seedCameras(
    db: ScopedDb,
    orgId: string,
    rows: Array<[branchId: string, gatewayId: string, cameraId: string]>
  ) {
    for (const [branchId, gatewayId, cameraId] of rows) {
      await db.cameraGateway.create({
        data: {
          id: gatewayId,
          organizationId: orgId,
          branchId,
          name: `Gateway ${gatewayId}`,
          gatewaySecretHash: randomUUID(),
          baseUrl: 'https://camera.example.test/',
          status: 'ACTIVE',
          retentionDays: 7,
        },
      });
      const credential = await db.cameraCredential.create({
        data: { organizationId: orgId, sealedValue: 'synthetic-sealed' },
      });
      await db.camera.create({
        data: {
          id: cameraId,
          organizationId: orgId,
          branchId,
          gatewayId,
          credentialId: credential.id,
          name: `Camera ${cameraId}`,
          sourceRef: `path/${cameraId}`,
          enabled: false,
        },
      });
    }
  }

  afterAll(async () => {
    try {
      for (const id of [organizationId, foreignOrganizationId]) {
        await tenant(async (db) => {
          await db.cameraStreamGrant.deleteMany({ where: { organizationId: id } });
          await db.camera.deleteMany({ where: { organizationId: id } });
          await db.cameraCredential.deleteMany({ where: { organizationId: id } });
          await db.cameraGateway.deleteMany({ where: { organizationId: id } });
          await db.pharmacyBranch.deleteMany({ where: { organizationId: id } });
        }, id);
      }
      await tenant(
        (db) => db.organization.delete({ where: { id: foreignOrganizationId } }),
        foreignOrganizationId
      );
      await tenant((db) => db.organization.delete({ where: { id: organizationId } }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function as(user: typeof manager | typeof admin, withSupport = false) {
    const run = <T>(call: (api: Api) => Promise<T>) =>
      tenant((db) =>
        call(
          makeCaller({
            db,
            organization,
            entitlements: {
              organizationId,
              enabledModules: ['pharmacy-core'],
              modules: [],
              limits: {},
              seatLimit: 2,
              activeSeats: 2,
            },
            session: {
              expires: '2099-01-01T00:00:00.000Z',
              user: {
                ...user,
                organizationSlug: organization.slug,
                organizationStatus: organization.status,
                ...(withSupport && {
                  isSupportSession: true,
                  supportSessionId: support.supportSessionId,
                }),
              },
            },
            support: withSupport ? support : null,
            requestMeta: { ip: null, userAgent: null },
            audit: { detail: {} },
          }).pharmacyCameras
        )
      );
    return run;
  }

  async function refusal(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error) {
      const { code, message } = error as { code: string; message: string };
      return { code, message };
    }
    throw new Error('Expected a refusal');
  }

  function snapshot() {
    return tenant(async (db) => ({
      gateways: await db.cameraGateway.findMany({ orderBy: { id: 'asc' } }),
      cameras: await db.camera.findMany({ orderBy: { id: 'asc' } }),
      credentials: await db.cameraCredential.count(),
      grants: await db.cameraStreamGrant.findMany({ orderBy: { id: 'asc' } }),
    }));
  }

  describe('workspace', () => {
    it('lists only the assigned branch with its gateway and camera for an assigned-only manager', async () => {
      const result = await as(manager)((api) => api.workspace());
      expect(result.branches.map((b) => b.id)).toEqual([branchA]);
      expect(result.gateways.map((g) => g.id)).toEqual([gatewayA]);
      expect(result.cameras.map((c) => c.id)).toEqual([cameraA]);
    });

    it('shows a mere role ADMIN with no assignment no branch, gateway or camera', async () => {
      const result = await as(admin)((api) => api.workspace());
      expect(result.branches).toEqual([]);
      expect(result.gateways).toEqual([]);
      expect(result.cameras).toEqual([]);
    });

    it.each([
      ['the owner', owner],
      ['a holder of the all-branches grant', holder],
    ])(
      'lets %s see every active branch, gateway and camera of the organisation only',
      async (_label, user) => {
        const result = await as(user)((api) => api.workspace());
        expect(result.branches.map((b) => b.id).sort()).toEqual([branchA, branchB].sort());
        expect(result.gateways.map((g) => g.id).sort()).toEqual([gatewayA, gatewayB].sort());
        expect(result.cameras.map((c) => c.id).sort()).toEqual([cameraA, cameraB].sort());
        expect(JSON.stringify(result)).not.toContain(foreignBranch);
        expect(JSON.stringify(result)).not.toContain(foreignCamera);
      }
    );

    it('refuses a support session in configured mode', async () => {
      await expect(as(manager, true)((api) => api.workspace())).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  });

  describe('uniform refusals for a caller without access', () => {
    const branchCalls: Record<string, (api: Api, branchId: string) => Promise<unknown>> = {
      enrollGateway: (api, branchId) =>
        api.enrollGateway({
          branchId,
          name: 'Probe',
          retentionDays: 7,
          baseUrl: 'https://probe.example.test/',
        }),
      testConnection: (api, branchId) =>
        api.testConnection({ branchId, sourceRef: 'sim-camera-1' }),
      register: (api, branchId) =>
        api.register({ branchId, gatewayId: gatewayB, name: 'Probe', sourceRef: 'path/probe' }),
      setRetention: (api, branchId) => api.setRetention({ branchId, days: 30 }),
    };
    const cameraCalls: Record<string, (api: Api, cameraId: string) => Promise<unknown>> = {
      configure: (api, cameraId) => api.configure({ cameraId, preset: 'COUNTER', enabled: true }),
      issueViewerGrant: (api, cameraId) => api.issueViewerGrant({ cameraId }),
      evidence: (api, cameraId) => api.evidence({ cameraId, grantId: grantB }),
      capturePending: (api, cameraId) => api.capturePending({ cameraId }),
      configuredConnectionDiagnostics: (api, cameraId) =>
        api.configuredConnectionDiagnostics({ cameraId }),
      issueLiveViewGrant: (api, cameraId) => api.issueLiveViewGrant({ cameraId }),
    };

    it.each(Object.keys(branchCalls))(
      '%s: absent, inactive and unassigned branches give the same refusal',
      async (name) => {
        const before = await snapshot();
        const call = branchCalls[name]!;
        const absent = await refusal(as(manager)((api) => call(api, absentBranch)));
        const unassigned = await refusal(as(manager)((api) => call(api, branchB)));
        const inactive = await refusal(as(manager)((api) => call(api, branchClosed)));
        const foreign = await refusal(as(manager)((api) => call(api, foreignBranch)));
        expect(unassigned).toEqual(absent);
        expect(inactive).toEqual(absent);
        expect(foreign).toEqual(absent);
        expect(await snapshot()).toEqual(before);
      }
    );

    it.each(Object.keys(cameraCalls))(
      '%s: absent camera and cameras of unassigned or inactive branches give the same refusal',
      async (name) => {
        const before = await snapshot();
        const call = cameraCalls[name]!;
        const absent = await refusal(as(manager)((api) => call(api, absentCamera)));
        const unassigned = await refusal(as(manager)((api) => call(api, cameraB)));
        const inactive = await refusal(as(manager)((api) => call(api, cameraClosed)));
        const foreign = await refusal(as(manager)((api) => call(api, foreignCamera)));
        expect(unassigned).toEqual(absent);
        expect(inactive).toEqual(absent);
        expect(foreign).toEqual(absent);
        expect(await snapshot()).toEqual(before);
      }
    );

    it('revokeViewerGrant reveals nothing about a camera of an unassigned branch', async () => {
      const before = await snapshot();
      const absent = await as(manager)((api) =>
        api.revokeViewerGrant({ cameraId: absentCamera, grantId: grantB })
      );
      const unassigned = await as(manager)((api) =>
        api.revokeViewerGrant({ cameraId: cameraB, grantId: grantB })
      );
      expect(unassigned).toEqual(absent);
      expect(await snapshot()).toEqual(before);
    });

    it.each([...Object.keys(branchCalls), ...Object.keys(cameraCalls)])(
      '%s: a support session cannot tell an existing target from an absent one',
      async (name) => {
        const call = (api: Api, existing: boolean) =>
          name in branchCalls
            ? branchCalls[name]!(api, existing ? branchA : absentBranch)
            : cameraCalls[name]!(api, existing ? cameraA : absentCamera);
        const before = await snapshot();
        const found = await refusal(as(manager, true)((api) => call(api, true)));
        const absent = await refusal(as(manager, true)((api) => call(api, false)));
        expect(found).toEqual(absent);
        expect(await snapshot()).toEqual(before);
      }
    );
  });

  describe('callers with access keep their specific errors', () => {
    it('an assigned manager still reaches their own branch', async () => {
      await expect(
        as(manager)((api) => api.setRetention({ branchId: branchA, days: 21 }))
      ).resolves.toEqual({ days: 21, gateways: 1 });
    });

    it.each([
      ['the owner', owner],
      ['a holder of the all-branches grant', holder],
    ])('%s gets the specific refusal for a camera that is missing', async (_label, user) => {
      await expect(
        as(user)((api) => api.configure({ cameraId: absentCamera, preset: null, enabled: false }))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('a mere role ADMIN gets the same uniform refusal for a sibling camera as for a missing one', async () => {
      const before = await snapshot();
      const call = (cameraId: string) =>
        as(admin)((api) => api.configure({ cameraId, preset: 'COUNTER', enabled: true }));
      const absent = await refusal(call(absentCamera));
      expect(await refusal(call(cameraB))).toEqual(absent);
      expect(await refusal(call(cameraA))).toEqual(absent);
      expect(await snapshot()).toEqual(before);
    });
  });
});
