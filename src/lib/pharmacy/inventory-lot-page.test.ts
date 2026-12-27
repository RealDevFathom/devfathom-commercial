import { describe, expect, it, vi } from 'vitest';

import {
  buildInventoryLotCountQuery,
  buildInventoryLotIdsQuery,
  INVENTORY_LOT_MAX_PAGE,
  INVENTORY_LOT_PAGE_MAX,
  INVENTORY_LOT_PAGE_SIZE,
  INVENTORY_LOT_STREAMING_MAX_OFFSET,
  INVENTORY_LOT_STREAMING_MIN_TOTAL,
  normalizeInventoryLotPageInput,
  readInventoryLotPage,
  readInventoryStockTotals,
  readsInIndexOrder,
  type InventoryLotPageInput,
} from './inventory-lot-page';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const scope = { organizationId: 'org_a', branchId: 'branch_a' };
const now = new Date('2026-06-01T00:00:00Z');
const ids = (input: InventoryLotPageInput, page?: number, streaming = false) => {
  const normalized = normalizeInventoryLotPageInput(input);
  return buildInventoryLotIdsQuery(scope, normalized, now, page ?? normalized.page, streaming);
};
const count = (input: InventoryLotPageInput) =>
  buildInventoryLotCountQuery(scope, normalizeInventoryLotPageInput(input), now);
const squash = (sql: string) => sql.replace(/\s+/g, ' ');

describe('normalizeInventoryLotPageInput', () => {
  it('defaults to the first page of 50 lots, every status, earliest expiry first', () => {
    expect(normalizeInventoryLotPageInput()).toEqual({
      page: 1,
      pageSize: INVENTORY_LOT_PAGE_SIZE,
      search: '',
      status: 'all',
      sort: 'expiry',
      locationId: null,
      medicineId: null,
    });
    expect(INVENTORY_LOT_PAGE_SIZE).toBe(50);
  });

  it('clamps the page size to 1..100 and the page to 1..the deepest page', () => {
    expect(normalizeInventoryLotPageInput({ pageSize: 5_000 }).pageSize).toBe(
      INVENTORY_LOT_PAGE_MAX
    );
    expect(normalizeInventoryLotPageInput({ pageSize: 0 }).pageSize).toBe(1);
    expect(normalizeInventoryLotPageInput({ pageSize: -4 }).pageSize).toBe(1);
    expect(normalizeInventoryLotPageInput({ pageSize: Number.NaN }).pageSize).toBe(50);
    expect(normalizeInventoryLotPageInput({ page: 0 }).page).toBe(1);
    expect(normalizeInventoryLotPageInput({ page: -3 }).page).toBe(1);
    expect(normalizeInventoryLotPageInput({ page: 2.9 }).page).toBe(2);
    expect(normalizeInventoryLotPageInput({ page: 10 ** 9 }).page).toBe(INVENTORY_LOT_MAX_PAGE);
  });

  it('trims the search and bounds its length', () => {
    expect(normalizeInventoryLotPageInput({ search: '  panadol  ' }).search).toBe('panadol');
    expect(normalizeInventoryLotPageInput({ search: 'x'.repeat(500) }).search).toHaveLength(100);
  });
});

describe('the page query', () => {
  it('always scopes by organisation and branch, as bound values', () => {
    for (const input of [
      {},
      { status: 'held' as const },
      { search: 'a' },
      { sort: 'received' as const },
    ]) {
      for (const query of [ids(input), count(input)]) {
        expect(query.text).toContain('l."organizationId" = $1');
        expect(query.text).toContain('l."branchId" = $2');
        expect(query.values.slice(0, 2)).toEqual(['org_a', 'branch_a']);
      }
    }
  });

  it.each([
    ['sellable', ['AVAILABLE'], '(b."expiresAt" IS NULL OR b."expiresAt" >'],
    ['expired', ['AVAILABLE'], 'b."expiresAt" <='],
    ['quarantined', ['QUARANTINE'], null],
    ['damaged', ['DAMAGED'], null],
    ['held', ['QUARANTINE', 'DAMAGED'], null],
    ['available', ['AVAILABLE'], null],
    ['stocked', ['AVAILABLE', 'QUARANTINE', 'DAMAGED'], null],
  ] as const)(
    'filters %s lots by disposition and expiry in SQL',
    (status, dispositions, expiry) => {
      const query = ids({ status });
      expect(query.sql).toContain('"pharmacy_stock_balances" bal');
      expect(query.sql).toContain('bal."onHandUnits" > 0');
      for (const disposition of dispositions) expect(query.values).toContain(disposition);
      expect(query.values.filter((value) => dispositions.includes(value as never))).toHaveLength(
        dispositions.length
      );
      if (expiry) expect(query.sql).toContain(expiry);
      if (expiry) expect(query.values).toContain(now);
      else expect(query.values).not.toContain(now);
    }
  );

  it('does not filter by status for "all"', () => {
    expect(ids({ status: 'all' }).sql).not.toContain('"pharmacy_stock_balances"');
  });

  it('narrows to a stock location and a medicine', () => {
    const query = ids({ locationId: 'rack_1', medicineId: 'med_1' });
    expect(query.sql).toContain('bal."stockLocationId" =');
    expect(query.sql).toContain('b."medicineId" =');
    expect(query.values).toEqual(expect.arrayContaining(['rack_1', 'med_1']));
  });

  it('searches product, brand, batch and supplier with the text escaped as a LIKE pattern', () => {
    const query = ids({ search: '50%_x' });
    for (const column of [
      'm."productName"',
      'm."brandName"',
      'b."batchNumber"',
      'l."supplierName"',
    ]) {
      expect(query.sql).toContain(`${column} ILIKE`);
    }
    expect(query.values).toContain('%50\\%\\_x%');
    expect(query.sql).not.toContain('50%');
  });

  it.each(['alpha', '9638507', '96385075', '00000000'])(
    'does not access barcodes when searching for %s',
    (search) => {
      for (const query of [ids({ search }), count({ search })]) {
        expect(query.sql).not.toContain('pharmacy_medicine_barcodes');
        expect(query.values).toContain(`%${search}%`);
      }
    }
  );

  it('keeps numeric batch search alongside exact, scoped GTIN lookup on both queries', () => {
    const search = '04006381333931';
    for (const query of [ids({ search }), count({ search })]) {
      expect(query.sql).toContain('b."batchNumber" ILIKE');
      expect(query.sql).toContain('bc."organizationId" = ?');
      expect(query.sql).toContain('bc."normalizedCode" IN (?,?)');
      expect(query.values).toEqual(
        expect.arrayContaining([`%${search}%`, '4006381333931', search])
      );
    }
  });

  it.each([
    ['expiry', 'b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC'],
    ['medicine', 'm."productName" ASC, b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC'],
    ['received', 'l."createdAt" DESC, l."id" DESC'],
  ] as const)('sorts by %s and always ends with the lot id', (sort, order) => {
    const sql = squash(ids({ sort }).sql);
    expect(sql).toContain(`ORDER BY ${order}`);
    expect(order.endsWith('l."id" ASC') || order.endsWith('l."id" DESC')).toBe(true);
  });

  it('pages by limit and offset from the page number', () => {
    for (const [page, pageSize, offset] of [
      [1, 50, 0],
      [3, 50, 100],
      [401, 50, 20_000],
      [2, 100, 100],
    ] as const) {
      const query = ids({ page, pageSize });
      expect(query.values.slice(-2)).toEqual([pageSize, offset]);
      expect(query.text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/);
    }
  });

  it('never asks for more than the hard maximum however large the request', () => {
    expect(ids({ pageSize: 10_000 }).values.slice(-2)).toEqual([INVENTORY_LOT_PAGE_MAX, 0]);
  });

  it('carries the total on the same pass instead of a second scan', () => {
    expect(ids({}).sql).toContain('count(*) OVER ()');
    expect(count({}).sql).toContain('count(*)::int');
    expect(count({}).sql).not.toContain('ORDER BY');
  });

  it('joins only what the query needs', () => {
    expect(squash(count({}).sql)).not.toContain('pharmacy_manufacturing_batches');
    expect(squash(count({ status: 'quarantined' }).sql)).not.toContain(
      'pharmacy_manufacturing_batches'
    );
    expect(squash(count({ status: 'sellable' }).sql)).toContain('pharmacy_manufacturing_batches');
    expect(squash(count({ search: 'a' }).sql)).toContain('pharmacy_medicines');
    expect(squash(ids({ sort: 'received' }).sql)).not.toContain('pharmacy_manufacturing_batches');
  });

  it('reads the default list in index order only near its start and only when asked', () => {
    const shallow = normalizeInventoryLotPageInput({ status: 'sellable' });
    expect(readsInIndexOrder(shallow, 1)).toBe(true);
    expect(readsInIndexOrder(shallow, 1 + INVENTORY_LOT_STREAMING_MAX_OFFSET / 50)).toBe(true);
    expect(readsInIndexOrder(shallow, 2 + INVENTORY_LOT_STREAMING_MAX_OFFSET / 50)).toBe(false);
    for (const input of [
      { status: 'held' as const },
      { status: 'expired' as const },
      { search: 'a' },
      { sort: 'medicine' as const },
      { locationId: 'rack' },
      { medicineId: 'med' },
    ]) {
      expect(readsInIndexOrder(normalizeInventoryLotPageInput(input), 1)).toBe(false);
    }
    const streamed = squash(ids({ status: 'sellable' }, 1, true).text);
    expect(streamed).toContain('CROSS JOIN LATERAL');
    expect(streamed).toContain('OFFSET 0');
    expect(streamed).toContain('ORDER BY b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC');
    expect(streamed).toContain('b."organizationId" = $3');
    expect(squash(ids({ status: 'sellable' }, 1, false).sql)).not.toContain('LATERAL');
    expect(squash(ids({ search: 'a' }, 1, true).sql)).not.toContain('LATERAL');
  });
});

describe('readInventoryLotPage', () => {
  function makeDb(total: number, pageIds: string[]) {
    const queryRaw = vi.fn(async (query: { sql: string; values: unknown[] }) =>
      query.sql.includes('OVER ()')
        ? pageIds.map((id) => ({ id, total }))
        : query.sql.includes('LATERAL')
          ? pageIds.map((id) => ({ id, total: null }))
          : [{ total }]
    );
    const findMany = vi.fn(
      async ({ where }: { where: { id: { in: string[] } }; include?: unknown }) =>
        [...where.id.in]
          .reverse()
          .map((id) => ({ id, organizationId: 'org_a', branchId: 'branch_a' }))
    );
    const tx = { $queryRaw: queryRaw, pharmacyInventoryLot: { findMany } };
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as unknown as ScopedDb;
    return { db, queryRaw, findMany };
  }

  it('returns the rows in the SQL order, with the total and hasMore', async () => {
    const { db, findMany } = makeDb(120, ['a', 'b', 'c']);
    const page = await readInventoryLotPage(
      db,
      scope,
      { status: 'held', page: 2, pageSize: 3 },
      now
    );
    expect(page.rows.map((row) => row.id)).toEqual(['a', 'b', 'c']);
    expect(page).toMatchObject({ total: 120, page: 2, pageCount: 40, pageSize: 3, hasMore: true });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org_a', branchId: 'branch_a', id: { in: ['a', 'b', 'c'] } },
      })
    );
    expect(
      (
        findMany.mock.calls[0]![0].include as {
          packLevel: {
            select: { presentation: { select: { packLevels: { where: unknown } } } };
          };
        }
      ).packLevel.select.presentation.select.packLevels.where
    ).toEqual({
      organizationId: 'org_a',
    });
  });

  it('hydrates only the page and never queries the lots of another branch', async () => {
    const { db, findMany } = makeDb(1, ['only']);
    await readInventoryLotPage(db, scope, {}, now);
    expect(findMany.mock.calls[0]![0].where).toEqual({ ...scope, id: { in: ['only'] } });
  });

  it('says there is no more on the last page and returns nothing for an empty branch', async () => {
    const last = await readInventoryLotPage(
      makeDb(3, ['a', 'b', 'c']).db,
      scope,
      { status: 'held' },
      now
    );
    expect(last.hasMore).toBe(false);
    const { db, findMany } = makeDb(0, []);
    expect(await readInventoryLotPage(db, scope, { status: 'held' }, now)).toMatchObject({
      rows: [],
      total: 0,
      hasMore: false,
      page: 1,
      pageCount: 1,
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('reads in index order only for a branch holding most of the organisation batches', async () => {
    const small = makeDb(INVENTORY_LOT_STREAMING_MIN_TOTAL - 1, ['a']);
    await readInventoryLotPage(small.db, scope, { status: 'sellable' }, now);
    expect(
      small.queryRaw.mock.calls.some(([q]) => (q as { sql: string }).sql.includes('LATERAL'))
    ).toBe(false);
    const large = makeDb(INVENTORY_LOT_STREAMING_MIN_TOTAL, ['a']);
    await readInventoryLotPage(large.db, scope, { status: 'sellable' }, now);
    expect(
      large.queryRaw.mock.calls.some(([q]) => (q as { sql: string }).sql.includes('LATERAL'))
    ).toBe(true);
  });

  it('clamps a page past the end to the last page', async () => {
    const { db, queryRaw } = makeDb(120, []);
    queryRaw.mockImplementation(async (query: { sql: string; values: unknown[] }) => {
      if (!query.sql.includes('OVER ()')) return [{ total: 120 }];
      return query.values.at(-1) === 100 ? [{ id: 'z', total: 120 }] : [];
    });
    const page = await readInventoryLotPage(
      db,
      scope,
      { status: 'held', page: 9, pageSize: 50 },
      now
    );
    expect(page).toMatchObject({ page: 3, pageCount: 3, hasMore: false, total: 120 });
  });
});

describe('readInventoryStockTotals', () => {
  it('keeps recalled and quarantined batches out of Available units and counts them as held', async () => {
    const queryRaw = vi.fn(async () => [
      { sellable: BigInt(25), expired: BigInt(5), held: BigInt(55), recalled: BigInt(40) },
    ]);
    const db = { $queryRaw: queryRaw } as unknown as ScopedDb;
    expect(await readInventoryStockTotals(db, scope, now)).toEqual({
      sellableUnits: 25,
      expiredUnits: 5,
      heldUnits: 55,
      recalledUnits: 40,
    });
    const sql = squash((queryRaw.mock.calls[0] as unknown as [{ sql: string }])[0].sql);
    // Sellable and expired only count an active batch; held counts every other batch state.
    expect(sql).toMatch(/AS "sellable"/);
    expect(sql.split('AS "sellable"')[0]).toContain(`b."state" = 'ACTIVE'`);
    expect(sql.split('AS "expired"')[0]).toContain(`b."state" = 'ACTIVE'`);
    expect(sql.split('AS "held"')[0]).toContain(`b."state" <> 'ACTIVE'`);
    expect(sql).toContain(`b."state" = 'RECALLED'`);
  });
});
