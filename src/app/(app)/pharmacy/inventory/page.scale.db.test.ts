// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { Children, isValidElement, type ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Stat } from '@/components/ui/stat';
import type { TenantActor } from '@/lib/tenancy/tenant-actor';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { ensurePlatformModule, seedDepartments } from '@/lib/test-support/departments';
import { LotPicker } from '@/components/pharmacy/inventory/lot-picker';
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
// J23: a cashier assigned to the same branch, and an inventory clerk assigned to no branch.
const cashierId = `cashier_j23_${suffix}`;
const unassignedClerkId = `clerk_j23_${suffix}`;
const lotCount = 25_998;
// A lot with no stock, in its own batch, far past the first page of any list.
const deepLot = 13_000;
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
    FROM unnest(ARRAY[1, 2, 3, 4, ${deepLot}, ${lotCount - 1}, ${lotCount}]::int[]) AS n
    WHERE n <= ${count}
  `;
  await tx.$executeRaw`
    INSERT INTO pharmacy_inventory_lots ("id", "branchId", "manufacturingBatchId", "packLevelId",
      "unitsPerPack", "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
      "receivedAt", "createdAt", "updatedAt")
    SELECT ${branch + '-lot-'} || lpad(n::text, 5, '0'), ${branch},
      ${branch + '-batch-'} || lpad(
        CASE WHEN n <= 4 OR n = ${deepLot} OR n >= ${lotCount - 1} THEN n::text ELSE '1' END, 5, '0'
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
  let signIn: (who: 'user' | 'cashier' | 'clerk') => void;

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
    const users = await withTenantDb(
      orgId,
      async (tx) => {
        await tx.organizationModule.create({ data: { moduleId: inventoryModule.id } });
        await seedDepartments(tx, [orgId], ['LEADERSHIP']);
        const roles = {
          inventory: await tx.organizationRole.create({
            data: {
              key: `inventory-${suffix}`,
              name: 'Inventory clerk',
              // Safety is needed too: the recall form is only offered to someone who may issue one.
              permissions: {
                create: [
                  { capability: 'pharmacy:inventory', effect: 'ALLOW' },
                  { capability: 'pharmacy:safety', effect: 'ALLOW' },
                ],
              },
            },
          }),
          cashier: await tx.organizationRole.create({
            data: {
              key: `cashier-${suffix}`,
              name: 'Cashier',
              permissions: {
                create: ['pharmacy:counter', 'pharmacy:orders'].map((capability) => ({
                  capability,
                  effect: 'ALLOW' as const,
                })),
              },
            },
          }),
        };
        const person = (id: string, name: string, organizationRoleId: string) =>
          tx.user.create({
            data: {
              id,
              name,
              email: `${id}@example.test`,
              department: 'LEADERSHIP',
              title: 'Staff',
              role: 'EMPLOYEE',
              status: 'ACTIVE',
              organizationRoleId,
            },
          });
        const user = await person(actorId, 'Assigned inventory viewer', roles.inventory.id);
        const cashier = await person(cashierId, 'Assigned cashier', roles.cashier.id);
        const clerk = await person(unassignedClerkId, 'Unassigned clerk', roles.inventory.id);
        await seedLots(tx, branchId, lotCount);
        await seedLots(tx, siblingId, 1);
        await tx.pharmacyBranchAssignment.createMany({
          data: [
            { userId: actorId, branchId },
            { userId: cashierId, branchId },
          ],
        });
        return { user, cashier, clerk };
      },
      { timeout: 60_000 }
    );
    await withTenantDb(otherOrgId, (tx) => seedLots(tx, otherBranchId, 1));

    const actorFor = (user: typeof users.user): TenantActor => ({
      organization,
      support: null,
      session: {
        expires: '2099-01-01',
        user: { ...user, organizationSlug: organization.slug, organizationStatus: 'ACTIVE' },
      },
    });
    signIn = (who) =>
      vi.mocked(resolveTenantActor).mockResolvedValue(actorFor(users[who] as typeof users.user));
    signIn('user');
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
    const pickers = new Map(
      nodes
        .filter((node) => node.type === LotPicker)
        .map((node) => [node.props.searchLabel as string, node.props] as const)
    );
    const optionValues = (name: string) =>
      (pickers.get(name)!.initialOptions as { value: string }[]).map((option) => option.value);
    // The stock pickers open on the lots in view (one page of each list): the count picker takes
    // the sellable lots 1, 4, 2 and the last, then the expired lot 3; the sixth lot in view is
    // the held one (its 7 units are the 'Held units' figure above). The write-off picker, which
    // would list all six, is not offered here: it needs a PIN-holding witness.
    const inView = [1, 4, 2, lotCount, 3, lotCount - 1];
    expect(optionValues('Search lots to count').map((value) => value.split(':')[0])).toEqual(
      inView.slice(0, 5).map((n) => lotId(branchId, n))
    );
    // Reachability: the recall picker opens on the first batches whether or not they hold
    // stock; a batch on a deep page is reached by typing it, and another branch or organisation
    // is never returned.
    const recall = pickers.get('Search batches to recall')!.lookup as (
      term: string
    ) => Promise<{ value: string; label: string }[]>;
    expect(optionValues('Search batches to recall')).toContain(batchId(branchId, 3));
    expect(await recall('B13000')).toEqual([
      { value: batchId(branchId, deepLot), label: 'Synthetic tablets · batch B13000' },
    ]);
    expect((await recall('B25998')).map((option) => option.value)).toEqual([
      batchId(branchId, lotCount),
    ]);
    expect(await recall('no-such-batch')).toEqual([]);
    for (const term of ['B', 'Synthetic', 'B1']) {
      const found = (await recall(term)).map((option) => option.value);
      expect(found.length).toBeLessThanOrEqual(20);
      expect(found.every((value) => value.startsWith(`${branchId}-batch-`))).toBe(true);
    }
    // The stock pickers reach a stocked lot by typing, and offer no lot without stock.
    const count = pickers.get('Search lots to count')!.lookup as (
      term: string
    ) => Promise<{ value: string }[]>;
    expect((await count('B25998')).map((option) => option.value.split(':')[0])).toEqual([
      lotId(branchId, lotCount),
    ]);
    expect(await count('B13000')).toEqual([]);
  }, 60_000);

  // J23: the page refuses a branch member without inventory permission before reading any stock.
  it('refuses an assigned cashier without inventory permission and renders no stock', async () => {
    signIn('cashier');
    try {
      const result = await page({ searchParams: Promise.resolve({ branch: branchId }) });
      const nodes = [...elements(result)];
      expect(nodes.filter((node) => node.type === Stat)).toEqual([]);
      expect(nodes.filter((node) => node.type === BreakPackForm)).toEqual([]);
      expect(nodes.filter((node) => node.type === LotPicker)).toEqual([]);
      const text = JSON.stringify(result);
      expect(text).toContain('You don’t have inventory access — ask an owner.');
      expect(text).not.toContain('Synthetic supplier');
      expect(text).not.toContain('Synthetic tablets');
    } finally {
      signIn('user');
    }
  });

  it('still refuses an inventory clerk who is assigned to no branch', async () => {
    signIn('clerk');
    try {
      const result = await page({ searchParams: Promise.resolve({ branch: branchId }) });
      const nodes = [...elements(result)];
      expect(nodes.filter((node) => node.type === BreakPackForm)).toEqual([]);
      expect(JSON.stringify(result)).not.toContain('Synthetic supplier');
    } finally {
      signIn('user');
    }
  });
});
