// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';
import {
  postSaleLineEntry,
  postSaleReturnEntry,
  postUnidentifiedSaleReturnEntry,
} from './finance-postings';
import { growthReceiptMoney } from './growth-evidence';
import { addSaleLine, createSale } from './sales';
import { receiveLot } from './stock-ledger';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const organizationId = `growth-test-${randomUUID()}`;
const scope = { organizationId, branchId: `${organizationId}-branch`, actorId: 'synthetic-actor' };
const postingAt = new Date('2027-01-01T09:00:00.000Z');
const returnedAt = new Date('2027-01-02T09:00:00.000Z');
const returnPostingAt = new Date('2027-01-02T09:00:00.500Z');
const after = (at: Date) => new Date(at.getTime() + 1);
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

async function readMoney(db: ScopedDb, saleId: string, cutoff: Date, branchId = scope.branchId) {
  return db.$queryRaw<{ complete: boolean; sales: string; margin: string }[]>(Prisma.sql`
    SELECT m.complete, m.sales::text AS sales, m.margin::text AS margin
    FROM pharmacy_sales s CROSS JOIN LATERAL (${growthReceiptMoney(cutoff)}) m
    WHERE s.id = ${saleId} AND s."branchId" = ${branchId}
  `);
}

suite('growth receipt money on migrated PostgreSQL', () => {
  const ruleSetIds: string[] = [];
  let emptySaleId: string;
  let saleId: string;
  let lineId: string;
  let quarantineLocationId: string;
  let locationId: string;
  let firstLotId: string;

  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
      !/(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/.test(target.pathname.slice(1)) ||
      target.search
    ) {
      throw new Error('Use an isolated local test database.');
    }
    process.env.DATABASE_URL = url;
    const scoped = await import('@/lib/tenancy/scoped-db');
    ({ withTenantDb, withPlatformDb } = scoped);
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        },
      })
    );
    const tenant = <T>(run: (db: ScopedDb) => Promise<T>) =>
      withTenantDb(organizationId, run, { skipDrain: true, timeout: 60_000 });
    await tenant((db) =>
      db.pharmacyBranch.create({
        data: {
          id: scope.branchId,
          organizationId,
          code: 'SYNTHETIC',
          name: 'Synthetic branch',
          addressLine: 'Synthetic address',
          city: 'Synthetic city',
          provinceCode: 'PB',
        },
      })
    );
    ruleSetIds.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, scope.branchId));
    await tenant(async (db) => {
      locationId = (
        await db.pharmacyStockLocation.create({
          data: {
            organizationId,
            branchId: scope.branchId,
            code: 'MAIN',
            name: 'Synthetic shelf',
            kind: 'STORE',
          },
        })
      ).id;
      quarantineLocationId = (
        await db.pharmacyStockLocation.create({
          data: {
            organizationId,
            branchId: scope.branchId,
            code: 'HOLD',
            name: 'Synthetic hold',
            kind: 'QUARANTINE',
          },
        })
      ).id;
      const medicine = await db.medicine.create({
        data: {
          organizationId,
          productName: 'Synthetic medicine',
          productFamily: 'PHARMACEUTICAL',
          saleable: true,
          otc: true,
          presentations: { create: { organizationId, presentation: 'Unit' } },
        },
        include: { presentations: true },
      });
      const presentationId = medicine.presentations[0]!.id;
      const receivedAt = new Date('2020-01-01');
      const pack = await db.packLevel.create({
        data: {
          organizationId,
          presentationId,
          versionGroupId: randomUUID(),
          version: 1,
          level: 'UNIT',
          unitsPerParent: 1,
          effectiveFrom: receivedAt,
        },
      });
      const lots = [];
      for (const [units, price, cost, expiresAt] of [
        [2, 50, 20, new Date('2099-01-01')],
        [1, 51, 30, new Date('2099-02-01')],
      ] as const) {
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId,
            medicineId: medicine.id,
            batchNumber: randomUUID(),
            expiresAt,
            expiryPrecision: 'DAY',
          },
        });
        lots.push(
          await receiveLot(db, scope, {
            manufacturingBatchId: batch.id,
            packLevelId: pack.id,
            stockLocationId: locationId,
            unitsPerPack: 1,
            supplierName: 'Synthetic supplier',
            supplierInvoiceRef: randomUUID(),
            unitCostMinor: cost,
            printedMrpMinor: price,
            receivedExpiresAt: expiresAt,
            receivedExpiryPrecision: 'DAY',
            quantityUnits: units,
            idempotencyKey: randomUUID(),
            receivedAt,
          })
        );
      }
      firstLotId = lots[0]!.lot.id;
      emptySaleId = (await createSale(db, scope)).id;
      saleId = (await createSale(db, scope)).id;
      const { line } = await addSaleLine(db, scope, {
        saleId,
        medicineId: medicine.id,
        presentationId,
        packLevelId: pack.id,
        saleUnit: 'UNIT',
        quantity: 3,
        canonicalUnitsPerSaleUnit: 1,
        idempotencyKey: randomUUID(),
      });
      lineId = line.id;
      await postSaleLineEntry(db, scope, { saleLineId: lineId, at: postingAt });
    });
  }, 120_000);

  afterAll(async () => {
    if (ruleSetIds.length) await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
  });

  it('reports missing evidence as incomplete and respects the exclusive posting cutoff', async () => {
    await withTenantDb(organizationId, async (db) => {
      expect(await readMoney(db, emptySaleId, after(postingAt))).toEqual([
        { complete: false, sales: '0', margin: '0' },
      ]);
      expect(await readMoney(db, saleId, postingAt)).toEqual([
        { complete: false, sales: '0', margin: '0' },
      ]);
      expect(await readMoney(db, saleId, after(postingAt))).toEqual([
        { complete: true, sales: '151', margin: '81' },
      ]);
    });
  });

  it('does not read receipts through the wrong branch or tenant', async () => {
    const cutoff = after(postingAt);
    await withTenantDb(organizationId, async (db) => {
      expect(await readMoney(db, saleId, cutoff)).toHaveLength(1);
      expect(await readMoney(db, saleId, cutoff, 'other-synthetic-branch')).toEqual([]);
    });
    await withTenantDb('other-synthetic-business', async (db) => {
      expect(await readMoney(db, saleId, cutoff)).toEqual([]);
    });
  });

  it.each(['identified', 'unidentified'] as const)(
    'withholds completeness until an in-window %s return is posted',
    async (kind) => {
      const rollback = new Error('Roll back synthetic return fixture');
      await expect(
        withTenantDb(
          organizationId,
          async (db) => {
            const saleReturn = await db.pharmacySaleReturn.create({
              data: {
                organizationId,
                branchId: scope.branchId,
                originalSaleId: saleId,
                actorId: scope.actorId,
                reason: 'Synthetic return',
                createdAt: returnedAt,
              },
            });
            const common = {
              organizationId,
              branchId: scope.branchId,
              returnId: saleReturn.id,
              saleLineId: lineId,
              canonicalUnits: kind === 'identified' ? 1 : 2,
              integrityDecision: 'Synthetic only',
              grossMinor: kind === 'identified' ? 50 : 100,
              discountMinor: 0,
              createdAt: returnedAt,
            };
            let post: () => Promise<unknown>;
            if (kind === 'identified') {
              const movement = await db.pharmacyStockMovement.create({
                data: {
                  ...scope,
                  inventoryLotId: firstLotId,
                  stockLocationId: locationId,
                  kind: 'RETURN',
                  disposition: 'AVAILABLE',
                  quantityUnits: 1,
                  sealedPackDelta: 1,
                  looseUnitDelta: 0,
                  idempotencyKey: randomUUID(),
                  occurredAt: returnedAt,
                },
              });
              const line = await db.pharmacySaleReturnLine.create({
                data: {
                  ...common,
                  inventoryLotId: firstLotId,
                  stockLocationId: locationId,
                  stockMovementId: movement.id,
                },
              });
              post = () =>
                postSaleReturnEntry(db, scope, { saleReturnLineId: line.id, at: returnPostingAt });
            } else {
              const hold = await db.pharmacyUnidentifiedReturnHold.create({
                data: { ...common, quarantineLocationId, actorId: scope.actorId },
              });
              post = () =>
                postUnidentifiedSaleReturnEntry(db, scope, {
                  holdingId: hold.id,
                  at: returnPostingAt,
                });
            }

            expect(await readMoney(db, saleId, returnedAt)).toEqual([
              { complete: true, sales: '151', margin: '81' },
            ]);
            expect(await readMoney(db, saleId, after(returnedAt))).toEqual([
              { complete: false, sales: '151', margin: '81' },
            ]);
            await post();
            expect(await readMoney(db, saleId, returnPostingAt)).toEqual([
              { complete: false, sales: '151', margin: '81' },
            ]);
            expect(await readMoney(db, saleId, after(returnPostingAt))).toEqual([
              kind === 'identified'
                ? { complete: true, sales: '101', margin: '51' }
                : { complete: true, sales: '51', margin: '-19' },
            ]);
            throw rollback;
          },
          { skipDrain: true }
        )
      ).rejects.toBe(rollback);
    },
    30_000
  );
});
