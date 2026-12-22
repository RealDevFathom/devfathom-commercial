import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { receivedAgainstOrder } from './received-against-order';

const url = process.env.TEST_DATABASE_URL;
const at = new Date('2026-09-02T09:00:00.000Z');
const organizationId = `receipt-totals-${randomUUID()}`;
const otherBusiness = `receipt-totals-${randomUUID()}`;
const actorId = 'synthetic-receiver';

describe.skipIf(!url)('receivedAgainstOrder on migrated PostgreSQL', () => {
  let scoped: typeof import('@/lib/tenancy/scoped-db');
  let receiving: typeof import('./goods-receipt');

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.PLATFORM_ENCRYPTION_KEY ??= Buffer.alloc(32, 1).toString('base64');
    scoped = await import('@/lib/tenancy/scoped-db');
    receiving = await import('./goods-receipt');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.organization.createMany({
        data: [organizationId, otherBusiness].map((id) => ({
          id,
          slug: id,
          legalName: id,
          displayName: id,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        })),
      })
    );
  }, 120_000);

  async function seedOrder(db: ScopedDb, org: string, label: string) {
    const branch = await db.pharmacyBranch.create({
      data: {
        organizationId: org,
        code: label,
        name: label,
        addressLine: 'Synthetic address',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    const scope = { organizationId: org, branchId: branch.id, actorId };
    const medicine = await db.medicine.create({
      data: {
        organizationId: org,
        productName: label,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId: org, presentation: 'Test strip' } },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
      data: {
        organizationId: org,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: label,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: at,
      },
    });
    const store = await db.pharmacyStockLocation.create({
      data: { ...scopeFields(scope), code: 'STORE', name: 'Store', kind: 'STORE' },
    });
    const quarantine = await db.pharmacyStockLocation.create({
      data: { ...scopeFields(scope), code: 'QUAR', name: 'Quarantine', kind: 'QUARANTINE' },
    });
    const supplier = await db.pharmacySupplier.create({
      data: {
        organizationId: org,
        name: label,
        authorized: true,
        licences: {
          create: {
            licenceType: 'DRUG_SALE',
            licenceNumber: label,
            issuingAuthority: 'Synthetic authority',
            issuedAt: new Date('2025-01-01Z'),
            expiresAt: new Date('2099-01-01Z'),
            verifiedAt: at,
          },
        },
      },
    });
    const order = await db.pharmacyPurchaseOrder.create({
      data: {
        ...scopeFields(scope),
        reference: label,
        supplierId: supplier.id,
        createdByUserId: 'synthetic-buyer',
        lines: {
          create: {
            lineNumber: 1,
            medicineId: medicine.id,
            packLevelId: pack.id,
            orderedPacks: 10,
            bonusPacks: 2,
            canonicalUnitsPerPack: 10,
            orderedCanonicalUnits: 100,
            bonusCanonicalUnits: 20,
            listPricePerPackMinor: 10_000,
          },
        },
      },
      include: { lines: true },
    });
    const where = { id: order.id };
    await db.pharmacyPurchaseOrder.update({
      where,
      data: { status: 'SUBMITTED', submittedAt: at },
    });
    await db.pharmacyPurchaseOrder.update({
      where,
      data: { status: 'APPROVED', approvedAt: at, approvedByUserId: 'synthetic-approver' },
    });
    await db.pharmacyPurchaseOrder.update({ where, data: { status: 'SENT', sentAt: at } });

    return {
      order,
      scope,
      async draft(reference: string, { bonus = 0, rejected = 0, direct = false } = {}) {
        return db.pharmacyGoodsReceipt.create({
          data: {
            ...scopeFields(scope),
            reference,
            supplierId: supplier.id,
            purchaseOrderId: direct ? null : order.id,
            supplierInvoiceRef: reference,
            supplierInvoiceDate: at,
            warrantyEvidenceRef: reference,
            receivedByUserId: actorId,
            receivedAt: at,
            ...(direct
              ? {
                  directPurchase: true,
                  bypassReason: 'Synthetic emergency direct purchase',
                  bypassApprovedByUserId: 'synthetic-approver',
                  bypassApprovedAt: at,
                }
              : {}),
            lines: {
              create: {
                lineNumber: 1,
                purchaseOrderLineId: direct ? null : order.lines[0]!.id,
                medicineId: medicine.id,
                packLevelId: pack.id,
                batchNumber: reference,
                printedExpiry: new Date('2027-06-01Z'),
                expiryPrecision: 'DAY',
                printedMrpMinor: 25_000,
                canonicalUnitsPerPack: 10,
                receivedPacks: 1,
                bonusPacks: bonus,
                receivedCanonicalUnits: 10,
                bonusCanonicalUnits: 10 * bonus,
                acceptedCanonicalUnits: 10 + 10 * bonus - rejected,
                rejectedCanonicalUnits: rejected,
                rejectionReason: rejected ? 'Damaged package' : null,
                invoicedPricePerPackMinor: 10_000,
                unitCostMinor: 1_000,
                stockLocationId: store.id,
                quarantineLocationId: rejected ? quarantine.id : null,
              },
            },
          },
        });
      },
    };
  }

  function scopeFields({ organizationId, branchId }: { organizationId: string; branchId: string }) {
    return { organizationId, branchId };
  }

  it('counts only posted order lines, and isolates other orders, branches and businesses', async () => {
    const orderId = await scoped.withTenantDb(organizationId, async (db) => {
      const f = await seedOrder(db, organizationId, 'primary-order');
      const neighbor = await seedOrder(db, organizationId, 'other-branch-order');
      await f.draft('draft-not-posted');
      expect(await receivedAgainstOrder(db, f.scope, f.order.id)).toEqual(new Map());

      const first = await f.draft('posted-one', { bonus: 1, rejected: 3 });
      const second = await f.draft('posted-two');
      const direct = await f.draft('direct-not-against-order', { direct: true });
      const otherBranch = await neighbor.draft('other-branch-receipt');
      for (const receipt of [first, second, direct]) {
        await receiving.postGoodsReceipt(db, f.scope, { goodsReceiptId: receipt.id, at });
      }
      await receiving.postGoodsReceipt(db, neighbor.scope, { goodsReceiptId: otherBranch.id, at });
      const lineId = f.order.lines[0]!.id;
      expect(await receivedAgainstOrder(db, f.scope, f.order.id)).toEqual(
        new Map([[lineId, { receivedUnits: 30, acceptedUnits: 27, rejectedUnits: 3 }]])
      );
      await receiving.reverseGoodsReceipt(db, f.scope, {
        goodsReceiptId: second.id,
        at,
        reason: 'Synthetic receipt reversed',
      });
      expect(await receivedAgainstOrder(db, f.scope, f.order.id)).toEqual(
        new Map([[lineId, { receivedUnits: 20, acceptedUnits: 17, rejectedUnits: 3 }]])
      );
      return f.order.id;
    });

    await scoped.withTenantDb(otherBusiness, async (db) => {
      expect(await receivedAgainstOrder(db, { organizationId: otherBusiness }, orderId)).toEqual(
        new Map()
      );
    });
  }, 30_000);
});
