// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { MarketingScope } from './marketing-service';

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
let workflow: typeof import('./basket-workflow');
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let primary: MarketingScope;
let sibling: MarketingScope;
let foreign: MarketingScope;
const from = new Date('2025-10-01T00:00:00.000Z');
const cutoff = new Date('2025-10-02T00:00:00.000Z');
const config = {
  minimumPairCount: 1,
  minimumSupport: 0,
  minimumConfidence: 0,
  minimumLift: 0,
  maximumProposals: 3,
};

suite('basket workflow on a restricted PostgreSQL role', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(withPlatformDb);
    tenant = withTenantDb;
    workflow = await import('./basket-workflow');

    const organizations = ['basket_test_' + randomUUID(), 'basket_test_' + randomUUID()];
    await withPlatformDb((db) =>
      db.organization.createMany({
        data: organizations.map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic basket tenant',
          displayName: 'Synthetic basket tenant',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        })),
      })
    );
    async function branch(organizationId: string): Promise<MarketingScope> {
      const row = await tenant(organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            organizationId,
            code: randomUUID(),
            name: 'Synthetic basket branch',
            addressLine: '1 Test Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
      return { organizationId, branchId: row.id, actorId: 'synthetic-owner', timezone: 'UTC' };
    }
    [primary, sibling, foreign] = await Promise.all([
      branch(organizations[0]),
      branch(organizations[0]),
      branch(organizations[1]),
    ]);
  }, 60_000);

  function generate(db: ScopedDb, scope: MarketingScope) {
    return workflow.generateBasketInsights(db, scope, {
      branchId: scope.branchId,
      from,
      cutoff,
      config,
    });
  }

  async function numberedSale(scope: MarketingScope, at: Date) {
    return tenant(scope.organizationId, async (db) => {
      const sale = await db.pharmacySale.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          status: 'COMPLETED',
          createdByUserId: scope.actorId,
          completedAt: at,
          businessDate: from,
          receiptDeviceId: 'synthetic-counter',
        },
      });
      const ids: string[] = [];
      for (const productName of ['Synthetic cloth', 'Synthetic soap']) {
        const medicine = await db.medicine.create({
          data: {
            organizationId: scope.organizationId,
            productName,
            productFamily: 'FRONT_SHOP',
            saleable: true,
          },
        });
        const presentation = await db.presentation.create({
          data: {
            organizationId: scope.organizationId,
            medicineId: medicine.id,
            presentation: 'One item',
          },
        });
        const pack = await db.packLevel.create({
          data: {
            organizationId: scope.organizationId,
            presentationId: presentation.id,
            versionGroupId: randomUUID(),
            version: 1,
            level: 'UNIT',
            unitsPerParent: 1,
            effectiveFrom: from,
          },
        });
        await db.pharmacySaleLine.create({
          data: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            saleId: sale.id,
            medicineId: medicine.id,
            presentationId: presentation.id,
            packLevelId: pack.id,
            saleUnit: 'UNIT',
            quantity: 1,
            canonicalUnitsPerSaleUnit: 1,
            canonicalUnits: 1,
            unitPriceMinor: 100,
            grossMinor: 100,
            proRataCeilingMinor: 100,
            unitCostMinor: 50,
            idempotencyKey: randomUUID(),
          },
        });
        ids.push(medicine.id);
      }
      return { sale, ids };
    });
  }

  async function issue(scope: MarketingScope, saleId: string, receiptNumber: number) {
    await tenant(scope.organizationId, (db) =>
      db.pharmacySale.update({
        where: { id: saleId },
        data: { receiptNumber },
      })
    );
  }

  it('persists only numbered receipts from the correct business, branch and half-open time window, then records and replays one rejection', async () => {
    const included = await numberedSale(primary, from);
    await issue(primary, included.sale.id, 1);
    const atCutoff = await numberedSale(primary, cutoff);
    await issue(primary, atCutoff.sale.id, 2);
    await numberedSale(primary, from); // In-period but no receipt number.
    const differentBranch = await numberedSale(sibling, from);
    await issue(sibling, differentBranch.sale.id, 1);
    const differentBusiness = await numberedSale(foreign, from);
    await issue(foreign, differentBusiness.sale.id, 1);

    const generated = await tenant(primary.organizationId, (db) => generate(db, primary));
    expect(generated.count).toBe(1);
    const review = {
      insightId: generated.id,
      branchId: primary.branchId,
      recommendation: 0,
      decision: 'REJECT' as const,
    };
    const history = await tenant(primary.organizationId, (db) =>
      workflow.listBasketInsights(db, primary)
    );
    expect(history.insights).toHaveLength(1);
    expect(history.insights[0]).toMatchObject({
      id: generated.id,
      output: {
        recommendations: [
          {
            productIds: [...included.ids].sort(),
            evidence: { basketCount: 1, pairCount: 1, support: 1, confidence: 1, lift: 1 },
          },
        ],
      },
    });
    expect(history.reviews).toEqual([]);

    await expect(
      tenant(primary.organizationId, (db) =>
        workflow.reviewBasketInsight(db, sibling, { ...review, branchId: sibling.branchId })
      )
    ).rejects.toThrow('Bundle proposal not found in this branch.');
    await expect(
      tenant(foreign.organizationId, (db) => workflow.reviewBasketInsight(db, primary, review))
    ).rejects.toThrow('Bundle proposal not found in this branch.');
    await expect(
      tenant(foreign.organizationId, (db) => workflow.listBasketInsights(db, primary))
    ).resolves.toEqual({ insights: [], reviews: [] });

    await expect(
      tenant(primary.organizationId, (db) => workflow.reviewBasketInsight(db, primary, review))
    ).resolves.toEqual({ campaignId: null, replay: false });
    await expect(
      tenant(primary.organizationId, (db) => workflow.reviewBasketInsight(db, primary, review))
    ).resolves.toEqual({ campaignId: null, replay: true });
    const reviewed = await tenant(primary.organizationId, (db) =>
      workflow.listBasketInsights(db, primary)
    );
    expect(reviewed.reviews).toEqual([
      {
        insightId: generated.id,
        recommendation: 0,
        decision: 'REJECT',
        settings: null,
        campaignId: null,
        createdAt: expect.any(Date),
      },
    ]);
  }, 30_000);

  it('returns at most 20 branch insights with a stable order when creation times tie', async () => {
    const ids = await tenant(sibling.organizationId, async (db) => {
      const ids = [];
      for (let index = 0; index < 21; index++) ids.push((await generate(db, sibling)).id);
      return ids;
    });
    const { insights, reviews } = await tenant(sibling.organizationId, (db) =>
      workflow.listBasketInsights(db, sibling)
    );
    expect(insights.map(({ id }) => id)).toEqual(ids.sort().reverse().slice(0, 20));
    expect(new Set(insights.map(({ createdAt }) => +createdAt)).size).toBe(1);
    expect(reviews).toEqual([]);
  }, 30_000);
});
