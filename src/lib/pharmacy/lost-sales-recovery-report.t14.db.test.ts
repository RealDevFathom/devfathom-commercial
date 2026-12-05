// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { readLostSalesRecovery } from './lost-sales-recovery-report';
import { recoverDemandWithAlternate } from './sales';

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
    const organizationId = randomUUID();
    await withTenantDb(organizationId, async (tx) => {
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
          discountMinor: 0,
          proRataCeilingMinor: 100,
          unitCostMinor: 40,
          idempotencyKey: randomUUID(),
        },
      });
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
});
