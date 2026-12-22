// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import {
  type ScopedDb,
  withOrganizationDefaults,
  withPlatformDb,
  withTenantDb,
} from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { readLostSalesRecovery } from './lost-sales-recovery-report';
import { recoverDemandWithAlternate } from './sales';

async function seed(tx: ScopedDb, organizationId: string) {
  await tx.organization.create({
    data: {
      id: organizationId,
      slug: organizationId,
      legalName: 'Synthetic',
      displayName: 'Synthetic',
      vertical: 'PHARMACY',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
    },
  });
  const [branchId, otherBranch] = [randomUUID(), randomUUID()] as const;
  for (const id of [branchId, otherBranch]) {
    await tx.pharmacyBranch.create({
      data: {
        id,
        organizationId,
        code: id,
        name: id,
        addressLine: 'Synthetic',
        city: 'Synthetic',
        provinceCode: 'PB',
      },
    });
  }
  const medicine = await tx.medicine.create({
    data: {
      productName: 'Synthetic ' + organizationId,
      productFamily: 'PHARMACEUTICAL',
      otc: true,
      rx: false,
      saleable: true,
      presentations: { create: { presentation: 'Synthetic tablet' } },
    },
    include: { presentations: true },
  });
  const presentationId = medicine.presentations[0]!.id;
  const pack = await tx.packLevel.create({
    data: {
      presentationId,
      versionGroupId: randomUUID(),
      version: 1,
      level: 'STRIP',
      unitsPerParent: 1,
      effectiveFrom: new Date('2026-01-01'),
    },
  });
  const scope = { organizationId, branchId, actorId: 'synthetic' };

  async function completedLine(branchId: string, discountMinor = 0) {
    const sale = await tx.pharmacySale.create({
      data: {
        organizationId,
        branchId,
        createdByUserId: scope.actorId,
        status: 'COMPLETED',
        completedAt: new Date('2026-11-03'),
        receiptNumber: 1,
      },
    });
    const line = await tx.pharmacySaleLine.create({
      data: {
        organizationId,
        branchId,
        saleId: sale.id,
        medicineId: medicine.id,
        presentationId,
        packLevelId: pack.id,
        saleUnit: 'PACK',
        quantity: 1,
        canonicalUnitsPerSaleUnit: 1,
        canonicalUnits: 1,
        unitPriceMinor: 100,
        grossMinor: 100,
        discountMinor,
        ...(discountMinor > 0 && {
          discountKind: 'DISCOUNT',
          approvalPolicy: 'Synthetic discount',
          approvedByUserId: scope.actorId,
        }),
        proRataCeilingMinor: 100,
        unitCostMinor: 40,
        idempotencyKey: randomUUID(),
      },
    });
    return { sale, line };
  }
  const { sale, line } = await completedLine(branchId);
  const ask = {
    organizationId,
    branchId,
    requestedMedicineId: medicine.id,
    saleUnit: 'PACK',
    quantity: 1,
    reason: 'STOCKOUT',
    inventoryRuleSnapshot: {},
    capturedByUserId: scope.actorId,
    estimatedValueMinor: 100,
  } as const;
  for (const date of ['2026-11-02', '2026-11-01']) {
    const demand = await tx.unfulfilledDemandEvent.create({
      data: { ...ask, saleId: sale.id, createdAt: new Date(date) },
    });
    await recoverDemandWithAlternate(tx, scope, demand.id, line.id);
  }
  // A historical link at another branch must never claim this line.
  await tx.unfulfilledDemandEvent.create({
    data: {
      ...ask,
      branchId: otherBranch,
      status: 'RECOVERED',
      recoveredAt: new Date('2026-11-03'),
      recoveredSaleLineId: line.id,
      createdAt: new Date('2026-10-31'),
    },
  });
  const report = (branchIds: string[], from: string) =>
    readLostSalesRecovery(tx, organizationId, { branchIds, from, to: '2026-11-03' });
  return { tx, organizationId, branchId, otherBranch, ask, completedLine, report };
}

async function withFixture(run: (data: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  const organizationId = randomUUID();
  const rollback = new Error('Roll back synthetic fixtures');
  try {
    await withTenantDb(organizationId, async (tx) => {
      await run(await seed(tx, organizationId));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('lost-sale recovery attribution', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', process.env.TEST_DATABASE_URL);
    await assertRlsEnforcingRole(withPlatformDb);
  });
  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it('credits a completed line to the oldest linked ask once, in its own branch', async () => {
    await withFixture(async ({ report, branchId, otherBranch }) => {
      expect
        .soft((await report([branchId], '2026-11-01')).totals)
        .toMatchObject({ events: 2, recoveredEvents: 1, recoveredMinor: 100 });
      expect
        .soft((await report([branchId], '2026-11-02')).totals)
        .toMatchObject({ events: 1, recoveredEvents: 0, recoveredMinor: 0 });
      expect
        .soft((await report([otherBranch], '2026-10-31')).totals)
        .toMatchObject({ events: 1, recoveredEvents: 0, recoveredMinor: 0 });
    });
  });

  it('ignores an earlier automatic miss when crediting the oldest genuine ask', async () => {
    await withFixture(async ({ tx, organizationId, branchId, ask }) => {
      // The two genuine asks on 1 and 2 November already share this completed line.
      const line = await tx.pharmacySaleLine.findFirstOrThrow({
        where: { organizationId, branchId },
      });
      await tx.unfulfilledDemandEvent.create({
        data: {
          organizationId,
          branchId,
          saleId: line.saleId,
          capturedByUserId: ask.capturedByUserId,
          requestedText: 'Synthetic miss',
          saleUnit: 'UNIT',
          quantity: 1,
          reason: 'NOT_CARRIED',
          outcome: 'UNKNOWN',
          inventoryRuleSnapshot: { source: 'COUNTER_NO_MATCH_AUTOMATIC' },
          createdAt: new Date('2026-10-31'),
          status: 'RECOVERED',
          recoveredAt: new Date('2026-11-03'),
          recoveredSaleLineId: line.id,
        },
      });
      const day = (date: string) =>
        readLostSalesRecovery(tx, organizationId, { branchIds: [branchId], from: date, to: date });
      expect
        .soft((await day('2026-10-31')).totals)
        .toMatchObject({ events: 0, recoveredEvents: 0, recoveredMinor: 0 });
      expect
        .soft((await day('2026-11-01')).totals)
        .toMatchObject({ events: 1, recoveredEvents: 1, recoveredMinor: 100 });
      expect
        .soft((await day('2026-11-02')).totals)
        .toMatchObject({ events: 1, recoveredEvents: 0, recoveredMinor: 0 });
    });
  });

  it('counts 20,000 eligible requests before truncating, even behind automatic misses', async () => {
    await withFixture(async ({ tx, organizationId, branchId, ask, report }) => {
      await tx.$executeRaw`
        INSERT INTO pharmacy_unfulfilled_demand_events
          (id, "organizationId", "branchId", "capturedByUserId", "requestedText",
           "saleUnit", quantity, reason, outcome, "inventoryRuleSnapshot", "createdAt")
        SELECT ${branchId}::text || '-miss-' || n, ${organizationId}, ${branchId},
               ${ask.capturedByUserId}, 'Synthetic miss', 'UNIT', 1, 'NOT_CARRIED', 'UNKNOWN',
               '{"source":"COUNTER_NO_MATCH_AUTOMATIC"}'::jsonb, TIMESTAMP '2026-10-31'
        FROM generate_series(1, 20001) AS n`;
      expect(await report([branchId], '2026-10-31')).toMatchObject({
        truncated: false,
        missingEstimates: 0,
        totals: { events: 2, estimatedLostMinor: 200, recoveredEvents: 1, recoveredMinor: 100 },
      });

      // After the two seeded asks, only 19,998 more fit. Insert the highest id first
      // at a shared timestamp so the tie-breaker must exclude its distinct estimate.
      await tx.$executeRaw`
        INSERT INTO pharmacy_unfulfilled_demand_events
          (id, "organizationId", "branchId", "capturedByUserId", "requestedText",
           "saleUnit", quantity, reason, "inventoryRuleSnapshot", "estimatedValueMinor", "createdAt")
        SELECT ${branchId}::text || '-ask-' || lpad(n::text, 5, '0'), ${organizationId}, ${branchId},
               ${ask.capturedByUserId}, 'Synthetic ask', 'UNIT', 1, 'NOT_CARRIED', '{}'::jsonb,
               CASE WHEN n = 19999 THEN 500 ELSE 1 END, TIMESTAMP '2026-11-03'
        FROM generate_series(19999, 1, -1) AS n`;
      expect(await report([branchId], '2026-10-31')).toMatchObject({
        truncated: true,
        missingEstimates: 0,
        totals: {
          events: 20_000,
          estimatedLostMinor: 200 + 19_998,
          recoveredEvents: 1,
          recoveredMinor: 100,
        },
      });
    });
  });

  it('attributes lines from both branches in the same report', async () => {
    await withFixture(
      async ({ tx, organizationId, branchId, otherBranch, ask, completedLine, report }) => {
        const { sale, line } = await completedLine(otherBranch, 25);
        const demand = await tx.unfulfilledDemandEvent.create({
          data: {
            ...ask,
            branchId: otherBranch,
            saleId: sale.id,
            createdAt: new Date('2026-11-01'),
          },
        });
        await recoverDemandWithAlternate(
          tx,
          { organizationId, branchId: otherBranch, actorId: ask.capturedByUserId },
          demand.id,
          line.id
        );
        const combined = await report([branchId, otherBranch], '2026-10-31');
        expect(combined.totals).toEqual({
          events: 4,
          recoveredEvents: 2,
          estimatedLostMinor: 400,
          recoveredMinor: 175,
          netMinor: 225,
        });
        expect(combined.byBranch).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              key: branchId,
              events: 2,
              recoveredEvents: 1,
              recoveredMinor: 100,
            }),
            expect.objectContaining({
              key: otherBranch,
              events: 2,
              recoveredEvents: 1,
              recoveredMinor: 75,
            }),
          ])
        );
      }
    );
  });

  it('returns an empty report for a second business', async () => {
    await withFixture(async ({ tx, branchId, otherBranch }) => {
      const second = randomUUID();
      await withOrganizationDefaults(tx, second, async (scoped) => {
        await scoped.organization.create({
          data: {
            id: second,
            slug: second,
            legalName: 'Synthetic second',
            displayName: 'Synthetic second',
            vertical: 'PHARMACY',
            status: 'ACTIVE',
            deploymentMode: 'SHARED',
          },
        });
        const report = await readLostSalesRecovery(scoped, second, {
          branchIds: [branchId, otherBranch],
          from: '2026-10-31',
          to: '2026-11-03',
        });
        expect(report.totals).toEqual({
          events: 0,
          recoveredEvents: 0,
          estimatedLostMinor: 0,
          recoveredMinor: 0,
          netMinor: 0,
        });
        expect(report.byBranch).toEqual([]);
        expect(report.bySalt).toEqual([]);
        expect(report.byDistributor).toEqual([]);
      });
    });
  });

  it('gives no recovery credit when the bill was already completed at the time of the ask', async () => {
    await withFixture(async ({ tx, organizationId, otherBranch, ask, completedLine, report }) => {
      const { sale, line } = await completedLine(otherBranch);
      const demand = await tx.unfulfilledDemandEvent.create({
        data: {
          ...ask,
          branchId: otherBranch,
          saleId: sale.id,
          createdAt: new Date('2026-11-03T01:00:00Z'),
        },
      });
      await recoverDemandWithAlternate(
        tx,
        { organizationId, branchId: otherBranch, actorId: ask.capturedByUserId },
        demand.id,
        line.id
      );
      expect((await report([otherBranch], '2026-11-03')).totals).toEqual({
        events: 1,
        recoveredEvents: 0,
        estimatedLostMinor: 100,
        recoveredMinor: 0,
        netMinor: 100,
      });
    });
  });
});
