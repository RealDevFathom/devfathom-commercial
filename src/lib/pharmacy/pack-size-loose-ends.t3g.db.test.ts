// @vitest-environment node
/**
 * T3g: pack-size loose ends on PostgreSQL. BOX1 > STRIP10 > UNIT10: box 100, strip 10,
 * unit 1. A strip lot frozen at 100 units is mis-sized (sold sealed-only). Strip MRP
 * Rs 100.00, box MRP Rs 1,000.00.
 *
 * Runs as the restricted runtime role with the real `withTenantDb` transactions; skipped
 * without TEST_DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { addSaleLine, createSale, returnSaleLine } from '@/lib/pharmacy/sales';
import { applyPharmacyTender } from '@/lib/pharmacy/settlement';
import { breakPack, receiveLot } from '@/lib/pharmacy/stock-ledger';
import { enrollPharmacyCounter } from '@/lib/pharmacy/offline-devices';
import { grantDeviceLotQuota } from '@/lib/pharmacy/offline-quotas';
import { listStorefrontCatalog } from '@/lib/pharmacy/customer-ordering';
import { seedDepartments } from '@/lib/test-support/departments';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
const test = it.skipIf(!TEST_DATABASE_URL);
const org = 't3g_' + randomUUID().slice(0, 8);
const scope = { organizationId: org, branchId: org + '_branch', actorId: org + '_owner' };
const customerUser = org + '_customer';
const tenant = <T>(fn: (db: ScopedDb) => Promise<T>, userId = scope.actorId) =>
  withTenantDb(
    org,
    async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`;
      return fn(db);
    },
    { timeout: 30000, userId }
  );
let locationId: string;
const ruleSetIds: string[] = [];

const STRIP_MRP = 10_000;
const BOX_MRP = 100_000;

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
        timezone: 'Asia/Karachi',
      },
    })
  );
  await withTenantDb(org, async (db) => {
    await seedDepartments(db as never, [org], ['PHARMACY']);
    for (const id of [scope.actorId, customerUser])
      await db.user.create({
        data: {
          id,
          organizationId: org,
          name: id,
          email: `${id}@example.invalid`,
          department: 'PHARMACY',
          title: 'Tester',
          status: 'ACTIVE',
        },
      });
  });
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
}, 120_000);
afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
});

type LotSpec = {
  level: 'BOX' | 'STRIP';
  unitsPerPack: number;
  quantityUnits: number;
  expiresAt: string;
};

/** BOX1 > STRIP10 > UNIT10 with the lots received in the order given. */
async function medicineWith(lots: LotSpec[]) {
  return tenant(async (db) => {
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
    const unit = await make('UNIT', 10, strip.id);
    const received = [];
    for (const spec of lots) {
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: org,
          medicineId: medicine.id,
          batchNumber: randomUUID(),
          expiresAt: new Date(spec.expiresAt),
          expiryPrecision: 'DAY',
        },
      });
      const { lot } = await receiveLot(db, scope, {
        manufacturingBatchId: batch.id,
        packLevelId: spec.level === 'BOX' ? box.id : strip.id,
        stockLocationId: locationId,
        unitsPerPack: spec.unitsPerPack,
        supplierName: 'QA',
        supplierInvoiceRef: randomUUID(),
        unitCostMinor: 1,
        printedMrpMinor: spec.level === 'BOX' ? BOX_MRP : STRIP_MRP,
        receivedExpiresAt: batch.expiresAt as Date,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: spec.quantityUnits,
        idempotencyKey: randomUUID(),
        receivedAt: new Date('2020-01-01'),
      });
      received.push(lot);
    }
    return { medicine, presentation, box, strip, unit, lots: received };
  });
}
type Made = Awaited<ReturnType<typeof medicineWith>>;

const line = (
  made: Made,
  saleId: string,
  input: { level: 'BOX' | 'STRIP' | 'UNIT'; size: number; quantity: number }
) => ({
  saleId,
  medicineId: made.medicine.id,
  presentationId: made.presentation.id,
  packLevelId:
    input.level === 'BOX' ? made.box.id : input.level === 'STRIP' ? made.strip.id : made.unit.id,
  saleUnit: input.level === 'UNIT' ? ('UNIT' as const) : ('PACK' as const),
  quantity: input.quantity,
  canonicalUnitsPerSaleUnit: input.size,
  idempotencyKey: randomUUID(),
});

/** Sells one line in its own transaction; a refusal rolls the whole sale back. */
const sell = (made: Made, input: Parameters<typeof line>[2]) =>
  tenant(async (db) => {
    const sale = await createSale(db, scope);
    return addSaleLine(db, scope, line(made, sale.id, input));
  });

/** Completes the sale of one line (bank transfer) so it can be returned. */
async function sellAndPay(made: Made, input: Parameters<typeof line>[2]) {
  const { saleId, sold } = await tenant(async (db) => {
    const sale = await createSale(db, scope);
    const { line: sold } = await addSaleLine(db, scope, line(made, sale.id, input));
    return { saleId: sale.id, sold };
  });
  await tenant((db) =>
    applyPharmacyTender(db, scope, {
      saleId,
      deviceId: randomUUID(),
      businessDate: new Date('2026-11-19'),
      type: 'BANK_TRANSFER',
      providerRef: 'BANK-T3G',
      amountMinor: sold.grossMinor - sold.discountMinor,
      idempotencyKey: randomUUID(),
    })
  );
  return sold;
}
const giveBack = (saleLineId: string, lotId: string, canonicalUnits: number) =>
  tenant((db) =>
    returnSaleLine(db, scope, {
      saleLineId,
      lotId,
      canonicalUnits,
      disposition: 'RESTOCK',
      reason: 'Return',
      integrityDecision: 'Sealed',
      idempotencyKey: randomUUID(),
    })
  );
const balanceOf = (lotId: string) =>
  tenant((db) =>
    db.pharmacyStockBalance.findFirstOrThrow({
      where: { organizationId: org, inventoryLotId: lotId, disposition: 'AVAILABLE' },
      select: { onHandUnits: true, sealedPacks: true, looseUnits: true },
    })
  );

/** A legacy "Box 3x10" tablet box (30 at the counter, strips of 10) and lots `[frozen size, units, expiry]`. */
async function boxMedicine(specs: Array<[number, number, string]>) {
  return tenant(async (db) => {
    const medicine = await db.medicine.create({
      data: {
        organizationId: org,
        productName: randomUUID(),
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        otc: true,
        presentations: {
          create: { organizationId: org, presentation: 'Box 3x10', dosageForm: 'Tablet' },
        },
      },
      include: { presentations: true },
    });
    const presentation = medicine.presentations[0]!;
    const box = await db.packLevel.create({
      data: {
        organizationId: org,
        presentationId: presentation.id,
        versionGroupId: randomUUID(),
        version: 1,
        level: 'BOX',
        unitsPerParent: 30,
        effectiveFrom: new Date('2020-01-01'),
      },
    });
    const receive = async (unitsPerPack: number, quantityUnits: number, expires: string) => {
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: org,
          medicineId: medicine.id,
          batchNumber: randomUUID(),
          expiresAt: new Date(expires),
          expiryPrecision: 'DAY',
        },
      });
      return (
        await receiveLot(db, scope, {
          manufacturingBatchId: batch.id,
          packLevelId: box.id,
          stockLocationId: locationId,
          unitsPerPack,
          supplierName: 'QA',
          supplierInvoiceRef: randomUUID(),
          unitCostMinor: 1,
          printedMrpMinor: 3000,
          receivedExpiresAt: batch.expiresAt as Date,
          receivedExpiryPrecision: 'DAY',
          quantityUnits,
          idempotencyKey: randomUUID(),
          receivedAt: new Date('2020-01-01'),
        })
      ).lot;
    };
    // A part box of 25 loose tablets, then a box lot frozen at 10 (ten sealed packs of 10).
    const lots = [];
    for (const [unitsPerPack, quantityUnits, expires] of specs)
      lots.push(await receive(unitsPerPack, quantityUnits, expires));
    return { medicine, presentation, box, lots };
  });
}

test('T3g-1: a whole sealed pack returned from a mis-sized lot goes back sealed and sells again', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 200, expiresAt: '2030-01-01' },
  ]);
  const lot = made.lots[0]!;
  const sold = await sellAndPay(made, { level: 'STRIP', size: 100, quantity: 1 });
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 100, sealedPacks: 1, looseUnits: 0 });
  await giveBack(sold.id, lot.id, 100);
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 200, sealedPacks: 2, looseUnits: 0 });
  // Both packs sell again as sealed packs of this lot.
  const again = await sell(made, { level: 'STRIP', size: 100, quantity: 2 });
  expect(again.line.canonicalUnits).toBe(200);
});

test('T3g-1: a part pack returned from a mis-sized lot stays loose, whole packs go back sealed', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 300, expiresAt: '2030-01-01' },
  ]);
  const lot = made.lots[0]!;
  const sold = await sellAndPay(made, { level: 'STRIP', size: 100, quantity: 2 });
  await giveBack(sold.id, lot.id, 150);
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 250, sealedPacks: 2, looseUnits: 50 });
});

test('T3g-1: a return to a correctly sized lot is restored loose, as before', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 15, expiresAt: '2030-01-01' },
  ]);
  const lot = made.lots[0]!;
  const sold = await sellAndPay(made, { level: 'UNIT', size: 1, quantity: 5 });
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 10, sealedPacks: 1, looseUnits: 0 });
  await giveBack(sold.id, lot.id, 5);
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 15, sealedPacks: 1, looseUnits: 5 });
});

test('T3g-4: short of fitting stock with no mis-sized stock of the medicine is the ordinary refusal', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 5, expiresAt: '2030-01-01' },
  ]);
  await expect(sell(made, { level: 'UNIT', size: 1, quantity: 20 })).rejects.toMatchObject({
    reason: 'INSUFFICIENT_STOCK',
  });
});

test('T3g-4: short of fitting stock with a mis-sized lot on hand is MIS_SIZED_LOT', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 5, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  await expect(sell(made, { level: 'UNIT', size: 1, quantity: 20 })).rejects.toMatchObject({
    reason: 'MIS_SIZED_LOT',
  });
});

test('T3g-4: a mis-sized lot at another presentation of the medicine does not hide the shortfall', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 5, expiresAt: '2030-01-01' },
  ]);
  // A second presentation (syrup) of the same medicine, its bottle lot frozen at the wrong size.
  await tenant(async (db) => {
    const syrup = await db.presentation.create({
      data: { organizationId: org, medicineId: made.medicine.id, presentation: 'Syrup' },
    });
    const make = (level: string, unitsPerParent: number, parentPackLevelId: string | null) =>
      db.packLevel.create({
        data: {
          organizationId: org,
          presentationId: syrup.id,
          versionGroupId: randomUUID(),
          version: 1,
          level,
          unitsPerParent,
          parentPackLevelId,
          effectiveFrom: new Date('2020-01-01'),
        },
      });
    const box = await make('BOX', 1, null);
    const bottle = await make('STRIP', 10, box.id);
    await make('UNIT', 10, bottle.id);
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: made.medicine.id,
        batchNumber: randomUUID(),
        expiresAt: new Date('2031-01-01'),
        expiryPrecision: 'DAY',
      },
    });
    await receiveLot(db, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: bottle.id,
      stockLocationId: locationId,
      unitsPerPack: 100,
      supplierName: 'QA',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 1,
      printedMrpMinor: 5000,
      receivedExpiresAt: batch.expiresAt as Date,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 100,
      idempotencyKey: randomUUID(),
      receivedAt: new Date('2020-01-01'),
    });
  });
  await expect(sell(made, { level: 'UNIT', size: 1, quantity: 20 })).rejects.toMatchObject({
    reason: 'INSUFFICIENT_STOCK',
  });
});

test('T3g-3: the storefront shows only the packs an order could reserve', async () => {
  // A part box of 25 loose tablets (size 30) and a box lot frozen at 10: the order line takes
  // the first lot's size (30), the mis-sized lot cannot give a pack of 30, so no pack is offered.
  const made = await boxMedicine([
    [30, 25, '2030-01-01'],
    [10, 100, '2031-01-01'],
  ]);
  const listed = () =>
    tenant(async (db) =>
      (await listStorefrontCatalog(db, scope, made.medicine.productName)).filter(
        (row) => row.medicineId === made.medicine.id
      )
    );
  expect(await listed()).toMatchObject([{ availablePacks: 0, availableUnits: 25 }]);
  // Five sealed boxes of 30 are on hand once received: five packs are offered and no more.
  await tenant(async (db) => {
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: made.medicine.id,
        batchNumber: randomUUID(),
        expiresAt: new Date('2032-01-01'),
        expiryPrecision: 'DAY',
      },
    });
    await receiveLot(db, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: made.box.id,
      stockLocationId: locationId,
      unitsPerPack: 30,
      supplierName: 'QA',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 1,
      printedMrpMinor: 3000,
      receivedExpiresAt: batch.expiresAt as Date,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 150,
      idempotencyKey: randomUUID(),
      receivedAt: new Date('2020-01-01'),
    });
  });
  expect(await listed()).toMatchObject([{ availablePacks: 5, availableUnits: 175 }]);
});

test('T3g-5: a line that would take a part pack from a sealed-only lot is MIS_SIZED_LOT, never INVALID_ARRANGEMENT', async () => {
  // A legacy "Box 3x10" tablet box counts 30 at the counter and sells in strips of 10. A
  // box lot frozen at 10 is mis-sized: the strip line may take only its whole sealed packs.
  const made = await boxMedicine([
    [30, 25, '2030-01-01'],
    [10, 100, '2031-01-01'],
  ]);
  const attempt = tenant(async (db) => {
    const sale = await createSale(db, scope);
    return addSaleLine(db, scope, {
      saleId: sale.id,
      medicineId: made.medicine.id,
      presentationId: made.presentation.id,
      packLevelId: made.box.id,
      saleUnit: 'STRIP',
      quantity: 3,
      canonicalUnitsPerSaleUnit: 10,
      idempotencyKey: randomUUID(),
    });
  });
  await expect(attempt).rejects.toMatchObject({ reason: 'MIS_SIZED_LOT' });
});

test('T3g-2: a counter is given a mis-sized lot only as whole sealed packs the branch holds sealed', async () => {
  // One mis-sized strip lot frozen at 100: one sealed pack and 100 more units broken open.
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 200, expiresAt: '2030-01-01' },
  ]);
  const lot = made.lots[0]!;
  await tenant((db) =>
    breakPack(db, scope, {
      inventoryLotId: lot.id,
      stockLocationId: locationId,
      requiredLooseUnits: 100,
      idempotencyKey: randomUUID(),
      at: new Date(),
    })
  );
  expect(await balanceOf(lot.id)).toEqual({ onHandUnits: 200, sealedPacks: 1, looseUnits: 100 });
  const bucket = { inventoryLotId: lot.id, stockLocationId: locationId };
  const grant = (units: number) =>
    tenant(async (db) => {
      const device = (await enrollPharmacyCounter(db, scope, { name: randomUUID() })).device;
      return grantDeviceLotQuota(db, scope, { ...bucket, deviceId: device.id, units });
    });
  // 100 loose + 100 sealed is 200 units on hand, but only one pack is sealed: a quota of
  // 200 would show two packs offline that replay can only partly sell.
  await expect(grant(200)).rejects.toMatchObject({ reason: 'QUOTA_EXCEEDS_ON_HAND' });
  await expect(grant(150)).rejects.toMatchObject({ reason: 'INVALID_UNITS' });
  expect(await grant(100)).toMatchObject({ quotaUnits: 100 });
});
