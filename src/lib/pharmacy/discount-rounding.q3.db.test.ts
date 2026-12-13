// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { addSaleLine, createSale } from './sales';
import { receiveLot } from './stock-ledger';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  assertDisposableRlsDatabase(url, {});
  process.env.DATABASE_URL = url;
}
const org = 'q3_' + randomUUID();
const scope = { organizationId: org, branchId: org + '_branch', actorId: org + '_manager' };
const tenant = <T>(fn: (db: ScopedDb) => Promise<T>) => withTenantDb(org, fn);
const rules: string[] = [];
let locationId: string;

describe.skipIf(!url)('Q3 counter promotion at the stored owner maximum', () => {
  beforeAll(async () => {
    await withPlatformDb(async (db) => {
      await db.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: org,
          displayName: org,
          status: 'ACTIVE',
          vertical: 'PHARMACY',
          pharmacyMaxDiscountBps: 500,
        },
      });
    });
    locationId = await tenant(async (db) => {
      await db.organizationDepartment.create({
        data: { organizationId: org, key: 'counter', name: 'Counter' },
      });
      await db.user.create({
        data: {
          id: scope.actorId,
          organizationId: org,
          name: 'Manager',
          role: 'ADMIN',
          department: 'counter',
          title: 'Manager',
          email: org + '@example.test',
        },
      });
      await db.userPermissionOverride.createMany({
        data: [
          ['pharmacy:manage', 'Synthetic promotion manager'],
          // OW3: the manager works across branches by the personal grant, not by role ADMIN.
          ['pharmacy:all-branches', 'OW3 personal all-branches grant'],
        ].map(([capability, reason]) => ({
          organizationId: org,
          userId: scope.actorId,
          capability: capability!,
          effect: 'ALLOW' as const,
          reason: reason!,
        })),
      });
      await db.pharmacyBranch.create({
        data: {
          id: scope.branchId,
          organizationId: org,
          code: 'Q3',
          name: 'Test branch',
          addressLine: 'Test address',
          city: 'Test city',
          provinceCode: 'PB',
        },
      });
      return (
        await db.pharmacyStockLocation.create({
          data: {
            organizationId: org,
            branchId: scope.branchId,
            code: 'stock',
            name: 'Test stock',
            kind: 'STORE',
          },
        })
      ).id;
    });
    rules.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, scope.branchId));
  });
  afterAll(() => retirePharmacyRegulatoryRules(withPlatformDb, rules));

  it.each([
    [500, 63],
    [501, 0],
  ])('saves the correct line discount for %i bps', async (rate, expected) => {
    await tenant(async (db) => {
      const medicine = await db.medicine.create({
        data: {
          organizationId: org,
          productName: randomUUID(),
          productFamily: 'PHARMACEUTICAL',
          saleable: true,
          otc: true,
          presentations: { create: { organizationId: org, presentation: 'Strip' } },
        },
        include: { presentations: true },
      });
      const presentationId = medicine.presentations[0]!.id;
      const pack = await db.packLevel.create({
        data: {
          organizationId: org,
          presentationId,
          versionGroupId: randomUUID(),
          version: 1,
          level: 'UNIT',
          unitsPerParent: 1,
          effectiveFrom: new Date(0),
        },
      });
      const expiry = new Date('2099-01-01');
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: org,
          medicineId: medicine.id,
          batchNumber: randomUUID(),
          expiresAt: expiry,
          expiryPrecision: 'DAY',
        },
      });
      await receiveLot(db, scope, {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: locationId,
        unitsPerPack: 1,
        supplierName: 'Synthetic',
        supplierInvoiceRef: randomUUID(),
        unitCostMinor: 100,
        printedMrpMinor: 1250,
        receivedExpiresAt: expiry,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 1,
        idempotencyKey: randomUUID(),
        receivedAt: new Date('2020-01-01'),
      });
      const promotion = await db.pharmacyPromotion.create({
        data: {
          organizationId: org,
          branchId: scope.branchId,
          name: 'Test promotion',
          medicineId: medicine.id,
          benefitBasisPoints: rate,
          effectiveFrom: new Date(0),
          effectiveTo: expiry,
          createdByUserId: scope.actorId,
        },
      });
      const sale = await createSale(db, scope);
      const added = await addSaleLine(
        db,
        scope,
        {
          saleId: sale.id,
          medicineId: medicine.id,
          presentationId,
          packLevelId: pack.id,
          saleUnit: 'UNIT',
          quantity: 1,
          canonicalUnitsPerSaleUnit: 1,
          idempotencyKey: randomUUID(),
        },
        { applyCounterPromotions: true }
      );
      const saved = await db.pharmacySaleLine.findUniqueOrThrow({ where: { id: added.line.id } });
      expect(saved).toMatchObject({
        grossMinor: 1250,
        discountMinor: expected,
        promotionId: expected ? promotion.id : null,
      });
      if (rate > 500) expect(added).toMatchObject({ promotionNotice: 'PROMOTION_ABOVE_MAXIMUM' });
    });
  });
});
