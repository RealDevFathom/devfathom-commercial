/** DEV-1070: receipt and review are distinct committed transactions in a disposable DB. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
const tag = (label: string) => `${label}-${randomUUID()}`;
const ids = {
  orgA: tag('org'),
  branchA: tag('branch'),
  clerk: tag('receiver'),
  officer: tag('officer'),
};
const officerScope = { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.officer };
const dbTiming = { maxWait: 60_000, timeout: 60_000 };

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let ledger: typeof import('./stock-ledger');
let drap: typeof import('./drap-monitoring');
let disconnect: (() => Promise<void>) | undefined;

describeIfDatabase('DEV-1070 recall confirmation scope', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    const { db } = await import('@/lib/db');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    withTenantDb = (organizationId, run) => scoped.withTenantDb(organizationId, run, dbTiming);
    ledger = await import('./stock-ledger');
    drap = await import('./drap-monitoring');
    disconnect = () => db.$disconnect();
    await scoped.withPlatformDb(async (tx) => {
      const [role] = await tx.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
      `;
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
      await tx.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
          "deploymentMode", "createdAt", "updatedAt")
        VALUES (${ids.orgA}, ${ids.orgA}, 'Recall test', 'Recall test', 'PHARMACY', 'ACTIVE',
          'SHARED', now(), now())
      `;
    }, dbTiming);
    await withTenantDb(ids.orgA, async (tx) => {
      await seedDepartments(tx, [ids.orgA], ['LEADERSHIP']);
      await tx.user.createMany({
        data: [ids.clerk, ids.officer].map((id) => ({
          id,
          name: id,
          email: `${id}@example.test`,
          department: 'LEADERSHIP',
          title: 'Pharmacy',
        })),
      });
      await tx.pharmacyBranch.create({
        data: {
          id: ids.branchA,
          code: 'A',
          name: 'Branch A',
          addressLine: 'Test shelf',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
    });
  }, 300_000);

  afterAll(async () => {
    await disconnect?.();
  }, 30_000);

  type Stock = { lotId: string; locationId: string };

  async function stock(units: number): Promise<Stock> {
    return withTenantDb(ids.orgA, async (db) => {
      const medicine = await db.medicine.create({
        data: {
          organizationId: ids.orgA,
          productName: tag('medicine'),
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId: ids.orgA, presentation: 'Tablet' } },
        },
        include: { presentations: true },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId: ids.orgA,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: tag('strip'),
          version: 1,
          level: 'STRIP',
          unitsPerParent: 6,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: {
          organizationId: ids.orgA,
          branchId: ids.branchA,
          code: tag('shelf'),
          name: 'Shelf',
          kind: 'STORE',
        },
      });
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ids.orgA,
          medicineId: medicine.id,
          batchNumber: tag('original-batch'),
          expiresAt: new Date(Date.now() + 60 * 86_400_000),
          expiryPrecision: 'DAY',
        },
      });
      const { lot } = await ledger.receiveLot(
        db,
        { ...officerScope, actorId: ids.clerk },
        {
          manufacturingBatchId: batch.id,
          packLevelId: pack.id,
          stockLocationId: location.id,
          unitsPerPack: 6,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: tag('invoice'),
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: batch.expiresAt!,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: units,
          idempotencyKey: tag('receipt'),
          receivedAt: new Date(),
        }
      );
      return { lotId: lot.id, locationId: location.id };
    });
  }

  async function units(at: Stock) {
    const balances = await withTenantDb(ids.orgA, (tx) =>
      tx.pharmacyStockBalance.findMany({
        where: {
          organizationId: ids.orgA,
          branchId: ids.branchA,
          inventoryLotId: at.lotId,
          stockLocationId: at.locationId,
        },
      })
    );
    return {
      saleable: balances.find((row) => row.disposition === 'AVAILABLE')?.onHandUnits ?? 0,
      held: balances.find((row) => row.disposition === 'QUARANTINE')?.onHandUnits ?? 0,
    };
  }

  const entries = (at: Stock) =>
    withTenantDb(ids.orgA, (tx) =>
      tx.pharmacyQuarantineHoldEntry.findMany({
        where: { inventoryLotId: at.lotId, stockLocationId: at.locationId },
      })
    );

  const batchState = (id: string) =>
    withTenantDb(ids.orgA, async (tx) => {
      const batch = await tx.pharmacyManufacturingBatch.findUniqueOrThrow({ where: { id } });
      return batch.state;
    });

  const sell = (medicineId: string, requiredUnits: number) =>
    withTenantDb(ids.orgA, (tx) =>
      ledger.allocateForSale(tx, officerScope, {
        medicineId,
        requiredUnits,
        at: new Date(),
        idempotencyKeyPrefix: tag('sale'),
      })
    );

  it.each(['all-batches', 'single-batch'] as const)(
    'confirms the %s draft after a second batch arrives at the same branch',
    async (recall) => {
      const allBatches = recall === 'all-batches';
      const a = await stock(20);
      const reference = tag('confirmation');
      const { draft, lotA } = await withTenantDb(ids.orgA, async (db) => {
        const lotA = await db.pharmacyInventoryLot.findUniqueOrThrow({
          where: { id: a.lotId },
          include: { batch: true },
        });
        const registration = tag('registration');
        await db.medicine.update({
          where: { id: lotA.batch.medicineId },
          data: { drapRegistrationNumber: registration, saleable: true, otc: true },
        });
        const draft = await drap.ingestDrapNotice(db, officerScope, 'MANUAL', {
          kind: 'RECALL',
          sourceReference: reference,
          drapRegistrationNumber: registration,
          ...(allBatches ? { batchNumbers: [] } : { batchNumbers: [lotA.batch.batchNumber!] }),
          reason: 'Synthetic confirmation-time stock check',
        });
        return { draft, lotA };
      });
      expect(draft).toMatchObject({
        matchStatus: 'MATCHED',
        reviewStatus: 'PENDING_REVIEW',
        matchDetails: { batchIds: [lotA.batch.id] },
      });

      // These transactions are separate requests. The draft is already committed when the
      // receiver creates a new batch and stocks it at the original batch's branch and shelf.
      const medicineId = lotA.batch.medicineId;
      const { lot, movement } = await withTenantDb(ids.orgA, async (db) => {
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: ids.orgA,
            medicineId,
            batchNumber: tag('arrived-after-draft'),
            expiresAt: lotA.batch.expiresAt!,
            expiryPrecision: 'DAY',
          },
        });
        return ledger.receiveLot(
          db,
          { ...officerScope, actorId: ids.clerk },
          {
            manufacturingBatchId: batch.id,
            packLevelId: lotA.packLevelId,
            stockLocationId: a.locationId,
            unitsPerPack: 6,
            supplierName: 'Distributor Ltd',
            supplierInvoiceRef: tag('invoice'),
            unitCostMinor: 1200,
            printedMrpMinor: 2000,
            receivedExpiresAt: batch.expiresAt!,
            receivedExpiryPrecision: 'DAY',
            quantityUnits: 14,
            idempotencyKey: tag('receipt'),
            receivedAt: new Date(),
            quarantine: {
              units: 3,
              stockLocationId: a.locationId,
              idempotencyKey: tag('rejected'),
              reason: 'Damaged in transit',
            },
          }
        );
      });
      const arrival = { lotId: lot.id, locationId: a.locationId };
      expect(await batchState(lot.manufacturingBatchId)).toBe('ACTIVE');
      expect(await units(arrival)).toEqual({ saleable: 14, held: 3 });
      expect(movement).toMatchObject({
        disposition: 'AVAILABLE',
        sealedPackDelta: 2,
        looseUnitDelta: 2,
      });

      const note = 'Checked by the safety officer';
      const confirmed = await withTenantDb(ids.orgA, (db) =>
        drap.confirmDrapRecall(db, officerScope, draft.id, note)
      );
      expect(await batchState(lot.manufacturingBatchId)).toBe(allBatches ? 'RECALLED' : 'ACTIVE');
      expect(await units(arrival)).toEqual(
        allBatches ? { saleable: 0, held: 17 } : { saleable: 14, held: 3 }
      );
      expect(await units(a)).toEqual({ saleable: 0, held: 20 });
      expect(confirmed).toMatchObject({
        reviewStatus: 'CONFIRMED',
        reviewNote: note,
        reviewedById: ids.officer,
      });

      await withTenantDb(ids.orgA, async (db) => {
        const notice = await db.pharmacyRecallNotice.findUniqueOrThrow({
          where: { id: confirmed.recallNoticeId! },
        });
        expect(notice).toMatchObject({
          reference,
          createdById: ids.officer,
          medicineId: allBatches ? medicineId : null,
          batchId: allBatches ? null : lotA.batch.id,
        });
        const actions = await db.pharmacyRecallQuarantineAction.findMany({
          where: { recallNoticeId: notice.id },
        });
        expect(actions.map((action) => action.inventoryLotId).sort()).toEqual(
          (allBatches ? [a.lotId, lot.id] : [a.lotId]).sort()
        );
        const hold = actions.find((action) => action.inventoryLotId === lot.id);
        if (allBatches) {
          expect(hold).toMatchObject({
            ingestId: draft.id,
            branchId: ids.branchA,
            stockLocationId: a.locationId,
            quantityUnits: 14,
          });
          const legs = await db.pharmacyStockMovement.findMany({
            where: { id: { in: [hold!.removedMovementId, hold!.heldMovementId] } },
            orderBy: { quantityUnits: 'asc' },
          });
          expect(legs).toMatchObject([
            {
              actorId: ids.officer,
              disposition: 'AVAILABLE',
              quantityUnits: -14,
              sealedPackDelta: -2,
              looseUnitDelta: -2,
            },
            {
              actorId: ids.officer,
              disposition: 'QUARANTINE',
              quantityUnits: 14,
              sealedPackDelta: 2,
              looseUnitDelta: 2,
            },
          ]);
        }
      });

      if (allBatches) {
        await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
        await withTenantDb(ids.orgA, (db) =>
          drap.reverseRecallQuarantine(
            db,
            officerScope,
            confirmed.recallNoticeId!,
            'Synthetic clearance'
          )
        );
        // The original disposition was restored, but explicit batch release is separate.
        await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
        expect(await units(arrival)).toEqual({ saleable: 14, held: 3 });
        expect(await entries(arrival)).toEqual([
          expect.objectContaining({ authority: 'INVENTORY', origin: 'GOODS_IN', quantityUnits: 3 }),
        ]);
      } else {
        const sale = await sell(medicineId, 1);
        expect(sale.allocations).toEqual([
          expect.objectContaining({ inventoryLotId: lot.id, units: 1 }),
        ]);
      }
    },
    120_000
  );
});
