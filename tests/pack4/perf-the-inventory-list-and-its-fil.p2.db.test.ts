// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, Prisma } from '@/generated/prisma/client';
import InventoryPage from '@/app/(app)/pharmacy/inventory/page';

const page = vi.hoisted(() => ({ context: vi.fn(), branches: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: page.context }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: page.context }));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/lib/abac', () => ({ can: () => false, subjectFromSession: () => ({}) }));
vi.mock('@/lib/pharmacy/advice-access', () => ({ readPharmacyAdviceAccess: () => ({}) }));
vi.mock('@/server/routers/pharmacy-inventory', () => ({
  admittedInventoryBranchIds: page.branches,
  pharmacyInventoryRouter: { createCaller: () => ({ nearExpiryBoard: () => [] }) },
}));
vi.mock('@/components/camera/cold-chain-camera-section', () => ({
  ColdChainCameraSection: () => null,
}));

const url = process.env.TEST_DATABASE_URL;
// Use a dedicated database so ANALYZE only samples disposable data. Provision
// SET membership from its restricted owner to its restricted runtime role.
const ownerUrl = process.env.P2_OWNER_DATABASE_URL;
const large = 'p2-a-' + randomUUID().slice(0, 8);
const small = 'p2-b-' + randomUUID().slice(0, 8);
// The screen selects a branch, orders by expiry then lot creation, and returns one
// unpaginated result. Both positions below come from that same production read.
const cases = [
  {
    name: 'primary branch',
    org: large,
    branch: 'main',
    count: 25998,
    first: [2, 1],
    deep: 20000,
    sample: [20002, 20001],
  },
  {
    name: 'alternate branch',
    org: large,
    branch: 'other',
    count: 2,
    first: [26000, 25999],
    deep: 1,
    sample: [25999],
  },
  {
    name: 'second business',
    org: small,
    branch: 'main',
    count: 1000,
    first: [2, 1],
    deep: 900,
    sample: [902, 901],
  },
] as const;
type Scenario = (typeof cases)[number];
type Measurement = {
  times: number[];
  statementMedians: number[];
  rootSample: string[];
  plan: string;
  correctTenant: boolean;
  count: number;
  first: unknown[];
  deep: unknown[];
};
const measurements = new Map<Scenario, Measurement>();

// Capture the exact ORM arguments synchronously at the stock-list read. Unrelated panels
// and administration calls never execute. The ORM compiles these arguments for PostgreSQL.
async function listArguments(scenario: Scenario) {
  const branchId = scenario.org + '-' + scenario.branch;
  const captured = new Error('Captured list arguments');
  let args: Prisma.PharmacyInventoryLotFindManyArgs | undefined;
  const db = {
    pharmacyBranch: { findMany: () => [{ id: branchId }] },
    pharmacyStockLocation: { findMany: () => [] },
    pharmacyInventoryLot: {
      findMany: (input: Prisma.PharmacyInventoryLotFindManyArgs) => {
        args = input;
        throw captured;
      },
    },
  };
  page.context.mockReturnValue({
    organization: { id: scenario.org },
    session: { user: { id: 'p2', status: 'ACTIVE' } },
    db,
  });
  page.branches.mockReturnValue(new Set([branchId]));
  await expect(InventoryPage({ searchParams: Promise.resolve({ branch: branchId }) })).rejects.toBe(
    captured
  );
  if (!args) throw new Error('Inventory did not request the lot list');
  return args;
}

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
describeP2('P2 branch inventory, ordered by expiry and lot creation', () => {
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
            const args = await listArguments(scenario);
            const times: number[] = [];
            let rows: { id: string; organizationId: string; branchId: string }[] = [];
            queries.length = 0;
            for (let run = 0; run < 5; run++) {
              await client.query('SAVEPOINT p2_read');
              capture = run === 0;
              try {
                const start = performance.now();
                rows = await tx.pharmacyInventoryLot.findMany(args);
                times.push(performance.now() - start);
              } catch (error) {
                if (
                  scenario.name !== 'primary branch' ||
                  !(error instanceof Prisma.PrismaClientKnownRequestError) ||
                  error.code !== 'P2029'
                )
                  throw error;
                await client.query('ROLLBACK TO SAVEPOINT p2_read');
              } finally {
                capture = false;
              }
              await client.query('RELEASE SAVEPOINT p2_read');
            }
            expect(queries.length).toBeGreaterThan(0);
            const plans: string[] = [];
            const statementMedians: number[] = [];
            let rootSample: string[] = [];
            for (const [index, { text, values }] of queries.entries()) {
              expect(text).toMatch(/^SELECT /);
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
              if (index === 0) {
                expect(text).toContain('"pharmacy_inventory_lots"');
                const result = await client.query<{
                  id: string;
                  organizationId: string;
                  branchId: string;
                }>(text, values);
                expect(result.rows).toHaveLength(scenario.count);
                expect(
                  result.rows.every(
                    (row) =>
                      row.organizationId === scenario.org &&
                      row.branchId === scenario.org + '-' + scenario.branch
                  )
                ).toBe(true);
                rootSample = [
                  ...result.rows.slice(0, 2),
                  ...result.rows.slice(scenario.deep, scenario.deep + scenario.sample.length),
                ].map((row) => row.id);
              }
            }
            const plan = plans.join('\n\n');
            measurements.set(scenario, {
              times,
              rootSample,
              statementMedians,
              plan,
              count: rows.length,
              correctTenant: rows.every(
                (row) =>
                  row.organizationId === scenario.org &&
                  row.branchId === scenario.org + '-' + scenario.branch
              ),
              first: rows.slice(0, 2),
              deep: rows.slice(scenario.deep, scenario.deep + scenario.sample.length),
            });
          }
          // Report planner choices with their timings without pinning node types.
          const sections = cases.map((scenario) => {
            const result = measurements.get(scenario)!;
            return [
              scenario.name,
              'Five full reads (ms), completed: ' + JSON.stringify(result.times),
              'SQL medians (ms), in plan order: ' + JSON.stringify(result.statementMedians),
              result.plan,
            ].join('\n');
          });
          const report = sections.join('\n\n');
          if (process.env.P2_EXPLAIN_FILE) {
            await writeFile(process.env.P2_EXPLAIN_FILE, report);
          } else {
            console.info(report);
          }
          throw rollback;
        },
        { timeout: 600000 }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  }, 610000);

  for (const scenario of cases) {
    it(scenario.name + ' orders the first and deep root samples', () => {
      expect(measurements.get(scenario)!.rootSample).toEqual(
        [...scenario.first, ...scenario.sample].map((n) => scenario.org + '-' + n)
      );
    });
    it(scenario.name + ' executes every plannable SQL statement under 500 ms at the median', () => {
      expect(Math.max(...measurements.get(scenario)!.statementMedians)).toBeLessThan(500);
    });
    // Loading the large branch's related rows exceeds the database parameter limit.
    const hydratedRead = scenario.name === 'primary branch' ? it.fails : it;
    hydratedRead(scenario.name + ' returns its own ordered first and deep stock samples', () => {
      const result = measurements.get(scenario)!;
      expect(result.correctTenant).toBe(true);
      expect(result.count).toBe(scenario.count);
      const expected = (n: number) => ({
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
      expect(result.first).toMatchObject(scenario.first.map(expected));
      expect(result.deep).toMatchObject(scenario.sample.map(expected));
    });
    // The 25,998-lot request fails before delivering a result in any of five attempts.
    const budget = scenario.name === 'primary branch' ? it.fails : it;
    budget(scenario.name + ' returns the ordered result in under 500 ms at the median', () => {
      expect(measurements.get(scenario)!.times).toHaveLength(5);
      expect(measurements.get(scenario)!.times.toSorted((a, b) => a - b)[2]).toBeLessThan(500);
    });
  }
});
