import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { firstCloseVerdict } from './first-close';

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const describeIfDatabase = runtimeUrl ? describe : describe.skip;
const suffix = randomUUID();
const orgA = `first-close-a-${suffix}`;
const orgB = `first-close-b-${suffix}`;
const actorId = 'synthetic-operator';
const earlierDate = new Date('2026-01-01T00:00:00.000Z');
const laterDate = new Date('2026-01-02T00:00:00.000Z');
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

async function seedBranch(db: ScopedDb, organizationId: string) {
  const id = randomUUID();
  return db.pharmacyBranch.create({
    data: {
      id,
      organizationId,
      code: id,
      name: 'Synthetic branch',
      addressLine: '1 Test Road',
      city: 'Example',
      provinceCode: 'PB',
    },
  });
}

function seedWindow(db: ScopedDb, organizationId: string, branchId: string, closed = false) {
  return db.pharmacyParallelRunWindow.create({
    data: {
      organizationId,
      branchId,
      startDate: earlierDate,
      endDate: laterDate,
      openedByActorId: actorId,
      ...(closed && { status: 'CLOSED' as const, closedAt: laterDate, closedByActorId: actorId }),
    },
  });
}

function seedClose(db: ScopedDb, organizationId: string, branchId: string, isFinal: boolean) {
  return db.pharmacyDailyClose.create({
    data: {
      organizationId,
      branchId,
      businessDate: earlierDate,
      sequence: 1,
      actorId,
      isFinal,
      grossSalesMinor: 0,
      refundTotalMinor: 0,
      netSalesMinor: 0,
      cashExpectedMinor: 0,
      cashCountedMinor: 0,
      cashVarianceMinor: 0,
      sourceHash: '0'.repeat(64),
    },
  });
}

function seedComparison(
  db: ScopedDb,
  {
    organizationId,
    branchId,
    id: windowId,
  }: { organizationId: string; branchId: string; id: string },
  {
    businessDate = laterDate,
    devfathomMinor = BigInt(0),
    legacyMinor = BigInt(0),
    thresholdMinor = BigInt(0),
    material = false,
    explained = false,
  } = {}
) {
  return db.pharmacyParallelRunComparison.create({
    data: {
      organizationId,
      branchId,
      windowId,
      businessDate,
      metric: 'SALES',
      actorId,
      devfathomMinor,
      legacyMinor,
      diffMinor: devfathomMinor - legacyMinor,
      thresholdMinor,
      material,
      explained,
      note: explained ? 'Synthetic variance note' : null,
    },
  });
}

describeIfDatabase('first close on restricted PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl!;
    process.env.PLATFORM_ENCRYPTION_KEY ??= Buffer.alloc(32).toString('base64');
    const scopedDb = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scopedDb.withTenantDb;
    await assertRlsEnforcingRole(scopedDb.withPlatformDb);
    await scopedDb.withPlatformDb(async (db) => {
      await db.organization.createMany({
        data: [orgA, orgB].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic organization',
          displayName: 'Synthetic organization',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        })),
      });
    });
  }, 60_000);

  it('ignores comparison and final-close evidence from another branch in the same business', async () => {
    await withTenantDb(orgA, async (db) => {
      const own = await seedBranch(db, orgA);
      const sibling = await seedBranch(db, orgA);
      await seedWindow(db, orgA, own.id);
      await seedComparison(db, await seedWindow(db, orgA, sibling.id));
      await seedClose(db, orgA, sibling.id, true);
      expect(await firstCloseVerdict(db, orgA, own.id)).toEqual({
        isFinal: false,
        reason: 'NO_COMPARISONS_YET',
        unexplainedCount: 0,
      });
      const unswitched = await seedBranch(db, orgA);
      expect(await firstCloseVerdict(db, orgA, unswitched.id)).toEqual({
        isFinal: true,
        reason: 'NO_PARALLEL_RUN',
        unexplainedCount: 0,
      });
    });
  });

  it('sees another business’s evidence only from its own tenant scope', async () => {
    const branchId = await withTenantDb(orgB, async (db) => {
      const branch = await seedBranch(db, orgB);
      const window = await seedWindow(db, orgB, branch.id);
      await seedComparison(db, window, { legacyMinor: BigInt(1), material: true });
      expect(await firstCloseVerdict(db, orgB, branch.id)).toEqual({
        isFinal: false,
        reason: 'UNEXPLAINED_VARIANCE',
        unexplainedCount: 1,
      });
      return branch.id;
    });
    await withTenantDb(orgA, async (db) => {
      expect(await firstCloseVerdict(db, orgB, branchId)).toEqual({
        isFinal: true,
        reason: 'NO_PARALLEL_RUN',
        unexplainedCount: 0,
      });
    });
  });

  it('keeps a branch provisional after its window ends or a provisional close exists', async () => {
    await withTenantDb(orgA, async (db) => {
      const branch = await seedBranch(db, orgA);
      const window = await seedWindow(db, orgA, branch.id, true);
      await seedClose(db, orgA, branch.id, false);
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: false,
        reason: 'NO_COMPARISONS_YET',
        unexplainedCount: 0,
      });
      await seedComparison(db, window);
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: true,
        reason: 'RECONCILED',
        unexplainedCount: 0,
      });
    });
  });

  it('counts a negative one-minor-unit excess but not a threshold-equal or explained variance', async () => {
    await withTenantDb(orgA, async (db) => {
      const branch = await seedBranch(db, orgA);
      const window = await seedWindow(db, orgA, branch.id);
      const comparison = await seedComparison(db, window, {
        legacyMinor: BigInt(101),
        thresholdMinor: BigInt(100),
        material: true,
        businessDate: earlierDate,
      });
      await seedComparison(db, window, { legacyMinor: BigInt(100), thresholdMinor: BigInt(100) });
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: false,
        reason: 'UNEXPLAINED_VARIANCE',
        unexplainedCount: 1,
      });
      await db.pharmacyParallelRunComparison.update({
        where: { id: comparison.id },
        data: { explained: true, note: 'Synthetic explanation' },
      });
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: true,
        reason: 'RECONCILED',
        unexplainedCount: 0,
      });
    });
  });

  it('does not let a later variance undo finality established on an earlier business date', async () => {
    await withTenantDb(orgA, async (db) => {
      const branch = await seedBranch(db, orgA);
      const window = await seedWindow(db, orgA, branch.id);
      await seedComparison(db, window, { businessDate: earlierDate });
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: true,
        reason: 'RECONCILED',
        unexplainedCount: 0,
      });
      await seedClose(db, orgA, branch.id, true);
      await seedComparison(db, window, { legacyMinor: BigInt(1), material: true });
      expect(await firstCloseVerdict(db, orgA, branch.id)).toEqual({
        isFinal: true,
        reason: 'ALREADY_FINAL',
        unexplainedCount: 0,
      });
    });
  });
});
