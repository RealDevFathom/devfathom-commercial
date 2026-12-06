import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

const runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (runtime) process.env.DATABASE_URL = runtime;

it.skipIf(!runtime).each([
  ['2026-12-05T09:00:00+05:00', true],
  ['2026-12-06T00:00:00+05:00', false],
] as const)(
  'checks a submitted return at Karachi dispatch time %s',
  async (dispatchTime, open) => {
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    const { receiveLot } = await import('./stock-ledger');
    const { listPurchaseReturns } = await import('./purchasing-console');
    const { createPurchaseReturn, submitPurchaseReturn, dispatchPurchaseReturn } =
      await import('./supplier-returns-operations');
    const organizationId = 'q2_' + randomUUID();
    const at = new Date('2026-12-05T09:00:00+05:00');
    await assertRlsEnforcingRole(withPlatformDb);
    await withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Window Test Pharmacy',
          displayName: 'Window Test Pharmacy',
          timezone: 'Asia/Karachi',
          status: 'ACTIVE',
        },
      })
    );
    await withTenantDb(organizationId, async (db) => {
      const branch = await db.pharmacyBranch.create({
        data: {
          organizationId,
          code: 'Q2',
          name: 'Test branch',
          addressLine: '1 Test Road',
          city: 'Karachi',
          provinceCode: 'SD',
        },
      });
      const scope = { organizationId, branchId: branch.id, actorId: 'test-clerk' };
      const medicine = await db.medicine.create({
        data: {
          organizationId,
          productName: 'Test capsules',
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId, presentation: '10 capsules' } },
        },
        include: { presentations: true },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: 'test-strip',
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2026-01-01'),
        },
      });
      const expiresAt = new Date('2027-03-01');
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId,
          medicineId: medicine.id,
          batchNumber: 'Q2-B',
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: {
          organizationId,
          branchId: branch.id,
          name: 'Store',
          code: 'STORE',
          kind: 'STORE',
        },
      });
      const supplier = await db.pharmacySupplier.create({
        data: { organizationId, name: 'Test Distributor', authorized: true },
      });
      const { lot } = await receiveLot(db, scope, {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: supplier.name,
        supplierInvoiceRef: 'Q2-IN',
        unitCostMinor: 100,
        printedMrpMinor: 200,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 20,
        idempotencyKey: 'q2-receipt',
        receivedAt: new Date('2026-12-01'),
      });
      const purchase = await createPurchaseReturn(db, scope, {
        supplierId: supplier.id,
        kind: 'PURCHASE_RETURN',
        reference: 'Q2-RETURN',
        lines: [
          {
            inventoryLotId: lot.id,
            stockLocationId: location.id,
            quantityUnits: 10,
            expectedCreditMinor: 1000,
            reason: 'Agreed supplier return',
            returnWindowEndsAt: new Date('2026-12-05'),
          },
        ],
      });
      const input = { purchaseReturnId: purchase.id, at };
      expect((await submitPurchaseReturn(db, scope, input)).status).toBe('SUBMITTED');
      const [card] = await listPurchaseReturns(db, scope, { at: new Date(dispatchTime) });
      expect(card?.lines[0]).toMatchObject({
        daysToWindowEnd: open ? 0 : -1,
        windowState: open ? 'CLOSING' : 'CLOSED',
      });
      const dispatch = () =>
        dispatchPurchaseReturn(db, scope, {
          ...input,
          at: new Date(dispatchTime),
          idempotencyKeyPrefix: 'q2-dispatch',
        });
      if (open) {
        const sent = await dispatch();
        expect(sent.status).toBe('DISPATCHED');
        expect(sent.dispatchedAt).toEqual(new Date(dispatchTime));
      } else {
        await expect(dispatch()).rejects.toMatchObject({ reason: 'RETURN_WINDOW_CLOSED' });
        expect(
          await db.pharmacyPurchaseReturn.findFirstOrThrow({
            where: { organizationId, id: purchase.id },
          })
        ).toMatchObject({ status: 'SUBMITTED', dispatchedAt: null });
        expect(
          await db.pharmacyStockMovement.count({
            where: { organizationId, inventoryLotId: lot.id, disposition: 'RETURN_TO_SUPPLIER' },
          })
        ).toBe(0);
      }
    });
  },
  30000
);
