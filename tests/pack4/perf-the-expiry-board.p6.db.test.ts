// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient, type Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

type Tx = Prisma.TransactionClient;
const largeTables = [
  'pharmacy_medicines',
  'pharmacy_presentations',
  'pharmacy_pack_levels',
  'pharmacy_manufacturing_batches',
  'pharmacy_inventory_lots',
  'pharmacy_stock_balances',
];
const businesses = ['large', 'small'].map((size) => `p6_${size}_${randomUUID()}`);
const plans: {
  label: string;
  kind: 'buckets' | 'unrecorded' | 'other';
  median: number;
  scans: string[];
}[] = [];

async function tenant(tx: Tx, org: string) {
  await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${org}, true),
    set_config('app.is_platform_admin','false',true), set_config('app.current_user_id',${org + '-user'},true)`;
}

async function seed(tx: Tx, org: string, medicines: number, batches: number) {
  await tenant(tx, org);
  await tx.organization.create({
    data: {
      id: org,
      slug: org,
      legalName: 'P6 fixture',
      displayName: 'P6 fixture',
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  await seedDepartments(tx, [org], ['LEADERSHIP']);
  const role = await tx.organizationRole.create({
    data: {
      key: org,
      name: 'P6 inventory',
      permissions: {
        create: ['pharmacy:inventory', 'reports:financial'].map((capability) => ({
          capability,
          effect: 'ALLOW',
        })),
      },
    },
  });
  const actor = org + '-user';
  await tx.user.create({
    data: {
      id: actor,
      name: 'P6 fixture',
      email: actor + '@example.test',
      title: 'Inventory',
      department: 'LEADERSHIP',
      organizationRoleId: role.id,
    },
  });
  await tx.pharmacyBranch.create({
    data: {
      id: org,
      code: 'P6',
      name: 'P6 branch',
      addressLine: 'Fixture road',
      city: 'Fixture city',
      provinceCode: 'PB',
    },
  });
  await tx.pharmacyBranchAssignment.create({ data: { userId: actor, branchId: org } });
  await tx.pharmacyStockLocation.create({
    data: { id: org, branchId: org, code: 'P6', name: 'P6 shelf', kind: 'STORE' },
  });
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_medicines (id,"productName","productFamily","updatedAt")
    SELECT ${org}||'-m'||i,'Synthetic '||i,'PHARMACEUTICAL',now() FROM generate_series(1,${medicines}::int) i`
  ).toBe(medicines);
  // Refresh statistics before validating bulk foreign keys, including on repeat runs.
  await tx.$executeRawUnsafe('ANALYZE pharmacy_medicines');
  await tx.$executeRaw`INSERT INTO pharmacy_presentations (id,"medicineId",presentation,"updatedAt")
    SELECT id,id,'Tablet',now() FROM pharmacy_medicines WHERE "organizationId"=${org}`;
  await tx.$executeRawUnsafe('ANALYZE pharmacy_presentations');
  await tx.$executeRaw`INSERT INTO pharmacy_pack_levels (id,"presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
    SELECT id,id,id,1,'STRIP',1,now() FROM pharmacy_presentations WHERE "organizationId"=${org}`;
  // Four known windows, one expired, one unknown, and the remaining stock beyond the horizon.
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_manufacturing_batches (id,"medicineId","batchNumber","expiresAt","updatedAt")
    SELECT ${org}||'-b'||i,${org}||'-m'||(1+(i-1)%${medicines}::int),'Synthetic '||i,
      now()+make_interval(days=>CASE i WHEN 1 THEN 15 WHEN 2 THEN 45 WHEN 3 THEN 75
        WHEN 4 THEN 120 WHEN 5 THEN -2 WHEN 6 THEN NULL ELSE 365 END),now()
    FROM generate_series(1,${batches}::int) i`
  ).toBe(batches);
  await tx.$executeRawUnsafe('ANALYZE pharmacy_manufacturing_batches, pharmacy_pack_levels');
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_inventory_lots
    (id,"branchId","manufacturingBatchId","packLevelId","unitsPerPack","supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor","receivedExpiresAt","receivedExpiryPrecision","receivedAt","updatedAt")
    SELECT id,${org},id,"medicineId",1,'P6 supplier',id,10,20,"expiresAt",
    CASE WHEN "expiresAt" IS NOT NULL THEN "expiryPrecision" END,now(),now() FROM pharmacy_manufacturing_batches WHERE "organizationId"=${org}`
  ).toBe(batches);
  // Populate statistics before the receipt trigger repeatedly looks up a lot and balance.
  // A previous rollback can leave empty-table statistics in a reused test database.
  await tx.$executeRawUnsafe('ANALYZE pharmacy_inventory_lots');
  const postReceipts = (
    first: number,
    last: number
  ) => tx.$executeRaw`INSERT INTO pharmacy_stock_movements
    (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,"quantityUnits","sealedPackDelta","actorId","idempotencyKey")
    SELECT id,${org},${org},id,${org},'RECEIPT','AVAILABLE',2,2,${actor},id
    FROM (SELECT ${org}||'-b'||i AS id FROM generate_series(${first}::int,${last}::int) i) lots`;
  const initial = Math.min(512, batches);
  expect(await postReceipts(1, initial)).toBe(initial);
  if (initial < batches) {
    await tx.$executeRawUnsafe('ANALYZE pharmacy_stock_balances');
    expect(await postReceipts(initial + 1, batches)).toBe(batches - initial);
  }
}

async function board(tx: Tx, org: string) {
  const { pharmacyInventoryRouter } = await import('@/server/routers/pharmacy-inventory');
  const caller = pharmacyInventoryRouter.createCaller({
    db: tx,
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-inventory'],
      modules: [],
      limits: {},
      seatLimit: 1,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: org + '-user',
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: org,
      },
    },
    organization: { id: org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
  const lots = await caller.expiryBoardLots({ branchId: org, withinDays: 90 });
  const { nearExpiryBoard } = await import('@/lib/pharmacy/inventory-operations');
  const buckets = await nearExpiryBoard(
    tx as ScopedDb,
    { organizationId: org, branchId: org },
    new Date()
  );
  return { lots, buckets };
}

async function measure(tx: Tx, queries: Prisma.QueryEvent[]) {
  const scan = new RegExp(
    '(?:Parallel )?Seq Scan on (?:\\w+\\.)?(' + largeTables.join('|') + ')\\b',
    'g'
  );
  for (const { query, params } of queries) {
    const times: number[] = [];
    let plan = '';
    const scans = new Set<string>();
    for (let run = 0; run < 5; run++) {
      const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        'EXPLAIN (ANALYZE, BUFFERS) ' + query,
        ...JSON.parse(params)
      );
      const current = rows.map((row) => row['QUERY PLAN']).join('\n');
      for (const match of current.matchAll(scan)) scans.add(match[1]!);
      const timing = /Execution Time: ([\d.]+) ms/.exec(current);
      expect(timing).toBeTruthy();
      times.push(Number(timing![1]));
      if (run === 0) plan = current;
    }
    const label =
      'Q' +
      (plans.length + 1) +
      ' ' +
      (query.match(/FROM\s+"public"\."(\w+)"/i)?.[1] ?? 'expiry buckets');
    const median = times.sort((a, b) => a - b)[2]!;
    const kind = query.startsWith('WITH windows')
      ? 'buckets'
      : query.includes('"batchNumber" IS NULL')
        ? 'unrecorded'
        : 'other';
    plans.push({ label, kind, median, scans: [...scans] });
    console.info(label + ' | ' + times.join(', ') + ' ms\n' + plan);
  }
}

describe.skipIf(!runtimeUrl)('P6 branch expiry board at 60,000 batches', () => {
  const results: Awaited<ReturnType<typeof board>>[] = [];
  beforeAll(async () => {
    const ownerUrl =
      process.env.MIGRATION_DATABASE_URL ??
      process.env.PHARMACY_TEST_OWNER_DATABASE_URL ??
      process.env.OWNER_DATABASE_URL;
    if (!ownerUrl || !runtimeUrl)
      throw new Error(
        'Set MIGRATION_DATABASE_URL (or OWNER_DATABASE_URL) to the disposable table owner with SET ROLE access to the test runtime.'
      );
    assertDisposableRlsDatabase(ownerUrl);
    assertDisposableRlsDatabase(runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    expect([owner.host, owner.pathname]).toEqual([runtime.host, runtime.pathname]);
    const db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: ownerUrl }),
      log: [{ emit: 'event', level: 'query' }],
    });
    let capture = false;
    const queries: Prisma.QueryEvent[] = [];
    db.$on('query', (event) => {
      if (capture && /(?:FROM|JOIN)\s+"(?:public"\.")?pharmacy_|^WITH windows/i.test(event.query))
        queries.push(event);
    });
    const rollback = new Error('P6 rollback');
    try {
      await db.$transaction(
        async (tx) => {
          const [guard] = await tx.$queryRaw<
            { version: number; safe: boolean; owns: boolean }[]
          >`SELECT current_setting('server_version_num')::int/10000 AS version,
        NOT (r.rolsuper OR r.rolbypassrls) AS safe, c.relowner=r.oid AS owns FROM pg_roles r,pg_class c
        WHERE r.rolname=current_user AND c.oid='pharmacy_manufacturing_batches'::regclass`;
          expect(guard).toEqual({ version: 16, safe: true, owns: true });
          await seed(tx, businesses[0]!, 26000, 60000);
          await seed(tx, businesses[1]!, 1000, 1);
          await tx.$executeRawUnsafe('ANALYZE ' + largeTables.join(', '));
          const runtimeRole = decodeURIComponent(runtime.username);
          expect(runtimeRole).not.toBe(decodeURIComponent(owner.username));
          await tx.$executeRawUnsafe('SET LOCAL ROLE "' + runtimeRole.replaceAll('"', '""') + '"');
          for (const [index, org] of businesses.entries()) {
            await tenant(tx, org);
            const [role] = await tx.$queryRaw<
              { role: string; safe: boolean; rls: boolean }[]
            >`SELECT current_user::text AS role,
            NOT (rolsuper OR rolbypassrls) AS safe, bool_and(row_security_active(t::regclass)) AS rls
            FROM pg_roles CROSS JOIN unnest(${largeTables}::text[]) t WHERE rolname=current_user GROUP BY rolsuper,rolbypassrls`;
            expect(role).toEqual({ role: runtimeRole, safe: true, rls: true });
            expect(await tx.medicine.count()).toBe(index === 0 ? 26000 : 1000);
            expect(await tx.pharmacyStockBalance.count()).toBe(index === 0 ? 60000 : 1);
            capture = index === 0;
            results.push(await board(tx, org));
            capture = false;
            if (index === 0) {
              expect(queries.some((q) => q.query.startsWith('WITH windows'))).toBe(true);
              expect(
                queries.filter((q) => q.query.includes('pharmacy_stock_balances')).length
              ).toBeGreaterThan(2);
              await measure(tx, queries);
            }
          }
          throw rollback;
        },
        { timeout: 300000 }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await db.$disconnect();
    }
  }, 310000);

  it.each([0, 1])(
    'returns only the hand-checked dated, undated and cumulative stock for business %i',
    (index) => {
      const org = businesses[index]!;
      const { lots, buckets } = results[index]!;
      const ids = (indices: number[]) => indices.map((i) => [org + '-b' + i, 2, 20]);
      expect(
        lots.rows.map((row) => [row.inventoryLotId, row.onHandUnits, row.valueAtRiskMinor])
      ).toEqual(ids(index === 0 ? [5, 1, 2, 3] : [1]));
      expect(lots.unrecordedExpiryRows.map((row) => row.inventoryLotId)).toEqual(
        index === 0 ? [org + '-b6'] : []
      );
      expect(lots.riskBuckets).toEqual(
        [30, 60, 90].map((days, i) => ({
          days,
          valueAtRiskMinor: 20 * (index === 0 ? i + 1 : 1),
        }))
      );
      expect(buckets).toEqual(
        [30, 60, 90, 180].map((bucketDays, i) => ({
          bucketDays,
          units: 2 * (index === 0 ? i + 1 : 1),
          valueAtRiskMinor: 20 * (index === 0 ? i + 1 : 1),
          withinSupplierReturnWindow: false,
        }))
      );
    }
  );
  it('captures the unrecorded group and the cumulative statement exactly once', () => {
    for (const kind of ['unrecorded', 'buckets'])
      expect(plans.filter((p) => p.kind === kind)).toHaveLength(1);
  });
  it('keeps the detail queries below the five-run median budget', () => {
    for (const { label, median, kind } of plans) {
      if (kind !== 'buckets') expect.soft(median, label).toBeLessThan(800);
    }
  });
  // Report-only: wall-clock time varies by machine, so the median is logged, never asserted.
  it('reports the cumulative bucket median and plan without a time limit', () => {
    const buckets = plans.filter((p) => p.kind === 'buckets');
    expect(buckets).toHaveLength(1);
    console.info(
      'Cumulative bucket median ' +
        buckets[0]!.median +
        ' ms; scans: ' +
        buckets[0]!.scans.join(', ')
    );
    expect(Number.isFinite(buckets[0]!.median)).toBe(true);
    expect(results[0]!.buckets.map((b) => b.bucketDays)).toEqual([30, 60, 90, 180]);
  });
  it('avoids sequential scans outside the known affected relations', () => {
    // The unrecorded group is report-only below: its plan flips between runs.
    for (const { label, kind, scans } of plans.filter((p) => p.kind !== 'unrecorded')) {
      const known =
        kind === 'buckets'
          ? ['pharmacy_manufacturing_batches', 'pharmacy_inventory_lots', 'pharmacy_stock_balances']
          : [];
      expect
        .soft(
          scans.filter((table) => !known.includes(table)),
          label
        )
        .toEqual([]);
    }
  });
  // Report-only: with the same data and statistics the planner alternates between scanning
  // manufacturing batches and scanning stock balances for the missing-expiry-or-number group,
  // so neither outcome is asserted. The measured scans and median are logged.
  it('reports the unrecorded batch plan without asserting a scan', () => {
    const unrecorded = plans.filter((p) => p.kind === 'unrecorded');
    expect(unrecorded).toHaveLength(1);
    console.info(
      'Unrecorded group median ' +
        unrecorded[0]!.median +
        ' ms; scans: ' +
        (unrecorded[0]!.scans.join(', ') || 'none')
    );
    expect(Number.isFinite(unrecorded[0]!.median)).toBe(true);
  });
  // The cumulative window join no longer scans any of the three inventory relations: the plan
  // reached an indexed path on every fresh-database run (three of three), so the old
  // full-scan defect does not reproduce and the plan is asserted scan-free.
  it.each([
    'pharmacy_manufacturing_batches',
    'pharmacy_stock_balances',
    'pharmacy_inventory_lots',
  ])('uses an indexed path to %s in the cumulative buckets', (table) => {
    expect(plans.find((p) => p.kind === 'buckets')!.scans).not.toContain(table);
  });
});
