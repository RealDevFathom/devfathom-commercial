// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import type { PharmacyPaymentAdapter } from './settlement';
import type { ProviderRefundRunner } from './provider-refund';

/**
 * DEV-1073 follow-up, against PostgreSQL under a restricted runtime role: a provider refund that is
 * not settled blocks the shift, day and accounting-period close; one that keeps failing to book
 * goes to a manager; a manager settles it once, audited; a double submit of a full refund answers
 * with one result; the same reference with a changed command is refused.
 */
const runtimeUrl = process.env.TEST_DATABASE_URL;
const superuserUrl =
  process.env.PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL ??
  process.env.PHARMACY_DB_TEST_SUPERUSER_URL;
const run = randomUUID().slice(0, 8);
const org = `prg-org-${run}`;
const branch = `prg-branch-${run}`;
const shiftBranch = `prg-shift-branch-${run}`;
const closeBranch = `prg-close-branch-${run}`;
const periodBranch = `prg-period-branch-${run}`;
const manager = `prg-manager-${run}`;
const cashier = `prg-cashier-${run}`;
const scopeCashier = { organizationId: org, branchId: branch, actorId: cashier };
const scopeManager = { organizationId: org, branchId: branch, actorId: manager };
const shiftCashier = { organizationId: org, branchId: shiftBranch, actorId: cashier };
const shiftManager = { organizationId: org, branchId: shiftBranch, actorId: manager };
const closeCashier = { organizationId: org, branchId: closeBranch, actorId: cashier };
const closeManager = { organizationId: org, branchId: closeBranch, actorId: manager };
const periodCashier = { organizationId: org, branchId: periodBranch, actorId: cashier };
const periodManager = { organizationId: org, branchId: periodBranch, actorId: manager };

let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let platform: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let provider: typeof import('./provider-refund');
let recovery: typeof import('./provider-refund-recovery');
let review: typeof import('./provider-refund-review');
let settlement: typeof import('./settlement');
let shifts: typeof import('./cash-shifts');
let bookkeeping: typeof import('./bookkeeping');
let entry: typeof import('./refund-entry');
let clock: typeof import('./business-day-clock');
let businessDay: typeof import('./business-day');
let today: Date;
let yesterday: Date;

const runnerFor =
  (scope: { organizationId: string; actorId: string }): ProviderRefundRunner =>
  (work) =>
    tenant(scope.organizationId, work, { userId: scope.actorId, timeout: 60_000 });

type Scope = typeof scopeCashier;

async function newTender(
  scope: Scope,
  amountMinor = 1000,
  businessDate = today,
  device = 'device'
) {
  const id = `${run}-${randomUUID().slice(0, 8)}`;
  await tenant(scope.organizationId, async (db) => {
    await db.pharmacySale.create({
      data: { id, branchId: scope.branchId, createdByUserId: scope.actorId },
    });
    await db.pharmacyTender.create({
      data: {
        id: `${id}-tender`,
        saleId: id,
        branchId: scope.branchId,
        actorId: scope.actorId,
        deviceId: device,
        provider: 'QA_PROVIDER',
        providerRef: `charge-${id}`,
        type: 'CARD',
        amountMinor,
        businessDate,
      },
    });
  });
  return `${id}-tender`;
}

function adapter(
  behaviour: 'approve' | 'decline' | 'timeout',
  status?: PharmacyPaymentAdapter['status']
) {
  const execute = vi.fn(async (input: { operationRef: string }) => {
    if (behaviour === 'timeout') throw new Error('timeout');
    return { approved: behaviour === 'approve', providerRef: `refund-${input.operationRef}` };
  });
  return {
    adapter: { name: 'QA_PROVIDER', certified: true, execute, ...(status ? { status } : {}) },
    execute,
  };
}

const input = (
  originalTenderId: string,
  amountMinor = 400,
  idempotencyKey = randomUUID(),
  deviceId = 'device',
  businessDate = today
) => ({
  originalTenderId,
  deviceId,
  businessDate,
  amountMinor,
  reason: 'Customer returned the goods',
  idempotencyKey,
});

const refundsOf = (tenderId: string) =>
  tenant(org, (db) => db.pharmacyRefund.findMany({ where: { originalTenderId: tenderId } }));
const attemptOf = (key: string) =>
  tenant(org, (db) =>
    db.pharmacyProviderRefundAttempt.findFirstOrThrow({ where: { operationRef: key } })
  );
const auditOf = (attemptId: string) =>
  tenant(org, (db) =>
    db.auditLog.findMany({
      where: { targetType: 'PharmacyProviderRefundAttempt', targetId: attemptId },
      orderBy: { createdAt: 'asc' },
    })
  );

/** An attempt reserved the real way: committed PENDING, never sent. */
async function reserve(scope: Scope, tenderId: string, amountMinor = 400, device = 'device') {
  const key = randomUUID();
  const { adapter: a } = adapter('approve');
  await tenant(org, (db) =>
    settlement.refundPharmacyTender(db, scope, {
      ...input(tenderId, amountMinor, key, device),
      adapter: a,
      providerPhase: { kind: 'RESERVE' },
    })
  );
  return { key, ...(await attemptOf(key)) };
}

/** An attempt reserved and sent (the provider was asked), so it can wait for a person. */
async function reserveSent(scope: Scope, tenderId: string, amountMinor = 400, device = 'device') {
  const reserved = await reserve(scope, tenderId, amountMinor, device);
  await tenant(org, (db) =>
    db.pharmacyProviderRefundAttempt.update({
      where: { id: reserved.id },
      data: { sentAt: new Date() },
    })
  );
  return reserved;
}

/**
 * An attempt written by the database owner with triggers off, to stand for one that outlived the
 * state it was reserved in (a day that closed, a refund booking that kept failing, an old row).
 */
async function seedAttempt(
  scope: Scope,
  tenderId: string,
  options: {
    status: 'UNKNOWN' | 'NEEDS_REVIEW';
    businessDate: Date;
    providerRef?: string | null;
    bookAttempts?: number;
    createdAt?: Date;
    device?: string;
  }
) {
  const id = randomUUID();
  const key = randomUUID();
  const saleId = tenderId.replace(/-tender$/, '');
  const client = new pg.Client({ connectionString: superuserUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL session_replication_role = replica`);
    await client.query(
      `INSERT INTO pharmacy_provider_refund_attempts
        (id, "organizationId", "branchId", "saleId", "originalTenderId", "operationRef", "deviceId",
         "businessDate", "amountMinor", reason, provider, "priorProviderRef", "actorId", "postingAt",
         status, "providerRef", "sentAt", "statusChecks", "bookAttempts", "reviewReason", "createdAt", "updatedAt", "payloadHash")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,400,'Customer returned the goods','QA_PROVIDER',$9,$10,$11,
         $12::"PharmacyProviderRefundAttemptStatus",$13,$11,0,$14,$15,$16,$16,NULL)`,
      [
        id,
        scope.organizationId,
        scope.branchId,
        saleId,
        tenderId,
        key,
        options.device ?? 'device',
        options.businessDate,
        `charge-${saleId}`,
        scope.actorId,
        options.createdAt ?? new Date(),
        options.status,
        options.providerRef === undefined ? null : options.providerRef,
        options.bookAttempts ?? 0,
        options.status === 'NEEDS_REVIEW'
          ? 'Check with the payment company before refunding again.'
          : null,
        options.createdAt ?? new Date(),
      ]
    );
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
  return { id, key };
}

/** Closes a business day the normal way (no refund may be open on it). */
const closeDay = (scope: Scope, businessDate: Date) =>
  tenant(org, (db) => settlement.cutPharmacyDailyClose(db, scope, { businessDate }));

function failingBooking(tenderId: string, failures = { left: 1 }): ProviderRefundRunner {
  return (work) =>
    tenant(
      org,
      async (db) => {
        const value = await work(db);
        if (
          failures.left > 0 &&
          (await db.pharmacyRefund.count({ where: { originalTenderId: tenderId } })) > 0
        ) {
          failures.left -= 1;
          throw new Error('connection lost before commit');
        }
        return value;
      },
      { userId: cashier }
    );
}

describe.skipIf(!runtimeUrl || !superuserUrl)('provider refund gates and manager decisions', () => {
  const cleanup: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!, {});
    process.env.DATABASE_URL = runtimeUrl;
    ({ withTenantDb: tenant, withPlatformDb: platform } = await import('@/lib/tenancy/scoped-db'));
    provider = await import('./provider-refund');
    recovery = await import('./provider-refund-recovery');
    review = await import('./provider-refund-review');
    settlement = await import('./settlement');
    shifts = await import('./cash-shifts');
    bookkeeping = await import('./bookkeeping');
    entry = await import('./refund-entry');
    clock = await import('./business-day-clock');
    businessDay = await import('./business-day');
    await assertRlsEnforcingRole(platform);
    await platform((db) =>
      db.organization.create({
        data: { id: org, slug: org, legalName: 'Synthetic', displayName: 'Synthetic' },
      })
    );
    for (const [id, shiftsOn] of [
      [branch, false],
      [shiftBranch, true],
      [closeBranch, false],
      [periodBranch, false],
    ] as const)
      await tenant(org, (db) =>
        db.pharmacyBranch.create({
          data: {
            id,
            code: id.slice(0, 20),
            name: 'Synthetic branch',
            addressLine: 'Test',
            city: 'Lahore',
            provinceCode: 'PB',
            cashShiftsEnabled: shiftsOn,
          },
        })
      );
    const { seedDepartments } = await import('@/lib/test-support/departments');
    await tenant(org, async (db) => {
      await seedDepartments(db, [org], ['LEADERSHIP']);
      for (const id of [manager, cashier])
        await db.user.create({
          data: {
            id,
            name: id,
            email: `${id}@example.test`,
            department: 'LEADERSHIP',
            title: 'Pharmacy staff',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
          },
        });
    });
    const todayDate = await tenant(org, async (db) =>
      businessDay.pharmacyBusinessDate(await clock.readPharmacyDayClock(db, scopeManager))
    );
    today = todayDate;
    yesterday = new Date(todayDate.getTime() - 24 * 3_600_000);
  }, 120_000);

  afterAll(async () => {
    for (const fn of cleanup) await fn();
  });

  describe('closing waits for an unsettled provider refund', () => {
    it('refuses the day close in every unsettled state, and the database refuses it too', async () => {
      const dayBranch = closeManager;
      const tenderId = await newTender(closeCashier);
      const { id } = await reserve(closeCashier, tenderId);
      // PENDING
      await expect(closeDay(dayBranch, today)).rejects.toMatchObject({
        reason: 'PROVIDER_REFUND_OPEN',
      });
      // UNKNOWN
      await tenant(org, (db) =>
        db.pharmacyProviderRefundAttempt.update({
          where: { id },
          data: { status: 'UNKNOWN', sentAt: new Date() },
        })
      );
      await expect(closeDay(dayBranch, today)).rejects.toMatchObject({
        reason: 'PROVIDER_REFUND_OPEN',
      });
      // NEEDS_REVIEW
      await provider.markProviderRefundNeedsReview(
        { run: runnerFor(closeCashier) },
        closeCashier,
        id
      );
      await expect(closeDay(dayBranch, today)).rejects.toMatchObject({
        reason: 'PROVIDER_REFUND_OPEN',
      });
      // The database itself refuses a close row while the refund is open, whoever writes it.
      await expect(
        tenant(org, (db) =>
          db.pharmacyDailyClose.create({
            data: {
              branchId: closeBranch,
              businessDate: today,
              sequence: 1,
              grossSalesMinor: 0,
              refundTotalMinor: 0,
              netSalesMinor: 0,
              cashExpectedMinor: 0,
              cashCountedMinor: 0,
              cashVarianceMinor: 0,
              sourceHash: 'x',
              actorId: manager,
            },
          })
        )
      ).rejects.toThrow(/PHARMACY_PROVIDER_REFUND_OPEN/);
      // Settled (released by a manager): the day closes.
      await tenant(org, (db) =>
        review.resolveProviderRefundReview(db, closeManager, {
          decision: 'RELEASE',
          attemptId: id,
          note: 'The payment company confirmed nothing was refunded',
        })
      );
      await expect(closeDay(dayBranch, today)).resolves.toMatchObject({ businessDate: today });
    });

    it('refuses the shift close while the counter has an unsettled provider refund', async () => {
      const drawer = await tenant(org, (db) =>
        settlement.openPharmacyDrawer(db, shiftManager, {
          deviceId: 'shift-device',
          businessDate: today,
          openingFloatMinor: 0,
          operatingCashierId: manager,
        })
      );
      const { shift } = await tenant(org, (db) =>
        shifts.openPharmacyCashShift(
          db,
          shiftManager,
          { drawerSessionId: drawer.id, openingFloatMinor: 0 },
          { actorIsManager: true }
        )
      );
      const tenderId = await newTender(shiftCashier, 1000, today, 'shift-device');
      const { id } = await reserveSent(shiftCashier, tenderId, 400, 'shift-device');
      await provider.markProviderRefundNeedsReview(
        { run: runnerFor(shiftCashier) },
        shiftCashier,
        id
      );
      const close = () =>
        tenant(org, (db) =>
          shifts.closePharmacyCashShift(
            db,
            shiftManager,
            { shiftId: shift.id, countedCashMinor: 0 },
            { actorIsManager: true }
          )
        );
      await expect(close()).rejects.toMatchObject({ reason: 'PROVIDER_REFUND_OPEN' });
      // The database refuses it too.
      await expect(
        tenant(org, (db) =>
          db.$executeRawUnsafe(
            `UPDATE pharmacy_cash_shifts SET status = 'CLOSED', "closedAt" = now(),
               "closedByActorId" = $1, "countedCashMinor" = 0 WHERE id = $2`,
            manager,
            shift.id
          )
        )
      ).rejects.toThrow(/PHARMACY_PROVIDER_REFUND_OPEN/);
      // Settled: the shift closes.
      await tenant(org, (db) =>
        review.resolveProviderRefundReview(db, shiftManager, {
          decision: 'RELEASE',
          attemptId: id,
          note: 'The payment company confirmed nothing was refunded',
        })
      );
      await expect(close()).resolves.toMatchObject({ shift: { status: 'CLOSED' } });
    });

    it('refuses the accounting period close over an unsettled refund, and the database refuses it too', async () => {
      const tenderId = await newTender(periodCashier);
      const { id, postingAt } = await reserveSent(periodCashier, tenderId);
      await provider.markProviderRefundNeedsReview(
        { run: runnerFor(periodCashier) },
        periodCashier,
        id
      );
      const startsAt = new Date(postingAt.getTime() - 3_600_000);
      const endsAt = new Date(postingAt.getTime() + 3_600_000);
      await expect(
        tenant(org, (db) =>
          bookkeeping.closeAccountingPeriod(db, periodManager, { startsAt, endsAt })
        )
      ).rejects.toMatchObject({ reason: 'PROVIDER_REFUND_OPEN' });
      await expect(
        tenant(org, (db) =>
          db.pharmacyAccountingPeriod.create({
            data: {
              branchId: periodBranch,
              startsAt,
              endsAt,
              status: 'CLOSED',
              closedAt: new Date(),
            },
          })
        )
      ).rejects.toThrow(/PHARMACY_PROVIDER_REFUND_OPEN/);
      // A period that does not contain the refund's instant is not blocked.
      await expect(
        tenant(org, (db) =>
          bookkeeping.closeAccountingPeriod(db, periodManager, {
            startsAt: new Date(postingAt.getTime() - 9 * 24 * 3_600_000),
            endsAt: new Date(postingAt.getTime() - 8 * 24 * 3_600_000),
          })
        )
      ).resolves.toMatchObject({ status: 'CLOSED' });
      await tenant(org, (db) =>
        review.resolveProviderRefundReview(db, periodManager, {
          decision: 'RELEASE',
          attemptId: id,
          note: 'The payment company confirmed nothing was refunded',
        })
      );
      await expect(
        tenant(org, (db) =>
          bookkeeping.closeAccountingPeriod(db, periodManager, { startsAt, endsAt })
        )
      ).resolves.toMatchObject({ status: 'CLOSED' });
    });
  });

  describe('booking an approval that cannot be booked', () => {
    it('does not book into a closed day, counts each failure, and hands it to a manager', async () => {
      // The day was closed (the way a close predating the refund guard could stand), then the
      // approved refund tries to book on it.
      await closeDay(scopeManager, yesterday);
      const tenderId = await newTender(scopeCashier, 1000, yesterday);
      const { id, key } = await seedAttempt(scopeCashier, tenderId, {
        status: 'UNKNOWN',
        businessDate: yesterday,
        providerRef: 'ref-approved',
      });
      for (let tries = 1; tries <= 4; tries += 1) {
        expect(
          await recovery.recoverProviderRefundAttempt(scopeCashier, id, {
            now: new Date(),
            staleAfterMs: 0,
          })
        ).toBe('WAITING');
        expect((await attemptOf(key)).bookAttempts).toBe(tries);
      }
      expect(await refundsOf(tenderId)).toHaveLength(0);
      // The fifth failure hands it to a manager, who sees it as a refund that needs a person.
      expect(
        await recovery.recoverProviderRefundAttempt(scopeCashier, id, { staleAfterMs: 0 })
      ).toBe('NEEDS_REVIEW');
      expect(await attemptOf(key)).toMatchObject({
        status: 'NEEDS_REVIEW',
        providerRef: 'ref-approved',
        bookAttempts: 5,
      });
      expect(await refundsOf(tenderId)).toHaveLength(0);
      expect((await auditOf(id)).map((row) => row.action)).toContain(
        'pharmacyProviderRefund.attempt.sentToReview'
      );
      // Recovery no longer touches it.
      expect(
        await recovery.recoverProviderRefundAttempt(scopeCashier, id, { staleAfterMs: 0 })
      ).toBe('UNCHANGED');
    });

    it('hands an approval that has waited too long to a manager without another try', async () => {
      const tenderId = await newTender(scopeCashier);
      const { id, key } = await seedAttempt(scopeCashier, tenderId, {
        status: 'UNKNOWN',
        businessDate: today,
        providerRef: 'ref-old',
        createdAt: new Date(Date.now() - 25 * 3_600_000),
      });
      expect(
        await recovery.recoverProviderRefundAttempt(scopeCashier, id, { staleAfterMs: 0 })
      ).toBe('NEEDS_REVIEW');
      expect(await attemptOf(key)).toMatchObject({ status: 'NEEDS_REVIEW', bookAttempts: 0 });
      expect(await refundsOf(tenderId)).toHaveLength(0);
    });
  });

  describe('a manager settles a refund that needs a person', () => {
    it('books it once, on today’s open day, as the original cashier, and records the decision', async () => {
      const tenderId = await newTender(scopeCashier, 1000, yesterday);
      const { id, key } = await seedAttempt(scopeCashier, tenderId, {
        status: 'NEEDS_REVIEW',
        businessDate: yesterday,
        providerRef: null,
      });
      const decide = () =>
        tenant(org, (db) =>
          review.resolveProviderRefundReview(db, scopeManager, {
            decision: 'BOOK',
            attemptId: id,
            note: 'Payment company slip shows the refund',
            providerRef: 'SLIP-123',
            deviceId: 'device',
          })
        );
      const first = await decide();
      expect(first).toMatchObject({ outcome: 'BOOKED', replayed: false });
      // Exactly once: the same decision again answers, books nothing.
      expect(await decide()).toMatchObject({ outcome: 'BOOKED', replayed: true });
      const refunds = await refundsOf(tenderId);
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({
        amountMinor: 400,
        actorId: cashier,
        providerRef: 'SLIP-123',
      });
      // It landed on today, not on the earlier day the refund was reserved on.
      expect(refunds[0]!.businessDate.toISOString().slice(0, 10)).toBe(
        today.toISOString().slice(0, 10)
      );
      expect(await attemptOf(key)).toMatchObject({
        status: 'APPROVED',
        providerRef: 'SLIP-123',
        refundId: refunds[0]!.id,
        resolution: 'BOOKED',
        resolvedById: manager,
        resolutionNote: 'Payment company slip shows the refund',
        resolutionProviderRef: 'SLIP-123',
      });
      const audit = await auditOf(id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: 'pharmacyProviderRefund.attempt.resolvedBooked',
        actorId: manager,
      });
      expect(audit[0]!.metadata).toMatchObject({
        seenProviderRef: 'SLIP-123',
        refundId: refunds[0]!.id,
        cashierId: cashier,
      });
    });

    it('books into the manager’s open shift, and refuses when that counter has none', async () => {
      const drawer = await tenant(org, (db) =>
        settlement.openPharmacyDrawer(db, shiftManager, {
          deviceId: 'manager-counter',
          businessDate: today,
          openingFloatMinor: 0,
          operatingCashierId: manager,
        })
      );
      const { shift } = await tenant(org, (db) =>
        shifts.openPharmacyCashShift(
          db,
          shiftManager,
          { drawerSessionId: drawer.id, openingFloatMinor: 0 },
          { actorIsManager: true }
        )
      );
      // The sale was taken at the manager's counter; the refund was reserved at an old one.
      const tenderId = await newTender(shiftCashier, 1000, today, 'manager-counter');
      const { id } = await seedAttempt(shiftCashier, tenderId, {
        status: 'NEEDS_REVIEW',
        businessDate: yesterday,
        device: 'old-device',
      });
      const decide = (deviceId: string) =>
        tenant(org, (db) =>
          review.resolveProviderRefundReview(db, shiftManager, {
            decision: 'BOOK',
            attemptId: id,
            note: 'Payment company slip shows the refund',
            providerRef: 'SLIP-SHIFT',
            deviceId,
          })
        );
      // No open shift on that counter: refused, nothing booked, still waiting for a person.
      await expect(decide('no-such-counter')).rejects.toMatchObject({ reason: 'SHIFT_NOT_OPEN' });
      expect(await refundsOf(tenderId)).toHaveLength(0);
      await decide('manager-counter');
      const [refund] = await refundsOf(tenderId);
      expect(refund).toMatchObject({ shiftId: shift.id, deviceId: 'manager-counter' });
      expect(refund!.businessDate.toISOString().slice(0, 10)).toBe(
        today.toISOString().slice(0, 10)
      );
    });

    it('releases a refund the payment company did not make, and the database refuses once it approved', async () => {
      const tenderId = await newTender(scopeCashier);
      const { id, key } = await seedAttempt(scopeCashier, tenderId, {
        status: 'NEEDS_REVIEW',
        businessDate: today,
        providerRef: null,
      });
      const released = await tenant(org, (db) =>
        review.resolveProviderRefundReview(db, scopeManager, {
          decision: 'RELEASE',
          attemptId: id,
          note: 'Payment company says no refund was made',
        })
      );
      expect(released).toMatchObject({ outcome: 'RELEASED', replayed: false });
      expect(await attemptOf(key)).toMatchObject({
        status: 'DECLINED',
        resolution: 'RELEASED',
        resolvedById: manager,
      });
      expect(await refundsOf(tenderId)).toHaveLength(0);
      const audit = await auditOf(id);
      expect(audit.map((row) => [row.action, row.actorId])).toEqual([
        ['pharmacyProviderRefund.attempt.resolvedReleased', manager],
      ]);
      // It no longer counts against the tender.
      const ok = adapter('approve');
      await expect(
        provider.refundPharmacyTenderViaProvider(
          { run: runnerFor(scopeCashier), adapter: ok.adapter },
          scopeCashier,
          input(tenderId, 1000)
        )
      ).resolves.toMatchObject({ outcome: 'APPROVED' });

      // A reference shows approval: the database refuses, and so does the application.
      const approvedTender = await newTender(scopeCashier);
      const approved = await seedAttempt(scopeCashier, approvedTender, {
        status: 'NEEDS_REVIEW',
        businessDate: today,
        providerRef: 'ref-paid',
      });
      await expect(
        tenant(org, (db) =>
          db.$executeRawUnsafe(
            `UPDATE pharmacy_provider_refund_attempts SET status = 'DECLINED', "resolvedAt" = now(),
               resolution = 'RELEASED', "resolvedById" = $1, "resolutionNote" = 'Release it' WHERE id = $2`,
            manager,
            approved.id
          )
        )
      ).rejects.toThrow(/cannot be marked declined|resolution_check/);
      await expect(
        tenant(org, (db) =>
          review.resolveProviderRefundReview(db, scopeManager, {
            decision: 'RELEASE',
            attemptId: approved.id,
            note: 'Release it please',
          })
        )
      ).rejects.toMatchObject({ reason: 'ALREADY_APPROVED' });
      expect(await attemptOf(approved.key)).toMatchObject({ status: 'NEEDS_REVIEW' });
      expect(await auditOf(approved.id)).toHaveLength(0);
    });

    it('is refused for a refund that is not waiting for a person, or with another reference', async () => {
      const tenderId = await newTender(scopeCashier);
      const open = await seedAttempt(scopeCashier, tenderId, {
        status: 'UNKNOWN',
        businessDate: today,
        providerRef: 'ref-1',
      });
      await expect(
        tenant(org, (db) =>
          review.resolveProviderRefundReview(db, scopeManager, {
            decision: 'RELEASE',
            attemptId: open.id,
            note: 'Not yet in review',
          })
        )
      ).rejects.toMatchObject({ reason: 'NOT_IN_REVIEW' });
      const tender2 = await newTender(scopeCashier);
      const waiting = await seedAttempt(scopeCashier, tender2, {
        status: 'NEEDS_REVIEW',
        businessDate: today,
        providerRef: 'ref-real',
      });
      await expect(
        tenant(org, (db) =>
          review.resolveProviderRefundReview(db, scopeManager, {
            decision: 'BOOK',
            attemptId: waiting.id,
            note: 'Typed a different reference',
            providerRef: 'ref-other',
            deviceId: 'device',
          })
        )
      ).rejects.toMatchObject({ reason: 'REFERENCE_MISMATCH' });
      expect(await refundsOf(tender2)).toHaveLength(0);
    });

    it('is refused by the database for a person-held refund settled with no recorded decision', async () => {
      const tenderId = await newTender(scopeCashier);
      const { id } = await seedAttempt(scopeCashier, tenderId, {
        status: 'NEEDS_REVIEW',
        businessDate: today,
        providerRef: null,
      });
      await expect(
        tenant(org, (db) =>
          db.$executeRawUnsafe(
            `UPDATE pharmacy_provider_refund_attempts SET status = 'DECLINED', "resolvedAt" = now() WHERE id = $1`,
            id
          )
        )
      ).rejects.toThrow(/settled only by a recorded decision/);
    });
  });

  describe('a manager’s recheck', () => {
    it('books as the original cashier, records the manager as the one who rechecked, and audits it', async () => {
      const tenderId = await newTender(scopeCashier);
      const { id, key } = await seedAttempt(scopeCashier, tenderId, {
        status: 'UNKNOWN',
        businessDate: today,
        providerRef: 'ref-recheck',
      });
      const outcome = await recovery.recoverProviderRefundAttempt(scopeManager, id, {
        staleAfterMs: 0,
        recheckedById: manager,
      });
      expect(outcome).toBe('BOOKED');
      const [refund] = await refundsOf(tenderId);
      expect(refund).toMatchObject({ actorId: cashier, providerRef: 'ref-recheck' });
      expect(await attemptOf(key)).toMatchObject({
        status: 'APPROVED',
        recheckedById: manager,
        actorId: cashier,
      });
      const audit = await auditOf(id);
      expect(audit.map((row) => [row.action, row.actorId])).toEqual([
        ['pharmacyProviderRefund.attempt.rechecked', manager],
      ]);
      expect(audit[0]!.metadata).toMatchObject({ outcome: 'BOOKED', attemptCashierId: cashier });
    });
  });

  describe('the same operation reference', () => {
    it('answers a concurrent double submit of a FULL refund with one result, not a refusal', async () => {
      const tenderId = await newTender(scopeCashier, 1000);
      const { adapter: a, execute } = adapter('approve');
      const key = randomUUID();
      const deps = { run: runnerFor(scopeCashier), adapter: a };
      const results = await Promise.all([
        provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 1000, key)),
        provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 1000, key)),
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await refundsOf(tenderId)).toHaveLength(1);
      expect(results.map((result) => result.outcome)).toEqual(['APPROVED', 'APPROVED']);
      expect(new Set(results.map((result) => result.attemptId)).size).toBe(1);
      expect(
        new Set(results.map((result) => (result.outcome === 'APPROVED' ? result.refundId : '')))
          .size
      ).toBe(1);
    });

    it('is refused with a different amount, tender or reason', async () => {
      const tenderId = await newTender(scopeCashier, 1000);
      const otherTender = await newTender(scopeCashier, 1000);
      const { adapter: a, execute } = adapter('approve');
      const key = randomUUID();
      const deps = { run: runnerFor(scopeCashier), adapter: a };
      await provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 400, key));
      for (const changed of [
        input(tenderId, 500, key),
        input(otherTender, 400, key),
        { ...input(tenderId, 400, key), reason: 'A different reason' },
      ])
        await expect(
          provider.refundPharmacyTenderViaProvider(deps, scopeCashier, changed)
        ).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await refundsOf(tenderId)).toHaveLength(1);
      // The same command is still answered.
      await expect(
        provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 400, key))
      ).resolves.toMatchObject({ outcome: 'APPROVED', replayed: true });
    });

    it('is refused for an attempt still waiting, whatever state it is in', async () => {
      const tenderId = await newTender(scopeCashier, 1000);
      const timeout = adapter('timeout');
      const key = randomUUID();
      const deps = { run: runnerFor(scopeCashier), adapter: timeout.adapter };
      await provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 400, key));
      await expect(
        provider.refundPharmacyTenderViaProvider(deps, scopeCashier, input(tenderId, 300, key))
      ).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
      expect(timeout.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('the one function every production refund goes through', () => {
    it('sends a certified provider tender through an attempt, and refuses it with no provider path', async () => {
      const tenderId = await newTender(scopeCashier, 1000);
      const { adapter: a, execute } = adapter('approve');
      const key = randomUUID();
      const command = { ...input(tenderId, 400, key), adapter: a };
      // No provider path (as a refund booked with a stock return): refused, the provider never called.
      await expect(
        tenant(org, (db) => entry.refundPharmacyTenderRouted(db, scopeCashier, command, {}, null))
      ).rejects.toMatchObject({ reason: 'UNCERTIFIED_PROVIDER' });
      expect(execute).not.toHaveBeenCalled();
      // With one: the attempt is committed before the provider is called, then the refund books.
      execute.mockImplementationOnce(async (call) => {
        const seen = await platform((db) =>
          db.pharmacyProviderRefundAttempt.findFirst({ where: { operationRef: call.operationRef } })
        );
        expect(seen).toMatchObject({ status: 'PENDING' });
        return { approved: true, providerRef: 'routed-ref' };
      });
      const result = await tenant(org, (db) =>
        entry.refundPharmacyTenderRouted(
          db,
          scopeCashier,
          command,
          {},
          {
            run: runnerFor(scopeCashier),
            adapter: a,
          }
        )
      );
      expect(result).toMatchObject({ amountMinor: 400, manualReversalRequired: false });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await refundsOf(tenderId)).toHaveLength(1);
    });

    it('and refuses the in-transaction provider call outright', async () => {
      const tenderId = await newTender(scopeCashier, 1000);
      const { adapter: a, execute } = adapter('approve');
      await expect(
        tenant(org, (db) =>
          settlement.refundPharmacyTender(db, scopeCashier, {
            ...input(tenderId, 400),
            adapter: a,
          })
        )
      ).rejects.toMatchObject({ reason: 'PROVIDER_REFUND_NEEDS_ATTEMPT' });
      expect(execute).not.toHaveBeenCalled();
    });
  });
});
