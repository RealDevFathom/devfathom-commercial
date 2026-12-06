// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const databaseUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const organizationId = randomUUID();
const branchId = randomUUID();
const otherBranch = randomUUID();
const supplierId = randomUUID();
const otherSupplier = randomUUID();
const supplierName = 'Synthetic wholesaler';
const at = new Date('2026-09-02');
const expiry = new Date('2027-02-01');
const scope = { organizationId, branchId, actorId: 'synthetic-clerk' };
let tenancy: typeof import('@/lib/tenancy/scoped-db');
let operations: typeof import('./supplier-returns-operations');

function inOrg<T>(work: (tx: ScopedDb) => Promise<T>) {
  return tenancy.withTenantDb(organizationId, work);
}

describe.skipIf(!databaseUrl)('supplier return ownership and claim locking', () => {
  let line: {
    inventoryLotId: string;
    stockLocationId: string;
    quantityUnits: number;
    reason: string;
    returnWindowEndsAt: Date;
    expectedCreditMinor: number;
  };

  beforeAll(async () => {
    tenancy = await import('@/lib/tenancy/scoped-db');
    operations = await import('./supplier-returns-operations');
    const { receiveLot } = await import('./stock-ledger');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    await tenancy.withPlatformDb((tx) =>
      tx.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Synthetic',
          displayName: 'Synthetic',
          status: 'ACTIVE',
        },
      })
    );
    line = await inOrg(async (tx) => {
      await tx.pharmacyBranch.createMany({
        data: [branchId, otherBranch].map((id) => ({
          id,
          organizationId,
          code: id,
          name: id,
          provinceCode: 'PB',
          city: 'Synthetic',
          addressLine: 'Synthetic',
        })),
      });
      await tx.pharmacySupplier.createMany({
        data: [
          { id: supplierId, organizationId, name: supplierName },
          { id: otherSupplier, organizationId, name: 'Second wholesaler' },
        ],
      });
      const medicine = await tx.medicine.create({
        data: {
          organizationId,
          productName: 'Synthetic tablets',
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId, presentation: 'Synthetic strip' } },
        },
        include: { presentations: true },
      });
      const pack = await tx.packLevel.create({
        data: {
          organizationId,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: randomUUID(),
          version: 1,
          level: 'STRIP',
          unitsPerParent: 1,
          effectiveFrom: at,
        },
      });
      const batch = await tx.pharmacyManufacturingBatch.create({
        data: {
          organizationId,
          medicineId: medicine.id,
          batchNumber: 'T1',
          expiresAt: expiry,
          expiryPrecision: 'DAY',
        },
      });
      const location = await tx.pharmacyStockLocation.create({
        data: { organizationId, branchId, name: 'Synthetic store', code: 'MAIN', kind: 'STORE' },
      });
      const { lot } = await receiveLot(tx, scope, {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: location.id,
        unitsPerPack: 1,
        supplierName: '  SYNTHETIC Whole Saler  ',
        supplierInvoiceRef: 'INVOICE',
        unitCostMinor: 100,
        printedMrpMinor: 120,
        receivedExpiresAt: expiry,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 10,
        idempotencyKey: randomUUID(),
        receivedAt: at,
      });
      return {
        inventoryLotId: lot.id,
        stockLocationId: location.id,
        quantityUnits: 1,
        reason: 'Agreed return',
        returnWindowEndsAt: expiry,
        expectedCreditMinor: 100,
      };
    });
  });

  it('refuses another branch’s credit without waiting on its locked row', async () => {
    const { credit, note } = await inOrg(async (tx) => {
      const credit = await operations.recordSupplierCredit(
        tx,
        { ...scope, branchId: otherBranch },
        { supplierId, reference: 'CREDIT', amountMinor: 100, receivedAt: at }
      );
      const purchaseReturn = await tx.pharmacyPurchaseReturn.create({
        data: {
          organizationId,
          branchId,
          supplierId,
          reference: 'DISPATCHED',
          kind: 'PURCHASE_RETURN',
          status: 'DISPATCHED',
          submittedAt: at,
          dispatchedAt: at,
          dispatchedByUserId: 'synthetic-dispatcher',
          submittedByUserId: 'synthetic-submitter',
          createdByUserId: scope.actorId,
        },
      });
      const note = await tx.pharmacyDebitNote.create({
        data: {
          organizationId,
          branchId,
          supplierId,
          purchaseReturnId: purchaseReturn.id,
          reference: 'NOTE',
          expectedCreditMinor: 100,
          issuedByUserId: scope.actorId,
        },
      });
      return { credit, note };
    });
    await inOrg(async (holder) => {
      await holder.$queryRaw`SELECT id FROM pharmacy_supplier_credits WHERE id = ${credit.id} FOR UPDATE`;
      await expect(
        inOrg(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
          return operations.allocateSupplierCredit(tx, scope, {
            supplierCreditId: credit.id,
            debitNoteId: note.id,
            amountMinor: 100,
            at,
          });
        })
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    });
    expect(
      await inOrg((tx) =>
        tx.pharmacySupplierCreditAllocation.count({ where: { supplierCreditId: credit.id } })
      )
    ).toBe(0);
  });

  it('refuses a line received from a different supplier', async () => {
    await expect(
      inOrg((tx) =>
        operations.createPurchaseReturn(tx, scope, {
          supplierId: otherSupplier,
          reference: 'WRONG-SUPPLIER',
          kind: 'PURCHASE_RETURN',
          lines: [line],
        })
      )
    ).rejects.toMatchObject({ reason: 'CROSS_BRANCH_REFERENCE' });
    expect(
      await inOrg((tx) =>
        tx.pharmacyPurchaseReturn.count({ where: { reference: 'WRONG-SUPPLIER' } })
      )
    ).toBe(0);
  });

  it('accepts a direct ledger lot despite spacing and case differences', async () => {
    const draft = await inOrg((tx) =>
      operations.createPurchaseReturn(tx, scope, {
        supplierId,
        reference: 'FORMATTED-SUPPLIER',
        kind: 'PURCHASE_RETURN',
        lines: [line],
      })
    );
    expect(draft).toMatchObject({
      status: 'DRAFT',
      supplierId,
      lines: [{ inventoryLotId: line.inventoryLotId, supplierClaimId: null }],
    });
  });

  it('rechecks the supplier before reserving stock for an existing draft', async () => {
    const draft = await inOrg((tx) =>
      operations.createPurchaseReturn(tx, scope, {
        supplierId,
        reference: 'SUPPLIER-RECHECK',
        kind: 'PURCHASE_RETURN',
        lines: [line],
      })
    );
    const renameSupplier = (name: string) =>
      inOrg((tx) => tx.pharmacySupplier.update({ where: { id: supplierId }, data: { name } }));
    await renameSupplier('Renamed synthetic wholesale company');
    try {
      await expect(
        inOrg((tx) =>
          operations.submitPurchaseReturn(tx, scope, { purchaseReturnId: draft.id, at })
        )
      ).rejects.toMatchObject({ reason: 'CROSS_BRANCH_REFERENCE' });
      const saved = await inOrg((tx) =>
        tx.pharmacyPurchaseReturn.findUniqueOrThrow({
          where: { id: draft.id },
          include: { lines: true },
        })
      );
      expect(saved).toMatchObject({
        status: 'DRAFT',
        submittedAt: null,
        lines: [{ supplierClaimId: null }],
      });
      expect(
        await inOrg((tx) =>
          tx.pharmacySupplierClaim.count({ where: { inventoryLotId: line.inventoryLotId } })
        )
      ).toBe(0);
    } finally {
      await renameSupplier(supplierName);
    }
  });

  it('commits one claim for two concurrent submissions of one return', async () => {
    const draft = await inOrg((tx) =>
      operations.createPurchaseReturn(tx, scope, {
        supplierId,
        reference: 'CLAIM',
        kind: 'PURCHASE_RETURN',
        lines: [line],
      })
    );
    const submit = (tx: ScopedDb) =>
      operations.submitPurchaseReturn(tx, scope, { purchaseReturnId: draft.id, at });
    // Keep the winner uncommitted until PostgreSQL sees the contender waiting.
    // This also makes the test meaningful on an otherwise idle database.
    let contender!: Promise<PromiseSettledResult<Awaited<ReturnType<typeof submit>>>[]>;
    const winner = await inOrg(async (tx) => {
      const result = await submit(tx);
      contender = Promise.allSettled([inOrg(submit)]);
      await vi.waitFor(
        async () => {
          const [waiter] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
          expect(waiter?.waiting).toBe(true);
        },
        { timeout: 3000 }
      );
      return result;
    });
    expect(winner.status).toBe('SUBMITTED');
    expect(await contender).toMatchObject([
      { status: 'rejected', reason: { reason: 'INVALID_TRANSITION' } },
    ]);
    expect(
      await inOrg((tx) =>
        tx.pharmacySupplierClaim.count({ where: { inventoryLotId: line.inventoryLotId } })
      )
    ).toBe(1);
  });
});
