import { randomUUID } from 'node:crypto';

import { expect } from '@playwright/test';
import { PrismaPg } from '@prisma/adapter-pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PrismaClient, type Prisma } from '../../../src/generated/prisma/client';
import { breakPack, receiveLot } from '../../../src/lib/pharmacy/stock-ledger';
import type { ScopedDb } from '../../../src/lib/tenancy/scoped-db';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, cashierId, adminId } = PHARMACY_E2E;
const medicine = PHARMACY_E2E.medicines.otc;

async function tenantTx<T>(
  db: PrismaClient,
  run: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true),
                              set_config('app.is_platform_admin', 'false', true)`;
    return run(tx);
  });
}

async function seedOnePackBranch(
  db: PrismaClient,
  branchId: string,
  branchName: string,
  initiallySealed: boolean
) {
  const fixedAt = new Date('2026-09-01T00:00:00Z');
  const validTo = new Date('2040-01-01T00:00:00Z');
  const rules = { provisional: false, values: {} };
  const ruleSetId = 'jurisdiction_pharmacy_journey_3_e2e';
  const locationId = `${branchId}_store`;
  // Same fixture pattern as pharmacy-counter.spec.ts: only the synthetic
  // jurisdiction row needs platform write scope. All tenant work uses RLS.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
    await tx.jurisdictionRuleSet.createMany({
      skipDuplicates: true,
      data: {
        id: ruleSetId,
        code: 'PHARMACY-JOURNEY-3-E2E',
        version: 1,
        effectiveFrom: fixedAt,
        licenceCategories: { provisional: false, values: ['PHARMACY'] },
        permittedSchedules: { provisional: false, values: ['RX'] },
        prescriptionOnlyClasses: { provisional: false, values: [] },
        prescriptionRetentionDays: rules,
        controlledRegisterFlags: rules,
        pharmacistCoverageRule: {
          provisional: false,
          values: {
            presenceHours: {
              timeZone: 'Asia/Karachi',
              windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' }],
            },
          },
        },
        recordRetentionByClass: rules,
      },
    });
  });

  return tenantTx(db, async (tx) => {
    const addressLine = '3 Synthetic Test Lane';
    await tx.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        name: branchName,
        code: branchId,
        addressLine,
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await tx.pharmacyStockLocation.create({
      data: {
        id: locationId,
        organizationId,
        branchId,
        name: 'Synthetic shelf',
        code: 'J3-STORE',
        kind: 'STORE',
      },
    });
    await tx.pharmacyBranch.update({
      where: { id: branchId },
      data: { defaultStockLocationId: locationId },
    });
    await tx.pharmacyBranchAssignment.create({
      data: { organizationId, branchId, userId: cashierId },
    });
    const { pharmacyOtherBranchAvailability } = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { pharmacyOtherBranchAvailability: true },
    });
    await tx.organization.update({
      where: { id: organizationId },
      data: { pharmacyOtherBranchAvailability: true },
    });
    await tx.branchRegulatoryProfile.create({
      data: {
        organizationId,
        branchId,
        version: 1,
        effectiveFrom: fixedAt,
        provinceCode: 'PB',
        jurisdictionRuleSetId: ruleSetId,
        premises: { addressLine, city: 'Lahore' },
        licenceCategory: 'PHARMACY',
        licenceNumber: 'SYNTHETIC-JOURNEY-3',
        licenceValidFrom: fixedAt,
        licenceValidTo: validTo,
        licenceEvidenceFileRef: 'evidence://journey-3/synthetic-licence',
        permittedSchedules: ['RX'],
        qualifiedPersonRegistration: 'SYNTHETIC-QP-JOURNEY-3',
        qualifiedPersonValidFrom: fixedAt,
        qualifiedPersonValidTo: validTo,
        qualifiedPersonCoverageRosterRef: 'evidence://journey-3/synthetic-roster',
        fiscalStatus: 'REGISTERED',
        retentionPolicy: {},
      },
    });
    const scope = { organizationId, branchId, actorId: adminId };
    const batch = await tx.pharmacyManufacturingBatch.findUniqueOrThrow({
      where: { id: medicine.batchId },
    });
    if (!batch.expiresAt)
      throw new Error('The synthetic counter seed must give this batch an expiry.');
    const { lot } = await receiveLot(tx as unknown as ScopedDb, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: medicine.packLevelIds.box,
      stockLocationId: locationId,
      unitsPerPack: medicine.unitsPerPack,
      supplierName: 'Synthetic Pack Split Supply E2E',
      supplierInvoiceRef: branchId,
      unitCostMinor: 125,
      printedMrpMinor: medicine.printedMrpMinor,
      receivedExpiresAt: batch.expiresAt,
      receivedExpiryPrecision: batch.expiryPrecision,
      quantityUnits: medicine.unitsPerPack,
      idempotencyKey: `${branchId}:receive`,
      receivedAt: fixedAt,
    });
    // The companion case starts with one opened box, not a different medicine or a second pack.
    if (!initiallySealed)
      await breakPack(tx as unknown as ScopedDb, scope, {
        inventoryLotId: lot.id,
        stockLocationId: locationId,
        requiredLooseUnits: medicine.unitsPerPack,
        idempotencyKey: `${branchId}:open`,
        at: fixedAt,
      });
    return { lotId: lot.id, pharmacyOtherBranchAvailability };
  });
}

export async function assertStock(
  db: PrismaClient,
  branchId: string,
  lotId: string,
  onHandUnits: number,
  sealedPacks = 0
) {
  const rows = await tenantTx(db, (tx) =>
    tx.pharmacyStockBalance.findMany({
      where: {
        organizationId,
        branchId: { in: [branchId, PHARMACY_E2E.branchId] },
        disposition: 'AVAILABLE',
        lot: { manufacturingBatchId: medicine.batchId },
      },
      select: {
        branchId: true,
        inventoryLotId: true,
        onHandUnits: true,
        sealedPacks: true,
        looseUnits: true,
      },
    })
  );
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.branchId === branchId)).toEqual({
    branchId,
    inventoryLotId: lotId,
    onHandUnits,
    sealedPacks,
    looseUnits: onHandUnits - sealedPacks * medicine.unitsPerPack,
  });
  expect(rows.find((row) => row.branchId === PHARMACY_E2E.branchId)).toMatchObject({
    onHandUnits: medicine.onHandUnits,
    sealedPacks: 3,
    looseUnits: 200,
  });
}

export async function assertPaid(
  db: PrismaClient,
  branchId: string,
  lotId: string,
  receiptNumber: number,
  units: number,
  minor: number
) {
  const sales = await tenantTx(db, (tx) =>
    tx.pharmacySale.findMany({
      where: { organizationId, branchId, receiptNumber },
      include: {
        lines: { include: { allocations: true } },
        tenders: true,
        events: { where: { kind: 'COMPLETED' } },
      },
    })
  );
  expect(sales).toHaveLength(1);
  const [sale] = sales;
  expect(sale).toMatchObject({
    status: 'COMPLETED',
    createdByUserId: cashierId,
    completedAt: expect.any(Date),
    lines: [
      {
        medicineId: medicine.id,
        presentationId: medicine.presentationId,
        saleUnit: 'UNIT',
        quantity: units,
        canonicalUnits: units,
        unitPriceMinor: 250,
        grossMinor: minor,
        discountMinor: 0,
        allocations: [{ inventoryLotId: lotId, canonicalUnits: units, grossMinor: minor }],
      },
    ],
    tenders: [
      {
        type: 'CASH',
        actorId: cashierId,
        branchId,
        amountMinor: minor,
        cashReceivedMinor: minor,
        changeGivenMinor: 0,
        drawerSessionId: expect.any(String),
      },
    ],
    events: [
      {
        kind: 'COMPLETED',
        actorId: cashierId,
        branchId,
        payload: {
          receiptNumber,
          saleId: sale.id,
          lines: [
            {
              medicineId: medicine.id,
              allocations: [
                { inventoryLotId: lotId, batchNumber: medicine.batchNumber, canonicalUnits: units },
              ],
            },
          ],
        },
      },
    ],
  });
  // The general mutation audit is written independently of the sale transaction.
  await expect
    .poll(
      () =>
        tenantTx(db, (tx) =>
          tx.auditLog.findMany({
            where: {
              organizationId,
              actorId: cashierId,
              action: 'pharmacySales.tender',
              input: { path: ['saleId'], equals: sale.id },
            },
            select: { source: true, outcome: true, metadata: true },
          })
        ),
      { message: `durable tender audit for receipt ${receiptNumber}` }
    )
    .toMatchObject([{ source: 'TRPC', outcome: 'SUCCESS', metadata: { branchId } }]);
}

export async function assertNoExtraSales(db: PrismaClient, branchId: string, count: number) {
  await tenantTx(db, async (tx) => {
    expect(await tx.pharmacySale.count({ where: { organizationId, branchId } })).toBe(count);
    expect(await tx.pharmacyTender.count({ where: { organizationId, branchId } })).toBe(count);
  });
}

export async function assertSealedRefusal(db: PrismaClient, branchId: string) {
  await tenantTx(db, async (tx) => {
    const where = { organizationId, branchId };
    expect(await tx.pharmacySaleLine.count({ where })).toBe(0);
    expect(await tx.pharmacyTender.count({ where })).toBe(0);
  });
  await expect
    .poll(
      () =>
        tenantTx(db, (tx) =>
          tx.auditLog.findMany({
            where: {
              organizationId,
              actorId: cashierId,
              action: 'pharmacySales.addLine',
              metadata: { path: ['branchId'], equals: branchId },
            },
            select: { outcome: true, errorCode: true, errorMessage: true },
          })
        ),
      { message: 'durable refusal audit for sealed stock' }
    )
    .toEqual([
      { outcome: 'FAILURE', errorCode: 'BAD_REQUEST', errorMessage: 'INVALID_ARRANGEMENT' },
    ]);
}

export async function withPackBranch<T>(
  baseURL: string | undefined,
  branchName: string,
  initiallySealed: boolean,
  run: (fixture: {
    db: PrismaClient;
    branchId: string;
    lotId: string;
    origin: string;
  }) => Promise<T>
) {
  const databaseUrl = resolvePharmacyE2eDatabaseUrl({
    ...process.env,
    STAGING_DEMO_SEED: undefined,
  });
  const localHosts = ['127.0.0.1', 'localhost'];
  if (
    !baseURL ||
    !localHosts.includes(new URL(baseURL).hostname) ||
    !localHosts.includes(new URL(databaseUrl).hostname) ||
    process.env.STAGING_DEMO_SEED === '1'
  ) {
    throw new Error('Journey 3 requires a local app and a disposable loopback database.');
  }
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  const branchId = `j3_${randomUUID()}`;
  let seeded: Awaited<ReturnType<typeof seedOnePackBranch>> | undefined;
  try {
    const roles = await db.$queryRaw<Array<{ safe: boolean }>>`
      SELECT NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname = current_user
    `;
    expect(roles).toEqual([{ safe: true }]);
    seeded = await seedOnePackBranch(db, branchId, branchName, initiallySealed);
    const { lotId } = seeded;
    await assertStock(db, branchId, lotId, medicine.unitsPerPack, initiallySealed ? 1 : 0);
    return await run({ db, branchId, lotId, origin: new URL(baseURL).origin });
  } finally {
    // Keep immutable stock, payment and audit history. Archive only the branch
    // created for this run so the next viewport/run has no leftover active outlet.
    try {
      if (seeded) {
        const { pharmacyOtherBranchAvailability } = seeded;
        await tenantTx(db, async (tx) => {
          await tx.pharmacyBranch.update({
            where: { organizationId, id: branchId },
            data: { active: false },
          });
          await tx.pharmacyBranchAssignment.updateMany({
            where: { organizationId, branchId, userId: cashierId },
            data: { active: false },
          });
          await tx.organization.update({
            where: { id: organizationId },
            data: { pharmacyOtherBranchAvailability },
          });
        });
      }
    } finally {
      await db.$disconnect();
    }
  }
}
