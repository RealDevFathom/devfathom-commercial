// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { loadForecastingInputs } from './forecasting-inputs';
import { receiveLot, reverseMovements } from './stock-ledger';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const organizationId = `forecast-test-${randomUUID()}`;
const scope = { organizationId, branchId: `${organizationId}-main`, actorId: 'synthetic-actor' };
const source = { ...scope, branchId: `${organizationId}-source` };
const receivedAt = new Date('2020-01-01T00:00:00Z');
const expiresAt = new Date('2099-01-01T00:00:00Z');
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

suite('forecasting inputs on migrated PostgreSQL', () => {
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
    withTenantDb = scoped.withTenantDb;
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
  }, 60_000);

  it('reads branch stock, posted receipt quantities and outstanding transfers for this medicine', async () => {
    const demandScope = await withTenantDb(
      organizationId,
      async (db) => {
        const locations = [];
        for (const branch of [scope, source]) {
          await db.pharmacyBranch.create({
            data: {
              id: branch.branchId,
              organizationId,
              code: branch.branchId,
              name: 'Synthetic branch',
              addressLine: 'Synthetic address',
              city: 'Synthetic city',
              provinceCode: 'PB',
            },
          });
          locations.push(
            await db.pharmacyStockLocation.create({
              data: {
                organizationId,
                branchId: branch.branchId,
                code: 'MAIN',
                name: 'Synthetic shelf',
                kind: 'STORE',
              },
            })
          );
        }
        const [destinationLocation, sourceLocation] = locations;
        const medicine = await db.medicine.create({
          data: {
            organizationId,
            productName: 'Synthetic medicine',
            productFamily: 'PHARMACEUTICAL',
            presentations: { create: { organizationId, presentation: 'Unit' } },
          },
          include: { presentations: true },
        });
        const pack = await db.packLevel.create({
          data: {
            organizationId,
            presentationId: medicine.presentations[0]!.id,
            versionGroupId: randomUUID(),
            version: 1,
            level: 'UNIT',
            unitsPerParent: 1,
            effectiveFrom: receivedAt,
          },
        });
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId,
            medicineId: medicine.id,
            batchNumber: 'SYNTHETIC',
            expiresAt,
            expiryPrecision: 'DAY',
          },
        });
        const demandScope = { organizationId, branchId: scope.branchId, medicineId: medicine.id };
        const receive = (branch: typeof scope, stockLocationId: string, units: number) =>
          receiveLot(db, branch, {
            manufacturingBatchId: batch.id,
            packLevelId: pack.id,
            stockLocationId,
            unitsPerPack: 1,
            supplierName: 'Synthetic supplier',
            supplierInvoiceRef: randomUUID(),
            unitCostMinor: 20,
            printedMrpMinor: 30,
            receivedExpiresAt: expiresAt,
            receivedExpiryPrecision: 'DAY',
            quantityUnits: units,
            idempotencyKey: randomUUID(),
            receivedAt,
          });

        const shelf = await receive(scope, destinationLocation!.id, 7);
        const donor = await receive(source, sourceLocation!.id, 20);
        const addTransfer = async (
          status: 'ALLOCATED' | 'PARTIALLY_RECEIVED',
          receivedUnits: number
        ) => {
          const transfer = await db.pharmacyInterbranchTransfer.create({
            data: {
              organizationId,
              fromBranchId: source.branchId,
              toBranchId: scope.branchId,
              status,
              allocatedById: scope.actorId,
              dispatchedAt: receivedUnits > 0 ? receivedAt : null,
            },
          });
          await db.pharmacyInterbranchTransferLine.create({
            data: {
              organizationId,
              transferId: transfer.id,
              sourceBranchId: source.branchId,
              sourceLotId: donor.lot.id,
              sourceStockLocationId: sourceLocation!.id,
              destinationStockLocationId: destinationLocation!.id,
              quantityUnits: 9,
              receivedUnits,
            },
          });
          return transfer;
        };
        const inbound = await addTransfer('PARTIALLY_RECEIVED', 2);
        await addTransfer('ALLOCATED', 0);

        const supplier = await db.pharmacySupplier.create({
          data: { organizationId, name: 'Synthetic supplier', authorized: true },
        });
        await db.pharmacySupplierLicence.create({
          data: {
            organizationId,
            supplierId: supplier.id,
            licenceType: 'Distribution',
            licenceNumber: 'SYNTHETIC',
            issuingAuthority: 'Synthetic authority',
            issuedAt: receivedAt,
            expiresAt,
            verifiedAt: receivedAt,
            verifiedByUserId: 'synthetic-verifier',
          },
        });
        const order = await db.pharmacyPurchaseOrder.create({
          data: {
            organizationId,
            branchId: scope.branchId,
            reference: 'SYNTHETIC-ORDER',
            status: 'SENT',
            supplierId: supplier.id,
            createdByUserId: scope.actorId,
            approvedAt: receivedAt,
            approvedByUserId: 'synthetic-approver',
            sentAt: receivedAt,
            expectedDeliveryAt: expiresAt,
          },
        });
        const orderLine = await db.pharmacyPurchaseOrderLine.create({
          data: {
            organizationId,
            purchaseOrderId: order.id,
            lineNumber: 1,
            medicineId: medicine.id,
            packLevelId: pack.id,
            orderedPacks: 10,
            bonusPacks: 2,
            canonicalUnitsPerPack: 1,
            orderedCanonicalUnits: 10,
            bonusCanonicalUnits: 2,
            listPricePerPackMinor: 20,
          },
        });
        const quarantine = await db.pharmacyStockLocation.create({
          data: {
            organizationId,
            branchId: scope.branchId,
            code: 'HOLD',
            name: 'Synthetic hold',
            kind: 'QUARANTINE',
          },
        });
        const createReceipt = async (name: string, accepted: number, rejected: number) => {
          const receipt = await db.pharmacyGoodsReceipt.create({
            data: {
              organizationId,
              branchId: scope.branchId,
              reference: name,
              supplierId: supplier.id,
              purchaseOrderId: order.id,
              supplierInvoiceRef: name,
              supplierInvoiceDate: receivedAt,
              warrantyEvidenceRef: 'SYNTHETIC',
              receivedByUserId: scope.actorId,
              receivedAt,
            },
          });
          await db.pharmacyGoodsReceiptLine.create({
            data: {
              organizationId,
              branchId: scope.branchId,
              goodsReceiptId: receipt.id,
              lineNumber: 1,
              purchaseOrderLineId: orderLine.id,
              medicineId: medicine.id,
              packLevelId: pack.id,
              batchNumber: 'SYNTHETIC',
              printedExpiry: expiresAt,
              expiryPrecision: 'DAY',
              printedMrpMinor: 30,
              canonicalUnitsPerPack: 1,
              receivedPacks: accepted + rejected,
              receivedCanonicalUnits: accepted + rejected,
              acceptedCanonicalUnits: accepted,
              rejectedCanonicalUnits: rejected,
              invoicedPricePerPackMinor: 20,
              unitCostMinor: 20,
              stockLocationId: destinationLocation!.id,
              ...(rejected > 0
                ? { quarantineLocationId: quarantine.id, rejectionReason: 'Synthetic rejection' }
                : {}),
            },
          });
          return receipt;
        };
        const posted = await createReceipt('POSTED-SYNTHETIC', 3, 2);
        await db.pharmacyGoodsReceipt.update({
          where: { id: posted.id },
          data: { status: 'POSTED', postedAt: receivedAt },
        });
        await createReceipt('DRAFT-SYNTHETIC', 4, 0);

        const result = await loadForecastingInputs(db, demandScope);
        expect(result.stock).toMatchObject([{ inventoryLotId: shelf.lot.id, availableUnits: 7 }]);
        expect(result.inbound).toMatchObject([
          {
            arrivalAt: expiresAt.toISOString(),
            lot: { branchId: scope.branchId, availableUnits: 9 },
            evidence: {
              kind: 'PURCHASE_ORDER',
              purchaseOrderId: order.id,
              purchaseOrderLineId: orderLine.id,
              orderedUnits: 12,
              postedAcceptedUnits: 3,
            },
          },
          {
            arrivalAt: null,
            lot: {
              branchId: scope.branchId,
              stockLocationId: destinationLocation!.id,
              availableUnits: 7,
            },
            evidence: {
              kind: 'TRANSFER',
              transferId: inbound.id,
              sourceBranchId: source.branchId,
              sourceLotId: donor.lot.id,
            },
          },
        ]);
        expect(
          (await loadForecastingInputs(db, { ...demandScope, branchId: source.branchId })).inbound
        ).toEqual([]);

        await expect(
          loadForecastingInputs(db, { ...demandScope, branchId: 'other-branch' })
        ).rejects.toThrow('Stock evidence is unavailable');
        await expect(
          loadForecastingInputs(db, { ...demandScope, medicineId: 'other-medicine' })
        ).rejects.toThrow('Stock evidence is unavailable');
        await reverseMovements(db, scope, {
          movementIds: [shelf.movement!.id],
          reason: 'Synthetic receipt reversal',
          at: receivedAt,
        });
        const zero = await loadForecastingInputs(db, demandScope);
        expect(zero.stock).toEqual([]);
        expect(zero.excludedStock).toEqual([]);
        expect(zero.inventorySource.kind).toBe('OBSERVED_TRANSACTIONS');
        expect(zero.inbound).toHaveLength(2);
        return demandScope;
      },
      { skipDrain: true }
    );
    // Read after commit so PostgreSQL visibility, not transaction isolation alone, hides the fixture.
    await withTenantDb('other-synthetic-business', async (db) => {
      await expect(loadForecastingInputs(db, demandScope)).rejects.toThrow(
        'Stock evidence is unavailable'
      );
    });
  }, 30_000);
});
