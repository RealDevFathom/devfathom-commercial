/**
 * Closing a shift through the real router meets both rules together: the caller needs the
 * pharmacy:shift-close permission (DEV-958), and the shift cannot close while a refund sent to the
 * payment company is unsettled on its counter (DEV-1073).
 *
 * Real router, real permission engine, real triggers, PostgreSQL as a NOSUPERUSER NOBYPASSRLS
 * role. Skipped unless TEST_DATABASE_URL is set.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomBytes(6).toString('hex');
const org = `org_scpr_${suffix}`;
const branch = `br_scpr_${suffix}`;
const closer = `user_scpr_closer_${suffix}`;
const plain = `user_scpr_plain_${suffix}`;
const manager = `user_scpr_manager_${suffix}`;
const deviceOf = (userId: string) => `device-${userId}`;

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type ShiftCaller = {
  closeShift: (input: {
    branchId: string;
    shiftId: string;
    countedCashMinor: number;
  }) => Promise<{ shiftId: string }>;
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacySalesRouter: typeof import('./pharmacy-sales').pharmacySalesRouter;
let today: Date;

const scopeOf = (actorId: string) => ({ organizationId: org, branchId: branch, actorId });

function context(db: ScopedDb, userId: string) {
  return {
    db,
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-counter'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: userId,
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: org,
      },
    },
    organization: { id: org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
}

function closeAs(userId: string, shiftId: string) {
  return withTenantDb(
    org,
    (db) =>
      (
        pharmacySalesRouter.createCaller(context(db, userId) as never) as unknown as ShiftCaller
      ).closeShift({ branchId: branch, shiftId, countedCashMinor: 0 }),
    { timeout: 60_000, userId }
  );
}

/** The cashier's own drawer and shift on their own counter computer. */
async function openOwnShift(userId: string) {
  const settlement = await import('@/lib/pharmacy/settlement');
  const shifts = await import('@/lib/pharmacy/cash-shifts');
  const drawer = await withTenantDb(org, (db) =>
    settlement.openPharmacyDrawer(db, scopeOf(userId), {
      deviceId: deviceOf(userId),
      businessDate: today,
      openingFloatMinor: 0,
      operatingCashierId: userId,
    })
  );
  const { shift } = await withTenantDb(org, (db) =>
    shifts.openPharmacyCashShift(
      db,
      scopeOf(userId),
      { drawerSessionId: drawer.id, openingFloatMinor: 0 },
      { actorIsManager: false }
    )
  );
  return shift.id;
}

/** A card refund reserved, sent and waiting for a person: unsettled on the cashier's counter. */
async function openProviderRefund(userId: string) {
  const settlement = await import('@/lib/pharmacy/settlement');
  const provider = await import('@/lib/pharmacy/provider-refund');
  const saleId = `sale_scpr_${randomUUID().slice(0, 8)}`;
  const tenderId = `${saleId}-tender`;
  await withTenantDb(org, async (db) => {
    await db.pharmacySale.create({
      data: { id: saleId, branchId: branch, createdByUserId: userId },
    });
    await db.pharmacyTender.create({
      data: {
        id: tenderId,
        saleId,
        branchId: branch,
        actorId: userId,
        deviceId: deviceOf(userId),
        provider: 'QA_PROVIDER',
        providerRef: `charge-${saleId}`,
        type: 'CARD',
        amountMinor: 1000,
        businessDate: today,
      },
    });
  });
  const key = randomUUID();
  const execute = vi.fn(async (input: { operationRef: string }) => ({
    approved: true,
    providerRef: `refund-${input.operationRef}`,
  }));
  await withTenantDb(org, (db) =>
    settlement.refundPharmacyTender(db, scopeOf(userId), {
      originalTenderId: tenderId,
      deviceId: deviceOf(userId),
      businessDate: today,
      amountMinor: 400,
      reason: 'Customer returned the goods',
      idempotencyKey: key,
      adapter: { name: 'QA_PROVIDER', certified: true, execute },
      providerPhase: { kind: 'RESERVE' },
    })
  );
  const attempt = await withTenantDb(org, (db) =>
    db.pharmacyProviderRefundAttempt.findFirstOrThrow({ where: { operationRef: key } })
  );
  await withTenantDb(org, (db) =>
    db.pharmacyProviderRefundAttempt.update({
      where: { id: attempt.id },
      data: { sentAt: new Date() },
    })
  );
  await provider.markProviderRefundNeedsReview(
    {
      run: (work) => withTenantDb(org, work, { userId, timeout: 60_000 }),
    },
    scopeOf(userId),
    attempt.id
  );
  return attempt.id;
}

describeIfDatabase('closing a shift needs the permission and no open provider refund', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    withPlatformDb = scoped.withPlatformDb;
    ({ pharmacySalesRouter } = await import('./pharmacy-sales'));
    const { seedDepartments } = await import('@/lib/test-support/departments');
    const clock = await import('@/lib/pharmacy/business-day-clock');
    const businessDay = await import('@/lib/pharmacy/business-day');

    await withPlatformDb(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         VALUES ($1, $1, 'Shift close', 'Shift close', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
        org
      );
    });
    await withTenantDb(org, async (tx) => {
      await seedDepartments(tx, [org], ['LEADERSHIP']);
      await tx.pharmacyBranch.create({
        data: {
          id: branch,
          code: 'SCPR',
          name: 'Shift close counter',
          addressLine: '1 Road',
          city: 'Lahore',
          provinceCode: 'PB',
          cashShiftsEnabled: true,
        },
      });
      const grants: Record<string, string[]> = {
        [closer]: ['pharmacy:counter', 'pharmacy:shift-close'],
        [plain]: ['pharmacy:counter'],
        [manager]: ['pharmacy:manage', 'pharmacy:shift-close'],
      };
      for (const [userId, capabilities] of Object.entries(grants)) {
        await tx.organizationRole.create({
          data: {
            id: `role_${userId}`,
            key: `role_${userId}`,
            name: userId,
            permissions: {
              create: capabilities.map((capability) => ({ capability, effect: 'ALLOW' as const })),
            },
          },
        });
        await tx.user.create({
          data: {
            id: userId,
            name: userId,
            email: `${userId}@example.test`,
            department: 'LEADERSHIP',
            title: 'Counter',
            organizationRoleId: `role_${userId}`,
          },
        });
        await tx.pharmacyBranchAssignment.create({ data: { userId, branchId: branch } });
      }
    });
    today = await withTenantDb(org, async (db) =>
      businessDay.pharmacyBusinessDate(await clock.readPharmacyDayClock(db, scopeOf(manager)))
    );
  }, 120_000);

  it('refuses a person without the permission, whatever the counter holds', async () => {
    const shiftId = await openOwnShift(plain);
    await expect(closeAs(plain, shiftId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have permission to close a shift.',
    });
    // The refusal changed nothing: the shift is still open.
    const row = await withTenantDb(org, (db) =>
      db.pharmacyCashShift.findUniqueOrThrow({ where: { id: shiftId } })
    );
    expect(row.status).toBe('OPEN');
  });

  it('refuses a person with the permission while a provider refund is open, then closes once it is settled', async () => {
    const shiftId = await openOwnShift(closer);
    const attemptId = await openProviderRefund(closer);

    await expect(closeAs(closer, shiftId)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'PROVIDER_REFUND_OPEN',
    });
    const stillOpen = await withTenantDb(org, (db) =>
      db.pharmacyCashShift.findUniqueOrThrow({ where: { id: shiftId } })
    );
    expect(stillOpen.status).toBe('OPEN');

    // A manager settles the refund the audited way; the cashier then closes the shift.
    const review = await import('@/lib/pharmacy/provider-refund-review');
    await withTenantDb(org, (db) =>
      review.resolveProviderRefundReview(db, scopeOf(manager), {
        decision: 'RELEASE',
        attemptId,
        note: 'The payment company confirmed nothing was refunded',
      })
    );
    await expect(closeAs(closer, shiftId)).resolves.toMatchObject({ shiftId });
    const closed = await withTenantDb(org, (db) =>
      db.pharmacyCashShift.findUniqueOrThrow({ where: { id: shiftId } })
    );
    expect(closed.status).toBe('CLOSED');
  });

  it('asks for the permission before it looks at the open refund', async () => {
    // The same person without the permission, with a refund open on their counter: the refusal
    // is the permission, not the refund.
    const shiftId = await openOwnShift(manager).catch(() => null);
    expect(shiftId).not.toBeNull();
    const attemptId = await openProviderRefund(manager);
    expect(attemptId).toBeTruthy();
    await withTenantDb(org, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: manager,
          capability: 'pharmacy:shift-close',
          effect: 'DENY',
          reason: 'Test: the explicit refusal wins',
        },
      })
    );
    await expect(closeAs(manager, shiftId!)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have permission to close a shift.',
    });
  });
});
