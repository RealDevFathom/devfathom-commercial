// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

it.skipIf(!url)(
  'binds saved configuration evidence to the current branch and tenant',
  async () => {
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { listGrowthInsights, saveGrowthInsight } =
      await import('@/lib/pharmacy/growth-insights');
    await assertRlsEnforcingRole(withPlatformDb);
    const organizationId = randomUUID();
    const rollback = new Error('Roll back synthetic history');
    await expect(
      withTenantDb(organizationId, async (db) => {
        await db.organization.create({
          data: {
            id: organizationId,
            slug: organizationId,
            legalName: 'Synthetic growth',
            displayName: 'Synthetic growth',
            vertical: 'PHARMACY',
            status: 'ACTIVE',
            deploymentMode: 'SHARED',
          },
        });
        const scope = { organizationId, branchId: 'east', actorId: 'owner', timezone: 'UTC' };
        const saved = await saveGrowthInsight(db, scope, {
          schemaVersion: 1,
          status: 'UNAVAILABLE',
          failureCode: 'CONFIGURATION',
          provider: null,
          model: null,
          inputHash: 'a'.repeat(64),
          output: null,
          input: {
            vertical: 'PHARMACY',
            currency: 'PKR',
            current: { from: '2026-11-01T00:00:00Z', cutoff: '2026-11-02T00:00:00Z' },
            comparison: { from: '2026-10-31T00:00:00Z', cutoff: '2026-11-01T00:00:00Z' },
            facts: [
              {
                ref: 'e1',
                metric: 'receipt_count',
                period: 'CURRENT',
                value: '25',
                cohortSize: 12,
                coverage: 'COMPLETE',
                freshAt: '2026-11-02T00:01:00Z',
              },
            ],
            actions: [{ ref: 'a1', kind: 'RETAIL_REVIEW' }],
          },
        });
        const history = await listGrowthInsights(db, scope);
        expect(history.insights).toMatchObject([
          { ...saved, snapshot: { facts: [{ value: '25' }] } },
        ]);
        expect((await listGrowthInsights(db, { ...scope, branchId: 'west' })).insights).toEqual([]);
        expect(
          (await listGrowthInsights(db, { ...scope, organizationId: randomUUID() })).insights
        ).toEqual([]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  },
  30_000
);
