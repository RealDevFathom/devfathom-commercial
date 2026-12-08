/** Run on the local migrated pharmacy test database as the restricted runtime role. */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { dashboardPeriods, readDailyTrade } from './owner-trading';
import { readExpiryBalances, readPharmacyOwnerCommandCentre } from './reports';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const org = `pack09_${randomUUID()}`;
const branch = `${org}_branch`;
const day = '2026-10-09';
const at = new Date('2026-10-09T12:00:00Z');
let scoped: typeof import('@/lib/tenancy/scoped-db');

describe.skipIf(!url)('QA pack 09: report totals and reopened days on real rows', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withTenantDb(org, async (db) => {
      await db.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: org,
          displayName: 'Synthetic Pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: branch,
          organizationId: org,
          code: 'P09',
          name: 'Main',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
      await db.$executeRaw`INSERT INTO pharmacy_medicines(id,"organizationId","productName","productFamily","updatedAt") VALUES (${org},${org},'Synthetic medicine','PHARMACEUTICAL',now())`;
      await db.$executeRaw`INSERT INTO pharmacy_presentations(id,"organizationId","medicineId",presentation,"updatedAt") VALUES (${org},${org},${org},'Unit',now())`;
      await db.$executeRaw`INSERT INTO pharmacy_pack_levels(id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom") VALUES (${org},${org},${org},${org},1,'UNIT',1,'2020-01-01')`;
      // Two bills of 15,000,000.00 PKR each: 3,000,000,000 paisa of sales, which a 32-bit sum
      // cannot hold.
      for (const [index, suffix] of ['a', 'b'].entries()) {
        const saleId = `${org}_${suffix}`;
        await db.$executeRaw`INSERT INTO pharmacy_sales(id,"organizationId","branchId",status,"createdByUserId","businessDate","completedAt","receiptNumber","createdAt","updatedAt") VALUES (${saleId},${org},${branch},'COMPLETED','synthetic',${day}::date,${at},${index + 1},${at},${at})`;
        await db.$executeRaw`INSERT INTO pharmacy_sale_lines(id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","discountMinor","discountKind","approvalPolicy","approvedByUserId","idempotencyKey") VALUES (${saleId},${org},${branch},${saleId},${org},${org},${org},'PACK',2,1,2,500,1500000000,750000000,100,0,'DISCOUNT','synthetic','synthetic',${saleId})`;
      }
      await db.$executeRaw`INSERT INTO pharmacy_daily_closes(id,"organizationId","branchId","businessDate",sequence,"grossSalesMinor","refundTotalMinor","netSalesMinor","cashExpectedMinor","cashCountedMinor","cashVarianceMinor","sourceHash","actorId","isFinal","createdAt") VALUES (${`${org}_close`},${org},${branch},${day}::date,1,0,0,0,1000,500,-500,'hash','fixture',true,${at})`;
      // Expiring stock worth 3,000 units x 1,000,000 paisa = 3,000,000,000 paisa. Both columns are
      // 32-bit, and so is their product, so a 32-bit multiply or sum overflows.
      const location = await db.pharmacyStockLocation.create({
        data: { branchId: branch, code: 'P09', name: 'Synthetic store', kind: 'STORE' },
      });
      await db.$executeRaw`INSERT INTO pharmacy_manufacturing_batches(id,"organizationId","medicineId","batchNumber","expiresAt","updatedAt") VALUES (${org},${org},${org},'P09-EXPIRY',now() + interval '10 days',now())`;
      await db.$executeRaw`INSERT INTO pharmacy_inventory_lots(id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","updatedAt") VALUES (${org},${org},${branch},${org},${org},1,'Synthetic supplier','P09-INV',1000000,1200000,now(),now())`;
      await db.pharmacyStockMovement.create({
        data: {
          branchId: branch,
          inventoryLotId: org,
          stockLocationId: location.id,
          kind: 'RECEIPT',
          disposition: 'AVAILABLE',
          quantityUnits: 3000,
          sealedPackDelta: 3000,
          looseUnitDelta: 0,
          actorId: 'synthetic',
          idempotencyKey: `${org}-expiry-receipt`,
        },
      });
    });
  });

  const report = () =>
    scoped.withTenantDb(org, (db) =>
      readPharmacyOwnerCommandCentre(db, {
        branchIds: [branch],
        from: day,
        to: day,
        timeZone: 'Asia/Karachi',
      })
    );
  const trade = () =>
    scoped.withTenantDb(org, (db) =>
      readDailyTrade(
        db,
        org,
        dashboardPeriods([{ id: branch, name: 'Main' }], 'Asia/Karachi', at),
        1,
        at
      )
    );

  it('adds a total above 21,474,836.47 PKR without a 32-bit overflow', async () => {
    const { metrics } = await report();
    expect(metrics.salesMinor).toBe(3_000_000_000);
  });

  it('adds expiring stock worth more than 2,147,483,647 paisa without a 32-bit overflow', async () => {
    const [row] = await scoped.withTenantDb(org, (db) => readExpiryBalances(db, [branch]));
    expect(row).toMatchObject({ d30: 3_000_000_000, d60: 3_000_000_000, d90: 3_000_000_000 });
    expect(row?.d180).toBe(3_000_000_000);
    const { metrics } = await report();
    expect(metrics.expiryValueMinor30).toBe(3_000_000_000);
  });

  it('shows the final close shortage, then "not final yet" once the day is reopened', async () => {
    expect((await report()).metrics.cashVarianceMinor).toBe(-500);
    expect((await trade())[0]).toMatchObject({
      cashVarianceMinor: -500,
      closedBranches: 1,
      shortBranches: [branch],
    });

    await scoped.withTenantDb(org, async (db) => {
      await db.$executeRaw`INSERT INTO pharmacy_day_reopens(id,"organizationId","branchId","businessDate","closeId",reason,"actorId") VALUES (${`${org}_reopen`},${org},${branch},${day}::date,${`${org}_close`},'Count was wrong','fixture')`;
    });

    expect((await report()).metrics.cashVarianceMinor).toBeNull();
    expect((await trade())[0]).toMatchObject({
      cashVarianceMinor: null,
      closedBranches: 0,
      shortBranches: [],
    });
  });
});
