// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { loadLedgerLabels } from './finance-label-lookup';

const url = process.env.TEST_DATABASE_URL;
const at = new Date('2026-10-01T00:00:00Z');
let scoped: typeof import('@/lib/tenancy/scoped-db');

async function seed(label: string) {
  const organizationId = `labels_${randomUUID()}`;
  await scoped.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: label,
        displayName: label,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    })
  );
  return scoped.withTenantDb(organizationId, async (db) => {
    const branch = await db.pharmacyBranch.create({
      data: {
        organizationId,
        code: 'TEST',
        name: `${label} branch`,
        addressLine: '1 Test Way',
        city: 'Test City',
        provinceCode: 'PB',
      },
    });
    const location = await db.pharmacyStockLocation.create({
      data: {
        organizationId,
        branchId: branch.id,
        code: 'TEST',
        name: `${label} shelf`,
        kind: 'STORE',
      },
    });
    const medicine = await db.medicine.create({
      data: {
        organizationId,
        productName: `${label} medicine`,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId, presentation: 'Synthetic tablet' } },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
      data: {
        organizationId,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: randomUUID(),
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: at,
      },
    });
    const batch = await db.pharmacyManufacturingBatch.create({
      data: { organizationId, medicineId: medicine.id, batchNumber: null, expiresAt: null },
    });
    const lot = await db.pharmacyInventoryLot.create({
      data: {
        organizationId,
        branchId: branch.id,
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        unitsPerPack: 10,
        supplierName: 'Synthetic supplier',
        supplierInvoiceRef: 'SYN-1',
        unitCostMinor: 120,
        printedMrpMinor: 180,
      },
    });
    return {
      organizationId,
      branch: branch.id,
      location: location.id,
      medicine: medicine.id,
      batch: batch.id,
      lot: lot.id,
    };
  });
}

describe.skipIf(!url)('loadLedgerLabels on migrated PostgreSQL', () => {
  let own: Awaited<ReturnType<typeof seed>>;
  let other: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    own = await seed('Own synthetic');
    other = await seed('Other synthetic');
  }, 60_000);

  it('resolves all dimensions including a legacy lot without a recorded batch number', async () => {
    const labels = await scoped.withTenantDb(own.organizationId, (db) =>
      loadLedgerLabels(db, own.organizationId, {
        branches: [own.branch, other.branch],
        lots: [own.lot, other.lot],
        batches: [own.batch, other.batch],
        medicines: [own.medicine, other.medicine],
        locations: [own.location, other.location],
      })
    );
    expect(labels).toEqual({
      branches: { [own.branch]: 'Own synthetic branch' },
      lots: { [own.lot]: 'Own synthetic medicine · Batch not recorded' },
      batches: { [own.batch]: 'Own synthetic medicine · Batch not recorded' },
      medicines: { [own.medicine]: 'Own synthetic medicine' },
      locations: { [own.location]: 'Own synthetic shelf' },
    });
  });

  it('does not resolve a foreign business even if its organization id is requested', async () => {
    const otherIds = {
      branches: [other.branch],
      lots: [other.lot],
      batches: [other.batch],
      medicines: [other.medicine],
      locations: [other.location],
    };
    const labels = await scoped.withTenantDb(own.organizationId, (db) =>
      loadLedgerLabels(db, other.organizationId, otherIds)
    );
    expect(labels).toEqual({ branches: {}, lots: {}, batches: {}, medicines: {}, locations: {} });
  });
});
