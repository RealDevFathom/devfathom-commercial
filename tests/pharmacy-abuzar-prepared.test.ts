import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syntheticExport } from './fixtures/abuzar-prepared';
import { describe, expect, it } from 'vitest';
import { readPreparedExport, sourceReport } from '../tools/abuzar-import/prepared';

describe('prepared Abuzar export', () => {
  it('reads the prepared files, reports each refused stock row and keeps private values out of the report', async () => {
    const data = await readPreparedExport(await syntheticExport());
    const report = sourceReport(data);
    expect(report.totals).toEqual({
      products: 2,
      stockUnits: '23',
      stockValueMinor: '4600',
      customerBalanceMinor: '1250',
      supplierBalanceMinor: '0',
    });
    expect(report.issues).toEqual(
      expect.arrayContaining([
        { table: 'products', row: 3, reason: 'missing selling price' },
        { table: 'stock', row: 2, reason: 'unverified batch' },
        { table: 'stock', row: 3, reason: 'negative quantity' },
        { table: 'stock', row: 4, reason: 'fractional quantity' },
      ])
    );
    expect(report.counts.history).toBe(1);
    expect(JSON.stringify(report)).not.toMatch(/Synthetic Private|03001234567/);
    expect(sourceReport(data)).toEqual(report);
  });
  it('refuses any file that differs from its manifest before returning records', async () => {
    const dir = await syntheticExport();
    await writeFile(join(dir, 'history.csv'), 'changed');
    await expect(readPreparedExport(dir)).rejects.toThrow(/checksum.*history/i);
  });
});

it('stages native source identities for review with original catalogue price and shelf evidence', async () => {
  const { profileAbuzarProducts } = await import('@/lib/pharmacy/migration/abuzar-catalogue');
  const data = await readPreparedExport(await syntheticExport());
  const profile = profileAbuzarProducts(data.tables.products);
  expect(profile.rows[0]).toMatchObject({
    sourceKey: 'abuzar-item:A',
    mrpMinor: BigInt(4500),
    costMinor: BigInt(2000),
    packFactor: BigInt(10),
    rawPayload: { Shelf: 'S1', LegacyCode: '10', Class: 'NARCOTICS' },
  });
  expect(profile.rows[1]).toMatchObject({ sourceKey: 'abuzar-item:B', mrpMinor: null });
});

it('brings agreed credit and debt into a native khata balance without simulating a sale or repayment', async () => {
  const { readKhataBalance } = await import('@/lib/pharmacy/family-khata');
  const db = {
    pharmacyKhataEvent: {
      groupBy: async () => [
        { kind: 'OPENING_DEBIT', _sum: { amountMinor: 450 } },
        { kind: 'OPENING_CREDIT', _sum: { amountMinor: 125 } },
      ],
    },
  };
  expect(
    await readKhataBalance(
      db as never,
      { organizationId: 'a', branchId: 'b', actorId: 'c' },
      'family'
    )
  ).toBe(325);
});

it('reconciles each source row against persisted opening quantities, values and party balances', async () => {
  const { reconciliation } = await import('@/lib/pharmacy/migration/abuzar-reconciliation');
  const data = await readPreparedExport(await syntheticExport());
  const result = reconciliation(data, 'B1', {
    products: new Set(['A', 'B']),
    stock: new Map([['S1', { units: 22, value: '4400' }]]),
    balances: new Map([['K1', '1250']]),
  });
  expect(result.actual).toEqual({
    products: 2,
    stockUnits: '22',
    stockValueMinor: '4400',
    customerBalanceMinor: '1250',
    supplierBalanceMinor: '0',
  });
  expect(result.differences).toContainEqual({
    table: 'stock',
    row: 2,
    expectedUnits: '23',
    actualUnits: '22',
    expectedValueMinor: '4600',
    actualValueMinor: '4400',
  });
});

it('lists persisted source identities omitted from a later export', async () => {
  const { reconciliation } = await import('@/lib/pharmacy/migration/abuzar-reconciliation');
  const data = await readPreparedExport(await syntheticExport());
  const result = reconciliation(data, 'B1', {
    products: new Set(['A', 'B', 'C']),
    stock: new Map([['S9', { units: 5, value: '1000' }]]),
    balances: new Map(),
  });
  expect(result.actual.products).toBe(3);
  expect(result.actual.stockUnits).toBe('5');
  expect(result.differences).toContainEqual(
    expect.objectContaining({ table: 'stock', sourceId: 'S9' })
  );
});

it('packages long history into numbered uploads without repeating operational rows or losing references', async () => {
  const { packageForUpload } = await import('../tools/abuzar-import/packages');
  const data = await readPreparedExport(await syntheticExport());
  const template = data.tables.history[0]!;
  data.tables.history = Array.from({ length: 80 }, (_, i) => ({
    ...template,
    RowID: 'source-' + i,
    DocumentNo: 'doc-' + i,
  }));
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const parent = await mkdtemp(join(tmpdir(), 'synthetic-abuzar-parts-'));
  const result = await packageForUpload(data, parent, 17);
  const primary = await readPreparedExport(join(result.directory, 'opening'));
  expect(primary.tables.stock).toEqual(data.tables.stock);
  expect(primary.tables.history).toEqual([]);
  const history = [];
  for (const name of result.historyPackages) {
    const part = await readPreparedExport(join(result.directory, name));
    expect(part.tables.products).toEqual([]);
    expect(part.manifest.sourceFingerprint).toBe(data.manifest.sourceFingerprint);
    history.push(...part.tables.history);
  }
  expect(result.historyPackages.length).toBeGreaterThan(1);
  expect(history).toEqual(data.tables.history);
});

it('keeps local catalogue edits visible with both the current and prepared values', async () => {
  const { catalogueDifferences } = await import('@/lib/pharmacy/migration/abuzar-prices');
  const data = await readPreparedExport(await syntheticExport());
  expect(
    catalogueDifferences(data.tables.products[0]!, {
      name: 'Locally edited',
      packSizes: [12],
      mrpMinor: 4200,
    })
  ).toEqual([
    { field: 'Name', existing: 'Locally edited', source: 'Fixture A' },
    { field: 'Pack size (units)', existing: '12', source: '10' },
    { field: 'Pack selling price (paisa)', existing: '4200', source: '4500' },
  ]);
});

it('reports a missing or zero selling price and accepts a valid pack price with ordinary loose-unit rounding', async () => {
  const data = await readPreparedExport(await syntheticExport());
  data.tables.products[0]!.SalePrice = '45.01';
  data.tables.products[1]!.SalePrice = '0';
  const issues = sourceReport(data).issues.filter((i) => i.table === 'products');
  expect(issues).toEqual([{ table: 'products', row: 3, reason: 'missing selling price' }]);
});

it.each(['0', '', 'abc', '1', '10'])(
  'derives pack prices from a single-unit source with pack size %j',
  async (size) => {
    const { profileAbuzarProducts } = await import('@/lib/pharmacy/migration/abuzar-catalogue');
    const data = await readPreparedExport(await syntheticExport());
    const row = {
      ...data.tables.products[0]!,
      PackUnits: size,
      SalePrice: '4.51',
      PurPrice: '2.13',
    };
    data.tables.products = [row];
    const p = profileAbuzarProducts([row]).rows[0]!;
    const n = size === '1' ? 1 : size === '10' ? 10 : 0;
    expect(p.productName).toBe(row.Name);
    expect(p.mrpMinor).toBe(n ? BigInt(n * 451) : null);
    expect(p.costMinor).toBe(n ? BigInt(n * 213) : null);
    expect(sourceReport(data).packPriceMinor).toEqual({
      min: n ? 451 * n : null,
      median: n ? 451 * n : null,
      max: n ? 451 * n : null,
    });
  }
);

it('uses a canonical source branch in the export and the selected step', async () => {
  const { phaseInput } = await import('@/lib/pharmacy/migration/abuzar-run');
  const { normalizeSourceBranch } = await import('../tools/abuzar-import/prepared');
  expect(normalizeSourceBranch(' b1 ')).toBe('B1');
  expect(
    phaseInput.parse({ step: 'stock', sourceBranch: ' b1 ', addToExisting: false }).sourceBranch
  ).toBe('B1');
});

it('keeps each genuine batch field independently and holds only controlled stock', async () => {
  const { openingBatch } = await import('../tools/abuzar-import/prepared');
  expect(openingBatch('REAL', '2028-01-01', false)).toEqual({
    number: 'REAL',
    expiry: null,
    unverified: true,
    held: false,
  });
  expect(openingBatch('.', '2029-07-02', false)).toEqual({
    number: null,
    expiry: '2029-07-02',
    unverified: true,
    held: false,
  });
  expect(openingBatch('.', '2028-01-01', true)).toEqual({
    number: null,
    expiry: null,
    unverified: true,
    held: true,
  });
});

it('audits each actual change from ordinary to controlled with the approving actor', async () => {
  const { raiseAbuzarControlled } = await import('@/lib/pharmacy/migration/abuzar-catalogue');
  const audits: unknown[] = [];
  const db = {
    medicine: { updateManyAndReturn: async () => [{ id: 'm1' }] },
    auditLog: { createMany: async (arg: unknown) => audits.push(arg) },
  };
  expect(
    await raiseAbuzarControlled(db as never, { organizationId: 'o', actorId: 'a' }, ['m1', 'm2'])
  ).toBe(1);
  expect(audits).toEqual([
    {
      data: [
        expect.objectContaining({
          organizationId: 'o',
          actorId: 'a',
          targetId: 'm1',
          action: 'pharmacy.abuzar.classifyControlled',
        }),
      ],
    },
  ]);
});
