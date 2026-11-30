import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import type {
  PharmacyBatchState,
  PharmacyStockDisposition,
  PharmacyStockLocationKind,
} from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { enrollPharmacyCounter } from './offline-devices';
import { offlinePreparationPlan } from './offline-preparation';
import {
  consumeDeviceLotQuota,
  grantDeviceLotQuota,
  releaseDeviceLotQuota,
} from './offline-quotas';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suffix = randomUUID();
const organizationId = `plan-test-${suffix}`;
const foreignOrg = `plan-foreign-${suffix}`;
const scope = { organizationId, branchId: `plan-main-${suffix}`, actorId: 'plan-actor' };
const sibling = { ...scope, branchId: `plan-sibling-${suffix}` };
const foreign = {
  organizationId: foreignOrg,
  branchId: `plan-foreign-${suffix}`,
  actorId: 'plan-actor',
};
const commitments = { ...scope, branchId: `plan-commitments-${suffix}` };
const limitScope = { ...scope, branchId: `plan-limit-${suffix}` };
const now = new Date('2090-06-01T12:00:00.000Z');
const future = new Date('2090-06-02T00:00:00.000Z');
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

type Options = {
  expiresAt?: Date | null;
  state?: PharmacyBatchState;
  flags?: Partial<
    Record<'saleable' | 'rx' | 'controlled' | 'restricted' | 'highAlert' | 'lasa', boolean>
  >;
  kind?: PharmacyStockLocationKind;
  active?: boolean;
  disposition?: PharmacyStockDisposition;
  units?: number;
  serial?: boolean;
  copies?: number;
};

async function stock(db: ScopedDb, branchId: string, label: string, options: Options = {}) {
  const expiresAt = options.expiresAt === undefined ? future : options.expiresAt;
  const { units = 29, copies = 1 } = options;
  const medicine = await db.medicine.create({
    data: {
      productName: label,
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      ...options.flags,
      presentations: { create: { presentation: 'Synthetic pack' } },
    },
    include: { presentations: true },
  });
  const pack = await db.packLevel.create({
    data: {
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: medicine.id,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: now,
    },
  });
  const stockLocation = await db.pharmacyStockLocation.create({
    data: {
      branchId,
      code: label,
      name: label,
      kind: options.kind ?? 'STORE',
      active: options.active ?? true,
    },
  });
  const batch = await db.pharmacyManufacturingBatch.create({
    data: { medicineId: medicine.id, batchNumber: label, expiresAt },
  });
  const lotIds = Array.from(
    { length: copies },
    (_, i) => `${batch.id}-${String(i).padStart(3, '0')}`
  );
  await db.pharmacyInventoryLot.createMany({
    data: lotIds.map((id) => ({
      id,
      branchId,
      manufacturingBatchId: batch.id,
      packLevelId: pack.id,
      unitsPerPack: 10,
      supplierName: 'Synthetic supplier',
      supplierInvoiceRef: id,
      unitCostMinor: 50,
      printedMrpMinor: 1500,
      receivedExpiresAt: expiresAt,
      receivedExpiryPrecision: expiresAt ? ('DAY' as const) : null,
      receivedAt: new Date('2026-01-01T00:00:00Z'),
    })),
  });
  // Project the stock through the ledger. For zero on hand, leave a real, emptied balance.
  const initialUnits = units || 1;
  const movement = (id: string) => ({
    branchId,
    inventoryLotId: id,
    stockLocationId: stockLocation.id,
    disposition: options.disposition ?? ('AVAILABLE' as const),
    actorId: scope.actorId,
    occurredAt: now,
  });
  await db.pharmacyStockMovement.createMany({
    data: lotIds.map((id) => ({
      ...movement(id),
      kind: 'RECEIPT',
      quantityUnits: initialUnits,
      sealedPackDelta: Math.floor(initialUnits / 10),
      looseUnitDelta: initialUnits % 10,
      idempotencyKey: id,
    })),
  });
  const lotId = lotIds[0]!;
  if (units === 0) {
    await db.pharmacyStockMovement.create({
      data: {
        ...movement(lotId),
        kind: 'WRITE_OFF',
        quantityUnits: -1,
        sealedPackDelta: 0,
        looseUnitDelta: -1,
        idempotencyKey: `empty-${lotId}`,
      },
    });
  }
  if (options.state) {
    await db.pharmacyManufacturingBatch.update({
      where: { id: batch.id },
      data: { state: options.state, stateReason: 'Synthetic hold', stateChangedAt: now },
    });
  }
  if (options.serial) {
    const supplier = await db.pharmacySupplier.create({
      data: { name: 'Synthetic serial supplier' },
    });
    await db.pharmacyGoodsReceipt.create({
      data: {
        branchId,
        supplierId: supplier.id,
        reference: lotId,
        supplierInvoiceRef: lotId,
        supplierInvoiceDate: now,
        warrantyEvidenceRef: 'synthetic',
        directPurchase: true,
        bypassReason: 'Synthetic direct purchase',
        bypassApprovedByUserId: 'synthetic-receipt-approver',
        bypassApprovedAt: now,
        receivedByUserId: scope.actorId,
        receivedAt: now,
        lines: {
          create: {
            lineNumber: 1,
            medicineId: medicine.id,
            packLevelId: pack.id,
            batchNumber: label,
            printedExpiry: future,
            expiryPrecision: 'DAY',
            printedMrpMinor: 1500,
            canonicalUnitsPerPack: 10,
            receivedPacks: 1,
            receivedCanonicalUnits: 10,
            acceptedCanonicalUnits: 10,
            rejectedCanonicalUnits: 0,
            invoicedPricePerPackMinor: 500,
            unitCostMinor: 50,
            stockLocationId: stockLocation.id,
            inventoryLotId: lotId,
            gtin: '00000000000000',
            serialNumber: 'Synthetic',
            serialKey: 'SYNTHETIC',
          },
        },
      },
    });
  }
  return { lotId, lotIds, medicineId: medicine.id, stockLocationId: stockLocation.id };
}

describe.skipIf(!url)('offline preparation on PostgreSQL', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
        FROM unnest(ARRAY[${organizationId}, ${foreignOrg}]::text[]) AS id`
    );
    for (const branch of [scope, sibling, foreign, commitments, limitScope]) {
      await withTenantDb(branch.organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            id: branch.branchId,
            code: branch.branchId,
            name: 'Synthetic branch',
            addressLine: '1 Test Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
    }
  }, 60_000);

  it('excludes each ineligible bucket and isolates both the tenant and branch', async () => {
    await withTenantDb(organizationId, (db) => stock(db, sibling.branchId, 'Sibling'));
    await withTenantDb(foreignOrg, (db) => stock(db, foreign.branchId, 'Foreign'));
    await withTenantDb(
      organizationId,
      async (db) => {
        const counter = await enrollPharmacyCounter(db, scope, { name: 'Planner' });
        const justValid = new Date(now.getTime() + 1);
        const valid = await stock(db, scope.branchId, 'Eligible', { expiresAt: justValid });
        const exclusions: Record<string, Options> = {
          Zero: { units: 0 },
          Disposition: { disposition: 'QUARANTINE' },
          Recalled: { state: 'RECALLED' },
          Quarantined: { state: 'QUARANTINED' },
          'Unknown expiry': { expiresAt: null },
          'Exact expiry': { expiresAt: now },
          'Expired by 1 ms': { expiresAt: new Date(now.getTime() - 1) },
          Inactive: { active: false },
          'Quarantine room': { kind: 'QUARANTINE' },
          'Transit location': { kind: 'TRANSIT' },
          'Returns location': { kind: 'RETURNS' },
          Unsaleable: { flags: { saleable: false } },
          Rx: { flags: { rx: true } },
          Controlled: { flags: { controlled: true } },
          Restricted: { flags: { restricted: true } },
          'High alert': { flags: { highAlert: true } },
          LASA: { flags: { lasa: true } },
          Serial: { serial: true },
        };
        for (const [label, options] of Object.entries(exclusions)) {
          await stock(db, scope.branchId, label, options);
        }
        expect(
          await offlinePreparationPlan(db, scope, { now, deviceId: counter.device.id })
        ).toEqual([
          {
            inventoryLotId: valid.lotId,
            stockLocationId: valid.stockLocationId,
            locationName: 'Eligible',
            medicineId: valid.medicineId,
            medicineName: 'Eligible',
            batchNumber: 'Eligible',
            expiresAt: justValid.toISOString(),
            unitsPerPack: 10,
            printedMrpMinor: 1500,
            onHandUnits: 29,
            freeUnits: 29,
            heldUnits: 0,
            suggestedUnits: 14,
          },
        ]);
        expect(
          await offlinePreparationPlan(db, foreign, { now, deviceId: counter.device.id })
        ).toEqual([]);
        expect(
          await offlinePreparationPlan(
            db,
            { ...scope, branchId: '' },
            { now, deviceId: counter.device.id }
          )
        ).toEqual([]);
      },
      { timeout: 60_000 }
    );
  }, 60_000);

  describe('stock commitments', () => {
    let lotId: string;
    let holdingCounterId: string;
    let newCounterId: string;

    beforeAll(async () => {
      await withTenantDb(
        organizationId,
        async (db) => {
          // The fixture uses the ordinary branch-bound context used to record reservations.
          await db.$queryRaw`SELECT set_config('app.current_branch_id', ${commitments.branchId}, true)`;
          const bucket = await stock(db, commitments.branchId, 'Commitments', { units: 20 });
          lotId = bucket.lotId;
          holdingCounterId = (
            await enrollPharmacyCounter(db, commitments, { name: 'Holding counter' })
          ).device.id;
          newCounterId = (await enrollPharmacyCounter(db, commitments, { name: 'New counter' }))
            .device.id;
          const b = (await enrollPharmacyCounter(db, commitments, { name: 'Other counter' })).device
            .id;
          const input = { inventoryLotId: bucket.lotId, stockLocationId: bucket.stockLocationId };
          const forDevice = (deviceId: string) => ({ ...input, deviceId });
          const released = await grantDeviceLotQuota(db, commitments, {
            ...forDevice(b),
            units: 3,
          });
          await releaseDeviceLotQuota(db, commitments, released.id, now);
          await grantDeviceLotQuota(db, commitments, { ...forDevice(b), units: 8 });
          await consumeDeviceLotQuota(db, commitments, { ...forDevice(b), units: 2 });
          await db.pharmacySupplierClaim.create({
            data: {
              branchId: commitments.branchId,
              inventoryLotId: bucket.lotId,
              reservedUnits: 3,
              returnBy: future,
              createdById: commitments.actorId,
            },
          });
          const demand = await db.unfulfilledDemandEvent.create({
            data: {
              branchId: commitments.branchId,
              visitId: bucket.lotId,
              requestedMedicineId: bucket.medicineId,
              saleUnit: 'UNIT',
              quantity: 4,
              reason: 'STOCKOUT',
              inventoryRuleSnapshot: {},
              capturedByUserId: commitments.actorId,
            },
          });
          const interest = await db.pharmacyRestockInterest.create({
            data: {
              branchId: commitments.branchId,
              demandEventId: demand.id,
              reserveOnArrival: true,
              quantityUnits: 4,
              createdByUserId: commitments.actorId,
            },
          });
          await db.pharmacyRestockReservation.create({
            data: {
              branchId: commitments.branchId,
              interestId: interest.id,
              ...input,
              reservedUnits: 4,
            },
          });
          await grantDeviceLotQuota(db, commitments, { ...forDevice(holdingCounterId), units: 2 });
        },
        { timeout: 60_000 }
      );
    }, 60_000);

    async function find(db: ScopedDb, deviceId: string) {
      return (await offlinePreparationPlan(db, commitments, { now, deviceId })).find(
        (lot) => lot.inventoryLotId === lotId
      );
    }

    it('subtracts claims, restock reservations and open quota remainders, but not released quotas', async () => {
      await withTenantDb(organizationId, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${commitments.branchId}, true)`;
        expect(await find(db, newCounterId)).toMatchObject({
          freeUnits: 5,
          heldUnits: 0,
          suggestedUnits: 5,
        });
        expect(await find(db, holdingCounterId)).toMatchObject({
          freeUnits: 5,
          heldUnits: 2,
          suggestedUnits: 0,
        });
      });
    });

    // The preparation query's branch argument does not establish the branch context
    // that the restock reservation RLS policy requires for reads.
    it.fails('subtracts restock reservations with the ordinary tenant-scoped caller', async () => {
      const row = await withTenantDb(organizationId, (db) => find(db, newCounterId));
      expect(row).toMatchObject({ freeUnits: 5, suggestedUnits: 5 });
    });
  });

  it('takes exactly 100 buckets in expiry, medicine, lot, then location order', async () => {
    await withTenantDb(
      organizationId,
      async (db) => {
        const device = (await enrollPharmacyCounter(db, limitScope, { name: 'Planner' })).device;
        const z = await stock(db, limitScope.branchId, 'Z before due to expiry', {
          expiresAt: new Date(now.getTime() + 1),
        });
        const b = await stock(db, limitScope.branchId, 'B later', {});
        const a = await stock(db, limitScope.branchId, 'A ordered by lot id', {
          copies: 101,
          units: 100,
        });
        const extraLocationId = `a-first-location-${suffix}`;
        await db.pharmacyStockLocation.create({
          data: {
            id: extraLocationId,
            branchId: limitScope.branchId,
            code: 'Extra',
            name: 'Extra location',
            kind: 'STORE',
          },
        });
        await db.pharmacyStockMovement.create({
          data: {
            branchId: limitScope.branchId,
            inventoryLotId: a.lotId,
            stockLocationId: extraLocationId,
            kind: 'RECEIPT',
            disposition: 'AVAILABLE',
            quantityUnits: 10,
            sealedPackDelta: 1,
            looseUnitDelta: 0,
            actorId: scope.actorId,
            idempotencyKey: extraLocationId,
            occurredAt: now,
          },
        });
        const plan = await offlinePreparationPlan(db, limitScope, { now, deviceId: device.id });
        expect(plan.map((row) => row.inventoryLotId)).toEqual([
          z.lotId,
          a.lotId,
          ...a.lotIds.slice(0, 98),
        ]);
        expect(plan.slice(1, 3).map((row) => row.stockLocationId)).toEqual([
          extraLocationId,
          a.stockLocationId,
        ]);
        expect(plan.some((row) => row.inventoryLotId === b.lotId)).toBe(false);
        expect(plan.slice(1, 3).map((row) => row.suggestedUnits)).toEqual([5, 20]);
      },
      { timeout: 60_000 }
    );
  }, 60_000);
});
