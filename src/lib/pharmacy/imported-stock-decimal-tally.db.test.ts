import { randomUUID } from 'node:crypto';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const { createTRPCContext, resolveTenantActor } = vi.hoisted(() => ({
  createTRPCContext: vi.fn(),
  resolveTenantActor: vi.fn(),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor }));
// These suites check decimal tallies for a synthetic user; the capability gate has its own tests.
vi.mock('@/lib/abac', () => ({
  can: vi.fn(async () => true),
  subjectFromSession: (user: unknown) => user,
}));

const url = process.env.TEST_DATABASE_URL;
const ownQuantities = [
  '\u00a01.00\u00a0',
  '\ufeff+.0000000000000000001\u2028',
  '\u2007-4.00\u202f',
  '\u00a0+0.00\u00a0',
  '\u00853.00\u0085',
  3,
];
let organizationId: string;
let otherOrganizationId: string;
let scoped: typeof import('@/lib/tenancy/scoped-db');
let readImportedStock: typeof import('./imported-stock').readImportedStock;

function useTenant(organizationId: string) {
  const organization = { id: organizationId };
  const session = { user: { id: 'synthetic-inventory-user', organizationId, status: 'ACTIVE' } };
  resolveTenantActor.mockResolvedValue({ organization, session, support: null });
  createTRPCContext.mockResolvedValue({
    organization,
    session,
    entitlements: { organizationId, enabledModules: ['pharmacy-inventory'] },
    requestMeta: { ip: null },
    db: scoped.createTenantDb(organizationId),
  });
}

async function seedQuantities(quantities: (string | number)[]) {
  const suffix = randomUUID();
  const organizationId = `import-test-${suffix}`;
  await scoped.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic stock references',
        displayName: 'Synthetic stock references',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    })
  );
  await scoped.withTenantDb(organizationId, async (db) => {
    const source = await db.pharmacyMigrationSource.create({
      data: {
        organizationId,
        kind: 'EXCEL_CSV',
        fileName: 'synthetic.csv',
        byteSize: BigInt(1),
        contentHash: suffix.replaceAll('-', '').repeat(2),
      },
    });
    const batch = await db.pharmacyMigrationBatch.create({
      data: {
        organizationId,
        sourceId: source.id,
        label: 'Synthetic profile',
        status: 'PROFILED',
        profiledAt: new Date('2026-01-01T00:00:00.000Z'),
        profilerVersion: 'test',
      },
    });
    await db.pharmacyMigrationRow.createMany({
      data: quantities.map((quantity, index) => ({
        organizationId,
        batchId: batch.id,
        rowNumber: index + 1,
        sourceKey: String(index + 1),
        targetModelKey: 'med.product',
        productName: `Synthetic case ${index + 1}`,
        rawPayload: { QTY: quantity },
      })),
    });
  });
  return organizationId;
}

describe.skipIf(!url)('imported stock precision and totals on PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    ({ readImportedStock } = await import('./imported-stock'));
    organizationId = await seedQuantities(ownQuantities);
    otherOrganizationId = await seedQuantities(['\u00a09\u00a0']);
  });

  afterEach(cleanup);

  it('counts only positive valid source decimals and retains the exact display text', async () => {
    useTenant(organizationId);
    const stock = await readImportedStock({});
    expect(stock?.rows.map((row) => row.originalQty)).toEqual([
      ...ownQuantities.slice(0, 4),
      null,
      null,
    ]);
    expect(stock).toMatchObject({ importedRows: 6, matchingRows: 6, reportedStockRows: 2 });

    useTenant(otherOrganizationId);
    await expect(readImportedStock({})).resolves.toMatchObject({
      importedRows: 1,
      matchingRows: 1,
      reportedStockRows: 1,
      rows: [expect.objectContaining({ originalQty: '\u00a09\u00a0' })],
    });
  });

  it('shows the workspace-wide positive tally on the imported-stock page even when searching', async () => {
    useTenant(organizationId);
    const { default: ImportedStockPage } =
      await import('@/app/(app)/pharmacy/inventory/imports/page');
    render(await ImportedStockPage({ searchParams: Promise.resolve({ q: 'Synthetic case 1' }) }));

    const totals = within(screen.getByRole('region', { name: 'Imported row totals' }));
    expect(totals.getByText('Rows with reported stock')).toBeVisible();
    expect(totals.getByText('2')).toBeVisible();
    expect(screen.getByRole('cell', { name: '1.00' })).toBeVisible();
    expect(screen.queryByText('Synthetic case 2')).not.toBeInTheDocument();
  });
});
