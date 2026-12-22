/**
 * DEV-1073: the manager's refund review through the real router. Who may list, check again and
 * settle a refund that did not finish: a manager at the branch, never a cashier, never a person
 * from another branch, never someone whose permission is explicitly denied, and never across
 * organisations. Also: a settled refund stays settled, and a repeat answers with the first result.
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
const org = `org_ppr_${suffix}`;
const otherOrg = `org_ppo_${suffix}`;
const branchA = `br_ppr_a_${suffix}`;
const branchB = `br_ppr_b_${suffix}`;
const branchC = `br_ppo_c_${suffix}`;
const manager = `user_ppr_manager_${suffix}`;
const cashier = `user_ppr_cashier_${suffix}`;
const elsewhere = `user_ppr_elsewhere_${suffix}`;
const denied = `user_ppr_denied_${suffix}`;
const secondManager = `user_ppr_manager2_${suffix}`;
const strangerManager = `user_ppo_manager_${suffix}`;
const deviceOf = (userId: string) => `device-${userId}`;

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type Caller = {
  open: (input: { branchId: string }) => Promise<
    {
      id: string;
      amountMinor: number;
      needsReview: boolean;
      statusText: string;
      note: string | null;
      providerApproved: boolean;
      tenderLabel: string;
      providerName: string;
      receiptNumber: number | null;
    }[]
  >;
  recheck: (input: { branchId: string; attemptId: string }) => Promise<{ outcome: string }>;
  resolve: (
    input:
      | { decision: 'RELEASE'; branchId: string; attemptId: string; note: string }
      | {
          decision: 'BOOK';
          branchId: string;
          attemptId: string;
          note: string;
          providerRef: string;
          deviceId: string;
        }
  ) => Promise<{ outcome: string; replayed: boolean; refundId?: string }>;
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacyProviderRefundsRouter: typeof import('./pharmacy-provider-refunds').pharmacyProviderRefundsRouter;
let today: Date;

const scopeOf = (organizationId: string, branchId: string, actorId: string) => ({
  organizationId,
  branchId,
  actorId,
});

function context(
  db: ScopedDb,
  organizationId: string,
  userId: string,
  enabledModules = ['pharmacy-counter', 'pharmacy-finance']
) {
  return {
    db,
    entitlements: {
      organizationId,
      enabledModules,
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
        organizationId,
      },
    },
    organization: { id: organizationId, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
}

/** Runs one call as a person, in their own organization's tenant transaction. */
function as<T>(
  userId: string,
  call: (caller: Caller) => Promise<T>,
  options: { organizationId?: string; enabledModules?: string[] } = {}
) {
  const organizationId = options.organizationId ?? org;
  return withTenantDb(
    organizationId,
    (db) =>
      call(
        pharmacyProviderRefundsRouter.createCaller(
          context(db, organizationId, userId, options.enabledModules) as never
        ) as unknown as Caller
      ),
    { timeout: 60_000, userId }
  );
}

/**
 * A card refund reserved and sent. `waiting` leaves it where the provider has not answered;
 * otherwise it is sent to a person, as an unanswered provider ends.
 */
async function openAttempt(
  organizationId: string,
  branchId: string,
  userId: string,
  options: { waiting?: boolean; providerRef?: string } = {}
) {
  const settlement = await import('@/lib/pharmacy/settlement');
  const provider = await import('@/lib/pharmacy/provider-refund');
  const saleId = `sale_ppr_${randomUUID().slice(0, 8)}`;
  const tenderId = `${saleId}-tender`;
  await withTenantDb(organizationId, async (db) => {
    await db.pharmacySale.create({
      data: { id: saleId, branchId, createdByUserId: userId },
    });
    await db.pharmacyTender.create({
      data: {
        id: tenderId,
        saleId,
        branchId,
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
  await withTenantDb(organizationId, (db) =>
    settlement.refundPharmacyTender(db, scopeOf(organizationId, branchId, userId), {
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
  const attempt = await withTenantDb(organizationId, (db) =>
    db.pharmacyProviderRefundAttempt.findFirstOrThrow({ where: { operationRef: key } })
  );
  await withTenantDb(organizationId, (db) =>
    db.pharmacyProviderRefundAttempt.update({
      where: { id: attempt.id },
      data: { sentAt: new Date() },
    })
  );
  if (!options.waiting)
    await provider.markProviderRefundNeedsReview(
      { run: (work) => withTenantDb(organizationId, work, { userId, timeout: 60_000 }) },
      scopeOf(organizationId, branchId, userId),
      attempt.id
    );
  if (options.providerRef)
    await withTenantDb(organizationId, (db) =>
      db.pharmacyProviderRefundAttempt.update({
        where: { id: attempt.id },
        data: { providerRef: options.providerRef },
      })
    );
  return { attemptId: attempt.id, tenderId };
}

const attemptRow = (organizationId: string, id: string) =>
  withTenantDb(organizationId, (db) =>
    db.pharmacyProviderRefundAttempt.findUniqueOrThrow({ where: { id } })
  );

describeIfDatabase('provider refund review through the router', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    withPlatformDb = scoped.withPlatformDb;
    ({ pharmacyProviderRefundsRouter } = await import('./pharmacy-provider-refunds'));
    const { seedDepartments } = await import('@/lib/test-support/departments');
    const clock = await import('@/lib/pharmacy/business-day-clock');
    const businessDay = await import('@/lib/pharmacy/business-day');

    await withPlatformDb(async (tx) => {
      for (const id of [org, otherOrg])
        await tx.$executeRawUnsafe(
          `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
           VALUES ($1, $1, 'Refund review', 'Refund review', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
          id
        );
    });
    const people: [string, string, string, string[], string][] = [
      // organization, user, branch, permissions, label
      [org, manager, branchA, ['pharmacy:counter', 'pharmacy:manage'], 'manager'],
      [org, cashier, branchA, ['pharmacy:counter'], 'cashier'],
      [org, elsewhere, branchB, ['pharmacy:counter', 'pharmacy:manage'], 'other branch'],
      [org, denied, branchA, ['pharmacy:counter', 'pharmacy:manage'], 'denied'],
      [org, secondManager, branchA, ['pharmacy:counter', 'pharmacy:manage'], 'second manager'],
      [otherOrg, strangerManager, branchC, ['pharmacy:counter', 'pharmacy:manage'], 'other org'],
    ];
    for (const [organizationId, branches] of [
      [org, [branchA, branchB]],
      [otherOrg, [branchC]],
    ] as const) {
      await withTenantDb(organizationId, async (tx) => {
        await seedDepartments(tx, [organizationId], ['LEADERSHIP']);
        for (const [index, id] of branches.entries())
          await tx.pharmacyBranch.create({
            data: {
              id,
              code: `PPR${index}`,
              name: `Refund branch ${index}`,
              addressLine: '1 Road',
              city: 'Lahore',
              provinceCode: 'PB',
            },
          });
      });
    }
    for (const [organizationId, userId, branchId, capabilities] of people) {
      await withTenantDb(organizationId, async (tx) => {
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
        await tx.pharmacyBranchAssignment.create({ data: { userId, branchId } });
      });
    }
    // An explicit refusal beats the role's grant.
    await withTenantDb(org, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: denied,
          capability: 'pharmacy:manage',
          effect: 'DENY',
          reason: 'Test: the explicit refusal wins',
        },
      })
    );
    today = await withTenantDb(org, async (db) =>
      businessDay.pharmacyBusinessDate(
        await clock.readPharmacyDayClock(db, scopeOf(org, branchA, manager))
      )
    );
  }, 120_000);

  describe('open: who sees which refunds', () => {
    it("lists this branch's unsettled refunds in plain words and nothing from another branch or organisation", async () => {
      const mine = await openAttempt(org, branchA, cashier);
      const waiting = await openAttempt(org, branchA, cashier, { waiting: true });
      const sameOrgOtherBranch = await openAttempt(org, branchB, elsewhere);
      const otherOrgAttempt = await openAttempt(otherOrg, branchC, strangerManager);

      const rows = await as(manager, (c) => c.open({ branchId: branchA }));
      const ids = rows.map((row) => row.id);
      expect(ids).toEqual(expect.arrayContaining([mine.attemptId, waiting.attemptId]));
      expect(ids).not.toContain(sameOrgOtherBranch.attemptId);
      expect(ids).not.toContain(otherOrgAttempt.attemptId);

      const review = rows.find((row) => row.id === mine.attemptId)!;
      expect(review).toMatchObject({
        amountMinor: 400,
        needsReview: true,
        statusText: 'Needs a person to check',
        tenderLabel: 'Card',
        providerName: 'Qa Provider',
        providerApproved: false,
      });
      expect(rows.find((row) => row.id === waiting.attemptId)).toMatchObject({
        needsReview: false,
        statusText: 'Refund sent, waiting for the payment provider',
      });
      // Staff never see a code or the provider's own text.
      expect(JSON.stringify(rows)).not.toMatch(/NEEDS_REVIEW|PENDING|UNKNOWN|QA_PROVIDER|refund-/);
      // The other organisation's manager sees only their own organisation's refund.
      const theirs = await as(strangerManager, (c) => c.open({ branchId: branchC }), {
        organizationId: otherOrg,
      });
      expect(theirs.map((row) => row.id)).toEqual([otherOrgAttempt.attemptId]);
    });

    it('stops listing a refund once it is settled', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      await as(manager, (c) =>
        c.resolve({
          decision: 'RELEASE',
          branchId: branchA,
          attemptId,
          note: 'The payment company confirmed nothing was refunded',
        })
      );
      const rows = await as(manager, (c) => c.open({ branchId: branchA }));
      expect(rows.map((row) => row.id)).not.toContain(attemptId);
    });

    it.each([
      ['a cashier without the manager permission', cashier, branchA],
      ['a manager of another branch', elsewhere, branchA],
      ['a person whose manager permission is explicitly denied', denied, branchA],
    ])('refuses %s', async (_label, userId, branchId) => {
      await expect(as(userId, (c) => c.open({ branchId }))).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    it('refuses a branch of another organisation, and a workspace without finance', async () => {
      // Another organisation's branch is refused with this exact answer, not merely "an error".
      await expect(as(manager, (c) => c.open({ branchId: branchC }))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your scope.',
      });
      await expect(
        as(manager, (c) => c.open({ branchId: branchA }), {
          enabledModules: ['pharmacy-counter'],
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  describe('recheck', () => {
    it('lets a manager check a refund again: a refund the provider cannot answer goes to a person, and the manager is recorded', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier, { waiting: true });
      await expect(
        as(manager, (c) => c.recheck({ branchId: branchA, attemptId }))
      ).resolves.toEqual({ outcome: 'NEEDS_REVIEW' });
      const row = await attemptRow(org, attemptId);
      expect(row.status).toBe('NEEDS_REVIEW');
      expect(row.recheckedById).toBe(manager);
      // The refund stays the cashier's own.
      expect(row.actorId).toBe(cashier);
    });

    it('answers a repeat with no change', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      const first = await as(manager, (c) => c.recheck({ branchId: branchA, attemptId }));
      const second = await as(manager, (c) => c.recheck({ branchId: branchA, attemptId }));
      expect(first).toEqual({ outcome: 'UNCHANGED' });
      expect(second).toEqual({ outcome: 'UNCHANGED' });
      expect((await attemptRow(org, attemptId)).status).toBe('NEEDS_REVIEW');
    });

    it('leaves a refund that is already settled as it is', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      await as(manager, (c) =>
        c.resolve({
          decision: 'RELEASE',
          branchId: branchA,
          attemptId,
          note: 'The payment company confirmed nothing was refunded',
        })
      );
      await expect(
        as(manager, (c) => c.recheck({ branchId: branchA, attemptId }))
      ).resolves.toEqual({ outcome: 'UNCHANGED' });
      expect((await attemptRow(org, attemptId)).status).toBe('DECLINED');
    });

    it('does not reach a refund of another branch through this branch', async () => {
      const { attemptId } = await openAttempt(org, branchB, elsewhere, { waiting: true });
      await expect(
        as(manager, (c) => c.recheck({ branchId: branchA, attemptId }))
      ).resolves.toEqual({ outcome: 'SKIPPED' });
      const row = await attemptRow(org, attemptId);
      expect(row.status).toBe('PENDING');
      expect(row.recheckedById).toBeNull();
    });

    it.each([
      ['a cashier without the manager permission', cashier, branchA],
      ['a manager of another branch', elsewhere, branchA],
      ['a person whose manager permission is explicitly denied', denied, branchA],
    ])('refuses %s and changes nothing', async (_label, userId, branchId) => {
      const { attemptId } = await openAttempt(org, branchA, cashier, { waiting: true });
      await expect(as(userId, (c) => c.recheck({ branchId, attemptId }))).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      const row = await attemptRow(org, attemptId);
      expect(row.status).toBe('PENDING');
      expect(row.recheckedById).toBeNull();
    });
  });

  describe('resolve', () => {
    const note = 'The payment company confirmed nothing was refunded';

    it('closes a refund the provider did not make, once, and answers a repeat with the first result', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      const first = await as(manager, (c) =>
        c.resolve({ decision: 'RELEASE', branchId: branchA, attemptId, note })
      );
      expect(first).toMatchObject({ outcome: 'RELEASED', replayed: false });
      const row = await attemptRow(org, attemptId);
      expect(row).toMatchObject({
        status: 'DECLINED',
        resolution: 'RELEASED',
        resolvedById: manager,
        resolutionNote: note,
      });
      const again = await as(manager, (c) =>
        c.resolve({ decision: 'RELEASE', branchId: branchA, attemptId, note })
      );
      expect(again).toMatchObject({ outcome: 'RELEASED', replayed: true });
      expect((await attemptRow(org, attemptId)).resolvedAt).toEqual(row.resolvedAt);
    });

    it('refuses the opposite decision on a refund already settled, in plain words', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      await as(manager, (c) =>
        c.resolve({ decision: 'RELEASE', branchId: branchA, attemptId, note })
      );
      const refusal = await as(manager, (c) =>
        c.resolve({
          decision: 'BOOK',
          branchId: branchA,
          attemptId,
          note,
          providerRef: 'anything',
          deviceId: deviceOf(manager),
        })
      ).catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/no longer waiting for a person/),
      });
      expect((await attemptRow(org, attemptId)).status).toBe('DECLINED');
    });

    it('will not close a refund the provider already approved, and says to record it instead', async () => {
      const { attemptId } = await openAttempt(org, branchA, cashier, {
        providerRef: 'provider-approved-1',
      });
      await expect(
        as(manager, (c) => c.resolve({ decision: 'RELEASE', branchId: branchA, attemptId, note }))
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/already approved/),
      });
      expect((await attemptRow(org, attemptId)).status).toBe('NEEDS_REVIEW');
    });

    it('records an approved refund once, with the reference the manager saw, and answers a repeat with the same refund', async () => {
      const { attemptId, tenderId } = await openAttempt(org, branchA, cashier, {
        providerRef: 'provider-approved-2',
      });
      const book = {
        decision: 'BOOK' as const,
        branchId: branchA,
        attemptId,
        note: 'Saw the refund on the provider statement',
        providerRef: 'provider-approved-2',
        deviceId: deviceOf(manager),
      };
      const wrong = await as(manager, (c) =>
        c.resolve({ ...book, providerRef: 'not-the-reference' })
      ).catch((error: unknown) => error);
      expect(wrong).toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/not the reference the payment provider gave/),
      });

      const first = await as(manager, (c) => c.resolve(book));
      expect(first).toMatchObject({ outcome: 'BOOKED', replayed: false });
      const again = await as(manager, (c) => c.resolve(book));
      expect(again).toMatchObject({ outcome: 'BOOKED', replayed: true, refundId: first.refundId });

      const row = await attemptRow(org, attemptId);
      expect(row).toMatchObject({
        status: 'APPROVED',
        resolution: 'BOOKED',
        resolvedById: manager,
        refundId: first.refundId,
      });
      // One refund on the tender, not two.
      const refunds = await withTenantDb(org, (db) =>
        db.pharmacyRefund.count({ where: { originalTenderId: tenderId } })
      );
      expect(refunds).toBe(1);
    });

    it.each([
      ['a cashier without the manager permission', cashier, branchA],
      ['a manager of another branch', elsewhere, branchA],
      ['a person whose manager permission is explicitly denied', denied, branchA],
    ])('refuses %s and changes nothing', async (_label, userId, branchId) => {
      const { attemptId } = await openAttempt(org, branchA, cashier);
      await expect(
        as(userId, (c) => c.resolve({ decision: 'RELEASE', branchId, attemptId, note }))
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const row = await attemptRow(org, attemptId);
      expect(row.status).toBe('NEEDS_REVIEW');
      expect(row.resolution).toBeNull();
    });

    describe('two managers deciding the same refund at the same moment', () => {
      const bookAs = (userId: string, attemptId: string, providerRef: string) =>
        as(userId, (c) =>
          c.resolve({
            decision: 'BOOK',
            branchId: branchA,
            attemptId,
            note,
            providerRef,
            deviceId: deviceOf(userId),
          })
        );
      const releaseAs = (userId: string, attemptId: string) =>
        as(userId, (c) => c.resolve({ decision: 'RELEASE', branchId: branchA, attemptId, note }));
      const refundCount = (tenderId: string) =>
        withTenantDb(org, (db) =>
          db.pharmacyRefund.count({ where: { originalTenderId: tenderId } })
        );

      it('leaves exactly one outcome when one books and the other releases', async () => {
        // Several rounds, so the two transactions really overlap at least once.
        for (let round = 0; round < 5; round += 1) {
          const { attemptId, tenderId } = await openAttempt(org, branchA, cashier);
          const results = await Promise.allSettled([
            bookAs(manager, attemptId, 'RACE-REF'),
            releaseAs(secondManager, attemptId),
          ]);
          const won = results.filter((result) => result.status === 'fulfilled');
          const lost = results.filter((result) => result.status === 'rejected');
          expect(won).toHaveLength(1);
          expect(lost).toHaveLength(1);
          expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
            code: 'CONFLICT',
            message: expect.stringMatching(/no longer waiting for a person/),
          });
          const row = await attemptRow(org, attemptId);
          const outcome = (won[0] as PromiseFulfilledResult<{ outcome: string }>).value.outcome;
          expect(outcome).toBe(row.resolution);
          expect(['BOOKED', 'RELEASED']).toContain(row.resolution);
          expect(row.status).toBe(row.resolution === 'BOOKED' ? 'APPROVED' : 'DECLINED');
          expect(await refundCount(tenderId)).toBe(row.resolution === 'BOOKED' ? 1 : 0);
        }
      });

      it('books one refund, not two, when both book', async () => {
        for (let round = 0; round < 5; round += 1) {
          const { attemptId, tenderId } = await openAttempt(org, branchA, cashier);
          const results = await Promise.allSettled([
            bookAs(manager, attemptId, 'RACE-REF'),
            bookAs(secondManager, attemptId, 'RACE-REF'),
          ]);
          // Both are answered with the one refund; only one of them did the booking.
          const answers = results.map((result) => {
            expect(result.status).toBe('fulfilled');
            return (result as PromiseFulfilledResult<{ replayed: boolean; refundId?: string }>)
              .value;
          });
          expect(answers.filter((answer) => !answer.replayed)).toHaveLength(1);
          expect(answers[0].refundId).toBeDefined();
          expect(answers[0].refundId).toBe(answers[1].refundId);
          const row = await attemptRow(org, attemptId);
          expect(row).toMatchObject({ status: 'APPROVED', resolution: 'BOOKED' });
          expect(row.refundId).toBe(answers[0].refundId);
          expect(await refundCount(tenderId)).toBe(1);
        }
      });
    });

    it('does not reach a refund of another branch or organisation through this branch', async () => {
      const otherBranch = await openAttempt(org, branchB, elsewhere);
      await expect(
        as(manager, (c) =>
          c.resolve({
            decision: 'RELEASE',
            branchId: branchA,
            attemptId: otherBranch.attemptId,
            note,
          })
        )
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const foreign = await openAttempt(otherOrg, branchC, strangerManager);
      await expect(
        as(manager, (c) =>
          c.resolve({
            decision: 'RELEASE',
            branchId: branchA,
            attemptId: foreign.attemptId,
            note,
          })
        )
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await attemptRow(org, otherBranch.attemptId)).status).toBe('NEEDS_REVIEW');
      expect((await attemptRow(otherOrg, foreign.attemptId)).status).toBe('NEEDS_REVIEW');
    });
  });
});
