import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  lotDimension,
  medicineHasIngredient,
  type PharmacyReportDimensions,
} from './report-dimensions';

const url = process.env.TEST_DATABASE_URL;
const organizationId = `report-dimensions-${randomUUID()}`;
const foreignOrganizationId = `report-dimensions-${randomUUID()}`;
const at = new Date('2026-09-02T09:00:00.000Z');
const printedExpiry = new Date('2027-06-01T00:00:00.000Z');

describe.skipIf(!url)('report dimensions on migrated PostgreSQL', () => {
  let scoped: typeof import('@/lib/tenancy/scoped-db');
  let receiving: typeof import('./goods-receipt');
  let local: Awaited<ReturnType<typeof fixture>>;
  let foreign: Awaited<ReturnType<typeof fixture>>;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.PLATFORM_ENCRYPTION_KEY ??= Buffer.alloc(32, 1).toString('base64');
    scoped = await import('@/lib/tenancy/scoped-db');
    receiving = await import('./goods-receipt');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.organization.createMany({
        data: [organizationId, foreignOrganizationId].map((id) => ({
          id,
          slug: id,
          legalName: id,
          displayName: id,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        })),
      })
    );
    local = await fixture(organizationId, true);
    foreign = await fixture(foreignOrganizationId, false);
  }, 120_000);

  async function fixture(org: string, postReceipt: boolean) {
    const { expiryInstant } = await import('./stock-ledger');
    return scoped.withTenantDb(org, async (db) => {
      const branch = async (code: string) =>
        db.pharmacyBranch.create({
          data: {
            organizationId: org,
            code,
            name: code,
            addressLine: 'Synthetic address',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
      const main = await branch('MAIN');
      const neighbor = await branch('OTHER');
      const ingredient = await db.ingredient.create({
        data: { organizationId: org, name: 'Synthetic ingredient' },
      });
      const supplier = await db.pharmacySupplier.create({
        data: {
          organizationId: org,
          name: 'Synthetic distributor',
          authorized: true,
          licences: {
            create: {
              licenceType: 'DRUG_SALE',
              licenceNumber: 'Synthetic-licence',
              issuingAuthority: 'Synthetic authority',
              issuedAt: new Date('2025-01-01Z'),
              expiresAt: new Date('2099-01-01Z'),
              verifiedAt: at,
            },
          },
        },
      });
      const otherSupplier = await db.pharmacySupplier.create({
        data: { organizationId: org, name: 'Another synthetic distributor' },
      });
      const product = async (name: string, withIngredient: boolean) => {
        const medicine = await db.medicine.create({
          data: {
            organizationId: org,
            productName: name,
            productFamily: 'PHARMACEUTICAL',
            presentations: { create: { organizationId: org, presentation: 'Test strip' } },
            ...(withIngredient
              ? {
                  strengths: {
                    create: [
                      { organizationId: org, ingredientId: ingredient.id, value: 1, unit: 'mg' },
                      { organizationId: org, ingredientId: ingredient.id, value: 2, unit: 'mg' },
                    ],
                  },
                }
              : {}),
          },
          include: { presentations: true },
        });
        const pack = await db.packLevel.create({
          data: {
            organizationId: org,
            presentationId: medicine.presentations[0]!.id,
            versionGroupId: name,
            version: 1,
            level: 'STRIP',
            unitsPerParent: 10,
            effectiveFrom: at,
          },
        });
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: org,
            medicineId: medicine.id,
            batchNumber: name,
            expiresAt: expiryInstant(printedExpiry, 'DAY'),
          },
        });
        return { medicine, pack, batch };
      };
      const matched = await product('matching-batch', true);
      const unmatched = await product('unmatched-batch', false);
      const openingLot = (
        label: string,
        branchId: string,
        p = matched,
        supplierName = supplier.name
      ) =>
        db.pharmacyInventoryLot.create({
          data: {
            organizationId: org,
            branchId,
            manufacturingBatchId: p.batch.id,
            packLevelId: p.pack.id,
            unitsPerPack: 10,
            supplierName,
            supplierInvoiceRef: label,
            unitCostMinor: 1_000,
            printedMrpMinor: 25_000,
            receivedAt: at,
          },
        });
      const fallback = await openingLot('opening', main.id);
      const anotherBranch = await openingLot('other-branch', neighbor.id);
      const wrongIngredient = await openingLot('wrong-ingredient', main.id, unmatched);
      const wrongSupplier = await openingLot(
        'wrong-supplier',
        main.id,
        matched,
        otherSupplier.name
      );
      let receiptLot: string | null = null;
      if (postReceipt) {
        const branchId = main.id;
        const actorId = 'synthetic-receiver';
        const store = await db.pharmacyStockLocation.create({
          data: { organizationId: org, branchId, code: 'STORE', name: 'Store', kind: 'STORE' },
        });
        const draft = await db.pharmacyGoodsReceipt.create({
          data: {
            organizationId: org,
            branchId,
            reference: 'receipt',
            supplierId: supplier.id,
            supplierInvoiceRef: 'receipt',
            supplierInvoiceDate: at,
            warrantyEvidenceRef: 'receipt',
            receivedByUserId: actorId,
            receivedAt: at,
            directPurchase: true,
            bypassReason: 'Synthetic emergency direct purchase',
            bypassApprovedByUserId: 'synthetic-approver',
            bypassApprovedAt: at,
            lines: {
              create: {
                lineNumber: 1,
                medicineId: matched.medicine.id,
                packLevelId: matched.pack.id,
                batchNumber: matched.batch.batchNumber!,
                printedExpiry,
                expiryPrecision: 'DAY',
                printedMrpMinor: 25_000,
                canonicalUnitsPerPack: 10,
                receivedPacks: 1,
                receivedCanonicalUnits: 10,
                acceptedCanonicalUnits: 10,
                invoicedPricePerPackMinor: 10_000,
                unitCostMinor: 1_000,
                stockLocationId: store.id,
              },
            },
          },
        });
        const posted = await receiving.postGoodsReceipt(
          db,
          { organizationId: org, branchId, actorId },
          { goodsReceiptId: draft.id, at }
        );
        receiptLot = posted.lines[0]!.inventoryLotId;
      }
      return {
        main,
        anotherBranch,
        matched,
        unmatched,
        ingredient,
        supplier,
        otherSupplier,
        fallback,
        wrongSupplier,
        wrongIngredient,
        receiptLot,
      };
    });
  }

  async function lotIds(
    db: ScopedDb,
    branchId: string,
    filters: PharmacyReportDimensions,
    withIngredient = true
  ) {
    const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT lot."id" FROM "pharmacy_inventory_lots" lot
      WHERE lot."branchId"=${branchId} ${lotDimension(Prisma.sql`lot`, filters, withIngredient)}
      ORDER BY lot."id"
    `);
    return rows.map(({ id }) => id);
  }

  it('intersects dimensions without duplicating lots or crossing business or branch scope', async () => {
    const { fallback, receiptLot, wrongSupplier, wrongIngredient } = local;
    expect(receiptLot).toBeTruthy();
    const branchId = local.main.id;
    const supplierId = local.supplier.id;
    const ingredientId = local.ingredient.id;
    const batchId = local.matched.batch.id;
    await scoped.withTenantDb(organizationId, async (db) => {
      expect(await lotIds(db, branchId, {})).toEqual(
        [fallback.id, receiptLot!, wrongSupplier.id, wrongIngredient.id].sort()
      );
      expect(await lotIds(db, branchId, { supplierId })).toEqual(
        [fallback.id, receiptLot!, wrongIngredient.id].sort()
      );
      expect(await lotIds(db, branchId, { ingredientId })).toEqual(
        [fallback.id, receiptLot!, wrongSupplier.id].sort()
      );
      expect(await lotIds(db, branchId, { batchId: local.unmatched.batch.id })).toEqual([
        wrongIngredient.id,
      ]);
      expect(await lotIds(db, branchId, { supplierId, ingredientId, batchId })).toEqual(
        [fallback.id, receiptLot!].sort()
      );
      expect(
        await lotIds(db, branchId, { supplierId, ingredientId: foreign.ingredient.id }, false)
      ).toEqual([fallback.id, receiptLot!, wrongIngredient.id].sort());
      expect(await lotIds(db, branchId, { supplierId: local.otherSupplier.id })).toEqual([
        wrongSupplier.id,
      ]);
      for (const filters of [
        { supplierId: foreign.supplier.id },
        { ingredientId: foreign.ingredient.id },
        { batchId: foreign.matched.batch.id },
      ]) {
        expect(await lotIds(db, branchId, filters)).toEqual([]);
      }
      expect(
        await lotIds(db, local.anotherBranch.branchId, { supplierId, ingredientId, batchId })
      ).toEqual([local.anotherBranch.id]);
      expect(await lotIds(db, foreign.main.id, {})).toEqual([]);

      // The posted receipt remains authoritative after a new supplier reuses the
      // old name. Only lots without a source receipt may match the snapshot.
      await db.pharmacySupplier.update({
        where: { id: supplierId },
        data: { name: 'Renamed synthetic distributor' },
      });
      const replacement = await db.pharmacySupplier.create({
        data: { organizationId, name: local.supplier.name },
      });
      expect(await lotIds(db, branchId, { supplierId })).toEqual([receiptLot!]);
      expect(await lotIds(db, branchId, { supplierId: replacement.id })).toEqual(
        [fallback.id, wrongIngredient.id].sort()
      );
    });
  }, 30_000);

  it('tests ingredient membership for the specified medicine and organization', async () => {
    const otherIngredient = await scoped.withTenantDb(organizationId, (db) =>
      db.ingredient.create({ data: { organizationId, name: 'Unrelated synthetic ingredient' } })
    );
    await scoped.withTenantDb(organizationId, async (db) => {
      async function hasIngredient(org: string, medicine: string, ingredient: string) {
        const [{ matches }] = await db.$queryRaw<[{ matches: boolean }]>(Prisma.sql`
          SELECT ${medicineHasIngredient(Prisma.sql`${org}`, Prisma.sql`${medicine}`, ingredient)} AS matches
        `);
        return matches;
      }
      expect(
        await hasIngredient(organizationId, local.matched.medicine.id, local.ingredient.id)
      ).toBe(true);
      expect(
        await hasIngredient(organizationId, local.unmatched.medicine.id, local.ingredient.id)
      ).toBe(false);
      expect(
        await hasIngredient(organizationId, local.matched.medicine.id, otherIngredient.id)
      ).toBe(false);
      expect(
        await hasIngredient(foreignOrganizationId, local.matched.medicine.id, local.ingredient.id)
      ).toBe(false);
    });
  });
});
