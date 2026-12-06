// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { readPharmacyDemandEvidence } from './demand-evidence-reader';

const url = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const organizationId = `demand_evidence_${suffix}`;
const otherOrganizationId = `${organizationId}_other`;
const branchId = `${organizationId}_main`;
const otherBranchId = `${organizationId}_second`;
const foreignBranchId = `${otherOrganizationId}_branch`;
const medicineId = `${organizationId}_medicine`;
const otherMedicineId = `${organizationId}_secondary_medicine`;
const foreignMedicineId = `${otherOrganizationId}_medicine`;
const d = (value: string) => new Date(value);
const dayStart = d('2024-03-10T09:00:00Z');
const dayEnd = d('2024-03-11T09:00:00Z');
const cutoff = d('2024-03-10T18:00:00Z');
const input = {
  organizationId,
  branchId,
  medicineId,
  authorizedBranchIds: [branchId, otherBranchId],
  timeZone: 'America/New_York',
  dayEnd: 5,
  historyStartDate: '2024-03-10',
  originDate: '2024-03-11',
  method: 'RECENT_MEAN' as const,
  horizonDays: 1,
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

async function addBranch(db: ScopedDb, org: string, id: string) {
  await db.pharmacyBranch.create({
    data: {
      id,
      organizationId: org,
      code: id,
      name: 'Synthetic pharmacy',
      addressLine: '1 Test Road',
      city: 'Test City',
      provinceCode: 'PB',
    },
  });
}
async function addMedicine(db: ScopedDb, org: string, id: string) {
  const medicine = await db.medicine.create({
    data: {
      id,
      organizationId: org,
      productName: id,
      productFamily: 'PHARMACEUTICAL',
      presentations: { create: { organizationId: org, presentation: 'Synthetic tablets' } },
    },
    include: { presentations: true },
  });
  const presentationId = medicine.presentations[0]!.id;
  const pack = await db.packLevel.create({
    data: {
      organizationId: org,
      presentationId,
      versionGroupId: id,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: d('2024-01-01'),
    },
  });
  return { medicineId: id, presentationId, packLevelId: pack.id };
}

type Catalog = Awaited<ReturnType<typeof addMedicine>>;

async function saleLine(
  db: ScopedDb,
  org: string,
  branch: string,
  catalog: Catalog,
  units: number,
  options: {
    status?: 'OPEN' | 'COMPLETED';
    completedAt?: Date;
    businessDate?: Date;
    updatedAt?: Date;
  } = {}
) {
  const {
    status = 'COMPLETED',
    completedAt = dayStart,
    businessDate = d('2024-03-10'),
    updatedAt = completedAt,
  } = options;
  const sale = await db.pharmacySale.create({
    data: {
      organizationId: org,
      branchId: branch,
      status,
      createdByUserId: 'synthetic-actor',
      createdAt: d('2024-03-10T08:00:00Z'),
      updatedAt,
      completedAt: status === 'COMPLETED' ? completedAt : null,
      businessDate,
    },
  });
  await db.pharmacySaleLine.create({
    data: {
      ...catalog,
      organizationId: org,
      branchId: branch,
      saleId: sale.id,
      saleUnit: 'UNIT',
      quantity: units,
      canonicalUnitsPerSaleUnit: 1,
      canonicalUnits: units,
      unitPriceMinor: 10,
      grossMinor: units * 10,
      proRataCeilingMinor: 10,
      unitCostMinor: 5,
      idempotencyKey: randomUUID(),
      createdAt: d('2024-03-10T08:30:00Z'),
    },
  });
}

async function stockout(
  db: ScopedDb,
  org: string,
  branch: string,
  medicine: string,
  createdAt: Date
) {
  await db.unfulfilledDemandEvent.create({
    data: {
      organizationId: org,
      branchId: branch,
      requestedMedicineId: medicine,
      reason: 'STOCKOUT',
      quantity: 12,
      saleUnit: 'PACK',
      inventoryRuleSnapshot: {},
      capturedByUserId: 'synthetic-actor',
      createdAt,
    },
  });
}

describe.skipIf(!url)('demand evidence on restricted PostgreSQL', () => {
  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !['postgres:', 'postgresql:'].includes(target.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
      !/(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/.test(
        decodeURIComponent(target.pathname.slice(1))
      ) ||
      [...target.searchParams.keys()].some((key) =>
        ['host', 'hostaddr', 'port', 'dbname', 'db', 'database'].includes(key.toLowerCase())
      )
    ) {
      throw new Error('TEST_DATABASE_URL must point to a disposable loopback PostgreSQL database');
    }
    process.env.DATABASE_URL = url;
    const scoped = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    withTenantDb = scoped.withTenantDb;
    await scoped.withPlatformDb(
      (db) => db.$executeRaw`
      INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
      SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
      FROM unnest(ARRAY[${organizationId}, ${otherOrganizationId}]::text[]) AS ids(id)
    `
    );

    await withTenantDb(organizationId, async (db) => {
      await addBranch(db, organizationId, branchId);
      await addBranch(db, organizationId, otherBranchId);
      const catalog = await addMedicine(db, organizationId, medicineId);
      const otherCatalog = await addMedicine(db, organizationId, otherMedicineId);
      await saleLine(db, organizationId, branchId, catalog, 2);
      // Completion qualifies, but the prior date label does not.
      await saleLine(db, organizationId, branchId, catalog, 3, { businessDate: d('2024-03-09') });
      await saleLine(db, organizationId, branchId, catalog, 11, { status: 'OPEN' });
      await saleLine(db, organizationId, branchId, catalog, 13, {
        updatedAt: new Date(cutoff.getTime() + 1),
      });
      await saleLine(db, organizationId, otherBranchId, catalog, 17);
      await saleLine(db, organizationId, branchId, otherCatalog, 19);
      await stockout(db, organizationId, branchId, medicineId, dayStart);
      await stockout(db, organizationId, branchId, medicineId, cutoff);
      await stockout(db, organizationId, branchId, medicineId, new Date(cutoff.getTime() + 1));
      await stockout(db, organizationId, branchId, medicineId, new Date(dayStart.getTime() - 1));
      await stockout(db, organizationId, branchId, medicineId, dayEnd);
      await stockout(db, organizationId, otherBranchId, medicineId, dayStart);
      await stockout(db, organizationId, branchId, otherMedicineId, dayStart);
    });
    await withTenantDb(otherOrganizationId, async (db) => {
      await addBranch(db, otherOrganizationId, foreignBranchId);
      const catalog = await addMedicine(db, otherOrganizationId, foreignMedicineId);
      await saleLine(db, otherOrganizationId, foreignBranchId, catalog, 23);
      await stockout(db, otherOrganizationId, foreignBranchId, foreignMedicineId, dayStart);
    });
  }, 120_000);

  it('queries only relevant completed lines and captured stockouts, keeping the two time bases distinct', async () => {
    const result = await withTenantDb(organizationId, (db) =>
      readPharmacyDemandEvidence(db, input, cutoff)
    );
    expect(result.consumption.days).toEqual([
      { date: '2024-03-10', observedCanonicalUnits: 2, lineCount: 1 },
    ]);
    expect(result.days).toEqual([
      {
        date: '2024-03-10',
        observedCanonicalUnits: 5,
        lineCount: 2,
        timeBasis: 'WORKSPACE_DAY',
        state: 'STOCKOUT_CENSORED',
        stockoutEventCount: 2,
        knownAt: null,
        estimatedDemandUnits: null,
      },
    ]);
    expect(result.coverage).toMatchObject({
      sourceLineRows: 3,
      sourceStockoutRows: 2,
      qualifyingLineCount: 2,
      factsAfterReadAtLineCount: 1,
      businessCompletionDateMismatchLineCount: 1,
    });
    expect(result.forecastInput).toBeNull();
    expect(result.backtestEligibility.eligible).toBe(false);
  });

  it('excludes stockout capture at the exclusive upper bound independently of the read cutoff', async () => {
    const result = await withTenantDb(organizationId, (db) =>
      readPharmacyDemandEvidence(db, input, dayEnd)
    );
    expect(result.coverage.sourceStockoutRows).toBe(3);
    expect(result.days[0]?.stockoutEventCount).toBe(3);
  });

  it('refuses an unauthorized branch even when the branch belongs to the same business', async () => {
    await expect(
      withTenantDb(organizationId, (db) =>
        readPharmacyDemandEvidence(
          db,
          { ...input, branchId: otherBranchId, authorizedBranchIds: [branchId] },
          cutoff
        )
      )
    ).rejects.toThrow('Branch is outside authorized scope');
  });

  it('cannot read a different tenant from the current restricted scope', async () => {
    await withTenantDb(organizationId, async (db) => {
      const hidden = await db.$queryRaw<{ sales: number; events: number }[]>`
        SELECT
          (SELECT count(*)::int FROM pharmacy_sales WHERE "organizationId" = ${otherOrganizationId}) AS sales,
          (SELECT count(*)::int FROM pharmacy_unfulfilled_demand_events WHERE "organizationId" = ${otherOrganizationId}) AS events
      `;
      expect(hidden).toEqual([{ sales: 0, events: 0 }]);
      await expect(
        readPharmacyDemandEvidence(
          db,
          {
            ...input,
            organizationId: otherOrganizationId,
            branchId: foreignBranchId,
            medicineId: foreignMedicineId,
            authorizedBranchIds: [foreignBranchId],
          },
          cutoff
        )
      ).rejects.toThrow('Branch is outside active authorized scope');
      await expect(
        readPharmacyDemandEvidence(db, { ...input, medicineId: foreignMedicineId }, cutoff)
      ).rejects.toThrow('Medicine is outside organization scope');
    });
    const own = await withTenantDb(otherOrganizationId, (db) =>
      readPharmacyDemandEvidence(
        db,
        {
          ...input,
          organizationId: otherOrganizationId,
          branchId: foreignBranchId,
          medicineId: foreignMedicineId,
          authorizedBranchIds: [foreignBranchId],
        },
        cutoff
      )
    );
    expect(own.consumption.observedCanonicalUnits).toBe(23);
    expect(own.days[0]?.stockoutEventCount).toBe(1);
  });
});
