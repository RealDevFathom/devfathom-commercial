// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import type { Role } from '@/generated/prisma/enums';
import type { TenantOrganization } from '@/lib/tenancy/host';
import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import type { SupportIdentity } from '@/lib/tenancy/support-session';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { pharmacyCamerasRouter } from '@/server/routers/pharmacy-cameras';
import { createTRPCContext, router, type TRPCContext } from '@/server/trpc';

// The Prisma client reads its URL as the module loads.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) vi.stubEnv('DATABASE_URL', process.env.TEST_DATABASE_URL);
});

const gateway = vi.hoisted(() => ({
  mode: 'mediamtx' as 'mediamtx' | 'simulated',
  available: true,
  snapshots: null,
  adapter: { getSnapshot: vi.fn(async () => ({ bytes: new Uint8Array([1]) })) },
  transport: { diagnose: vi.fn(async () => ({ outcome: 'ok' as const })) },
}));

vi.mock('@/lib/cameras/camera-gateway-runtime', () => ({
  cameraGatewayRuntime: gateway,
  cameraGatewayPublicState: () => ({ available: gateway.available, mode: gateway.mode }),
}));

// Same router name as appRouter, so procedure-level middleware sees the real path.
const app = router({ pharmacyCameras: pharmacyCamerasRouter });
type Caller = ReturnType<typeof app.createCaller>['pharmacyCameras'];
type Mode = typeof gateway.mode;
type Target = ReturnType<typeof target>;
type Actor = { id: string; role: Role; organization: TenantOrganization };
type Invoke = (caller: Caller, target: Target, mode: Mode) => Promise<unknown>;
const tests = {
  workspace: (caller) => caller.workspace(),
  enrollGateway: (caller, target, mode) =>
    caller.enrollGateway({
      branchId: target.branchId,
      name: 'Second synthetic gateway',
      retentionDays: 12,
      ...(mode === 'mediamtx' && { baseUrl: 'https://camera.example.test/' }),
    }),
  testConnection: (caller, target) =>
    caller.testConnection({ branchId: target.branchId, sourceRef: 'sim-camera-1' }),
  register: (caller, target, mode) =>
    caller.register({
      branchId: target.branchId,
      gatewayId: target.gatewayId,
      name: 'Synthetic secondary camera',
      sourceRef: mode === 'mediamtx' ? 'secondary' : 'sim-counter-1',
      ...(mode === 'simulated' && { username: 'fixture', password: 'simulator-placeholder' }),
    }),
  configure: (caller, target) =>
    caller.configure({ cameraId: target.cameraId, preset: null, enabled: false }),
  setRetention: (caller, target) => caller.setRetention({ branchId: target.branchId, days: 23 }),
  issueViewerGrant: (caller, target) => caller.issueViewerGrant({ cameraId: target.cameraId }),
  configuredConnectionDiagnostics: (caller, target) =>
    caller.configuredConnectionDiagnostics({ cameraId: target.cameraId }),
  issueLiveViewGrant: (caller, target) => caller.issueLiveViewGrant({ cameraId: target.cameraId }),
  revokeViewerGrant: (caller, target) =>
    caller.revokeViewerGrant({ cameraId: target.cameraId, grantId: target.grantId }),
  evidence: (caller, target) =>
    caller.evidence({ cameraId: target.cameraId, grantId: target.grantId }),
  capturePending: (caller, target) => caller.capturePending({ cameraId: target.cameraId }),
} satisfies Record<keyof Caller, Invoke>;
const modeFor = (procedure: keyof Caller): Mode =>
  procedure === 'testConnection' || procedure === 'capturePending' ? 'simulated' : 'mediamtx';

function target(branchId: string) {
  return {
    branchId,
    gatewayId: `${branchId}-gateway`,
    cameraId: `${branchId}-camera`,
    credentialId: `${branchId}-credential`,
    grantId: `${branchId}-grant`,
    evidenceId: `${branchId}-evidence`,
    zoneId: `${branchId}-zone`,
  };
}

async function setScope(tx: ScopedDb, organizationId: string, userId = '') {
  await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true),
    set_config('app.current_user_id', ${userId}, true),
    set_config('app.is_platform_admin', 'false', true)`;
}

async function seedBusiness(tx: ScopedDb, id: string): Promise<TenantOrganization> {
  await setScope(tx, id);
  const organization = {
    id,
    slug: id,
    displayName: 'Synthetic pharmacy',
    legalName: 'Synthetic pharmacy',
    status: 'ACTIVE',
    deploymentMode: 'SHARED',
    vertical: 'PHARMACY',
    timezone: 'UTC',
    locale: 'en',
    currency: 'PKR',
    seatLimit: 10,
    isDemo: false,
  } as const;
  await tx.organization.create({ data: organization });
  await tx.organizationDepartment.create({
    data: { organizationId: id, key: 'PHARMACY', name: 'Fixture department' },
  });
  return organization;
}

async function seedActor(tx: ScopedDb, organization: TenantOrganization, type: string, role: Role) {
  await setScope(tx, organization.id);
  const id = `${organization.id}-${type}`;
  const owner =
    type === 'owner'
      ? await tx.organizationRole.create({
          data: { organizationId: organization.id, key: 'owner', isSystem: true, name: 'Owner' },
        })
      : null;
  await tx.user.create({
    data: {
      id,
      organizationId: organization.id,
      organizationRoleId: owner?.id,
      name: 'Synthetic staff',
      email: `${id}@example.test`,
      role,
      department: 'PHARMACY',
      title: 'Fixture staff',
    },
  });
  return { id, role, organization };
}

async function seedBranch(tx: ScopedDb, organizationId: string, slot: string, viewerId: string) {
  await setScope(tx, organizationId);
  const row = target(`${organizationId}-${slot}`);
  const { branchId, cameraId, credentialId, evidenceId, gatewayId, grantId, zoneId } = row;
  await tx.pharmacyBranch.create({
    data: {
      id: branchId,
      organizationId,
      code: slot,
      name: 'Synthetic branch',
      addressLine: 'Fixture Road',
      city: 'Fixture City',
      provinceCode: 'PB',
    },
  });
  await tx.pharmacyStockLocation.create({
    data: {
      id: zoneId,
      organizationId,
      branchId,
      code: 'ZONE',
      name: 'Fixture cold-chain zone',
      kind: 'STORE',
      coldChain: true,
      minimumTemperatureC: 2,
      maximumTemperatureC: 8,
    },
  });
  await tx.cameraGateway.create({
    data: {
      id: gatewayId,
      organizationId,
      branchId,
      name: 'Primary synthetic gateway',
      gatewaySecretHash: gatewayId,
      baseUrl: 'https://camera.example.test/',
    },
  });
  await tx.cameraCredential.create({
    data: { id: credentialId, organizationId, sealedValue: 'synthetic sealed marker' },
  });
  await tx.camera.create({
    data: {
      id: cameraId,
      organizationId,
      branchId,
      gatewayId,
      credentialId,
      name: 'Synthetic camera',
      sourceRef: 'sim-camera-1',
      preset: 'COUNTER',
      counterEvidence: true,
    },
  });
  await tx.cameraStreamGrant.create({
    data: {
      id: grantId,
      organizationId,
      cameraId,
      viewerId,
      expiresAt: new Date(Date.now() + 300_000),
    },
  });
  await tx.cameraEvidence.create({
    data: {
      id: evidenceId,
      organizationId,
      branchId,
      cameraId,
      subjectId: evidenceId,
      subjectKind: 'PHARMACY_DAILY_CLOSE',
      // Replay can settle the expired pending still without reading or storing an image.
      requestedAt: new Date(Date.now() - 30 * 60_000),
    },
  });
  return row;
}

async function fixtures(tx: ScopedDb, key: string) {
  const org = await seedBusiness(tx, key);
  const owner = await seedActor(tx, org, 'owner', 'ADMIN');
  const restricted = await seedActor(tx, org, 'restricted', 'EMPLOYEE');
  const noRight = await seedActor(tx, org, 'without-right', 'EMPLOYEE');

  // Both employees have precisely the same assignment. Only one has admin:access,
  // and that grant does not turn its holder into a system owner.
  const assigned = await seedBranch(tx, org.id, 'assigned', restricted.id);
  const unassigned = await seedBranch(tx, org.id, 'unassigned', owner.id);
  await tx.pharmacyBranchAssignment.createMany({
    data: [restricted, noRight].map((actor) => ({
      organizationId: org.id,
      branchId: assigned.branchId,
      userId: actor.id,
    })),
  });
  await tx.userPermissionOverride.create({
    data: {
      organizationId: org.id,
      userId: restricted.id,
      capability: 'admin:access',
      effect: 'ALLOW',
      reason: 'D4 branch scope fixture',
    },
  });

  const otherOrg = await seedBusiness(tx, `${key}-other`);
  const other = await seedActor(tx, otherOrg, 'owner', 'ADMIN');
  const otherBranch = await seedBranch(tx, otherOrg.id, 'own', other.id);
  const missing = target(`${key}-absent`);

  async function run<T>(
    actor: Actor,
    invoke: (caller: Caller) => Promise<T>,
    support?: SupportIdentity
  ) {
    await setScope(tx, actor.organization.id, actor.id);
    const user: NonNullable<TRPCContext['session']>['user'] = {
      id: actor.id,
      role: actor.role,
      organizationId: actor.organization.id,
      organizationSlug: actor.organization.slug,
      organizationStatus: actor.organization.status,
      name: 'Synthetic staff',
      email: `${actor.id}@example.test`,
      department: 'PHARMACY',
      title: 'Fixture staff',
      status: 'ACTIVE',
      ...(support && {
        isSupportSession: true,
        supportSessionId: support.supportSessionId,
        platformUserId: support.platformUserId,
      }),
    };
    const ctx = await createTRPCContext({
      db: tx,
      auditDb: tx,
      organization: actor.organization,
      session: { user, expires: new Date(Date.now() + 300_000).toISOString() },
      support,
    });
    // Supply a licensed workspace without committing shared control-plane catalog rows.
    // ABAC, session checks, the module middleware and all resource reads still run.
    return invoke(
      app.createCaller({
        ...ctx,
        entitlements: {
          ...ctx.entitlements,
          enabledModules: [...ctx.entitlements.enabledModules, 'pharmacy-core'],
        },
      }).pharmacyCameras
    );
  }

  // Snapshot all substantive camera rows (including timestamps), not per-attempt audit entries.
  async function read(organizationId = org.id) {
    await setScope(tx, organizationId);
    const where = { organizationId };
    return {
      gateways: await tx.cameraGateway.findMany({ where, orderBy: { id: 'asc' } }),
      cameras: await tx.camera.findMany({ where, orderBy: { id: 'asc' } }),
      credentials: await tx.cameraCredential.findMany({ where, orderBy: { id: 'asc' } }),
      grants: await tx.cameraStreamGrant.findMany({ where, orderBy: { id: 'asc' } }),
      evidence: await tx.cameraEvidence.findMany({ where, orderBy: { id: 'asc' } }),
    };
  }
  const both = async () => [await read(), await read(otherOrg.id)];
  const support: SupportIdentity = {
    supportSessionId: `${key}-support`,
    platformUserId: `${key}-platform`,
    organizationId: org.id,
    tenantUserId: owner.id,
    tenantUserRole: 'ADMIN',
    expiresAt: new Date(Date.now() + 300_000),
    reason: 'Synthetic support fixture',
  };

  return {
    assigned,
    unassigned,
    missing,
    owner,
    restricted,
    noRight,
    other,
    otherBranch,
    run,
    read,
    both,
    support,
  };
}

type Fixture = Awaited<ReturnType<typeof fixtures>>;
async function inDatabase(run: (fixture: Fixture, tx: ScopedDb) => Promise<void>) {
  const key = `d4-${randomUUID()}`;
  const rollback = new Error('Roll back every fixture row, including audits');
  try {
    await withTenantDb(
      key,
      async (tx) => {
        await run(await fixtures(tx, key), tx);
        throw rollback;
      },
      { skipDrain: true }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function outcome(promise: Promise<unknown>) {
  try {
    return { result: await promise };
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return { code: error.code, message: error.message };
  }
}

const notFound = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
const branchUnavailable = { code: 'FORBIDDEN', message: 'Branch unavailable.' };
const noPermission = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const outsideScope = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const scoped = [
  'enrollGateway',
  'register',
  'configure',
  'setRetention',
  'issueViewerGrant',
  'evidence',
  'configuredConnectionDiagnostics',
  'issueLiveViewGrant',
] as const;

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  'D4 pharmacy cameras through the PostgreSQL runtime role',
  () => {
    beforeAll(async () => {
      vi.stubEnv('CAMERA_CREDENTIAL_KEY', randomBytes(32).toString('base64'));
      const [identity] = await db.$queryRaw<Record<string, boolean>[]>`
      SELECT current_setting('server_version_num')::int / 10000 IN (16,17) AS "supportedVersion",
             NOT runtime.rolsuper AND NOT runtime.rolbypassrls AS "runtimeIsRestricted",
             NOT owner.rolsuper AND NOT owner.rolbypassrls AS "ownerIsRestricted",
             NOT pg_has_role(runtime.oid, owner.oid, 'MEMBER') AS "separateRoles",
             row_security_active(t.oid) AS "activeRls"
      FROM pg_class t
      JOIN pg_roles owner ON owner.oid = t.relowner
      JOIN pg_roles runtime ON runtime.rolname = current_user
      WHERE t.oid = 'cameras'::regclass`;
      expect(identity).toEqual({
        supportedVersion: true,
        runtimeIsRestricted: true,
        ownerIsRestricted: true,
        separateRoles: true,
        activeRls: true,
      });
    });

    afterAll(async () => {
      await db.$disconnect();
      vi.unstubAllEnvs();
    });

    beforeEach(() => {
      gateway.mode = 'mediamtx';
      vi.clearAllMocks();
    });

    it('inventories every router procedure and verifies the assigned principal can read its evidence', () =>
      inDatabase(async (f) => {
        expect(Object.keys(tests).sort()).toEqual(
          Object.keys(pharmacyCamerasRouter._def.procedures).sort()
        );
        expect(
          await f.run(f.restricted, (c) =>
            c.evidence({ cameraId: f.assigned.cameraId, grantId: f.assigned.grantId })
          )
        ).toEqual([expect.objectContaining({ id: f.assigned.evidenceId, image: null })]);
      }));
    it('workspace returns only the signed-in business’s branches, gateways, cameras and zones', () =>
      inDatabase(async (f) => {
        const before = await f.both();
        const result = await f.run(f.other, (c) => c.workspace());
        expect(result.organizationId).toBe(f.other.organization.id);
        expect(result.branches.map(({ id }) => id)).toEqual([f.otherBranch.branchId]);
        expect(result.gateways.map(({ id }) => id)).toEqual([f.otherBranch.gatewayId]);
        expect(result.cameras.map(({ id }) => id)).toEqual([f.otherBranch.cameraId]);
        expect(result.zones.map(({ id }) => id)).toEqual([f.otherBranch.zoneId]);
        const limited = await f.run(f.restricted, (c) => c.workspace());
        expect(limited.branches.map(({ id }) => id)).toEqual([f.assigned.branchId]);
        expect(limited.gateways.map(({ id }) => id)).toEqual([f.assigned.gatewayId]);
        expect(limited.cameras.map(({ id }) => id)).toEqual([f.assigned.cameraId]);
        expect(await f.both()).toEqual(before);
      }));

    for (const key of Object.keys(tests) as (keyof Caller)[]) {
      const invoke: Invoke = tests[key];
      if (key !== 'workspace') {
        it(`${key}: another business is indistinguishable from an unknown target`, () =>
          inDatabase(async (f) => {
            gateway.mode = modeFor(key);
            const before = await f.both();
            const expected =
              key === 'revokeViewerGrant'
                ? { result: { revoked: 0 } }
                : key === 'testConnection'
                  ? branchUnavailable
                  : ['enrollGateway', 'register', 'setRetention'].includes(key)
                    ? outsideScope
                    : notFound;
            for (const target of [f.assigned, f.missing]) {
              expect(await outcome(f.run(f.other, (c) => invoke(c, target, gateway.mode)))).toEqual(
                expected
              );
            }
            expect(await f.both()).toEqual(before);
            expect(gateway.transport.diagnose).not.toHaveBeenCalled();
            expect(gateway.adapter.getSnapshot).not.toHaveBeenCalled();
          }));
      }
      it(`${key}: an assigned employee without admin:access is refused`, () =>
        inDatabase(async (f) => {
          gateway.mode = modeFor(key);
          const before = await f.read();
          expect(
            await outcome(f.run(f.noRight, (c) => invoke(c, f.assigned, gateway.mode)))
          ).toEqual(noPermission);
          expect(await f.read()).toEqual(before);
        }));
    }
    for (const key of scoped) {
      it(`${key}: configured mode refuses a branch-limited principal outside its assignment`, () =>
        inDatabase(async (f) => {
          const before = await f.read();
          const expected = ['enrollGateway', 'register', 'setRetention'].includes(key)
            ? outsideScope
            : notFound;
          for (const target of [f.unassigned, f.missing]) {
            expect(
              await outcome(
                f.run<unknown>(f.restricted, (c) => tests[key](c, target, gateway.mode))
              )
            ).toEqual(expected);
          }
          expect(await f.read()).toEqual(before);
          expect(gateway.transport.diagnose).not.toHaveBeenCalled();
        }));
    }
    it('an unassigned, branch-limited viewer cannot revoke grants owned by someone else', () =>
      inDatabase(async (f) => {
        const before = await f.read();
        for (const { cameraId, grantId } of [f.unassigned, f.missing]) {
          expect(
            await f.run(f.restricted, (c) => c.revokeViewerGrant({ cameraId, grantId }))
          ).toEqual({ revoked: 0 });
        }
        expect(await f.read()).toEqual(before);
      }));

    for (const key of [
      'enrollGateway',
      'register',
      'configure',
      'issueViewerGrant',
      'revokeViewerGrant',
      'configuredConnectionDiagnostics',
      'issueLiveViewGrant',
    ] as const) {
      it(`${key}: refuses a support-session administrator before touching camera rows`, () =>
        inDatabase(async (f) => {
          const before = await f.read();
          const expected =
            key === 'configuredConnectionDiagnostics' || key === 'issueLiveViewGrant'
              ? { code: 'FORBIDDEN', message: 'FORBIDDEN' }
              : { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
          expect(
            await outcome(
              f.run<unknown>(f.owner, (c) => tests[key](c, f.unassigned, gateway.mode), f.support)
            )
          ).toEqual(expected);
          expect(await f.read()).toEqual(before);
          expect(gateway.transport.diagnose).not.toHaveBeenCalled();
        }));
    }

    for (const key of ['testConnection', 'setRetention', 'capturePending'] as const) {
      it(`${key}: a support call with no in-scope target cannot write or contact a provider`, () =>
        inDatabase(async (f) => {
          gateway.mode = modeFor(key);
          const before = await f.both();
          const refusal = await outcome(
            f.run<unknown>(f.owner, (c) => tests[key](c, f.missing), f.support)
          );
          expect(refusal).toEqual(
            key === 'setRetention'
              ? { code: 'FORBIDDEN', message: 'FORBIDDEN' }
              : key === 'testConnection'
                ? branchUnavailable
                : notFound
          );
          expect(await f.both()).toEqual(before);
          expect(gateway.adapter.getSnapshot).not.toHaveBeenCalled();
        }));
    }

    it('testConnection: support can diagnose an in-tenant simulator without changing camera rows', () =>
      inDatabase(async (f) => {
        gateway.mode = 'simulated';
        const before = await f.both();
        expect(
          await f.run(f.owner, (c) => tests.testConnection(c, f.unassigned), f.support)
        ).toEqual({
          outcome: 'ok',
          discoveredProfile: 'Diagnostic simulator only; no hardware or live video',
        });
        expect(gateway.adapter.getSnapshot).toHaveBeenCalledExactlyOnceWith('sim-camera-1');
        expect(gateway.transport.diagnose).not.toHaveBeenCalled();
        expect(await f.both()).toEqual(before);
      }));

    it('setRetention: support can change only the selected simulator gateway retention', () =>
      inDatabase(async (f) => {
        gateway.mode = 'simulated';
        const [ownBefore, otherBefore] = await f.both();
        expect(await f.run(f.owner, (c) => tests.setRetention(c, f.unassigned), f.support)).toEqual(
          { days: 23, gateways: 1 }
        );
        expect(await f.both()).toEqual([
          {
            ...ownBefore,
            gateways: ownBefore.gateways.map((g) =>
              g.id === f.unassigned.gatewayId
                ? { ...g, retentionDays: 23, updatedAt: expect.any(Date) }
                : g
            ),
          },
          otherBefore,
        ]);
        expect(gateway.adapter.getSnapshot).not.toHaveBeenCalled();
        expect(gateway.transport.diagnose).not.toHaveBeenCalled();
      }));

    it('capturePending: support can settle the selected expired simulator evidence without taking a still', () =>
      inDatabase(async (f) => {
        gateway.mode = 'simulated';
        const [ownBefore, otherBefore] = await f.both();
        expect(
          await f.run(f.owner, (c) => tests.capturePending(c, f.unassigned), f.support)
        ).toEqual({ processed: 1 });
        expect(await f.both()).toEqual([
          {
            ...ownBefore,
            evidence: ownBefore.evidence.map((e) =>
              e.id === f.unassigned.evidenceId
                ? {
                    ...e,
                    status: 'FAILED',
                    failureReason: 'CAPTURE_WINDOW_ELAPSED',
                    updatedAt: expect.any(Date),
                  }
                : e
            ),
          },
          otherBefore,
        ]);
        expect(gateway.adapter.getSnapshot).not.toHaveBeenCalled();
        expect(gateway.transport.diagnose).not.toHaveBeenCalled();
      }));

    for (const key of [
      'enrollGateway',
      'register',
      'revokeViewerGrant',
      'capturePending',
      'testConnection',
      'configuredConnectionDiagnostics',
    ] as const) {
      it(`${key}: identical authorized retry makes no second domain change`, () =>
        inDatabase(async (f) => {
          gateway.mode = modeFor(key);
          const before = await f.read();
          const invoke: Invoke = tests[key];
          const request = () => f.run(f.owner, (c) => invoke(c, f.unassigned, gateway.mode));
          const first = await request();
          const once = await f.read();
          if (key === 'enrollGateway') {
            expect(once.gateways).toHaveLength(before.gateways.length + 1);
          } else if (key === 'register') {
            expect(once.cameras).toHaveLength(before.cameras.length + 1);
            expect(once.credentials).toHaveLength(before.credentials.length + 1);
          } else if (key === 'revokeViewerGrant') {
            expect(first).toEqual({ revoked: 1 });
            expect(
              once.grants.find(({ id }) => id === f.unassigned.grantId)?.revokedAt
            ).toBeInstanceOf(Date);
          } else if (key === 'capturePending') {
            expect(first).toEqual({ processed: 1 });
            expect(once.evidence.find(({ id }) => id === f.unassigned.evidenceId)).toMatchObject({
              status: 'FAILED',
              failureReason: 'CAPTURE_WINDOW_ELAPSED',
            });
          } else {
            expect(once).toEqual(before);
          }
          const second = await request();
          expect(second).toEqual(
            key === 'revokeViewerGrant'
              ? { revoked: 0 }
              : key === 'capturePending'
                ? { processed: 0 }
                : first
          );
          expect(await f.read()).toEqual(once);
        }));
    }
    it('authorized grant and setter calls reach their domain writes', () =>
      inDatabase(async (f) => {
        const { branchId, cameraId } = f.unassigned;
        const before = await f.read();
        await f.run(f.owner, (c) => c.issueViewerGrant({ cameraId }));
        await f.run(f.owner, (c) => c.issueLiveViewGrant({ cameraId }));
        await f.run(f.owner, (c) => c.configure({ cameraId, preset: null, enabled: false }));
        await f.run(f.owner, (c) => c.setRetention({ branchId, days: 23 }));
        const after = await f.read();
        expect(after.grants).toHaveLength(before.grants.length + 2);
        expect(after.gateways.find((g) => g.branchId === branchId)?.retentionDays).toBe(23);
        expect(after.cameras.find((c) => c.id === cameraId)?.enabled).toBe(false);
      }));

    for (const key of ['issueViewerGrant', 'issueLiveViewGrant'] as const) {
      it(`${key}: each authorized call creates a fresh grant for the same viewer and camera`, () =>
        inDatabase(async (f) => {
          const [ownBefore, otherBefore] = await f.both();
          let expected = ownBefore;
          for (let attempt = 0; attempt < 2; attempt++) {
            const grant = await f.run(f.restricted, async (c) => tests[key](c, f.assigned));
            const id = 'grantId' in grant ? grant.grantId : grant.id;
            const [ownAfter, otherAfter] = await f.both();
            expect(expected.grants.some((row) => row.id === id)).toBe(false);
            expect(ownAfter.grants.find((row) => row.id === id)).toMatchObject({
              organizationId: f.restricted.organization.id,
              cameraId: f.assigned.cameraId,
              viewerId: f.restricted.id,
              revokedAt: null,
              expiresAt: grant.expiresAt,
            });
            expect({ ...ownAfter, grants: ownAfter.grants.filter((row) => row.id !== id) }).toEqual(
              expected
            );
            expect(otherAfter).toEqual(otherBefore);
            expected = ownAfter;
          }
        }));
    }

    for (const key of ['configure', 'setRetention'] as const) {
      describe(key, () => {
        let once: Awaited<ReturnType<Fixture['read']>>;
        let replay: typeof once;
        beforeAll(() =>
          inDatabase(async (f, tx) => {
            gateway.mode = 'mediamtx';
            const invoke: Invoke = tests[key];
            const request = () => f.run(f.owner, (c) => invoke(c, f.unassigned, gateway.mode));
            const first = await request();
            once = await f.read();
            if (key === 'configure') {
              expect(once.cameras.find(({ id }) => id === f.unassigned.cameraId)).toMatchObject({
                enabled: false,
                preset: null,
                counterEvidence: false,
              });
            } else {
              expect(first).toEqual({ days: 23, gateways: 1 });
              expect(
                once.gateways.find(({ branchId }) => branchId === f.unassigned.branchId)
                  ?.retentionDays
              ).toBe(23);
            }
            await tx.$executeRaw`SELECT pg_sleep(0.02)`;
            expect(await request()).toEqual(first);
            replay = await f.read();
          })
        );
        it('retry preserves the exact domain rows from the first call', () => {
          expect(replay).toEqual(once);
        });
      });
    }
  }
);
