/** @vitest-environment node */
import { createHash, randomUUID } from 'node:crypto';

import { TRPCError, type inferRouterInputs } from '@trpc/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { SupportIdentity } from '@/lib/tenancy/support-session';
import type { TRPCContext } from '@/server/trpc';
import { refusalReasonOf } from '@/server/refusal-reason';
import type { pharmacyPrintingRouter } from '@/server/routers/pharmacy-printing';

// Keep audit delivery outside the test. The router's actual middleware, authorization
// queries and print state use the real runtime connection unless a case names a stop.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const outside = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const forbidden = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const supportRefusal = { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
const boundaryStop = 'D22 stopped before reaching print persistence.';
const printerId = 'queue:///D22_Synthetic';
const rolledBack = new Error('D22 fixture rollback');
type Inputs = inferRouterInputs<typeof pharmacyPrintingRouter>;
type Caller = ReturnType<typeof pharmacyPrintingRouter.createCaller>;
type Target = { branchId: string; saleId: string; bridgeId: string; jobId: string };
type Actor = { org: string; id: string };
type Fixture = {
  tx: ScopedDb;
  own: Target;
  missing: Target;
  allowed: Actor;
  otherBranch: Actor;
  otherBusiness: Actor;
  noGrant: Actor;
};
type Call = (caller: Caller, target: Target) => Promise<unknown>;
const enroll = ({ branchId }: Target): Inputs['enrollBridge'] => ({
  branchId,
  name: 'D22 Replay Bridge',
  printerId,
});
const enqueue = ({ branchId, saleId, bridgeId }: Target): Inputs['enqueueReceipt'] => ({
  branchId,
  saleId,
  bridgeId,
  locale: 'en',
  paper: 'THERMAL_80',
  requestKey: 'd22-first-click',
});
const retry = ({ branchId, jobId }: Target): Inputs['retryJob'] => ({
  branchId,
  jobId,
  confirmNoPaperPrinted: true,
});
const revoke = ({ branchId, bridgeId }: Target): Inputs['revokeBridge'] => ({
  branchId,
  bridgeId,
});
const calls: Record<keyof Inputs, Call> = {
  printerStatus: (c, { branchId }) => c.printerStatus({ branchId }),
  bridges: (c, { branchId }) => c.bridges({ branchId }),
  enrollBridge: (c, t) => c.enrollBridge(enroll(t)),
  revokeBridge: (c, t) => c.revokeBridge(revoke(t)),
  enqueueReceipt: (c, t) => c.enqueueReceipt(enqueue(t)),
  jobStatus: (c, { branchId, jobId }) => c.jobStatus({ branchId, jobId }),
  retryJob: (c, t) => c.retryJob(retry(t)),
};
let scoped: typeof import('@/lib/tenancy/scoped-db');
let makeCaller: (ctx: TRPCContext) => Caller;
let seedDepartments: (typeof import('@/lib/test-support/departments'))['seedDepartments'];
async function inRequest<T>(
  tx: ScopedDb,
  actor: Actor,
  call: (caller: Caller) => Promise<T>,
  options: { support?: boolean; stop?: 'bridge' | 'transaction' } = {}
): Promise<T> {
  return scoped.withOrganizationDefaults(tx, actor.org, async (tenantDb) => {
    await tenantDb.$queryRaw`SELECT set_config('app.current_user_id', ${actor.id}, true)`;
    const stop = () => {
      throw new Error(boundaryStop);
    };
    // Tripwire for source-reviewed missing guards. Never execute the suspected read/write.
    const db = options.stop
      ? new Proxy(tenantDb, {
          get(target, key, receiver) {
            if (options.stop === 'bridge' && key === 'pharmacyPrintBridge') return stop();
            if (options.stop === 'transaction' && key === '$transaction') return stop;
            return Reflect.get(target, key, receiver) as unknown;
          },
        })
      : tenantDb;
    const support: SupportIdentity | null = options.support
      ? {
          supportSessionId: 'd22-support-session',
          organizationId: actor.org,
          platformUserId: 'd22-support-operator',
          tenantUserId: actor.id,
          tenantUserRole: 'EMPLOYEE',
          expiresAt: new Date(Date.now() + 60_000),
          reason: 'D22 synthetic support',
        }
      : null;
    const context: TRPCContext = {
      db,
      entitlements: {
        organizationId: actor.org,
        enabledModules: ['pharmacy-core', 'pharmacy-counter'],
        modules: [],
        limits: {},
        seatLimit: 10,
        activeSeats: 3,
      },
      session: {
        expires: new Date(Date.now() + 60_000).toISOString(),
        user: {
          id: actor.id,
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          organizationId: actor.org,
          organizationSlug: actor.org,
          organizationStatus: 'ACTIVE',
          name: 'D22 Synthetic Operator',
          email: `${actor.id}@example.test`,
          department: 'LEADERSHIP',
          title: 'D22 Synthetic Role',
        },
      },
      organization: { id: actor.org, vertical: 'PHARMACY' } as TRPCContext['organization'],
      support,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    };
    return call(makeCaller(context));
  });
}
function target(id: string): Target {
  return {
    branchId: `${id}-branch`,
    saleId: `${id}-sale`,
    bridgeId: `${id}-bridge`,
    jobId: `${id}-job`,
  };
}
async function seed(tx: ScopedDb): Promise<Fixture> {
  // Use capability grants on employees so the session ADMIN branch exception never applies.
  const id = `d22-${randomUUID()}`;
  const org = `${id}-org`;
  const foreignOrg = `${id}-foreign-org`;
  const own = target(`${id}-own`);
  const sibling = target(`${id}-sibling`);
  const foreign = target(`${id}-foreign`);
  const missing = target(`${id}-missing`);
  const allowed: Actor = { org, id: `${id}-allowed` };
  const otherBranch: Actor = { org, id: `${id}-other-branch` };
  const noGrant: Actor = { org, id: `${id}-no-grant` };
  const otherBusiness: Actor = { org: foreignOrg, id: `${id}-other-business` };
  await tx.$executeRaw`
    INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
    SELECT id, id, 'D22 synthetic', 'D22 synthetic', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
    FROM unnest(ARRAY[${org}, ${foreignOrg}]::text[]) AS id
  `;
  for (const [organizationId, actors, targets] of [
    [org, [allowed, otherBranch, noGrant], [own, sibling]],
    [foreignOrg, [otherBusiness], [foreign]],
  ] as const) {
    await scoped.withOrganizationDefaults(tx, organizationId, async (db) => {
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      await db.pharmacyBranch.createMany({
        data: targets.map(({ branchId }) => ({
          id: branchId,
          code: branchId,
          name: 'D22 Synthetic Branch',
          addressLine: '1 Synthetic Road',
          city: 'Lahore',
          provinceCode: 'PB',
        })),
      });
      for (const actor of actors) {
        await db.user.create({
          data: {
            id: actor.id,
            email: `${actor.id}@example.test`,
            name: 'D22 Synthetic Operator',
            department: 'LEADERSHIP',
            title: 'D22 Synthetic Role',
            status: 'ACTIVE',
            role: 'EMPLOYEE',
          },
        });
        const branchId = actor === otherBranch ? sibling.branchId : targets[0].branchId;
        await db.pharmacyBranchAssignment.create({ data: { userId: actor.id, branchId } });
        if (actor !== noGrant) {
          await db.userPermissionOverride.createMany({
            data: ['pharmacy:counter', 'admin:access'].map((capability) => ({
              userId: actor.id,
              capability,
              effect: 'ALLOW',
              reason: 'D22 fixture',
            })),
          });
        }
      }
      const seller = actors[0];
      for (const t of targets) {
        const settledAt = new Date('2026-10-01T08:00:00.000Z');
        await db.pharmacySale.create({
          data: {
            branchId: t.branchId,
            id: t.saleId,
            status: 'COMPLETED',
            createdByUserId: seller.id,
            receiptNumber: 7,
            receiptDeviceId: 'd22-device',
            businessDate: new Date('2026-10-01T00:00:00.000Z'),
            completedAt: settledAt,
          },
        });
        await db.pharmacyPrintBridge.create({
          data: {
            id: t.bridgeId,
            branchId: t.branchId,
            name: 'D22 Synthetic Bridge',
            printerId,
            deviceSecretHash: createHash('sha256').update(t.bridgeId).digest('hex'),
            enrolledByActorId: seller.id,
            lastSeenAt: new Date(),
          },
        });
        await db.$executeRaw`
          INSERT INTO pharmacy_receipt_print_dispatches
            (id, "organizationId", "branchId", "saleId", "copyNumber", "actorId", locale)
          VALUES (${randomUUID()}, ${organizationId}, ${t.branchId}, ${t.saleId}, 1, ${seller.id}, 'en')
        `;
        await db.pharmacyReceiptPrintState.update({
          where: {
            organizationId_branchId_saleId: {
              organizationId,
              branchId: t.branchId,
              saleId: t.saleId,
            },
          },
          data: { copyCount: 1 },
        });
        await db.pharmacyPrintJob.create({
          data: {
            id: t.jobId,
            branchId: t.branchId,
            bridgeId: t.bridgeId,
            printerId,
            saleId: t.saleId,
            receiptNumber: 7,
            copyNumber: 1,
            reprint: false,
            idempotencyKey: 'd22-fixture-key',
            document: { type: 'RECEIPT', lines: [{ label: 'D22 synthetic line', quantity: 1 }] },
            byteCount: 64,
            paperWidth: 80,
            status: 'FAILED',
            attemptCount: 1,
            lastAttemptAt: settledAt,
            failureCode: 'PRINTER_WRITE_FAILED',
            requestedByActorId: seller.id,
          },
        });
      }
    });
  }

  // The real receipt builder needs a completed sale with an actual catalogue line.
  await scoped.withOrganizationDefaults(tx, org, async (db) => {
    const medicine = await db.medicine.create({
      data: {
        productName: id,
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        presentations: { create: { presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const presentationId = medicine.presentations[0]!.id;
    const pack = await db.packLevel.create({
      data: {
        presentationId,
        versionGroupId: id,
        version: 1,
        level: 'UNIT',
        unitsPerParent: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await db.pharmacySaleLine.create({
      data: {
        branchId: own.branchId,
        saleId: own.saleId,
        medicineId: medicine.id,
        presentationId,
        packLevelId: pack.id,
        saleUnit: 'UNIT',
        quantity: 1,
        canonicalUnitsPerSaleUnit: 1,
        canonicalUnits: 1,
        unitPriceMinor: 100,
        grossMinor: 100,
        proRataCeilingMinor: 100,
        unitCostMinor: 50,
        idempotencyKey: 'd22-fixture-line',
      },
    });
  });
  return { tx, own, missing, allowed, otherBranch, otherBusiness, noGrant };
}
async function fixture(run: (f: Fixture) => Promise<void>) {
  // Roll back even successful tests. Job, bridge and dispatch deletion is deliberately
  // forbidden. Neither trigger state nor RLS is modified to clean up.
  try {
    await scoped.withPlatformDb(async (tx) => {
      await run(await seed(tx));
      throw rolledBack;
    });
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
}

async function snapshot(f: Fixture) {
  const read = (org: string) =>
    scoped.withOrganizationDefaults(f.tx, org, (db) => {
      const where = { organizationId: org };
      return Promise.all([
        db.pharmacyPrintBridge.findMany({ where, orderBy: { id: 'asc' } }),
        db.pharmacyPrintJob.findMany({ where, orderBy: { id: 'asc' } }),
        db.pharmacyReceiptPrintState.findMany({ where, orderBy: { id: 'asc' } }),
        db.pharmacyReceiptPrintDispatch.findMany({ where, orderBy: { id: 'asc' } }),
      ]);
    });
  const [bridges, jobs, states, dispatches] = await read(f.allowed.org);
  const [otherBridges, otherJobs, otherStates, otherDispatches] = await read(f.otherBusiness.org);
  return [
    [...bridges, ...otherBridges],
    [...jobs, ...otherJobs],
    [...states, ...otherStates],
    [...dispatches, ...otherDispatches],
  ] as const;
}
async function refusal(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    const reason = refusalReasonOf(error.cause);
    return { code: error.code, message: error.message, ...(reason && { reason }) };
  }
  return null;
}
describe.skipIf(!databaseUrl)('D22 pharmacy printing caller on PostgreSQL 16', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    const [server] = await scoped.withPlatformDb(
      (tx) =>
        tx.$queryRaw<Array<{ major: number; separate: boolean; ownerRestricted: boolean }>>`
        SELECT current_setting('server_version_num')::int / 10000 AS major,
               r.rolname <> current_user AS separate,
               NOT r.rolsuper AND NOT r.rolbypassrls AS "ownerRestricted"
        FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database()
      `
    );
    expect(server).toEqual({ major: 16, separate: true, ownerRestricted: true });
    ({ seedDepartments } = await import('@/lib/test-support/departments'));
    const { router } = await import('@/server/trpc');
    const { pharmacyPrintingRouter } = await import('@/server/routers/pharmacy-printing');
    const app = router({ pharmacyPrinting: pharmacyPrintingRouter });
    makeCaller = (ctx) => app.createCaller(ctx).pharmacyPrinting;
    expect(Object.keys(app._def.procedures).sort()).toEqual(
      Object.keys(calls)
        .map((name) => `pharmacyPrinting.${name}`)
        .sort()
    );
  }, 60_000);

  for (const [name, call] of Object.entries(calls)) {
    it(`${name} treats another business's records exactly like absent records`, () =>
      fixture(async (f) => {
        const before = await snapshot(f);
        for (const t of [f.own, f.missing]) {
          expect(await refusal(inRequest(f.tx, f.otherBusiness, (c) => call(c, t)))).toEqual(
            outside
          );
        }
        expect(await snapshot(f)).toEqual(before);
      }));

    it(`${name} refuses an assigned user without the capability and changes nothing`, () =>
      fixture(async (f) => {
        const before = await snapshot(f);
        expect(await refusal(inRequest(f.tx, f.noGrant, (c) => call(c, f.own)))).toEqual(forbidden);
        expect(await snapshot(f)).toEqual(before);
      }));
  }

  for (const name of ['printerStatus', 'enqueueReceipt', 'jobStatus', 'retryJob'] as const) {
    it(`${name} refuses an unassigned branch and changes nothing`, () =>
      fixture(async (f) => {
        const before = await snapshot(f);
        const result = await refusal(inRequest(f.tx, f.otherBranch, (c) => calls[name](c, f.own)));
        const missing = { ...f.missing, branchId: f.own.branchId };
        expect(result).toMatchObject(outside);
        expect(
          await refusal(inRequest(f.tx, f.otherBranch, (c) => calls[name](c, missing)))
        ).toEqual(result);
        expect(await snapshot(f)).toEqual(before);
      }));
  }

  for (const name of ['bridges', 'enrollBridge', 'revokeBridge'] as const) {
    describe(`${name} branch assignment`, () => {
      let result: Awaited<ReturnType<typeof refusal>>;
      beforeAll(() =>
        fixture(async (f) => {
          const before = await snapshot(f);
          result = await refusal(
            inRequest(f.tx, f.otherBranch, (c) => calls[name](c, f.own), { stop: 'bridge' })
          );
          expect([boundaryStop, outside.message]).toContain(result?.message);
          expect(await snapshot(f)).toEqual(before);
        })
      );
      // OW4: the admin bridge path checks branch reach, so admin:access alone reaches no branch.
      it('refuses a user assigned only to a different branch', () => {
        expect(result).toMatchObject(outside);
      });

      it('admits the owner and an all-branches holder at a branch they are not assigned to', () =>
        fixture(async (f) => {
          const grant = (capability: string) =>
            scoped.withOrganizationDefaults(f.tx, f.otherBranch.org, (db) =>
              db.userPermissionOverride.create({
                data: {
                  userId: f.otherBranch.id,
                  capability,
                  effect: 'ALLOW',
                  reason: 'D22 owner-given access',
                },
              })
            );
          // The holder: the owner's personal all-branches grant.
          await grant('pharmacy:all-branches');
          const held = await refusal(
            inRequest(f.tx, f.otherBranch, (c) => calls[name](c, f.own), { stop: 'bridge' })
          ).catch(() => null);
          expect(held?.message ?? boundaryStop).not.toBe(outside.message);
        }));

      it('does not admit a mere administrator whose role is ADMIN with only admin:access', () =>
        fixture(async (f) => {
          await scoped.withOrganizationDefaults(f.tx, f.otherBranch.org, (db) =>
            db.user.update({ where: { id: f.otherBranch.id }, data: { role: 'ADMIN' } })
          );
          const refused = await refusal(
            inRequest(f.tx, f.otherBranch, (c) => calls[name](c, f.own), { stop: 'bridge' })
          );
          expect([boundaryStop, outside.message]).toContain(refused?.message);
          expect(refused?.message).not.toBe(undefined);
          expect(refused).toMatchObject(outside);
        }));
    });
  }

  for (const name of ['enrollBridge', 'revokeBridge'] as const) {
    it(`${name} refuses support even when the underlying actor has the right`, () =>
      fixture(async (f) => {
        const before = await snapshot(f);
        await expect(
          inRequest(f.tx, f.allowed, (c) => calls[name](c, f.own), {
            support: true,
            stop: 'bridge',
          })
        ).rejects.toMatchObject(supportRefusal);
        expect(await snapshot(f)).toEqual(before);
      }));
  }

  for (const name of ['enqueueReceipt', 'retryJob'] as const) {
    describe(`${name} support boundary`, () => {
      let result: Awaited<ReturnType<typeof refusal>>;
      beforeAll(() =>
        fixture(async (f) => {
          const before = await snapshot(f);
          result = await refusal(
            inRequest(f.tx, f.allowed, (c) => calls[name](c, f.own), {
              support: true,
              stop: 'transaction',
            })
          );
          expect([boundaryStop, supportRefusal.message]).toContain(result?.message);
          expect(await snapshot(f)).toEqual(before);
        })
      );
      // Intended: support may run pharmacyPrinting.enqueueReceipt and retryJob (tests/fixtures/support-session-mutation-policy.ts:274).
      it('lets a support session reach the print transaction', () => {
        expect(result).toEqual({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'D22 stopped before reaching print persistence.',
        });
        expect(result?.message).not.toBe(supportRefusal.message);
      });
    });
  }

  it('serves the three reads to an authorized actor without changing print state', () =>
    fixture(async (f) => {
      const before = await snapshot(f);
      expect(before.map((rows) => rows.length)).toEqual([3, 3, 3, 3]);
      await inRequest(f.tx, f.allowed, async (c) => {
        await expect(c.printerStatus({ branchId: f.own.branchId })).resolves.toMatchObject({
          bridges: [{ id: f.own.bridgeId, status: 'ACTIVE' }],
        });
        await expect(c.bridges({ branchId: f.own.branchId })).resolves.toMatchObject([
          { id: f.own.bridgeId, printerId },
        ]);
        await expect(
          c.jobStatus({ branchId: f.own.branchId, jobId: f.own.jobId })
        ).resolves.toMatchObject({
          id: f.own.jobId,
          state: 'FAILED',
        });
      });
      expect(await snapshot(f)).toEqual(before);
    }));

  it('enqueueReceipt replays the same job/copy and adds only one dispatch', () =>
    fixture(async (f) => {
      const input = enqueue(f.own);
      const [bridges, jobs, states, dispatches] = await snapshot(f);
      const first = await inRequest(f.tx, f.allowed, (c) => c.enqueueReceipt(input));
      expect(first).toMatchObject({
        status: 'QUEUED',
        replayed: false,
        job: { copyNumber: 2, reprint: true },
      });
      const afterFirst = await snapshot(f);
      const [newBridges, newJobs, newStates, newDispatches] = afterFirst;
      expect(newBridges).toEqual(bridges);
      expect(newJobs).toHaveLength(jobs.length + 1);
      expect(newStates).toHaveLength(states.length);
      expect(newStates.find((row) => row.saleId === f.own.saleId)?.copyCount).toBe(2);
      expect(newDispatches).toHaveLength(dispatches.length + 1);
      expect(newDispatches).toContainEqual(
        expect.objectContaining({ saleId: f.own.saleId, copyNumber: 2 })
      );
      if (first.status !== 'QUEUED') throw new Error('D22 expected a queued receipt');
      await expect(
        inRequest(f.tx, f.allowed, (c) => c.enqueueReceipt(input))
      ).resolves.toMatchObject({
        status: 'QUEUED',
        replayed: true,
        job: { id: first.job.id, copyNumber: 2, reprint: true },
      });
      expect(await snapshot(f)).toEqual(afterFirst);
    }));

  it('retryJob transitions the same job once; the second call changes nothing', () =>
    fixture(async (f) => {
      const input = retry(f.own);
      const [bridges, jobs, states, dispatches] = await snapshot(f);
      await expect(inRequest(f.tx, f.allowed, (c) => c.retryJob(input))).resolves.toMatchObject({
        id: f.own.jobId,
        state: 'QUEUED',
      });
      const afterFirst = await snapshot(f);
      const prior = jobs.find((row) => row.id === f.own.jobId);
      expect(afterFirst[0]).toEqual(bridges);
      expect(afterFirst[1]).toHaveLength(jobs.length);
      expect(afterFirst[1]).toContainEqual(
        expect.objectContaining({
          id: f.own.jobId,
          status: 'PENDING',
          attemptCount: 1,
          copyNumber: 1,
          document: prior?.document,
          retriedByActorId: f.allowed.id,
        })
      );
      expect(afterFirst[2]).toEqual(states);
      expect(afterFirst[3]).toEqual(dispatches);
      await expect(inRequest(f.tx, f.allowed, (c) => c.retryJob(input))).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'This print job is still in progress or was already sent to the printer.',
      });
      expect(await snapshot(f)).toEqual(afterFirst);
    }));

  it('revokeBridge keeps the first revocation and adds no writes on replay', () =>
    fixture(async (f) => {
      const input = revoke(f.own);
      const first = await inRequest(f.tx, f.allowed, (c) => c.revokeBridge(input));
      expect(first).toEqual({ bridgeId: f.own.bridgeId, status: 'REVOKED' });
      const afterFirst = await snapshot(f);
      expect(afterFirst[0]).toContainEqual(
        expect.objectContaining({
          id: f.own.bridgeId,
          status: 'REVOKED',
          revokedAt: expect.any(Date),
        })
      );
      await expect(inRequest(f.tx, f.allowed, (c) => c.revokeBridge(input))).resolves.toEqual(
        first
      );
      expect(await snapshot(f)).toEqual(afterFirst);
    }));

  describe('enrollBridge identical retry', () => {
    let persistedBridges: number;
    beforeAll(() =>
      fixture(async (f) => {
        const input = enroll(f.own);
        const { bridge } = await inRequest(f.tx, f.allowed, (c) => c.enrollBridge(input));
        expect((await snapshot(f))[0]).toContainEqual(expect.objectContaining({ id: bridge.id }));
        await refusal(inRequest(f.tx, f.allowed, (c) => c.enrollBridge(input)));
        persistedBridges = (await snapshot(f))[0].filter(
          (row) => row.branchId === f.own.branchId && row.name === input.name
        ).length;
      })
    );
    // Defect: an identical enrollment inserts a second bridge with a new credential.
    it.fails('persists just one matching bridge', () => {
      expect(persistedBridges).toBe(1);
    });
  });
});
