// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withTenantDb, withPlatformDb } from '@/lib/tenancy/scoped-db';
import { createSale, addSaleLine } from '@/lib/pharmacy/sales';
import { receiveLot } from '@/lib/pharmacy/stock-ledger';
import { resolveCounterSaleUnits } from '@/lib/pharmacy/counter-pricing';
import { packConversions } from '@/lib/pharmacy/pack-conversion';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
const test = it.skipIf(!TEST_DATABASE_URL);
const org = 't3e_' + randomUUID().slice(0, 8);
const scope = { organizationId: org, branchId: org + '_branch', actorId: 'reviewer' };
const tenant = <T>(fn: (db: ScopedDb) => Promise<T>) => withTenantDb(org, fn, { timeout: 30000 });
let locationId: string;
const ruleSetIds: string[] = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: org,
        slug: org,
        legalName: org,
        displayName: org,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    })
  );
  locationId = await tenant(async (db) => {
    await db.pharmacyBranch.create({
      data: {
        id: scope.branchId,
        organizationId: org,
        code: org,
        name: 'QA',
        addressLine: 'QA',
        city: 'QA',
        provinceCode: 'PB',
      },
    });
    return (
      await db.pharmacyStockLocation.create({
        data: {
          organizationId: org,
          branchId: scope.branchId,
          code: randomUUID(),
          name: 'Stock',
          kind: 'STORE',
        },
      })
    ).id;
  });
  ruleSetIds.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, scope.branchId));
});
afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
});

test('selling one carton from a 200-unit lot takes and prices 200 units', async () => {
  await tenant(async (db) => {
    const medicine = await db.medicine.create({
      data: {
        organizationId: org,
        productName: randomUUID(),
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        otc: true,
        presentations: { create: { organizationId: org, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const presentation = medicine.presentations[0]!;
    const make = (level: string, unitsPerParent: number, parentPackLevelId: string | null) =>
      db.packLevel.create({
        data: {
          organizationId: org,
          presentationId: presentation.id,
          versionGroupId: randomUUID(),
          version: 1,
          level,
          unitsPerParent,
          parentPackLevelId,
          effectiveFrom: new Date('2020-01-01'),
        },
      });
    const carton = await make('CARTON', 2, null);
    const box = await make('BOX', 10, carton.id);
    await make('STRIP', 10, box.id);

    const levels = await db.packLevel.findMany({
      where: { organizationId: org, presentationId: presentation.id },
    });
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: carton.id,
      lotPackLevelLabel: 'CARTON',
      lotUnitsPerPack: 200,
      dosageForm: 'tablet',
      at: new Date('2026-12-01'),
    });
    expect(resolved.packMismatch).toBeNull();
    expect(resolved.saleUnits[0]).toMatchObject({ kind: 'PACK', canonicalUnitsPerSaleUnit: 200 });

    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: medicine.id,
        batchNumber: randomUUID(),
        expiresAt: new Date('2031-01-01'),
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await receiveLot(db, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: carton.id,
      stockLocationId: locationId,
      unitsPerPack: 200,
      supplierName: 'QA',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 1,
      printedMrpMinor: 20_000,
      receivedExpiresAt: batch.expiresAt as Date,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 400,
      idempotencyKey: randomUUID(),
      receivedAt: new Date('2020-01-01'),
    });
    const sale = await createSale(db, scope);
    const { line } = await addSaleLine(db, scope, {
      saleId: sale.id,
      medicineId: medicine.id,
      presentationId: presentation.id,
      packLevelId: carton.id,
      saleUnit: 'PACK',
      quantity: 1,
      canonicalUnitsPerSaleUnit: resolved.saleUnits[0]!.canonicalUnitsPerSaleUnit,
      idempotencyKey: randomUUID(),
    });
    expect(line).toMatchObject({ canonicalUnits: 200, grossMinor: 20_000, quantity: 1 });
    const allocated = await db.pharmacySaleLineAllocation.aggregate({
      where: { saleLineId: line.id },
      _sum: { canonicalUnits: true },
    });
    expect(allocated._sum.canonicalUnits).toBe(200);
    expect(lot.unitsPerPack).toBe(200);
    await expectStock(db, lot.id, {
      onHandUnits: 200,
      sealedPacks: 1,
      movements: [
        { kind: 'RECEIPT', quantityUnits: 400, sealedPackDelta: 2, looseUnitDelta: 0 },
        { kind: 'SALE', quantityUnits: -200, sealedPackDelta: -1, looseUnitDelta: 0 },
      ],
    });
  });
});

/** The lot's available balance and every stock ledger movement it has, oldest first. */
async function expectStock(
  db: ScopedDb,
  lotId: string,
  expected: {
    onHandUnits: number;
    sealedPacks: number;
    movements: {
      kind: string;
      quantityUnits: number;
      sealedPackDelta: number;
      looseUnitDelta: number;
    }[];
  }
) {
  const balance = await db.pharmacyStockBalance.findFirst({
    where: { organizationId: org, inventoryLotId: lotId, disposition: 'AVAILABLE' },
  });
  expect(balance).toMatchObject({
    onHandUnits: expected.onHandUnits,
    sealedPacks: expected.sealedPacks,
    looseUnits: 0,
  });
  const movements = await db.pharmacyStockMovement.findMany({
    where: { organizationId: org, inventoryLotId: lotId },
    orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }],
    select: { kind: true, quantityUnits: true, sealedPackDelta: true, looseUnitDelta: true },
  });
  expect(movements).toEqual(expected.movements);
}

test('a strip of BOX1 > STRIP10 > UNIT10 is received as 10 units and sold as 10', async () => {
  await tenant(async (db) => {
    const medicine = await db.medicine.create({
      data: {
        organizationId: org,
        productName: randomUUID(),
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        otc: true,
        presentations: { create: { organizationId: org, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const presentation = medicine.presentations[0]!;
    const make = (level: string, unitsPerParent: number, parentPackLevelId: string | null) =>
      db.packLevel.create({
        data: {
          organizationId: org,
          presentationId: presentation.id,
          versionGroupId: randomUUID(),
          version: 1,
          level,
          unitsPerParent,
          parentPackLevelId,
          effectiveFrom: new Date('2020-01-01'),
        },
      });
    const box = await make('BOX', 1, null);
    const strip = await make('STRIP', 10, box.id);
    await make('UNIT', 10, strip.id);
    const levels = await db.packLevel.findMany({
      where: { organizationId: org, presentationId: presentation.id },
    });
    const at = new Date('2026-12-01');

    // Receiving freezes the size its conversion gives the strip: 10, not 100.
    const unitsPerPack = packConversions(levels, at).find(
      (pack) => pack.packLevelId === strip.id
    )!.canonicalUnitsPerPack;
    expect(unitsPerPack).toBe(10);
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: medicine.id,
        batchNumber: randomUUID(),
        expiresAt: new Date('2031-01-01'),
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await receiveLot(db, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: strip.id,
      stockLocationId: locationId,
      unitsPerPack,
      supplierName: 'QA',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 1,
      printedMrpMinor: 1_000,
      receivedExpiresAt: batch.expiresAt as Date,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 10,
      idempotencyKey: randomUUID(),
      receivedAt: new Date('2020-01-01'),
    });
    expect(lot.unitsPerPack).toBe(10);
    await expectStock(db, lot.id, {
      onHandUnits: 10,
      sealedPacks: 1,
      movements: [{ kind: 'RECEIPT', quantityUnits: 10, sealedPackDelta: 1, looseUnitDelta: 0 }],
    });

    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: strip.id,
      lotPackLevelLabel: 'STRIP',
      lotUnitsPerPack: lot.unitsPerPack,
      dosageForm: 'tablet',
      at,
    });
    expect(resolved.packMismatch).toBeNull();
    expect(resolved.saleUnits[0]).toMatchObject({
      kind: 'PACK',
      levelLabel: 'STRIP',
      canonicalUnitsPerSaleUnit: 10,
    });
    const sale = await createSale(db, scope);
    const { line } = await addSaleLine(db, scope, {
      saleId: sale.id,
      medicineId: medicine.id,
      presentationId: presentation.id,
      packLevelId: strip.id,
      saleUnit: 'PACK',
      quantity: 1,
      canonicalUnitsPerSaleUnit: resolved.saleUnits[0]!.canonicalUnitsPerSaleUnit,
      idempotencyKey: randomUUID(),
    });
    // One strip: 10 units at the strip's printed MRP of Rs 10.00.
    expect(line).toMatchObject({ canonicalUnits: 10, grossMinor: 1_000, quantity: 1 });
    const allocated = await db.pharmacySaleLineAllocation.aggregate({
      where: { saleLineId: line.id },
      _sum: { canonicalUnits: true },
    });
    expect(allocated._sum.canonicalUnits).toBe(10);
    await expectStock(db, lot.id, {
      onHandUnits: 0,
      sealedPacks: 0,
      movements: [
        { kind: 'RECEIPT', quantityUnits: 10, sealedPackDelta: 1, looseUnitDelta: 0 },
        { kind: 'SALE', quantityUnits: -10, sealedPackDelta: -1, looseUnitDelta: 0 },
      ],
    });
  });
});
