// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import {
  INVENTORY_LOT_PAGE_SIZE,
  readInventoryLotPage,
  readInventoryStockTotals,
  type InventoryLotPageInput,
} from '@/lib/pharmacy/inventory-lot-page';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const url = process.env.TEST_DATABASE_URL;
// Use a dedicated database so ANALYZE only samples disposable data. Provision
// SET membership from its restricted owner to its restricted runtime role.
const ownerUrl = process.env.P2_OWNER_DATABASE_URL;
const large = 'p2-a-' + randomUUID().slice(0, 8);
const small = 'p2-b-' + randomUUID().slice(0, 8);
// The screen reads one page of 50 lots at a time, ordered by expiry then lot creation, with the
// filters and sort applied in the database. Every position below comes from that production read.
const FILTERED: InventoryLotPageInput = { status: 'sellable', search: 'Item 1', sort: 'medicine' };
// Lots are ordered by expiry minute, two lots per minute, the later number created first.
const pair = (index: number) => [2 * Math.floor(index / 2) + 2, 2 * Math.floor(index / 2) + 1];
const cases = [
  {
    name: 'primary branch',
    org: large,
    branch: 'main',
    count: 25998,
    firstIds: pair(0),
    deepPage: 401,
    deepIds: pair(20000),
    filteredTotal: 11111,
    budgetMs: { first: 150, deep: 300, filtered: 1100 },
  },
  {
    name: 'alternate branch',
    org: large,
    branch: 'other',
    count: 2,
    firstIds: [26000, 25999],
    deepPage: 401, // beyond the last page: the reader clamps to it
    deepIds: [26000, 25999],
    filteredTotal: 0,
    budgetMs: { first: 20, deep: 25, filtered: 12 },
  },
  {
    name: 'second business',
    org: small,
    branch: 'main',
    count: 1000,
    firstIds: pair(0),
    deepPage: 401,
    deepIds: pair(950),
    filteredTotal: 112,
    budgetMs: { first: 60, deep: 80, filtered: 90 },
  },
] as const;
type Scenario = (typeof cases)[number];
type Kind = 'first' | 'deep' | 'filtered';
type Read = Awaited<ReturnType<typeof readInventoryLotPage>>;
type Measurement = {
  times: number[];
  read: Read;
  statementMedians: number[];
  plans: string[];
};
type Result = {
  reads: Record<Kind, Measurement>;
  consecutive: Read[];
  totals: Awaited<ReturnType<typeof readInventoryStockTotals>>;
  visibleOwnOnly: boolean;
};
const measurements = new Map<Scenario, Result>();
const KINDS: Record<Kind, (s: Scenario) => InventoryLotPageInput> = {
  first: () => ({ page: 1 }),
  deep: (scenario) => ({ page: scenario.deepPage }),
  filtered: () => ({ ...FILTERED, page: 2 }),
};

async function tenant(client: pg.PoolClient, org: string) {
  await client.query("SELECT set_config('app.current_organization_id',$1,true)", [org]);
}

async function seed(client: pg.PoolClient, org: string, size: number) {
  await tenant(client, org);
  await client.query(
    `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,"updatedAt")
    VALUES ($1,$1,'P2 synthetic','P2 synthetic','PHARMACY',now())`,
    [org]
  );
  for (const branch of size === 26000 ? ['main', 'other'] : ['main']) {
    const id = org + '-' + branch;
    await client.query(
      `INSERT INTO pharmacy_branches (id,code,name,"addressLine",city,"provinceCode","updatedAt")
      VALUES ($1,$2,$2,'Fixture','Fixture','PK-SD',now())`,
      [id, branch]
    );
    await client.query(
      `INSERT INTO pharmacy_stock_locations (id,"branchId",code,name,kind,"updatedAt")
      VALUES ($1,$2,'RACK','Fixture rack','RACK_BIN',now())`,
      [id + '-rack', id]
    );
  }
  // Every generated medicine has a presentation, pack, batch, received lot and
  // opening movement. The real ledger trigger creates its positive available balance.
  for (const insert of [
    `INSERT INTO pharmacy_medicines (id,"productName","productFamily","updatedAt")
      SELECT key,'Item '||n,'PHARMACEUTICAL',now()`,
    `INSERT INTO pharmacy_presentations (id,"medicineId",presentation,"updatedAt")
      SELECT key,key,'Fixture unit',now()`,
    `INSERT INTO pharmacy_pack_levels (id,"presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
      SELECT key,key,key,1,'UNIT',1,now()`,
    `INSERT INTO pharmacy_manufacturing_batches (id,"medicineId","batchNumber","expiresAt","updatedAt")
      SELECT key,key,key,timestamp '2099-01-01' + ((n-1)/2)*interval '1 minute',now()`,
    `INSERT INTO pharmacy_inventory_lots (id,"branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName",
        "supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedAt","createdAt","updatedAt")
      SELECT key,branch,key,key,1,'Fixture supplier',key,10,20,now(),timestamp '2026-01-01' - n*interval '1 second',now()`,
    `INSERT INTO pharmacy_stock_movements (id,"branchId","inventoryLotId","stockLocationId",kind,disposition,
        "quantityUnits","sealedPackDelta","actorId","idempotencyKey")
      SELECT key,branch,key,branch||'-rack','OPENING','AVAILABLE',1,1,'p2',key`,
  ]) {
    await client.query(
      `WITH fixture AS (
      SELECT n,$1::text||'-'||n AS key,$1::text||CASE WHEN n>25998 THEN '-other' ELSE '-main' END AS branch
      FROM generate_series(1,$2::integer) n)
      ${insert} FROM fixture`,
      [org, size]
    );
  }
}

const describeP2 = describe.skipIf(!url || !ownerUrl);
describeP2('P2 branch inventory, paged and ordered by expiry and lot creation', () => {
  beforeAll(async () => {
    if (!url || !ownerUrl) throw new Error('Missing P2 runtime or fixture owner database URL');
    const target = new URL(url);
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(target.hostname);
    expect(target.pathname.slice(1)).toMatch(/(?:^|[_-])(?:test|tmp|e2e|disposable)(?:$|[_-])/);
    const ownerTarget = new URL(ownerUrl);
    expect(ownerTarget.protocol).toBe(target.protocol);
    expect(ownerTarget.host).toBe(target.host);
    expect(ownerTarget.pathname).toBe(target.pathname);
    const runtimeRole = decodeURIComponent(target.username);
    expect(runtimeRole).toMatch(/^[a-z_][a-z0-9_]*$/);
    const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
    let connection: pg.PoolClient | undefined;
    pool.on('acquire', (client) => {
      connection = client;
    });
    let capture = false;
    const queries: { text: string; values: unknown[] }[] = [];
    const prisma = new PrismaClient({
      adapter: new PrismaPg(pool, {
        statementNameGenerator(query) {
          if (capture) queries.push({ text: query.sql, values: [...query.args] });
          return ''; // Keep the driver's default unnamed statement.
        },
      }),
    });
    const rollback = new Error('Rollback synthetic inventory');
    try {
      await prisma.$transaction(
        async (tx) => {
          // Fixture SQL, ORM reads and their plans share one rollback-only transaction.
          const client = connection;
          if (!client) throw new Error('Missing runtime transaction connection');
          await client.query('SET LOCAL row_security = on');
          await client.query("SELECT set_config('app.is_platform_admin','false',true)");
          const {
            rows: [owner],
          } =
            await client.query(`SELECT r.oid = d.datdba AND NOT r.rolsuper AND NOT r.rolbypassrls AS allowed
            FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
            WHERE d.datname = current_database()`);
          expect(owner.allowed).toBe(true);
          await client.query(`SET LOCAL ROLE "${runtimeRole}"`);
          const {
            rows: [guard],
          } =
            await client.query(`SELECT current_setting('server_version_num')::int / 10000 AS version,
        NOT r.rolsuper AND NOT r.rolbypassrls AND r.oid <> d.datdba AS runtime,
        NOT o.rolsuper AND NOT o.rolbypassrls AS owner,
        row_security_active('pharmacy_inventory_lots') AND row_security_active('pharmacy_medicines')
        AND row_security_active('pharmacy_manufacturing_batches') AS protected
        FROM pg_database d JOIN pg_roles o ON o.oid=d.datdba JOIN pg_roles r ON r.rolname=current_user
        WHERE d.datname=current_database()`);
          expect(guard).toEqual({ version: 16, runtime: true, owner: true, protected: true });
          // Empty-table estimates can make the opening-movement trigger scan each previous
          // balance while seeding. Restore the normal planner before the first measured read.
          await client.query('SET LOCAL enable_seqscan = off');
          await seed(client, large, 26000);
          await seed(client, small, 1000);
          await client.query('SET LOCAL enable_seqscan = on');
          // PostgreSQL 16 requires ownership for ANALYZE. Keep the fixture,
          // statistics and reads in one rollback-only transaction.
          await client.query('RESET ROLE');
          await client.query(`ANALYZE pharmacy_inventory_lots, pharmacy_manufacturing_batches,
            pharmacy_medicines, pharmacy_presentations, pharmacy_pack_levels, pharmacy_stock_balances,
            pharmacy_stock_locations, pharmacy_branches`);
          await client.query(`SET LOCAL ROLE "${runtimeRole}"`);
          // Reuse the rollback-only fixture's repeatable-read transaction.
          const db = {
            ...tx,
            $transaction: (fn: (client: typeof tx) => unknown) => fn(tx),
          } as unknown as ScopedDb;
          const now = new Date('2026-06-01T00:00:00Z');
          for (const scenario of cases) {
            await tenant(client, scenario.org);
            const {
              rows: [visible],
            } = await client.query(
              `SELECT count(*)::int AS total,
          bool_and("organizationId"=$1) AS exclusively_own FROM pharmacy_medicines`,
              [scenario.org]
            );
            expect(visible).toEqual({
              total: scenario.org === large ? 26000 : 1000,
              exclusively_own: true,
            });
            const scope = {
              organizationId: scenario.org,
              branchId: scenario.org + '-' + scenario.branch,
            };
            const reads = {} as Record<Kind, Measurement>;
            for (const kind of Object.keys(KINDS) as Kind[]) {
              const input = KINDS[kind](scenario);
              const times: number[] = [];
              let read!: Read;
              queries.length = 0;
              for (let run = 0; run < 5; run++) {
                capture = run === 0;
                try {
                  const start = performance.now();
                  read = await readInventoryLotPage(db, scope, input, now);
                  times.push(performance.now() - start);
                } finally {
                  capture = false;
                }
              }
              expect(queries.length).toBeGreaterThan(0);
              const plans: string[] = [];
              const statementMedians: number[] = [];
              for (const { text, values } of queries) {
                expect(text).toMatch(/^\s*SELECT /);
                const elapsed: number[] = [];
                for (let run = 0; run < 5; run++) {
                  const result = await client.query<{ 'QUERY PLAN': string }>(
                    'EXPLAIN (ANALYZE, BUFFERS) ' + text,
                    values
                  );
                  const output = result.rows.map((row) => row['QUERY PLAN']).join('\n');
                  const execution = /Execution Time: ([\d.]+) ms/.exec(output);
                  if (!execution) throw new Error('Missing plan execution time');
                  elapsed.push(Number(execution[1]));
                  if (run === 0) plans.push(output);
                }
                statementMedians.push(elapsed.toSorted((a, b) => a - b)[2]);
              }
              reads[kind] = { times, read, statementMedians, plans };
            }
            const consecutive: Read[] = [];
            for (const page of [1, 2, 3].slice(
              0,
              Math.ceil(scenario.count / INVENTORY_LOT_PAGE_SIZE)
            ))
              consecutive.push(await readInventoryLotPage(db, scope, { page }, now));
            measurements.set(scenario, {
              reads,
              consecutive,
              totals: await readInventoryStockTotals(db, scope, now),
              visibleOwnOnly: visible.exclusively_own,
            });
          }
          // Report planner choices with their timings without pinning node types.
          const sections = cases.map((scenario) => {
            const result = measurements.get(scenario)!;
            return (Object.keys(KINDS) as Kind[])
              .map((kind) => {
                const m = result.reads[kind];
                return [
                  scenario.name + ' / ' + kind + ' page',
                  'Five paged reads (ms), completed: ' + JSON.stringify(m.times),
                  'Median paged read (ms): ' + m.times.toSorted((a, b) => a - b)[2],
                  'Queries in the first paged read: ' + m.statementMedians.length,
                  'SQL medians (ms), in plan order: ' + JSON.stringify(m.statementMedians),
                  m.plans.join('\n\n'),
                ].join('\n');
              })
              .join('\n\n');
          });
          const report = sections.join('\n\n');
          if (process.env.P2_EXPLAIN_FILE) {
            await writeFile(process.env.P2_EXPLAIN_FILE, report);
          } else {
            console.info(report);
          }
          throw rollback;
        },
        { timeout: 600000, isolationLevel: 'RepeatableRead' }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  }, 610000);

  const median = (times: number[]) => times.toSorted((a, b) => a - b)[2];
  const idsOf = (org: string, numbers: readonly number[]) => numbers.map((n) => org + '-' + n);
  const expectedLot = (scenario: Scenario, n: number) => ({
    id: scenario.org + '-' + n,
    batch: { medicine: { productName: 'Item ' + n } },
    balances: [
      {
        disposition: 'AVAILABLE',
        onHandUnits: 1,
        location: { id: scenario.org + '-' + scenario.branch + '-rack' },
      },
    ],
    packLevel: { presentation: { packLevels: [{ level: 'UNIT', unitsPerParent: 1 }] } },
  });

  for (const scenario of cases) {
    it(scenario.name + ' returns a first page of at most 50 lots with the whole total', () => {
      const { read } = measurements.get(scenario)!.reads.first;
      expect(read.rows).toHaveLength(Math.min(INVENTORY_LOT_PAGE_SIZE, scenario.count));
      expect(read.pageSize).toBe(INVENTORY_LOT_PAGE_SIZE);
      expect(read.total).toBe(scenario.count);
      expect(read.hasMore).toBe(scenario.count > INVENTORY_LOT_PAGE_SIZE);
      expect(read.page).toBe(1);
      expect(read.rows.slice(0, 2).map((row) => row.id)).toEqual(
        idsOf(scenario.org, scenario.firstIds)
      );
      expect(read.rows.slice(0, 2)).toMatchObject(
        scenario.firstIds.map((n) => expectedLot(scenario, n))
      );
    });
    it(scenario.name + ' returns its own ordered deep page, clamped to the last page', () => {
      const { read } = measurements.get(scenario)!.reads.deep;
      expect(read.rows.length).toBeLessThanOrEqual(INVENTORY_LOT_PAGE_SIZE);
      expect(read.total).toBe(scenario.count);
      expect(read.page).toBe(Math.min(scenario.deepPage, read.pageCount));
      expect(read.rows.slice(0, 2).map((row) => row.id)).toEqual(
        idsOf(scenario.org, scenario.deepIds)
      );
      expect(read.rows.slice(0, 2)).toMatchObject(
        scenario.deepIds.map((n) => expectedLot(scenario, n))
      );
    });
    it(scenario.name + ' filters, searches and sorts in the database', () => {
      const { read } = measurements.get(scenario)!.reads.filtered;
      expect(read.total).toBe(scenario.filteredTotal);
      expect(read.rows.length).toBeLessThanOrEqual(INVENTORY_LOT_PAGE_SIZE);
      for (const row of read.rows) {
        expect(row.batch.medicine.productName.startsWith('Item 1')).toBe(true);
      }
      expect(read.hasMore).toBe(read.page < read.pageCount);
    });
    it(scenario.name + ' pages 1, 2 and 3 never overlap or skip', () => {
      const { consecutive } = measurements.get(scenario)!;
      const ids = consecutive.flatMap((read) => read.rows.map((row) => row.id));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(Math.min(scenario.count, 3 * INVENTORY_LOT_PAGE_SIZE));
      if (scenario.count > 150) {
        // The three pages are exactly the first 150 lots of the ordered set.
        expect(ids.slice(0, 2)).toEqual(idsOf(scenario.org, scenario.firstIds));
        for (let i = 0; i < ids.length; i += 2) {
          expect(ids.slice(i, i + 2)).toEqual(idsOf(scenario.org, pair(i)));
        }
      }
    });
    it(scenario.name + ' returns only its own organisation and branch', () => {
      const result = measurements.get(scenario)!;
      expect(result.visibleOwnOnly).toBe(true);
      for (const read of [
        ...Object.values(result.reads).map((m) => m.read),
        ...result.consecutive,
      ]) {
        for (const row of read.rows) {
          expect(row.organizationId).toBe(scenario.org);
          expect(row.branchId).toBe(scenario.org + '-' + scenario.branch);
        }
      }
    });
    it(scenario.name + ' totals the whole branch with one aggregate', () => {
      expect(measurements.get(scenario)!.totals).toEqual({
        sellableUnits: scenario.count,
        expiredUnits: 0,
        heldUnits: 0,
        recalledUnits: 0,
      });
    });
    if (scenario.name === 'primary branch') {
      it('primary branch reads its first page in index order, with no scan of the branch lots', () => {
        // Statement 1 is the count, which must visit every matching lot to total them. Statement 2
        // selects the page of ids and the rest hydrate those 50 lots.
        const [count, ids, ...hydrate] = measurements.get(scenario)!.reads.first.plans;
        expect(count).toMatch(/Aggregate/);
        expect(ids).toMatch(/Index Scan using pharmacy_manufacturing_batches_org_expiry_idx/);
        expect(ids).toMatch(/Index Scan using pharmacy_inventory_lots_org_branch_batch_idx/);
        expect(ids).not.toMatch(/Seq Scan/);
        for (const plan of hydrate) expect(plan).not.toMatch(/Seq Scan on pharmacy_inventory_lots/);
      });
    }
    it(scenario.name + ' reads a page in a handful of statements', () => {
      const { reads } = measurements.get(scenario)!;
      for (const kind of Object.keys(reads) as Kind[]) {
        // count, ids, then the hydrating lot read and its relation loads.
        expect(reads[kind].statementMedians.length).toBeLessThan(16);
        expect(Math.max(...reads[kind].statementMedians)).toBeLessThan(500);
      }
    });
    for (const kind of ['first', 'deep', 'filtered'] as const) {
      const budgetMs = scenario.budgetMs[kind];
      it(
        scenario.name + ' returns the ' + kind + ' page in under ' + budgetMs + ' ms at the median',
        () => {
          const { times } = measurements.get(scenario)!.reads[kind];
          expect(times).toHaveLength(5);
          expect(median(times)).toBeLessThan(budgetMs);
        }
      );
    }
  }
});
