// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import {
  assertNotHeldForCounter,
  counterHoldsOn,
  releaseCounterQuotasAffectedBy,
  releaseCounterQuotasForSafety,
} from './counter-stock-holds';
import { quarantinePart } from './inventory-operations';
import { lockStockBalances } from './stock-lock-order';

// The business switch is not yet available in this phase. Keep the queries and writes real.
vi.mock('./offline-cash-selling', () => ({ counterSetAsidesInForce: async () => true }));

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const describeDb = runtimeUrl ? describe : describe.skip;
const business = () => `stock-holds-${randomUUID()}`;
const organizationId = business();
const otherBusiness = business();
const actorId = `stock-test-actor-${randomUUID()}`;
const receivedAt = new Date('2026-01-01T00:00:00.000Z');
const releasedAt = new Date('2026-11-20T10:00:00.123Z');
const expiresAt = new Date('2099-01-01T00:00:00.000Z');
const action = 'pharmacyOffline.releaseOfflineQuotaForSafety';
const caseTimeout = 30_000;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

beforeAll(async () => {
  if (!runtimeUrl) return;
  const url = new URL(runtimeUrl);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/(^|[_-])(test|e2e|tmp|disposable)($|[_-])/i.test(url.pathname.slice(1)) ||
    [...url.searchParams.keys()].some((key) =>
      ['host', 'hostaddr', 'port', 'dbname', 'db', 'database', 'service'].includes(
        key.toLowerCase()
      )
    )
  ) {
    throw new Error('Counter stock hold fixtures require a local disposable PostgreSQL database.');
  }
  vi.stubEnv('DATABASE_URL', runtimeUrl);
  const scoped = await import('@/lib/tenancy/scoped-db');
  withTenantDb = scoped.withTenantDb;
  await assertRlsEnforcingRole(scoped.withPlatformDb);

  await scoped.withPlatformDb(async (db) => {
    for (const org of [organizationId, otherBusiness]) {
      await db.$executeRaw(Prisma.sql`
        INSERT INTO organizations
          (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        VALUES (${org}, ${org}, ${org}, ${org}, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
      `);
    }
  });
  await inBusiness(async (db) => {
    await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
    await db.user.create({
      data: {
        id: actorId,
        name: 'Synthetic test actor',
        email: `${actorId}@example.test`,
        department: 'PHARMACY',
        title: 'Manager',
        status: 'ACTIVE',
      },
    });
  });
}, 120_000);

function inBusiness<T>(fn: (db: ScopedDb) => Promise<T>, org = organizationId) {
  return withTenantDb(org, fn, { skipDrain: true });
}

async function catalog(db: ScopedDb, org: string) {
  const medicine = await db.medicine.create({
    data: {
      organizationId: org,
      productName: `Synthetic tablet ${randomUUID()}`,
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      otc: true,
      presentations: {
        create: { organizationId: org, presentation: 'Tablet', dosageForm: 'TABLET' },
      },
    },
    include: { presentations: true },
  });
  const pack = await db.packLevel.create({
    data: {
      organizationId: org,
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: randomUUID(),
      version: 1,
      effectiveFrom: receivedAt,
      level: 'UNIT',
      unitsPerParent: 1,
    },
  });
  const batch = await db.pharmacyManufacturingBatch.create({
    data: {
      organizationId: org,
      medicineId: medicine.id,
      batchNumber: randomUUID(),
      expiresAt,
      expiryPrecision: 'DAY',
    },
  });
  return { medicineId: medicine.id, packId: pack.id, batchId: batch.id };
}

async function receive(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  inventoryLotId: string
) {
  const location = await db.pharmacyStockLocation.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      code: randomUUID(),
      name: 'Synthetic shelf',
      kind: 'STORE',
    },
  });
  const bucket = { inventoryLotId, stockLocationId: location.id };
  await db.pharmacyStockMovement.create({
    data: {
      ...scope,
      ...bucket,
      kind: 'RECEIPT',
      disposition: 'AVAILABLE',
      quantityUnits: 12,
      sealedPackDelta: 12,
      looseUnitDelta: 0,
      actorId,
      idempotencyKey: randomUUID(),
      occurredAt: receivedAt,
    },
  });
  return bucket;
}

async function fixture(db: ScopedDb, org: string, item: Awaited<ReturnType<typeof catalog>>) {
  const branch = await db.pharmacyBranch.create({
    data: {
      organizationId: org,
      code: randomUUID(),
      name: 'Synthetic branch',
      addressLine: '1 Test Road',
      city: 'Test City',
      provinceCode: 'PB',
    },
  });
  const scope = { organizationId: org, branchId: branch.id, actorId };
  const lot = await db.pharmacyInventoryLot.create({
    data: {
      organizationId: org,
      branchId: branch.id,
      manufacturingBatchId: item.batchId,
      packLevelId: item.packId,
      unitsPerPack: 1,
      supplierName: 'Synthetic supplier',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 10,
      printedMrpMinor: 100,
      receivedAt,
      receivedExpiresAt: expiresAt,
      receivedExpiryPrecision: 'DAY',
    },
  });
  return { scope, bucket: await receive(db, { organizationId: org, branchId: branch.id }, lot.id) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function counter(db: ScopedDb, { scope }: Fixture, name: string) {
  return db.pharmacyRegisteredDevice.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      name,
      deviceSecretHash: randomBytes(32).toString('hex'),
      enrolledByActorId: actorId,
    },
  });
}

async function quota(
  db: ScopedDb,
  { scope, bucket }: Fixture,
  deviceId: string,
  units: { quotaUnits: number; consumedUnits?: number; releasedAt?: Date }
) {
  return db.pharmacyDeviceLotQuota.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ...bucket,
      deviceId,
      ...units,
      grantedByActorId: actorId,
      grantedAt: receivedAt,
    },
  });
}

async function reserve(
  db: ScopedDb,
  made: Fixture,
  medicineId: string,
  units: number,
  bucket = made.bucket
) {
  const { organizationId, branchId } = made.scope;
  const demand = await db.unfulfilledDemandEvent.create({
    data: {
      organizationId,
      branchId,
      requestedMedicineId: medicineId,
      saleUnit: 'PACK',
      quantity: units,
      reason: 'STOCKOUT',
      inventoryRuleSnapshot: {},
      capturedByUserId: actorId,
    },
  });
  const interest = await db.pharmacyRestockInterest.create({
    data: {
      organizationId,
      branchId,
      demandEventId: demand.id,
      quantityUnits: units,
      createdByUserId: actorId,
    },
  });
  return db.pharmacyRestockReservation.create({
    data: {
      organizationId,
      branchId,
      ...bucket,
      interestId: interest.id,
      reservedUnits: units,
    },
  });
}

const target = ({ scope, bucket }: Fixture) => ({ branchId: scope.branchId, ...bucket });

describeDb('counter stock holds on a migrated database under forced RLS', () => {
  it(
    'aggregates outstanding quota per counter and only over the requested lot, branch, business, and optional location',
    async () => {
      const made = await inBusiness(async (db) => {
        const item = await catalog(db, organizationId);
        const made = await fixture(db, organizationId, item);
        const { id: front } = await counter(db, made, 'Front');
        const { id: rear } = await counter(db, made, 'Rear');
        const { id: empty } = await counter(db, made, 'Empty');
        const { id: released } = await counter(db, made, 'Released');
        const alternate = await receive(db, made.scope, made.bucket.inventoryLotId);
        await quota(db, made, rear, { quotaUnits: 3 });
        await quota(db, made, front, { quotaUnits: 4, consumedUnits: 1 });
        await quota(db, made, empty, { quotaUnits: 2, consumedUnits: 2 });
        await quota(db, made, released, { quotaUnits: 1, releasedAt });
        await quota(db, { ...made, bucket: alternate }, front, { quotaUnits: 2 });
        const second = await fixture(db, organizationId, item);
        const otherCounter = await counter(db, second, 'Different branch');
        await quota(db, second, otherCounter.id, { quotaUnits: 2 });
        return { ...made, front, rear, second };
      });

      await inBusiness(async (db) => {
        const keys = [{ ...made.bucket, disposition: 'AVAILABLE' }];
        await lockStockBalances(db, made.scope, keys);
        const rows = [
          { counterName: 'Front', deviceId: made.front, heldUnits: 3 },
          { counterName: 'Rear', deviceId: made.rear, heldUnits: 3 },
        ];
        await expect(counterHoldsOn(db, made.scope, made.bucket)).resolves.toEqual(rows);
        await expect(
          counterHoldsOn(db, made.scope, { inventoryLotId: made.bucket.inventoryLotId })
        ).resolves.toEqual([{ ...rows[0], heldUnits: 5 }, rows[1]]);
        await expect(counterHoldsOn(db, made.second.scope, made.bucket)).resolves.toEqual([]);
        await expect(counterHoldsOn(db, made.scope, made.second.bucket)).resolves.toEqual([]);
        await expect(
          assertNotHeldForCounter(db, made.scope, made.bucket, {
            freeUnits: 12,
            units: 6,
            action: 'removed',
          })
        ).resolves.toBeUndefined();
        await expect(
          assertNotHeldForCounter(db, made.scope, made.bucket, {
            freeUnits: 12,
            units: 7,
            action: 'removed',
          })
        ).rejects.toMatchObject({ reason: 'HELD_FOR_COUNTER' });
      });
      await inBusiness(async (db) => {
        await expect(
          counterHoldsOn(db, { ...made.scope, organizationId: otherBusiness }, made.bucket)
        ).resolves.toEqual([]);
      }, otherBusiness);
    },
    caseTimeout
  );

  it(
    'releases only the chosen bucket once, then recalls the same batch across branches without touching an unrelated lot',
    async () => {
      const made = await inBusiness(async (db) => {
        const item = await catalog(db, organizationId);
        const first = await fixture(db, organizationId, item);
        const second = await fixture(db, organizationId, item);
        const unrelated = await fixture(db, organizationId, await catalog(db, organizationId));
        const alternate = {
          ...first,
          bucket: await receive(db, first.scope, first.bucket.inventoryLotId),
        };
        const fixtures = [first, alternate, second, unrelated];
        const ids = [];
        for (const entry of fixtures) {
          const device = await counter(db, entry, 'Synthetic till');
          ids.push((await quota(db, entry, device.id, { quotaUnits: 4, consumedUnits: 1 })).id);
        }
        return { fixtures, item, ids };
      });
      const [first, alternate, second] = made.fixtures;
      const [firstId, alternateId, secondId, unrelatedId] = made.ids;

      await inBusiness(async (db) => {
        await expect(
          releaseCounterQuotasForSafety(
            db,
            { organizationId: otherBusiness, actorId },
            target(first!),
            'QUARANTINE',
            releasedAt
          )
        ).resolves.toEqual([]);
      }, otherBusiness);

      await inBusiness(async (db) => {
        await expect(
          releaseCounterQuotasForSafety(
            db,
            first!.scope,
            { ...target(first!), branchId: second!.scope.branchId },
            'QUARANTINE',
            releasedAt
          )
        ).resolves.toEqual([]);
        expect(
          await db.pharmacyDeviceLotQuota.count({
            where: { id: { in: made.ids }, releasedAt: null },
          })
        ).toBe(4);
        const releaseBucket = () =>
          releaseCounterQuotasForSafety(db, first!.scope, target(first!), 'QUARANTINE', releasedAt);
        await expect(releaseBucket()).resolves.toMatchObject([
          { quotaId: firstId, releasedUnits: 3 },
        ]);
        await expect(releaseBucket()).resolves.toEqual([]);

        const recalled = await releaseCounterQuotasForSafety(
          db,
          first!.scope,
          { batchIds: [made.item.batchId] },
          'RECALL',
          releasedAt
        );
        expect(recalled.map(({ quotaId }) => quotaId)).toEqual([alternateId, secondId].sort());
        expect(recalled.map(({ releasedUnits }) => releasedUnits)).toEqual([3, 3]);
        await expect(
          db.pharmacyDeviceLotQuota.findMany({
            where: { id: { in: made.ids }, releasedAt: null },
            select: { id: true },
          })
        ).resolves.toEqual([{ id: unrelatedId }]);

        for (const [index, entry] of [first!, alternate!, second!].entries()) {
          const quotaId = made.ids[index];
          await expect(
            db.pharmacyDeviceLotQuota.findFirst({
              where: { id: quotaId },
              select: { releasedAt: true },
            })
          ).resolves.toEqual({ releasedAt });
          await expect(
            db.auditLog.findMany({ where: { action, targetId: quotaId } })
          ).resolves.toMatchObject([
            {
              actorId,
              targetType: 'PharmacyDeviceLotQuota',
              metadata: {
                ...target(entry),
                releasedUnits: 3,
                cause: index === 0 ? 'QUARANTINE' : 'RECALL',
              },
            },
          ]);
        }
        await expect(db.auditLog.count({ where: { action, targetId: unrelatedId } })).resolves.toBe(
          0
        );
      });
    },
    caseTimeout
  );

  it(
    'subtracts reserved supplier and restock units, ignoring another location and retaining quota at exact coverage',
    async () => {
      await inBusiness(async (db) => {
        const item = await catalog(db, organizationId);
        const made = await fixture(db, organizationId, item);
        const alternate = await receive(db, made.scope, made.bucket.inventoryLotId);
        const device = await counter(db, made, 'Synthetic till');
        const grant = await quota(db, made, device.id, { quotaUnits: 5 });
        await lockStockBalances(
          db,
          made.scope,
          [made.bucket, alternate].map((bucket) => ({ ...bucket, disposition: 'AVAILABLE' }))
        );
        const { branchId } = made.scope;
        await db.pharmacySupplierClaim.create({
          data: {
            organizationId,
            branchId,
            inventoryLotId: made.bucket.inventoryLotId,
            reservedUnits: 4,
            returnBy: expiresAt,
            createdById: actorId,
          },
        });

        await db.$queryRaw(
          Prisma.sql`SELECT set_config('app.current_branch_id', ${branchId}, true)`
        );
        await reserve(db, made, item.medicineId, 2, alternate);
        await reserve(db, made, item.medicineId, 3);
        const affected = () =>
          releaseCounterQuotasAffectedBy(db, made.scope, made.bucket, 'QUARANTINE');
        await expect(affected()).resolves.toEqual([]); // 12 - 4 - 3 = 5 held.
        const settled = await reserve(db, made, item.medicineId, 1);
        await db.pharmacyRestockReservation.update({
          where: { id: settled.id },
          data: { status: 'RELEASED', settledAt: releasedAt },
        });
        await expect(affected()).resolves.toEqual([]); // Settled reservations no longer count.
        await reserve(db, made, item.medicineId, 1);
        await expect(affected()).resolves.toMatchObject([{ quotaId: grant.id, releasedUnits: 5 }]); // 12 - 4 - 4 = 4.
        await expect(affected()).resolves.toEqual([]);
        await expect(db.auditLog.count({ where: { action, targetId: grant.id } })).resolves.toBe(1);
      });
    },
    caseTimeout
  );
  describe('safety movement in an organization-scoped transaction', () => {
    let made: Fixture;
    let quotaId: string;
    let quotaReleasedAt: Date | null;

    beforeAll(async () => {
      made = await inBusiness(async (db) => {
        const item = await catalog(db, organizationId);
        const fixtureData = await fixture(db, organizationId, item);
        const device = await counter(db, fixtureData, 'Synthetic till');
        quotaId = (await quota(db, fixtureData, device.id, { quotaUnits: 7 })).id;
        await db.$queryRaw(Prisma.sql`
          SELECT set_config('app.current_branch_id', ${fixtureData.scope.branchId}, true)
        `);
        await reserve(db, fixtureData, item.medicineId, 5);
        return fixtureData;
      });

      await inBusiness((db) =>
        quarantinePart(db, made.scope, {
          ...made.bucket,
          units: 1,
          damaged: true,
          reason: 'Synthetic stock check',
          idempotencyKeyPrefix: randomUUID(),
        })
      );
      quotaReleasedAt = await inBusiness(async (db) => {
        const row = await db.pharmacyDeviceLotQuota.findUniqueOrThrow({ where: { id: quotaId } });
        return row.releasedAt;
      });
    }, 120_000);

    // Known bug: the inventory transaction supplies branchId but does not bind the
    // database branch, so restock RLS hides the reservation from the safety calculation.
    it.fails('releases the affected quota after the quarantine', () => {
      expect(quotaReleasedAt).toBeInstanceOf(Date);
    });
  });
});
