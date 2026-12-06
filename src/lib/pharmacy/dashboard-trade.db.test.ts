/** Run on the local migrated pharmacy test database as the restricted runtime role. */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dashboardPeriods } from './owner-trading';
import { readDashboardTrade } from './dashboard-trade';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const org = `dashboard_trade_${randomUUID()}`;
const other = `${org}_other`;
const main = `${org}_main`;
const east = `${org}_east`;
const otherBranch = `${other}_branch`;
const at = new Date('2026-10-11T09:00:00Z');
let scoped: typeof import('@/lib/tenancy/scoped-db');
let folder = '';
let receipt = 0;

/** One completed synthetic sale of `amount` minor units on a branch business date. */
async function sale(
  db: import('@/lib/tenancy/scoped-db').ScopedDb,
  organizationId: string,
  branchId: string,
  businessDate: string,
  amount: number
) {
  const id = randomUUID();
  const when = new Date(businessDate + 'T08:00:00Z');
  await db.$executeRaw`INSERT INTO pharmacy_sales(id,"organizationId","branchId",status,"createdByUserId","businessDate","completedAt","receiptNumber","createdAt","updatedAt") VALUES (${id},${organizationId},${branchId},'COMPLETED','synthetic',${businessDate}::date,${when},${++receipt},${when},${when})`;
  await db.$executeRaw`INSERT INTO pharmacy_sale_lines(id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","discountMinor","discountKind","approvalPolicy","approvedByUserId","idempotencyKey") VALUES (${id},${organizationId},${branchId},${id},${organizationId},${organizationId},${organizationId},'PACK',1,1,1,${amount},${amount},${amount},0,0,'DISCOUNT','synthetic','synthetic',${id})`;
  return id;
}

async function tenant(organizationId: string, branches: string[]) {
  await scoped.withTenantDb(organizationId, async (db) => {
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: organizationId,
        displayName: 'Synthetic Pharmacy',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    });
    for (const id of branches)
      await db.pharmacyBranch.create({
        data: {
          id,
          organizationId,
          code: id.slice(-4),
          name: id,
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
    await db.$executeRaw`INSERT INTO pharmacy_medicines(id,"organizationId","productName","productFamily","updatedAt") VALUES (${organizationId},${organizationId},'Synthetic medicine','PHARMACEUTICAL',now())`;
    await db.$executeRaw`INSERT INTO pharmacy_presentations(id,"organizationId","medicineId",presentation,"updatedAt") VALUES (${organizationId},${organizationId},${organizationId},'Unit',now())`;
    await db.$executeRaw`INSERT INTO pharmacy_pack_levels(id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom") VALUES (${organizationId},${organizationId},${organizationId},${organizationId},1,'UNIT',1,'2020-01-01')`;
  });
}

describe.skipIf(!url)('dashboard All-time sales on PostgreSQL', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await tenant(org, [main, east]);
    await tenant(other, [otherBranch]);
    await scoped.withTenantDb(org, async (db) => {
      // Main: DevFathom was already running before the Abuzar cut-over (9 October).
      await sale(db, org, main, '2026-10-05', 111);
      await sale(db, org, main, '2026-10-09', 222);
      const refunded = await sale(db, org, main, '2026-10-10', 1000);
      await sale(db, org, main, '2026-10-11', 2000);
      await db.$executeRaw`INSERT INTO pharmacy_tenders(id,"organizationId","branchId","saleId",type,"amountMinor","businessDate","actorId","deviceId","createdAt") VALUES (${refunded},${org},${main},${refunded},'CARD',1000,'2026-10-10'::date,'synthetic','synthetic',${at})`;
      await db.$executeRaw`INSERT INTO pharmacy_refunds(id,"organizationId","branchId","saleId","originalTenderId","amountMinor","businessDate","createdAt",reason,"actorId") VALUES (${randomUUID()},${org},${main},${refunded},${refunded},100,'2026-10-10'::date,${at},'Synthetic','fixture')`;
      // East has no imported history: every DevFathom day counts.
      await sale(db, org, east, '2026-10-01', 400);
      await sale(db, org, east, '2026-10-09', 500);
    });
    await scoped.withTenantDb(other, (db) => sale(db, other, otherBranch, '2026-09-01', 99999));
    folder = await mkdtemp(join(tmpdir(), 'dashboard-trade-'));
    const file = join(folder, 'summary.json');
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        organizationId: org,
        branchId: main,
        lastImportedDay: '2026-10-09',
        days: [
          { date: '2026-09-30', salesMinor: 7000, refundsMinor: 70 },
          { date: '2026-10-09', salesMinor: 3000, refundsMinor: 30 },
        ],
      })
    );
    process.env.PHARMACY_IMPORTED_TRADE_FILE = file;
    process.env.PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID = org;
    process.env.PHARMACY_IMPORTED_TRADE_BRANCH_ID = main;
  }, 60_000);
  afterAll(async () => {
    delete process.env.PHARMACY_IMPORTED_TRADE_FILE;
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  const periods = () =>
    dashboardPeriods(
      [
        { id: main, name: 'Main' },
        { id: east, name: 'East' },
      ],
      'Asia/Karachi',
      at
    );
  const read = (input: Parameters<typeof readDashboardTrade>[3], branches = periods()) =>
    scoped.withTenantDb(org, (db) => readDashboardTrade(db, org, branches, input));

  it('starts All time on the earliest imported or DevFathom day and counts each day once', async () => {
    const result = await read({ view: 'all-time', preset: 'all' });
    expect(result.period).toMatchObject({ from: '2026-09-30', to: '2026-10-11' });
    const main = result.rows.find((row) => row.branchName === 'Main')!;
    // Abuzar to 9 Oct (7000 + 3000); DevFathom from 10 Oct (1000 + 2000). Main's own sales on
    // 5 and 9 Oct are inside the imported range and are not counted again.
    expect(main.salesMinor).toBe(13000);
    expect(main.refundsMinor).toBe(70 + 30 + 100);
    expect(result.rows.find((row) => row.branchName === 'East')!.salesMinor).toBe(900);
    expect(result.total.salesMinor).toBe(13900);
    expect(result.sources).toEqual({
      imported: { from: '2026-09-30', to: '2026-10-09', salesMinor: 10000, refundsMinor: 100 },
      devFathom: { from: '2026-09-30', to: '2026-10-11', salesMinor: 3900, refundsMinor: 100 },
    });
    expect(result.points.find((p) => p.date === '2026-10-09')!.salesMinor).toBe(3000 + 500);
    // Another tenant's older sale never moves the first day or the total.
    expect(result.points[0]!.date).toBe('2026-09-30');
  });

  it('keeps the monthly margin and counted cash across a zero-sale Sunday and an open Monday', async () => {
    const saturday = new Date('2026-10-10T09:00:00Z');
    const { postJournalEntry } = await import('@/lib/finance/journal');
    const result = await scoped.withTenantDb(other, async (db) => {
      const saleId = await sale(db, other, otherBranch, '2026-10-10', 1000);
      await postJournalEntry(
        db,
        { organizationId: other, actorId: 'fixture' },
        {
          sourceKind: 'PHARMACY_SALE_LINE',
          sourceId: saleId,
          branchId: otherBranch,
          occurredAt: saturday,
          description: 'Synthetic sale',
          idempotencyKey: saleId,
          lines: [
            {
              accountCode: 'CASH',
              side: 'DEBIT',
              amountMinor: 1000,
              branchId: otherBranch,
              productId: other,
            },
            {
              accountCode: 'SALES_REVENUE',
              side: 'CREDIT',
              amountMinor: 1000,
              branchId: otherBranch,
              productId: other,
            },
          ],
        }
      );
      await db.pharmacyDailyClose.create({
        data: {
          organizationId: other,
          branchId: otherBranch,
          businessDate: saturday,
          sequence: 1,
          grossSalesMinor: 1000,
          refundTotalMinor: 0,
          netSalesMinor: 1000,
          cashExpectedMinor: 1000,
          cashCountedMinor: 900,
          cashVarianceMinor: -100,
          sourceHash: saleId,
          actorId: 'fixture',
          isFinal: true,
        },
      });
      return readDashboardTrade(
        db,
        other,
        dashboardPeriods(
          [{ id: otherBranch, name: 'Other' }],
          'Asia/Karachi',
          new Date('2026-10-12T09:00:00Z')
        ),
        { view: 'live', preset: 'month' }
      );
    });
    expect(result.period).toMatchObject({ from: '2026-10-01', to: '2026-10-12' });
    expect(result.points.find((p) => p.date === '2026-10-11')).toMatchObject({
      salesMinor: 0,
      marginMinor: 0,
    });
    expect(result.points.at(-1)?.cashVarianceMinor).toBeNull();
    expect(result.closedDays).toBe(1);
    expect(result.total).toMatchObject({
      salesMinor: 1000,
      marginMinor: 1000,
      cashVarianceMinor: -100,
    });
  });

  it('keeps Live to DevFathom sales only, cut-over day included', async () => {
    const result = await read({
      view: 'live',
      preset: 'custom',
      from: '2026-10-09',
      to: '2026-10-11',
    });
    expect(result.total.salesMinor).toBe(222 + 1000 + 2000 + 500);
    expect(result.sources).toBeNull();
    expect(result.lastImportedDay).toBeNull();
  });

  it('totals a period that spans the cut-over for one branch', async () => {
    const [mainOnly] = periods();
    const result = await read(
      { view: 'all-time', preset: 'custom', from: '2026-10-09', to: '2026-10-10' },
      [mainOnly!]
    );
    expect(result.total.salesMinor).toBe(3000 + 1000);
    // The chart adds earlier days for context; the period's own days carry the cut-over.
    expect(result.points).toHaveLength(14);
    expect(
      result.points.filter((p) => p.date >= '2026-10-09').map((p) => [p.date, p.salesMinor])
    ).toEqual([
      ['2026-10-09', 3000],
      ['2026-10-10', 1000],
    ]);
  });

  it('reads nothing imported for a branch the summary is not bound to', async () => {
    const [, eastOnly] = periods();
    const result = await read({ view: 'all-time', preset: 'all' }, [eastOnly!]);
    expect(result.lastImportedDay).toBeNull();
    expect(result.period.from).toBe('2026-10-01');
    expect(result.total.salesMinor).toBe(900);
  });
});
