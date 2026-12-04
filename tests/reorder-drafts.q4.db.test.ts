import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import { planReorderDrafts, readReorderFacts } from '@/lib/pharmacy/reorder-drafts';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

it.skipIf(!url)(
  'proposes unsold medicines using only the selected branch’s level and stock',
  async () => {
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { receiveLot } = await import('@/lib/pharmacy/stock-ledger');
    await assertRlsEnforcingRole(withPlatformDb);
    const organizationId = 'q4_' + randomUUID();
    const policy = { windowDays: 28, coverDays: 14 };
    const now = new Date();
    await withTenantDb(organizationId, async (db) => {
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Q4',
          displayName: 'Q4',
          vertical: 'PHARMACY',
        },
      });
      const medicine = await db.medicine.create({
        data: {
          organizationId,
          productName: 'Sample Q4',
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId, presentation: 'Strip' } },
        },
        include: { presentations: true },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: 'q4',
          version: 1,
          level: 'STRIP',
          unitsPerParent: 6,
          effectiveFrom: new Date('2025-01-01'),
        },
      });
      const supplier = await db.pharmacySupplier.create({
        data: {
          organizationId,
          name: 'Sample distributor',
          authorized: true,
          licences: {
            create: {
              licenceType: 'DRUG_SALE',
              licenceNumber: 'Q4',
              issuingAuthority: 'Test authority',
              issuedAt: new Date('2025-01-01'),
              expiresAt: new Date('2099-01-01'),
              verifiedAt: new Date('2025-01-02'),
              verifiedByUserId: 'test',
            },
          },
        },
      });
      const order = await db.pharmacyPurchaseOrder.create({
        data: {
          organizationId,
          supplierId: supplier.id,
          status: 'APPROVED',
          reference: 'Q4',
          createdByUserId: 'buyer',
          approvedByUserId: 'manager',
          approvedAt: now,
        },
      });
      await db.pharmacyPurchaseOrderLine.create({
        data: {
          organizationId,
          purchaseOrderId: order.id,
          lineNumber: 1,
          medicineId: medicine.id,
          packLevelId: pack.id,
          orderedPacks: 1,
          canonicalUnitsPerPack: 6,
          orderedCanonicalUnits: 6,
          listPricePerPackMinor: 180,
        },
      });
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId,
          medicineId: medicine.id,
          batchNumber: 'Q4',
          expiresAt: new Date('2099-01-01'),
          expiryPrecision: 'DAY',
        },
      });
      const cases = [
        { code: 'empty', units: 0, packs: 2, reason: 'out of stock' },
        { code: 'low', units: 3, packs: 2, reason: 'below reorder level' },
        { code: 'level', units: 10, packs: 0, reason: 'at reorder level' },
        { code: 'covered', units: 12, packs: null, reason: '' },
      ];
      const branches = [];
      for (const scenario of cases) {
        const { code, units } = scenario;
        const branch = await db.pharmacyBranch.create({
          data: {
            organizationId,
            code,
            name: code,
            addressLine: 'QA Road',
            city: 'Sample',
            provinceCode: 'PB',
          },
        });
        const branchId = branch.id;
        branches.push({ branchId, ...scenario });
        await db.pharmacySafetyStock.create({
          data: {
            organizationId,
            branchId,
            medicineId: medicine.id,
            safetyStockUnits: 10,
            approvedByUserId: 'buyer',
            approvedAt: now,
          },
        });
        if (units) {
          const location = await db.pharmacyStockLocation.create({
            data: { organizationId, branchId, name: 'Store', code: 'STORE', kind: 'STORE' },
          });
          await receiveLot(
            db,
            { organizationId, branchId, actorId: 'buyer' },
            {
              manufacturingBatchId: batch.id,
              packLevelId: pack.id,
              stockLocationId: location.id,
              unitsPerPack: 6,
              supplierName: supplier.name,
              supplierInvoiceRef: code,
              unitCostMinor: 30,
              printedMrpMinor: 50,
              receivedExpiresAt: new Date('2099-01-01'),
              receivedExpiryPrecision: 'DAY',
              quantityUnits: units,
              idempotencyKey: code,
              receivedAt: now,
            }
          );
        }
      }
      for (const { branchId, units, packs, reason } of branches) {
        const facts = await readReorderFacts(db, { organizationId, branchId }, policy, now);
        const plan = planReorderDrafts(facts, policy);
        const lines = plan.drafts.flatMap((draft) => draft.lines);
        if (packs === null) {
          expect(lines).toEqual([]);
          expect(plan.unassigned).toEqual([]);
        } else {
          expect(lines).toHaveLength(1);
          expect(lines[0]).toMatchObject({
            medicineId: medicine.id,
            soldUnits: 0,
            onHandUnits: units,
            shortfallUnits: 10 - units,
            suggestedPacks: packs,
          });
          expect(lines[0]!.explanation.toLowerCase()).toContain(reason);
        }
      }
    });
  }
);
