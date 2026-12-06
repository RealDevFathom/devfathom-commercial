// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { Children, isValidElement, type ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Stat } from '@/components/ui/stat';
import type { TenantActor } from '@/lib/tenancy/tenant-actor';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { ensurePlatformModule, seedDepartments } from '@/lib/test-support/departments';
import { BreakPackForm } from './break-pack-form';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));

const databaseUrl = process.env.TEST_DATABASE_URL;
const suffix = randomUUID().slice(0, 8);
const orgId = `org_p2_scale_${suffix}`;
const otherOrgId = `org_p2_other_${suffix}`;
const branchId = `branch_p2_scale_${suffix}`;
const siblingId = `branch_p2_sibling_${suffix}`;
const otherBranchId = `branch_p2_other_${suffix}`;
const actorId = `employee_p2_${suffix}`;
const lotCount = 25_998;
const lotId = (branch: string, n: number) => `${branch}-lot-${String(n).padStart(5, '0')}`;
const batchId = (branch: string, n: number) => `${branch}-batch-${String(n).padStart(5, '0')}`;

async function seedLots(tx: ScopedDb, branch: string, count: number) {
  await tx.pharmacyBranch.create({
    data: {
      id: branch,
      code: branch,
      name: branch,
      addressLine: '1 Test Road',
      city: 'Lahore',
      provinceCode: 'PB',
    },
  });
  const medicine = await tx.medicine.create({
    data: {
      productName: 'Synthetic tablets',
      productFamily: 'PHARMACEUTICAL',
      presentations: { create: { presentation: '10 per strip', dosageForm: 'Tablet' } },
    },
    include: { presentations: true },
  });
  const pack = await tx.packLevel.create({
    data: {
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: branch,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: new Date('2020-01-01'),
    },
  });
  const location = await tx.pharmacyStockLocation.create({
    data: { branchId: branch, code: 'STORE', name: 'Synthetic store', kind: 'STORE' },
  });
  // Most receipts share one manufacturing batch. This keeps the unrelated
  // expiry summary small while the lot-to-balance relation has 25,998 keys.
  await tx.$executeRaw`
    INSERT INTO pharmacy_manufacturing_batches ("id", "medicineId", "batchNumber", "expiresAt", "updatedAt")
    SELECT ${branch + '-batch-'} || lpad(n::text, 5, '0'), ${medicine.id}, 'B' || n,
      CASE WHEN n = 3 THEN TIMESTAMP '2020-12-31'
           WHEN n = ${lotCount} THEN NULL
           ELSE TIMESTAMP '2099-01-01' END,
      now()
    FROM unnest(ARRAY[1, 2, 3, 4, ${lotCount - 1}, ${lotCount}]::int[]) AS n
    WHERE n <= ${count}
  `;
  await tx.$executeRaw`
    INSERT INTO pharmacy_inventory_lots ("id", "branchId", "manufacturingBatchId", "packLevelId",
      "unitsPerPack", "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
      "receivedAt", "createdAt", "updatedAt")
    SELECT ${branch + '-lot-'} || lpad(n::text, 5, '0'), ${branch},
      ${branch + '-batch-'} || lpad(
        CASE WHEN n <= 4 OR n >= ${lotCount - 1} THEN n::text ELSE '1' END, 5, '0'
      ), ${pack.id},
      10, 'Synthetic supplier', 'Invoice ' || n, 100, 120, TIMESTAMP '2020-01-01',
      CASE WHEN n = 2 THEN TIMESTAMP '2020-01-02' ELSE TIMESTAMP '2020-01-01' END, now()
    FROM generate_series(1, ${count}) AS n ORDER BY n DESC
  `;

  // Project stock through real ledger receipts, including positions in the last batch of reads.
  const stock =
    count === lotCount
      ? ([
          [1, 11, 'AVAILABLE'],
          [2, 12, 'AVAILABLE'],
          [3, 31, 'AVAILABLE'],
          [4, 13, 'AVAILABLE'],
          [lotCount - 1, 7, 'QUARANTINE'],
          [lotCount, 17, 'AVAILABLE'],
        ] as const)
      : ([[1, 97, 'AVAILABLE']] as const);
  await tx.pharmacyStockMovement.createMany({
    data: stock.map(([n, units, disposition]) => ({
      branchId: branch,
      inventoryLotId: lotId(branch, n),
      stockLocationId: location.id,
      kind: 'RECEIPT',
      disposition,
      quantityUnits: units,
      sealedPackDelta: Math.floor(units / 10),
      looseUnitDelta: units % 10,
      actorId,
      idempotencyKey: `${branch}-receipt-${n}`,
    })),
  });
}

function* elements(node: ReactNode): Generator<React.ReactElement<Record<string, unknown>>> {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    yield child;
    yield* elements(child.props.children as ReactNode);
  }
}

describe.skipIf(!databaseUrl)('ordinary pharmacy inventory on a large branch', () => {
  let page: typeof import('./page').default;
  let disconnect: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    const { db } = await import('@/lib/db');
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { resolveTenantActor } = await import('@/lib/tenancy/tenant-actor');
    page = (await import('./page')).default;
    disconnect = () => db.$disconnect();
    const attributes = await db.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(attributes).toEqual([{ rolsuper: false, rolbypassrls: false }]);

    const { organization, inventoryModule } = await withPlatformDb(async (tx) => {
      const organizations = [];
      for (const id of [orgId, otherOrgId]) {
        organizations.push(
          await tx.organization.create({
            data: {
              id,
              slug: id,
              legalName: id,
              displayName: id,
              vertical: 'PHARMACY',
              status: 'ACTIVE',
              deploymentMode: 'SHARED',
            },
          })
        );
      }
      const inventoryModule = await ensurePlatformModule(tx, 'pharmacy-inventory', {
        name: 'Pharmacy Inventory',
        category: 'pharmacy',
      });
      return { organization: organizations[0]!, inventoryModule };
    });
    const user = await withTenantDb(
      orgId,
      async (tx) => {
        await tx.organizationModule.create({ data: { moduleId: inventoryModule.id } });
        await seedDepartments(tx, [orgId], ['LEADERSHIP']);
        const user = await tx.user.create({
          data: {
            id: actorId,
            name: 'Assigned inventory viewer',
            email: `${actorId}@example.test`,
            department: 'LEADERSHIP',
            title: 'Staff',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
          },
        });
        await seedLots(tx, branchId, lotCount);
        await seedLots(tx, siblingId, 1);
        await tx.pharmacyBranchAssignment.create({ data: { userId: actorId, branchId } });
        return user;
      },
      { timeout: 60_000 }
    );
    await withTenantDb(otherOrgId, (tx) => seedLots(tx, otherBranchId, 1));

    const actor: TenantActor = {
      organization,
      support: null,
      session: {
        expires: '2099-01-01',
        user: { ...user, organizationSlug: organization.slug, organizationStatus: 'ACTIVE' },
      },
    };
    vi.mocked(resolveTenantActor).mockResolvedValue(actor);
  }, 120_000);

  afterAll(async () => {
    if (!disconnect) return;
    const { flushAuditWritesForTest } = await import('@/server/audit');
    try {
      // The real router records read audits independently of the page's response.
      await flushAuditWritesForTest();
    } finally {
      await disconnect();
    }
  });

  it('keeps all lots, FEFO order and stock totals in the assigned branch', async () => {
    // An unassigned branch in the ordinary page URL falls back to the assigned one.
    const result = await page({ searchParams: Promise.resolve({ branch: siblingId }) });
    const nodes = [...elements(result)];
    const stats = nodes.filter((node) => node.type === Stat).map((node) => node.props);
    expect(stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Available units',
          value: '53',
          sub: '31 expired units not counted',
        }),
        expect.objectContaining({ label: 'Held units', value: '7' }),
      ])
    );

    const saleRows = nodes.filter((node) => node.type === BreakPackForm).map((node) => node.props);
    expect(
      saleRows.map((props) => [props.branchId, props.inventoryLotId, props.onHandUnits])
    ).toEqual([
      [branchId, lotId(branchId, 1), 11],
      [branchId, lotId(branchId, 4), 13],
      [branchId, lotId(branchId, 2), 12],
      [branchId, lotId(branchId, lotCount), 17],
    ]);
    expect(saleRows[0]).toMatchObject({
      locationName: 'Synthetic store',
      sealedPacks: 1,
      looseUnits: 1,
    });
    const picker = nodes.find((node) => node.props.name === 'batchId' && !!node.props.children);
    const options = [...elements(picker?.props.children as ReactNode)].map(
      (node) => node.props.value
    );
    expect(options).toHaveLength(lotCount);
    expect(options.slice(0, 4)).toEqual([3, 1, 4, 1].map((n) => batchId(branchId, n)));
    expect(options.slice(-3)).toEqual([lotCount - 1, 2, lotCount].map((n) => batchId(branchId, n)));
    expect(new Set(options)).toEqual(
      new Set([1, 2, 3, 4, lotCount - 1, lotCount].map((n) => batchId(branchId, n)))
    );
  }, 60_000);
});
