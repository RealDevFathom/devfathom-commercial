/** Run only against a newly owned, migrated disposable DB via TEST_DATABASE_URL. */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const commandCentre = vi.hoisted(() => vi.fn());
vi.mock('./reports', () => ({ readPharmacyOwnerCommandCentre: commandCentre }));
import { readPharmacyBranchComparison } from './branch-comparison';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suite = url ? describe : describe.skip;
const org = `branch_compare_${randomUUID()}`;
const otherOrg = `${org}_other`;
const branch = `${org}_branch`;
const otherBranch = `${otherOrg}_branch`;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

beforeAll(async () => {
  if (!url) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  await assertRlsEnforcingRole(scoped.withPlatformDb);
  withTenantDb = scoped.withTenantDb;

  await scoped.withPlatformDb(async (db) => {
    await db.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now() FROM unnest($1::text[]) AS id
       ON CONFLICT (id) DO NOTHING`,
      [org, otherOrg]
    );
  });

  for (const organizationId of [org, otherOrg]) {
    const fixtureBranch = organizationId === org ? branch : otherBranch;
    await withTenantDb(organizationId, async (db: ScopedDb) => {
      await db.pharmacyBranch.create({
        data: {
          id: fixtureBranch,
          organizationId,
          code: organizationId,
          name: organizationId,
          addressLine: '1 Test Street',
          city: 'Test City',
          provinceCode: 'TS',
        },
      });
      await db.unfulfilledDemandEvent.create({
        data: {
          organizationId,
          branchId: fixtureBranch,
          saleUnit: 'PACK',
          quantity: 1,
          reason: 'STOCKOUT',
          requestedText: 'Requested test medicine',
          inventoryRuleSnapshot: {},
          estimatedValueMinor: organizationId === org ? 1200 : 9900,
          capturedByUserId: 'fixture-user',
          createdAt: new Date('2026-10-03T12:00:00Z'),
        },
      });
    });
  }
  commandCentre.mockResolvedValue({
    metrics: { salesMinor: 0, marginMinor: 0, expiryValueMinor30: 0, khataAgingMinor: 0 },
  });
}, 30_000);

suite('branch comparison demand aggregate under forced PostgreSQL RLS', () => {
  it('names the requested medicine and counts the last instant of the selected day once', async () => {
    const { demandAggregate } = await import('./sales');
    await withTenantDb(org, async (db) => {
      const medicine = await db.medicine.create({
        data: {
          organizationId: org,
          productName: 'Synthetic catalog medicine',
          productFamily: 'PHARMACEUTICAL',
        },
      });
      const from = new Date('2026-11-08T19:00:00Z');
      const to = new Date('2026-11-09T19:00:00Z');
      await db.unfulfilledDemandEvent.createMany({
        data: [new Date(to.getTime() - 1), to].map((createdAt) => ({
          organizationId: org,
          branchId: branch,
          requestedMedicineId: medicine.id,
          saleUnit: 'PACK' as const,
          quantity: 1,
          reason: 'STOCKOUT' as const,
          inventoryRuleSnapshot: {},
          capturedByUserId: 'fixture-user',
          createdAt,
        })),
      });

      const result = await demandAggregate(db, { organizationId: org, branchId: branch }, from, to);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        requestedMedicineId: medicine.id,
        medicineName: 'Synthetic catalog medicine',
        _count: { _all: 1 },
      });
    });
  });

  it('ranks repeated unmatched requests ahead of ten single requests and keeps historical misses', async () => {
    const { demandAggregate } = await import('./sales');
    await withTenantDb(org, async (db) => {
      const medicines = await db.medicine.createManyAndReturn({
        data: Array.from({ length: 10 }, (_, i) => ({
          organizationId: org,
          productName: `Synthetic medicine ${i}`,
          productFamily: 'PHARMACEUTICAL' as const,
        })),
        select: { id: true },
      });
      const from = new Date('2026-12-01T00:00:00Z');
      const to = new Date('2026-12-02T00:00:00Z');
      const scope = { organizationId: org, branchId: branch };
      const event = {
        ...scope,
        saleUnit: 'PACK' as const,
        quantity: 1,
        reason: 'NOT_CARRIED' as const,
        inventoryRuleSnapshot: {},
        capturedByUserId: 'fixture-user',
        createdAt: from,
      };
      const unmatched = { ...event, requestedText: 'Synthetic unmatched medicine' };
      await db.unfulfilledDemandEvent.createMany({
        data: [
          ...medicines.map(({ id }) => ({ ...event, requestedMedicineId: id, quantity: 5 })),
          unmatched,
          unmatched,
          {
            ...unmatched,
            outcome: 'UNKNOWN',
            inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_AUTOMATIC' },
          },
        ],
      });

      const { rows } = await demandAggregate(db, scope, from, to);
      // The report shows ten groups but uses every group for its totals.
      expect(rows.map((row) => row._count._all)).toEqual([3, ...Array(10).fill(1)]);
      expect(rows[0]).toMatchObject({
        requestedMedicineId: null,
        requestedText: unmatched.requestedText,
        medicineName: null,
        _sum: { quantity: 3 },
      });
    });
  });

  it('excludes only the automatic UNKNOWN miss from explicit POS demand and preserves raw history', async () => {
    const { demandAggregate } = await import('./sales');
    await withTenantDb(org, async (db) => {
      const scope = { organizationId: org, branchId: branch };
      const from = new Date('2026-12-11T19:00:00Z');
      const to = new Date('2026-12-12T19:00:00Z');
      const automatic = { source: 'COUNTER_NO_MATCH_AUTOMATIC' };
      const event = {
        ...scope,
        requestedText: 'Synthetic counter request',
        saleUnit: 'UNIT' as const,
        quantity: 1,
        reason: 'NOT_CARRIED' as const,
        capturedByUserId: 'fixture-user',
        createdAt: from,
        outcome: 'UNKNOWN' as const,
        inventoryRuleSnapshot: automatic,
      };
      await db.unfulfilledDemandEvent.createMany({
        data: [
          { ...event, estimatedValueMinor: 9000 },
          {
            ...event,
            estimatedValueMinor: 400,
            inventoryRuleSnapshot: { ...automatic, reviewed: true },
          },
          { ...event, estimatedValueMinor: 1100, outcome: 'WENT_ELSEWHERE' },
          { ...event, createdAt: new Date(to.getTime() - 1), inventoryRuleSnapshot: {} },
          { ...event, createdAt: to, estimatedValueMinor: 700, inventoryRuleSnapshot: {} },
        ],
      });

      const history = await demandAggregate(db, scope, from, to);
      expect(history.rows).toMatchObject([
        { _count: { _all: 4 }, _sum: { estimatedValueMinor: 10500 } },
      ]);
      const comparison = await readPharmacyBranchComparison(db, {
        branches: [{ id: branch, name: 'Current tenant' }],
        from: '2026-12-12',
        to: '2026-12-12',
        timeZone: 'Asia/Karachi',
      });
      expect(comparison.rows).toMatchObject([
        { branchId: branch, lostDemandRecordedEvents: 3, lostDemandEstimateMinor: 1500 },
      ]);
    });
  });

  it('does not expose a requested branch row from another tenant', async () => {
    const result = await withTenantDb(org, (db: ScopedDb) =>
      readPharmacyBranchComparison(db, {
        branches: [
          { id: branch, name: 'Current tenant' },
          { id: otherBranch, name: 'Foreign tenant' },
        ],
        from: '2026-10-01',
        to: '2026-10-07',
      })
    );

    expect(result.rows[0]).toMatchObject({
      lostDemandEstimateMinor: 1200,
      lostDemandRecordedEvents: 1,
    });
    expect(result.rows[1]).toMatchObject({
      lostDemandEstimateMinor: null,
      lostDemandRecordedEvents: 0,
    });
  });
});
