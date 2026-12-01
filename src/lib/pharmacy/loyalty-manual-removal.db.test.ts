// @vitest-environment node
/**
 * P35 (R2.1, R2.4): on real PostgreSQL through the restricted tenant role.
 * - An owner's manual removal is netted out of the lots it took from, so expiry never removes
 *   the same points a second time, even when a purchase earned while the removal waited for
 *   the customer lock.
 * - The points-liability report reads one REPEATABLE READ snapshot, so its totals agree with
 *   each other when the ledger changes between its reads.
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

/**
 * R2.4: lets a test wrap the client of the report's own snapshot transaction (the one opened
 * at REPEATABLE READ), so it can commit a change between two of the report's reads.
 */
const snapshotHook = vi.hoisted(() => ({ wrap: null as null | ((tx: object) => object) }));
vi.mock('@/lib/tenancy/scoped-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenancy/scoped-db')>();
  return {
    ...actual,
    withTenantDb: ((organizationId, run, options) =>
      actual.withTenantDb(
        organizationId,
        (tx) =>
          run(
            options?.isolationLevel === 'RepeatableRead' && snapshotHook.wrap
              ? (snapshotHook.wrap(tx) as typeof tx)
              : tx
          ),
        options
      )) as typeof actual.withTenantDb,
  };
});

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
const DAY_MS = 86_400_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture() {
  const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
  const { publishLoyaltyProgramVersion, stepRule } = await import('./loyalty-program');
  const suffix = randomUUID();
  const scope = {
    organizationId: `org_p35_${suffix}`,
    branchId: `branch_p35_${suffix}`,
    actorId: `owner_p35_${suffix}`,
  };
  const ids = {
    patientId: `patient_p35_${suffix}`,
    customerId: `customer_p35_${suffix}`,
    saleId: `sale_p35_${suffix}`,
  };
  const program = await withTenantDb(scope.organizationId, async (db) => {
    await db.organization.create({
      data: {
        id: scope.organizationId,
        slug: `p35-${suffix}`,
        legalName: 'P35 loyalty fixture',
        displayName: 'P35 loyalty fixture',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    });
    await db.pharmacyBranch.create({
      data: {
        id: scope.branchId,
        organizationId: scope.organizationId,
        code: 'P35',
        name: 'P35 Branch',
        addressLine: 'Synthetic loyalty branch',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await db.pharmacyPatient.create({
      data: { id: ids.patientId, organizationId: scope.organizationId, displayName: 'P35 member' },
    });
    await db.pharmacyCustomer.create({
      data: {
        id: ids.customerId,
        organizationId: scope.organizationId,
        patientId: ids.patientId,
        displayName: 'P35 member',
      },
    });
    await db.pharmacySale.create({
      data: {
        id: ids.saleId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        createdByUserId: scope.actorId,
        customerId: ids.customerId,
      },
    });
    const { version } = await publishLoyaltyProgramVersion(db, scope, {
      ...stepRule(1, 100),
      expiryDays: 30,
    });
    return version;
  });
  /** An earned lot of `points`, as checkout posts it. */
  const earn = (
    points: number,
    extra: { expiresAt?: Date; occurredAt?: Date; key?: string } = {}
  ) =>
    withTenantDb(scope.organizationId, (db) =>
      db.pharmacyLoyaltyPointsEntry.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          customerId: ids.customerId,
          saleId: ids.saleId,
          kind: 'EARN',
          points,
          netPaidMinor: points * 100,
          programVersionId: program.id,
          expiresAt: extra.expiresAt ?? new Date(Date.now() + 30 * DAY_MS),
          ...(extra.occurredAt ? { occurredAt: extra.occurredAt } : {}),
          actorId: scope.actorId,
          idempotencyKey: `loyalty:earn:${extra.key ?? randomUUID()}`,
        },
      })
    );
  const balance = () =>
    withTenantDb(scope.organizationId, async (db) => {
      const sum = await db.pharmacyLoyaltyPointsEntry.aggregate({
        where: { organizationId: scope.organizationId, customerId: ids.customerId },
        _sum: { points: true },
      });
      return sum._sum.points ?? 0;
    });
  return { scope, ids, earn, balance, withTenantDb };
}

describeIfDatabase('P35 loyalty manual removal and liability on PostgreSQL', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(databaseUrl!);
    const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { Prisma } = await import('@/generated/prisma/client');
    await withPlatformDb(async (db) => {
      const roles = await db.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
        Prisma.sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      expect(roles[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    });
  });

  it('R2.1: never expires points an owner already removed', async () => {
    const { scope, ids, earn, balance, withTenantDb } = await fixture();
    const { adjustLoyaltyPoints } = await import('./customer-loyalty');
    const { expireCustomerLoyaltyPoints } = await import('./loyalty-expiry');
    await earn(100);
    await withTenantDb(scope.organizationId, (db) =>
      adjustLoyaltyPoints(db, scope, {
        customerId: ids.customerId,
        points: -60,
        reason: 'Points given in error',
        idempotencyKey: randomUUID(),
      })
    );
    expect(await balance()).toBe(40);
    const swept = await withTenantDb(scope.organizationId, (db) =>
      expireCustomerLoyaltyPoints(
        db,
        { organizationId: scope.organizationId, customerId: ids.customerId },
        new Date(Date.now() + 31 * DAY_MS)
      )
    );
    expect(swept).toEqual({ lots: 1, points: 40 });
    expect(await balance()).toBe(0);
  });

  it('R2.1: nets out a removal that waited while a purchase earned the points it removes', async () => {
    const { scope, ids, earn, balance, withTenantDb } = await fixture();
    const { adjustLoyaltyPoints } = await import('./customer-loyalty');
    const { expireCustomerLoyaltyPoints } = await import('./loyalty-expiry');
    // The owner's transaction opens first; checkout then earns 100 points and commits while
    // the removal is still on its way to the customer lock.
    let opened!: () => void;
    const ownerOpened = new Promise<void>((resolve) => (opened = resolve));
    let earned!: () => void;
    const purchaseEarned = new Promise<void>((resolve) => (earned = resolve));
    const removal = withTenantDb(scope.organizationId, async (db) => {
      opened();
      await purchaseEarned;
      return adjustLoyaltyPoints(db, scope, {
        customerId: ids.customerId,
        points: -100,
        reason: 'Customer asked to close the account',
        idempotencyKey: randomUUID(),
      });
    });
    await ownerOpened;
    await pause(25);
    await earn(100);
    earned();
    const removed = await removal;
    expect(removed).toMatchObject({ balanceBefore: 100, balanceAfter: 0 });
    expect(await balance()).toBe(0);
    const swept = await withTenantDb(scope.organizationId, (db) =>
      expireCustomerLoyaltyPoints(
        db,
        { organizationId: scope.organizationId, customerId: ids.customerId },
        new Date(Date.now() + 31 * DAY_MS)
      )
    );
    // The removal already took the lot's points: expiry closes it with nothing left.
    expect(swept).toEqual({ lots: 1, points: 0 });
    expect(await balance()).toBe(0);
  });

  it('R2.4: the liability report reads one consistent snapshot', async () => {
    const { scope, earn, withTenantDb } = await fixture();
    const { readLoyaltyLiabilitySnapshot } = await import('./customer-loyalty');
    await earn(100);
    // Between the report's balance read and its expiry read, checkout commits a lot that is
    // already past its date (100 points, so the true value owed stays 100 either side of it).
    let injected = false;
    const injectAfterBalances = (tx: object) =>
      new Proxy(tx, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== 'pharmacyLoyaltyPointsEntry') return value;
          return new Proxy(value as object, {
            get(model, method, modelReceiver) {
              const operation = Reflect.get(model, method, modelReceiver);
              if (method !== 'groupBy' || typeof operation !== 'function') return operation;
              return async (...args: unknown[]) => {
                const rows = await operation.apply(model, args);
                if (!injected) {
                  injected = true;
                  await earn(100, {
                    occurredAt: new Date(Date.now() - 40 * DAY_MS),
                    expiresAt: new Date(Date.now() - 10 * DAY_MS),
                  });
                }
                return rows;
              };
            },
          });
        },
      });
    snapshotHook.wrap = injectAfterBalances;
    // As over HTTP: the procedure runs inside the request's read-committed tenant transaction.
    const { report, isolation } = await withTenantDb(scope.organizationId, async (request) => {
      const [setting] = await request.$queryRawUnsafe<Array<{ level: string }>>(
        "SELECT current_setting('transaction_isolation') AS level"
      );
      return {
        report: await readLoyaltyLiabilitySnapshot(scope.organizationId),
        isolation: setting?.level,
      };
    }).finally(() => (snapshotHook.wrap = null));
    expect(isolation).toBe('read committed');
    expect(injected).toBe(true);
    expect(report).toMatchObject({ points: 100, customers: 1, liabilityMinor: 10_000 });
    expect(report.branches).toEqual([
      { branchId: scope.branchId, points: 100, customers: 1, liabilityMinor: 10_000 },
    ]);
  });
});
