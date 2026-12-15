import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import {
  planReorderDrafts,
  readReorderFacts,
  REORDER_MAX_DRAFT_LINES,
} from '@/lib/pharmacy/reorder-drafts';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

it.skipIf(!url)(
  'proposes uncovered demand using sales, levels, available stock and open orders at the selected branch',
  async () => {
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { receiveLot } = await import('@/lib/pharmacy/stock-ledger');
    const { pharmacyPurchasingRouter } = await import('@/server/routers/pharmacy-purchasing');
    await assertRlsEnforcingRole(withPlatformDb);
    const organizationId = 'q4_' + randomUUID();
    const policy = { windowDays: 28, coverDays: 14 };
    const foreignBranch = await withTenantDb(`${organizationId}_other`, async (db) => {
      const otherId = `${organizationId}_other`;
      await db.organization.create({
        data: {
          id: otherId,
          slug: otherId,
          legalName: 'Other Q4',
          displayName: 'Other Q4',
          vertical: 'PHARMACY',
        },
      });
      return db.pharmacyBranch.create({
        data: {
          organizationId: otherId,
          code: 'other',
          name: 'Other',
          addressLine: 'QA Road',
          city: 'Sample',
          provinceCode: 'PB',
        },
      });
    });
    const now = new Date();
    const yesterday = new Date(now.getTime() - 86_400_000);
    const pastExpiry = new Date(now.getTime() - 43_200_000);
    const futureExpiry = new Date('2099-01-01');
    await withTenantDb(organizationId, async (db) => {
      const organization = await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Q4',
          displayName: 'Q4',
          vertical: 'PHARMACY',
        },
      });
      const department = await db.organizationDepartment.create({
        data: { organizationId, key: 'PHARMACY', name: 'Pharmacy' },
      });
      const buyer = await db.user.create({
        data: {
          organizationId,
          name: 'Q4 buyer',
          email: `${organizationId}@example.test`,
          department: department.key,
          title: 'Buyer',
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          permissionOverrides: {
            create: [
              {
                organizationId,
                capability: 'pharmacy:procurement',
                effect: 'ALLOW',
                reason: 'Q4 test buyer',
              },
            ],
          },
        },
      });
      const caller = pharmacyPurchasingRouter.createCaller({
        db,
        session: {
          expires: 'later',
          user: {
            id: buyer.id,
            organizationId: organization.id,
            organizationSlug: organization.slug,
            organizationStatus: organization.status,
            name: buyer.name,
            email: buyer.email,
            role: buyer.role,
            department: buyer.department,
            title: buyer.title,
            status: buyer.status,
          },
        },
        organization,
        entitlements: {
          organizationId,
          enabledModules: ['pharmacy-procurement'],
          modules: [],
          limits: {},
          seatLimit: 10,
          activeSeats: 1,
        },
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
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
          expiresAt: futureExpiry,
          expiryPrecision: 'DAY',
        },
      });
      const cases = [
        { code: 'empty', units: 0, packs: 2, reason: 'out of stock' },
        { code: 'low', units: 3, packs: 2, reason: 'below reorder level' },
        { code: 'level', units: 10, packs: null, reason: '' },
        { code: 'covered', units: 12, packs: null, reason: '' },
        { code: 'inbound', units: 0, packs: null, reason: '', inbound: 12 },
        { code: 'expired', units: 12, packs: 2, reason: 'out of stock', expired: true },
        { code: 'sales', units: 60, packs: 65, reason: 'sold 600 units', sold: 600, level: 50 },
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
            safetyStockUnits: scenario.level ?? 10,
            approvedByUserId: 'buyer',
            approvedAt: now,
          },
        });
        if (scenario.inbound) {
          const openOrder = await db.pharmacyPurchaseOrder.create({
            data: {
              organizationId,
              branchId,
              supplierId: supplier.id,
              status: 'DRAFT',
              reference: 'Q4-inbound',
              createdByUserId: 'buyer',
            },
          });
          await db.pharmacyPurchaseOrderLine.create({
            data: {
              organizationId,
              purchaseOrderId: openOrder.id,
              lineNumber: 1,
              medicineId: medicine.id,
              packLevelId: pack.id,
              orderedPacks: 2,
              canonicalUnitsPerPack: 6,
              orderedCanonicalUnits: scenario.inbound,
              listPricePerPackMinor: 180,
            },
          });
        }
        if (scenario.sold) {
          const sale = await db.pharmacySale.create({
            data: {
              organizationId,
              branchId,
              status: 'COMPLETED',
              createdByUserId: 'cashier',
              completedAt: yesterday,
              businessDate: yesterday,
            },
          });
          await db.pharmacySaleLine.create({
            data: {
              organizationId,
              branchId,
              saleId: sale.id,
              medicineId: medicine.id,
              presentationId: medicine.presentations[0]!.id,
              packLevelId: pack.id,
              saleUnit: 'UNIT',
              quantity: scenario.sold,
              canonicalUnitsPerSaleUnit: 1,
              canonicalUnits: scenario.sold,
              unitPriceMinor: 50,
              grossMinor: 50 * scenario.sold,
              proRataCeilingMinor: 50,
              unitCostMinor: 30,
              idempotencyKey: 'q4-sale-line',
            },
          });
        }
        if (units) {
          const expiresAt = scenario.expired ? pastExpiry : futureExpiry;
          const stockedBatch = scenario.expired
            ? await db.pharmacyManufacturingBatch.create({
                data: {
                  organizationId,
                  medicineId: medicine.id,
                  batchNumber: 'Q4-expired',
                  expiresAt,
                  expiryPrecision: 'DAY',
                },
              })
            : batch;
          const location = await db.pharmacyStockLocation.create({
            data: { organizationId, branchId, name: 'Store', code: 'STORE', kind: 'STORE' },
          });
          const receiving = {
            organizationId,
            branchId,
            actorId: buyer.id,
          };
          const receipt = {
            manufacturingBatchId: stockedBatch.id,
            packLevelId: pack.id,
            stockLocationId: location.id,
            unitsPerPack: 6,
            supplierName: supplier.name,
            supplierInvoiceRef: code,
            unitCostMinor: 30,
            printedMrpMinor: 50,
            receivedExpiresAt: expiresAt,
            receivedExpiryPrecision: 'DAY' as const,
            quantityUnits: code === 'low' ? 1 : units,
            idempotencyKey: code,
            receivedAt: yesterday,
          };
          await receiveLot(db, receiving, receipt);
          if (code === 'low') {
            const hold = await db.pharmacyStockLocation.create({
              data: { organizationId, branchId, code: 'HOLD', name: 'Hold', kind: 'QUARANTINE' },
            });
            // Sum two sellable lots for one candidate without counting held units on the same lot.
            await receiveLot(db, receiving, {
              ...receipt,
              quantityUnits: 2,
              supplierInvoiceRef: 'low-second',
              idempotencyKey: 'low-second',
              quarantine: {
                stockLocationId: hold.id,
                units: 12,
                idempotencyKey: 'low-held',
                reason: 'Fixture hold',
              },
            });
          }
        }
      }
      for (const { code, branchId, units, packs, reason, sold = 0, expired } of branches) {
        const facts = await readReorderFacts(db, { organizationId, branchId }, policy, now);
        const plan = planReorderDrafts(facts, policy);
        if (['low', 'expired', 'sales', 'inbound'].includes(code)) {
          await db.pharmacyBranchAssignment.create({
            data: { organizationId, branchId, userId: buyer.id },
          });
          // Real router authorization and reader on the same scoped PostgreSQL transaction.
          expect(await caller.reorderDrafts({ branchId, ...policy })).toEqual({
            branchId,
            ...plan,
          });
        }
        const lines = plan.drafts.flatMap((draft) => draft.lines);
        if (packs === null) {
          expect(lines, code).toEqual([]);
          expect(plan.drafts).toEqual([]);
          expect(plan.unassigned).toEqual([]);
        } else {
          expect(lines, code).toHaveLength(1);
          expect(lines[0]).toMatchObject({
            medicineId: medicine.id,
            soldUnits: sold,
            onHandUnits: expired ? 0 : units,
            shortfallUnits: sold ? 390 : 10 - (expired ? 0 : units),
            suggestedPacks: packs,
          });
          expect(lines[0]!.explanation.toLowerCase()).toContain(reason);
        }
      }
      for (const branchId of [
        branches.find(({ code }) => code === 'covered')!.branchId,
        foreignBranch.id,
      ]) {
        await expect(caller.reorderDrafts({ branchId, ...policy })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Branch is outside your scope.',
        });
      }
      const { branchId } = branches.find(({ code }) => code === 'low')!;
      // The existing Sample Q4 has 3/10 stock cover. These medicines have zero
      // cover and names that sort after it, so an alphabetical cap would pick
      // the wrong medicine.
      const zeroCover = Array.from({ length: REORDER_MAX_DRAFT_LINES }, (_, i) => {
        const productName = `Z shortage ${String(i).padStart(4, '0')}`;
        return { id: `${organizationId}_${i}`, organizationId, productName };
      });
      await db.medicine.createMany({
        data: zeroCover.map((medicine) => ({ ...medicine, productFamily: 'PHARMACEUTICAL' })),
      });
      await db.pharmacySafetyStock.createMany({
        data: zeroCover.map(({ id }) => ({
          organizationId,
          branchId,
          medicineId: id,
          safetyStockUnits: 10,
          approvedByUserId: 'buyer',
          approvedAt: now,
        })),
      });
      const scope = { organizationId, branchId };
      const capped = planReorderDrafts(await readReorderFacts(db, scope, policy, now), policy);
      expect(capped).toMatchObject({ truncated: true, drafts: [] });
      expect(await caller.reorderDrafts({ branchId, ...policy })).toEqual({ branchId, ...capped });
      expect(capped.unassigned.map(({ medicineId }) => medicineId)).toEqual(
        zeroCover.map(({ id }) => id)
      );

      // Once a higher-priority shortage is covered, the medicine at the
      // previous cutoff becomes visible, and a full page needs no cap notice.
      await db.pharmacySafetyStock.updateMany({
        where: { organizationId, branchId, medicineId: zeroCover[0]!.id },
        data: { safetyStockUnits: 0 },
      });
      const remaining = planReorderDrafts(await readReorderFacts(db, scope, policy, now), policy);
      expect(remaining.truncated).toBeFalsy();
      expect(
        remaining.drafts.flatMap(({ lines }) => lines.map(({ medicineId }) => medicineId))
      ).toEqual([medicine.id]);
      expect(remaining.unassigned.map(({ medicineId }) => medicineId)).toEqual(
        zeroCover.slice(1).map(({ id }) => id)
      );
    });
  },
  30_000
);
