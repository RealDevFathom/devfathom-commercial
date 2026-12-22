// @vitest-environment node
/**
 * T3e review follow-up 3: the sale allocator checks the line's pack LEVEL as well as its
 * size. BOX1 > STRIP10 > UNIT10: box 100, strip 10, unit 1. A strip lot frozen at the old
 * 100-unit reading is mis-sized. Strip MRP Rs 100.00, box MRP Rs 1,000.00.
 *
 * Runs as the restricted runtime role with the real `withTenantDb` transactions; skipped
 * without TEST_DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { addSaleLine, createSale } from '@/lib/pharmacy/sales';
import { allocateForSale, receiveLot } from '@/lib/pharmacy/stock-ledger';
import { MIS_SIZED_LOT_REASON } from '@/lib/pharmacy/counter-pricing';
import { searchCounterCatalog } from '@/lib/pharmacy/counter';
import { placeCustomerOrder } from '@/lib/pharmacy/customer-ordering';
import { createRefillSubscription, openRefillCycle } from '@/lib/pharmacy/refill-subscriptions';
import { seedDepartments } from '@/lib/test-support/departments';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
const test = it.skipIf(!TEST_DATABASE_URL);
const org = 't3e3_' + randomUUID().slice(0, 8);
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
let customerId: string;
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
    const patient = await db.pharmacyPatient.create({
      data: { organizationId: org, displayName: 'Synthetic customer' },
    });
    customerId = (
      await db.pharmacyCustomer.create({
        data: {
          organizationId: org,
          patientId: patient.id,
          displayName: 'Synthetic customer',
          userId: customerUser,
        },
      })
    ).id;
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

/** Everything a refused line could have written for this medicine. */
function written(made: Made) {
  return tenant(async (db) => {
    const ids = made.lots.map((lot) => lot.id);
    return {
      lots: await db.pharmacyInventoryLot.findMany({
        where: { organizationId: org, id: { in: ids } },
        select: { id: true, unitsPerPack: true, printedMrpMinor: true },
        orderBy: { id: 'asc' },
      }),
      balances: await db.pharmacyStockBalance.findMany({
        where: { organizationId: org, inventoryLotId: { in: ids } },
        select: {
          inventoryLotId: true,
          disposition: true,
          onHandUnits: true,
          sealedPacks: true,
          looseUnits: true,
        },
        orderBy: [{ inventoryLotId: 'asc' }, { disposition: 'asc' }],
      }),
      movements: await db.pharmacyStockMovement.findMany({
        where: { organizationId: org, inventoryLotId: { in: ids } },
        select: { id: true, kind: true, quantityUnits: true },
        orderBy: { id: 'asc' },
      }),
      saleLines: await db.pharmacySaleLine.count({
        where: { organizationId: org, medicineId: made.medicine.id },
      }),
      allocations: await db.pharmacySaleLineAllocation.count({
        where: { organizationId: org, inventoryLotId: { in: ids } },
      }),
      reservations: await db.pharmacyRestockReservation.count({
        where: { organizationId: org, inventoryLotId: { in: ids } },
      }),
      discrepancies: await db.pharmacyStockDiscrepancy.count({
        where: { organizationId: org, inventoryLotId: { in: ids } },
      }),
    };
  });
}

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

async function expectRefusedWithNothingWritten(
  made: Made,
  input: Parameters<typeof line>[2],
  reason: string
) {
  const before = await written(made);
  await expect(sell(made, input)).rejects.toMatchObject({ reason });
  expect(await written(made)).toEqual(before);
}

test('S1: two "strips of 100" from a mis-sized strip and a sealed box are refused, nothing written', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'BOX', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  await expectRefusedWithNothingWritten(
    made,
    { level: 'STRIP', size: 100, quantity: 2 },
    'MIS_SIZED_LOT'
  );
  await expect(sell(made, { level: 'STRIP', size: 100, quantity: 2 })).rejects.toMatchObject({
    userMessage: MIS_SIZED_LOT_REASON,
  });
});

test('S1, one strip: the mis-sized strip sells as its own sealed pack at its own MRP; the box is untouched', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'BOX', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  const [misSized, box] = made.lots as [Made['lots'][0], Made['lots'][0]];
  const { line: sold } = await sell(made, { level: 'STRIP', size: 100, quantity: 1 });
  expect(sold).toMatchObject({ quantity: 1, canonicalUnits: 100, grossMinor: STRIP_MRP });
  const after = await written(made);
  expect(after.balances).toEqual([
    ...[
      {
        inventoryLotId: misSized.id,
        disposition: 'AVAILABLE',
        onHandUnits: 0,
        sealedPacks: 0,
        looseUnits: 0,
      },
      {
        inventoryLotId: box.id,
        disposition: 'AVAILABLE',
        onHandUnits: 100,
        sealedPacks: 1,
        looseUnits: 0,
      },
    ].sort((a, b) => a.inventoryLotId.localeCompare(b.inventoryLotId)),
  ]);
  const allocations = await tenant((db) =>
    db.pharmacySaleLineAllocation.findMany({
      where: { saleLineId: sold.id },
      select: { inventoryLotId: true, canonicalUnits: true },
    })
  );
  expect(allocations).toEqual([{ inventoryLotId: misSized.id, canonicalUnits: 100 }]);
});

test('S2: two "boxes of 100" never take the second box from a mis-sized strip lot', async () => {
  const made = await medicineWith([
    { level: 'BOX', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  await expectRefusedWithNothingWritten(
    made,
    { level: 'BOX', size: 100, quantity: 2 },
    'MIS_SIZED_LOT'
  );
});

test('S7: a sealed "strip of 100" is never filled from 60 + 40 loose units of two lots', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 60, expiresAt: '2030-01-01' },
    { level: 'BOX', unitsPerPack: 100, quantityUnits: 40, expiresAt: '2031-01-01' },
  ]);
  await expectRefusedWithNothingWritten(
    made,
    { level: 'STRIP', size: 100, quantity: 1 },
    'MIS_SIZED_LOT'
  );
});

test('same level: two "strips of 100" are refused by type, not by an accidental price error', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  await expectRefusedWithNothingWritten(
    made,
    { level: 'STRIP', size: 100, quantity: 2 },
    'MIS_SIZED_LOT'
  );
});

test('mixed medicine: one loose tablet comes from the correct strip lot at Rs 10.00; the mis-sized lot is untouched', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    // One sealed strip and five loose tablets.
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 15, expiresAt: '2031-01-01' },
  ]);
  const [misSized, correct] = made.lots as [Made['lots'][0], Made['lots'][0]];
  const before = await written(made);
  const { line: sold } = await sell(made, { level: 'UNIT', size: 1, quantity: 1 });
  expect(sold).toMatchObject({
    quantity: 1,
    canonicalUnits: 1,
    unitPriceMinor: STRIP_MRP / 10,
    grossMinor: STRIP_MRP / 10,
  });
  const after = await written(made);
  expect(after.balances.find((row) => row.inventoryLotId === misSized.id)).toEqual(
    before.balances.find((row) => row.inventoryLotId === misSized.id)
  );
  expect(after.balances.find((row) => row.inventoryLotId === correct.id)).toMatchObject({
    onHandUnits: 14,
    sealedPacks: 1,
    looseUnits: 4,
  });
  expect(after.lots).toEqual(before.lots);
});

test('an emergency dispense still sells the correctly sized stock when a mis-sized lot is on hand', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 10, expiresAt: '2031-01-01' },
  ]);
  const [misSized, correct] = made.lots as [Made['lots'][0], Made['lots'][0]];
  const result = await tenant((db) =>
    allocateForSale(db, scope, {
      medicineId: made.medicine.id,
      requiredUnits: 30,
      at: new Date(),
      idempotencyKeyPrefix: randomUUID(),
      emergency: { reason: 'Emergency dispense (synthetic)' },
    })
  );
  expect(result.allocations).toEqual([
    { inventoryLotId: correct.id, stockLocationId: locationId, units: 10 },
  ]);
  expect(result.discrepancyId).not.toBeNull();
  const after = await written(made);
  expect(after.balances.find((row) => row.inventoryLotId === misSized.id)).toMatchObject({
    onHandUnits: 100,
    sealedPacks: 1,
  });
});

test('an expired mis-sized lot is excluded by the expiry rule first: the emergency records the shortfall', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2027-01-01' },
  ]);
  const result = await tenant((db) =>
    allocateForSale(db, scope, {
      medicineId: made.medicine.id,
      requiredUnits: 1,
      at: new Date('2028-01-01'),
      idempotencyKeyPrefix: randomUUID(),
      emergency: { reason: 'Emergency dispense (synthetic)' },
    })
  );
  expect(result.allocations).toEqual([]);
  expect(result.blocked).toEqual([
    { inventoryLotId: made.lots[0]!.id, stockLocationId: locationId, reason: 'EXPIRED' },
  ]);
  const discrepancy = await tenant((db) =>
    db.pharmacyStockDiscrepancy.findFirst({ where: { id: result.discrepancyId! } })
  );
  expect(discrepancy).toMatchObject({ requestedUnits: 1, allocatedUnits: 0, shortfallUnits: 1 });
});

test('a customer order never reserves a mis-sized strip to make up correctly sized strips', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 10, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  const before = await written(made);
  await expect(
    tenant(
      (db) =>
        placeCustomerOrder(
          db,
          { ...scope, actorId: customerUser },
          {
            staff: false,
            fulfillment: 'COLLECT',
            intendedPaymentMethod: 'CASH',
            lines: [
              {
                medicineId: made.medicine.id,
                presentationId: made.presentation.id,
                packLevelId: made.strip.id,
                saleUnit: 'PACK',
                quantity: 2,
              },
            ],
          }
        ),
      customerUser
    )
  ).rejects.toMatchObject({ reason: 'INSUFFICIENT_STOCK' });
  expect(await written(made)).toEqual(before);
});

test('a customer order reserves only correctly sized strips when they cover it', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 20, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  const [correct] = made.lots as [Made['lots'][0]];
  await tenant(
    (db) =>
      placeCustomerOrder(
        db,
        { ...scope, actorId: customerUser },
        {
          staff: false,
          fulfillment: 'COLLECT',
          intendedPaymentMethod: 'CASH',
          lines: [
            {
              medicineId: made.medicine.id,
              presentationId: made.presentation.id,
              packLevelId: made.strip.id,
              saleUnit: 'PACK',
              quantity: 2,
            },
          ],
        }
      ),
    customerUser
  );
  const held = await tenant((db) =>
    db.pharmacyRestockReservation.findMany({
      where: { organizationId: org, inventoryLotId: { in: made.lots.map((lot) => lot.id) } },
      select: { inventoryLotId: true, reservedUnits: true },
    })
  );
  expect(held).toEqual([{ inventoryLotId: correct.id, reservedUnits: 20 }]);
});

function subscribeToTwoStrips(made: Made) {
  return tenant((db) =>
    createRefillSubscription(db, scope, {
      customerId,
      medicineId: made.medicine.id,
      presentationId: made.presentation.id,
      packLevelId: made.strip.id,
      packsPerCycle: 2,
      cycleDays: 30,
      reminderLeadDays: 3,
      fulfillment: 'COLLECT',
      paymentMode: 'PREPAY',
      firstDueAt: new Date(Date.now() + 86_400_000),
    })
  );
}

test('a refill cycle sizes its two strips from the first eligible lot after an expired lot', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2020-06-01' },
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 20, expiresAt: '2031-01-01' },
  ]);
  const subscription = await subscribeToTwoStrips(made);
  const cycle = await tenant((db) => openRefillCycle(db, scope, subscription.id));
  expect(cycle.canonicalUnits).toBe(20);
  const held = await tenant((db) =>
    db.pharmacyRestockReservation.findMany({
      where: { organizationId: org, inventoryLotId: { in: made.lots.map((lot) => lot.id) } },
      select: { inventoryLotId: true, reservedUnits: true },
    })
  );
  expect(held).toEqual([{ inventoryLotId: made.lots[1]!.id, reservedUnits: 20 }]);
});

test('a refill cycle never reserves a mis-sized strip to make up correctly sized strips', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 10, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  const subscription = await subscribeToTwoStrips(made);
  const before = await written(made);
  await expect(tenant((db) => openRefillCycle(db, scope, subscription.id))).rejects.toMatchObject({
    reason: 'INSUFFICIENT_STOCK',
  });
  expect(await written(made)).toEqual(before);
});

/** The counter row's sellable units as the cashier sees their counts. */
async function counterCounts(made: Made) {
  const { rows } = await tenant((db) =>
    searchCounterCatalog(db, scope, { query: made.medicine.productName })
  );
  const row = rows.find((entry) => entry.medicineId === made.medicine.id)!;
  return {
    onHandUnits: row.onHandUnits,
    saleableUnits: row.saleableUnits.map((unit) => ({
      kind: unit.kind,
      levelLabel: unit.levelLabel,
      canonicalUnitsPerSaleUnit: unit.canonicalUnitsPerSaleUnit,
      wholeUnits: unit.wholeUnits,
    })),
  };
}

test('S1 at the counter: "strip of 100" counts only the mis-sized strip lot, so 1 and not 2', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2030-01-01' },
    { level: 'BOX', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  expect(await counterCounts(made)).toEqual({
    onHandUnits: 200,
    saleableUnits: [
      { kind: 'PACK', levelLabel: 'STRIP', canonicalUnitsPerSaleUnit: 100, wholeUnits: 1 },
    ],
  });
});

test('mixed medicine at the counter: loose tablets count only the correct strip lot, 10 and not 110', async () => {
  const made = await medicineWith([
    { level: 'STRIP', unitsPerPack: 10, quantityUnits: 10, expiresAt: '2030-01-01' },
    { level: 'STRIP', unitsPerPack: 100, quantityUnits: 100, expiresAt: '2031-01-01' },
  ]);
  const counts = await counterCounts(made);
  expect(counts.onHandUnits).toBe(110);
  expect(counts.saleableUnits.find((unit) => unit.kind === 'UNIT')).toEqual({
    kind: 'UNIT',
    levelLabel: 'UNIT',
    canonicalUnitsPerSaleUnit: 1,
    wholeUnits: 10,
  });
  expect(counts.saleableUnits.find((unit) => unit.canonicalUnitsPerSaleUnit === 10)).toMatchObject({
    levelLabel: 'STRIP',
    wholeUnits: 1,
  });
});
