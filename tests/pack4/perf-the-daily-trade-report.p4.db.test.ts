import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { dashboardPeriods, readDailyTrade } from '@/lib/pharmacy/owner-trading';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const primary = 'p4_' + randomUUID();
const second = 'p4_' + randomUUID();
// Historical synthetic sales have completed their normal fiscal retention period.
const opened = new Date('2006-01-01T00:00:00Z');
const at = new Date('2006-01-31T12:00:00Z');
const options = { timeout: 240_000, skipDrain: true };
let scoped: typeof import('@/lib/tenancy/scoped-db');
const seeded: string[] = [];
let statisticsOwner: pg.Client | undefined;

async function seed(owner: pg.Client, org: string, medicines: number, sales: number) {
  await scoped.withTenantDb(
    org,
    async (db) => {
      await db.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: org,
          displayName: org,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          createdAt: opened,
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: org,
          organizationId: org,
          code: 'MAIN',
          name: 'Synthetic branch',
          addressLine: 'Test',
          city: 'Test',
          provinceCode: 'PB',
        },
      });
      expect(
        await db.$executeRaw`INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily","updatedAt")
      SELECT ${org} || i, ${org}, 'Synthetic ' || i, 'PHARMACEUTICAL', now() FROM generate_series(1,${medicines}::int) i`
      ).toBe(medicines);
      // Five different packs on each receipt, priced at 10, 20, 30, 40 and 50 minor units.
      await db.$executeRaw`INSERT INTO pharmacy_presentations (id,"organizationId","medicineId",presentation,"updatedAt")
      SELECT ${org} || i, ${org}, ${org} || i, 'Unit', now() FROM generate_series(1,5) i`;
      await db.$executeRaw`INSERT INTO pharmacy_pack_levels (id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
      SELECT ${org} || i, ${org}, ${org} || i, ${org} || i, 1, 'UNIT', 1, '2005-01-01' FROM generate_series(1,5) i`;
      await db.$executeRaw`INSERT INTO pharmacy_sales (id,"organizationId","branchId",status,"createdByUserId","businessDate","completedAt","createdAt","updatedAt")
      SELECT ${org} || i,${org},${org},'COMPLETED','synthetic',day,day + time '12:00',day,day
      FROM generate_series(1,${sales}::int) i CROSS JOIN LATERAL (SELECT date '2006-01-01' + CASE WHEN ${sales}::int=1 THEN 30 ELSE (i-1)%31 END AS day) d`;
    },
    options
  );
  seeded.push(org);
  await owner.query('ANALYZE pharmacy_sales, pharmacy_medicines');
  await scoped.withTenantDb(
    org,
    async (db) => {
      expect(
        await db.$executeRaw`INSERT INTO pharmacy_sale_lines (id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","idempotencyKey")
      SELECT ${org} || i || '-' || j,${org},${org},${org} || i,${org} || j,${org} || j,${org} || j,'PACK',1,1,1,10*j,10*j,10*j,1,i || '-' || j
      FROM generate_series(1,${sales}::int) i CROSS JOIN generate_series(1,5) j`
      ).toBe(sales * 5);
    },
    options
  );
}

function report(db: ScopedDb, org: string, days: number) {
  return readDailyTrade(
    db,
    org,
    dashboardPeriods([{ id: org, name: 'Synthetic branch' }], 'UTC', at),
    days,
    opened
  );
}

function expected(date: string, receipts: number) {
  return {
    date,
    salesMinor: receipts * 150,
    refundsMinor: 0,
    marginMinor: null,
    closedBranches: 0,
    cashVarianceMinor: null,
    shortBranches: [],
    overBranches: [],
  };
}

describe.skipIf(!url)('P4 daily trade under tenant RLS', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    await scoped.withTenantDb(primary, async (db) => {
      const roles =
        await db.$queryRaw`SELECT current_setting('server_version_num')::int / 10000 AS version,
        current_user <> owner.rolname AS separate, NOT(owner.rolsuper OR owner.rolbypassrls OR runtime.rolsuper OR runtime.rolbypassrls) AS restricted,
        current_setting('row_security') AS rls,
        row_security_active('pharmacy_medicines') AND row_security_active('pharmacy_sales') AND row_security_active('pharmacy_sale_lines') AS active
        FROM pg_database d JOIN pg_roles owner ON owner.oid=d.datdba JOIN pg_roles runtime ON runtime.rolname=current_user WHERE d.datname=current_database()`;
      expect(roles).toEqual([
        { version: 16, separate: true, restricted: true, rls: 'on', active: true },
      ]);
    });
    const ownerUrl = process.env.PHARMACY_DB_TEST_OWNER_URL ?? process.env.MIGRATION_DATABASE_URL;
    if (!ownerUrl) throw new Error('Set PHARMACY_DB_TEST_OWNER_URL for fixture statistics.');
    const runtimeTarget = new URL(url!);
    const ownerTarget = new URL(ownerUrl);
    expect([ownerTarget.host, ownerTarget.pathname, ownerTarget.search]).toEqual([
      runtimeTarget.host,
      runtimeTarget.pathname,
      runtimeTarget.search,
    ]);
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    statisticsOwner = owner;
    const { rows } = await owner.query(
      'SELECT current_user = pg_get_userbyid(datdba) AND NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_database JOIN pg_roles ON rolname=current_user WHERE datname=current_database()'
    );
    expect(rows).toEqual([{ restricted: true }]);
    await seed(owner, primary, 26_000, 40_000);
    await seed(owner, second, 1_000, 1);
    await owner.query('ANALYZE pharmacy_sales, pharmacy_sale_lines, pharmacy_medicines');
  }, 300_000);

  afterAll(async () => {
    try {
      // Commit dependent-row removal before parent FK checks; vacuum releases the dead sale lines.
      for (const org of seeded) {
        await scoped.withTenantDb(
          org,
          (db) => db.pharmacySaleLine.deleteMany({ where: { organizationId: org } }),
          options
        );
      }
      if (seeded.length) await statisticsOwner!.query('VACUUM (ANALYZE) pharmacy_sale_lines');
      for (const org of seeded) {
        await scoped.withTenantDb(
          org,
          async (db) => {
            await db.pharmacySale.deleteMany({ where: { organizationId: org } });
            await db.packLevel.deleteMany({ where: { organizationId: org } });
            await db.presentation.deleteMany({ where: { organizationId: org } });
            await db.medicine.deleteMany({ where: { organizationId: org } });
            await db.pharmacyBranch.deleteMany({ where: { organizationId: org } });
            await db.organization.delete({ where: { id: org } });
          },
          options
        );
      }
    } finally {
      await statisticsOwner?.end();
    }
  }, 600_000);

  for (const days of [1, 31]) {
    describe(`${days}-day window`, () => {
      let unsupported = false;
      let plan: string;
      let times: number[];
      beforeAll(async () => {
        await scoped.withTenantDb(
          primary,
          async (db) => {
            // Capture the parameterized SQL built by the production reader without copying it.
            let sql: Prisma.Sql | undefined;
            const capture = {
              $queryRaw: (query: Prisma.Sql) => {
                sql = query;
                return [];
              },
            } as unknown as ScopedDb;
            try {
              await report(capture, primary, days);
            } catch (error) {
              if (
                days !== 31 ||
                !(error instanceof RangeError) ||
                error.message !== 'Choose up to 30 days.'
              )
                throw error;
              unsupported = true;
              return;
            }
            if (!sql) throw new Error('Daily trade emitted no query');
            const rows = await db.$queryRaw<{ 'QUERY PLAN': string }[]>(
              Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${sql}`
            );
            plan = rows.map((row) => row['QUERY PLAN']).join('\n');
            times = [];
            for (let i = 0; i < 5; i++) {
              const start = performance.now();
              await report(db, primary, days);
              times.push(performance.now() - start);
            }
            process.stdout.write(`P4 ${days} days: ${JSON.stringify(times)} ms\n${plan}\n`);
          },
          options
        );
      }, 240_000);

      // The production reader rejects 31 days before it submits SQL.
      (days === 31 ? it.fails : it)('accepts the requested window', () =>
        expect(unsupported).toBe(false)
      );
      it('avoids a sequential scan of the large sale-line table', (ctx) => {
        ctx.skip(unsupported);
        expect(plan).not.toMatch(/Seq Scan on (?:public\.)?pharmacy_sale_lines\b/i);
      });
      it('finishes the median of five reports within budget', (ctx) => {
        ctx.skip(unsupported);
        expect(times).toHaveLength(5);
        expect([...times].sort((a, b) => a - b)[2]).toBeLessThan(1500);
      });
      it('matches the hand-counted receipts and isolates the second business', async (ctx) => {
        ctx.skip(unsupported);
        const primaryRows = await scoped.withTenantDb(primary, (db) => report(db, primary, days));
        expect(primaryRows).toHaveLength(days);
        expect(primaryRows.at(-1)).toEqual(expected('2006-01-31', 1290));
        if (days === 31) expect(primaryRows[0]).toEqual(expected('2006-01-01', 1291));
        await scoped.withTenantDb(second, async (db) => {
          expect(await db.medicine.count()).toBe(1_000);
          expect(await db.pharmacySaleLine.count()).toBe(5);
          const rows = await report(db, second, days);
          expect(rows).toHaveLength(days);
          expect(rows.at(-1)).toEqual(expected('2006-01-31', 1));
          expect(rows.slice(0, -1).every((r) => r.salesMinor === 0)).toBe(true);
        });
      });
    });
  }
});
