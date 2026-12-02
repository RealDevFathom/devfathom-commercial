// @vitest-environment node

import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const databaseUrl = process.env.TEST_DATABASE_URL;
const at = new Date('2026-01-05T12:00:00.000Z');

describe.skipIf(!databaseUrl)('prepaid discount persistence (restricted PostgreSQL role)', () => {
  let tenancy: typeof import('@/lib/tenancy/scoped-db');
  let pricePrepaidSale: (typeof import('./prepaid-discount'))['pricePrepaidSale'];

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    tenancy = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    ({ pricePrepaidSale } = await import('./prepaid-discount'));
  }, 60_000);

  async function fixture(
    run: (
      db: ScopedDb,
      sale: Parameters<typeof pricePrepaidSale>[1],
      author: string
    ) => Promise<void>
  ) {
    const organizationId = `prepaid-test-${randomUUID()}`;
    const rollback = new Error('Roll back synthetic prepaid fixture');
    try {
      await tenancy.withPlatformDb(async (platform) => {
        await platform.organization.create({
          data: {
            id: organizationId,
            slug: organizationId,
            legalName: 'Synthetic Prepaid',
            displayName: 'Synthetic Prepaid',
            vertical: 'PHARMACY',
            status: 'ACTIVE',
            pharmacyMaxDiscountBps: 2500,
          },
        });
        await tenancy.withOrganizationDefaults(platform, organizationId, async (db) => {
          // Each tenant-owned insert names the synthetic organization explicitly so
          // Prisma test fixtures also satisfy tenant-scoped composite relations.
          const branch = await db.pharmacyBranch.create({
            data: {
              organizationId,
              code: 'TX',
              name: 'Test branch',
              addressLine: '1 Test Road',
              city: 'Test City',
              provinceCode: 'PB',
              discountPolicy: { minMarginBps: 2000 },
            },
          });
          const patient = await db.pharmacyPatient.create({
            data: { organizationId, displayName: 'Synthetic patient' },
          });
          const customer = await db.pharmacyCustomer.create({
            data: { organizationId, patientId: patient.id, displayName: 'Synthetic customer' },
          });
          const version = await db.pharmacyPrepaidTierVersion.create({
            data: {
              organizationId,
              version: 1,
              tiers: [{ name: 'Synthetic tier', upfrontMinor: 100, discountBasisPoints: 5000 }],
              refundable: false,
              actorId: 'synthetic-tier-author',
            },
          });
          await db.pharmacyPrepaidAccount.create({
            data: {
              organizationId,
              customerId: customer.id,
              balanceMinor: 100,
              qualifyingMinor: 100,
              tierName: 'Synthetic tier',
              tierVersionId: version.id,
              discountBasisPoints: 5000,
            },
          });
          const sale = await db.pharmacySale.create({
            data: {
              organizationId,
              branchId: branch.id,
              customerId: customer.id,
              createdByUserId: 'synthetic-cashier',
            },
          });
          const medicine = await db.medicine.create({
            data: { organizationId, productName: 'Synthetic item', productFamily: 'FRONT_SHOP' },
          });
          const presentation = await db.presentation.create({
            data: { organizationId, medicineId: medicine.id, presentation: 'Synthetic single' },
          });
          const pack = await db.packLevel.create({
            data: {
              organizationId,
              presentationId: presentation.id,
              versionGroupId: 'synthetic-pack',
              version: 1,
              level: 'UNIT',
              unitsPerParent: 1,
              effectiveFrom: at,
            },
          });
          const line = await db.pharmacySaleLine.create({
            data: {
              organizationId,
              branchId: branch.id,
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
              unitCostMinor: 65,
              idempotencyKey: 'synthetic-line',
              createdAt: at,
            },
          });
          // Allocation evidence is local synthetic input. These cases exercise the
          // actual account/policy reads, customer lock and persisted line update.
          await run(
            db,
            {
              ...sale,
              tenders: [],
              lines: [
                {
                  ...line,
                  medicine,
                  allocations: [
                    {
                      id: 'synthetic-allocation',
                      canonicalUnits: 1,
                      grossMinor: 100,
                      discountMinor: 0,
                      lot: { unitCostMinor: 65 },
                    },
                  ],
                },
              ],
            },
            version.actorId
          );
        });
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  }

  it('quotes without writing, then persists the branch floor and the tier author at tender', async () => {
    await fixture(async (db, sale, author) => {
      const lineId = sale.lines[0]!.id;
      const readLine = () => db.pharmacySaleLine.findUniqueOrThrow({ where: { id: lineId } });
      expect((await pricePrepaidSale(db, sale)).lines[0]?.discountMinor).toBe(18);
      expect(await readLine()).toMatchObject({ discountMinor: 0, tierName: null });

      expect((await pricePrepaidSale(db, sale, true)).lines[0]?.discountMinor).toBe(18);
      expect(await readLine()).toMatchObject({
        discountMinor: 18,
        tierDiscountMinor: 18,
        tierName: 'Synthetic tier',
        discountKind: 'DISCOUNT',
        approvedByUserId: author,
        tierAllocationDiscounts: { 'synthetic-allocation': 18 },
      });
    });
  }, 30_000);

  it('honors the stored business maximum after relaxing the branch floor', async () => {
    await fixture(async (db, sale) => {
      await db.pharmacyBranch.update({
        where: { id: sale.branchId },
        data: { discountPolicy: { minMarginBps: 0 } },
      });
      expect((await pricePrepaidSale(db, sale)).lines[0]?.discountMinor).toBe(25);
    });
  }, 30_000);

  it('does not price an inactive customer or read a funded account from another business', async () => {
    await fixture(async (db, sale) => {
      const foreignScope = { ...sale, organizationId: `foreign-test-${randomUUID()}` };
      expect(await pricePrepaidSale(db, foreignScope, true)).toBe(foreignScope);

      await db.pharmacyCustomer.update({
        where: { id: sale.customerId! },
        data: { active: false },
      });
      expect(await pricePrepaidSale(db, sale, true)).toBe(sale);
      expect(
        await db.pharmacySaleLine.findUniqueOrThrow({ where: { id: sale.lines[0]!.id } })
      ).toMatchObject({ discountMinor: 0, tierName: null });
    });
  }, 30_000);
});
