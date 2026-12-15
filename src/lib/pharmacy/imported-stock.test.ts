import { beforeEach, describe, expect, it, vi } from 'vitest';

import { originalCount, readImportedStock } from './imported-stock';

const { resolveTenantActor, createTRPCContext, queryRaw } = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext }));

const organization = { id: 'synthetic-business-a' };
const user = { id: 'synthetic-user-a', organizationId: organization.id, status: 'ACTIVE' };
const actor = { organization, session: { user }, support: null };
const context = {
  ...actor,
  entitlements: { organizationId: organization.id, enabledModules: ['pharmacy-inventory'] },
  requestMeta: { ip: null },
  db: {
    $queryRaw: queryRaw,
    user: {
      findUnique: vi.fn().mockResolvedValue({
        organizationRole: null,
        permissionOverrides: [{ capability: 'pharmacy:inventory', effect: 'ALLOW' }],
      }),
    },
  },
};
const totals = { importedRows: 104, reportedStockRows: 2, matchingRows: 101 };

beforeEach(() => {
  resolveTenantActor.mockReset().mockResolvedValue(actor);
  createTRPCContext.mockReset().mockResolvedValue(context);
  queryRaw.mockReset().mockResolvedValueOnce([totals]).mockResolvedValueOnce([]);
});

describe('originalCount', () => {
  it.each([
    '0',
    '-0.00',
    '-15.25',
    '  +003.0400\t',
    '.5',
    '5.',
    '9007199254740993.000000000000000001',
  ])('preserves the exact text for %j', (value) => {
    expect(originalCount(value)).toBe(value);
  });

  it.each([
    null,
    undefined,
    0,
    -5,
    true,
    { text: '1' },
    ['1'],
    '',
    ' \t',
    '.',
    '+',
    '1e2',
    '1,000',
    '2 mg',
    '1 2',
    '1.2.3',
    'Infinity',
  ])('rejects %j rather than coercing it', (value) => {
    expect(originalCount(value)).toBeNull();
  });
});

describe('readImportedStock', () => {
  it.each([
    ['no tenant actor', null],
    ['no session user', { ...actor, session: {} }],
    ['empty user ID', { ...actor, session: { user: { ...user, id: '' } } }],
    ['wrong business', { ...actor, session: { user: { ...user, organizationId: 'business-b' } } }],
    ['revoked session', { ...actor, session: { user: { ...user, sessionRevoked: true } } }],
    ['inactive account', { ...actor, session: { user: { ...user, status: 'INACTIVE' } } }],
    ['unverified account', { ...actor, session: { user: { ...user, status: undefined } } }],
  ])('refuses %s before building context', async (_reason, resolvedActor) => {
    resolveTenantActor.mockResolvedValue(resolvedActor);
    await expect(readImportedStock({})).resolves.toBeNull();
    expect(createTRPCContext).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['absent organization', { organization: null }],
    ['wrong context business', { organization: { id: 'business-b' } }],
    ['absent context session', { session: null }],
    ['wrong context user', { session: { user: { ...user, id: 'user-b' } } }],
    [
      'wrong context user business',
      { session: { user: { ...user, organizationId: 'business-b' } } },
    ],
    [
      'wrong entitlements business',
      { entitlements: { ...context.entitlements, organizationId: 'business-b' } },
    ],
    [
      'inventory not licensed',
      { entitlements: { ...context.entitlements, enabledModules: ['pharmacy-sales'] } },
    ],
  ])('refuses %s before running queries', async (_reason, patch) => {
    createTRPCContext.mockResolvedValue({ ...context, ...patch });
    await expect(readImportedStock({})).resolves.toBeNull();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('passes the resolved actor context through and preserves only valid source counts', async () => {
    const fixture = {
      id: 'row-a',
      sourceId: 'source-a',
      batchId: 'batch-a',
      rowNumber: 2,
      productName: 'Synthetic medicine',
      originalQty: ' +0001.00400 ',
      originalPackQty: 'unknown',
      originalPackUnits: '-.5',
    };
    queryRaw.mockReset().mockResolvedValueOnce([totals]).mockResolvedValueOnce([fixture]);

    await expect(readImportedStock({ q: '  Medicine  ', page: '2' })).resolves.toStrictEqual({
      ...totals,
      search: 'Medicine',
      page: 2,
      pages: 3,
      pageSize: 50,
      rows: [{ ...fixture, originalPackQty: null }],
    });
    expect(createTRPCContext).toHaveBeenCalledExactlyOnceWith(actor);
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(queryRaw.mock.calls[1]?.[0]).toMatchObject({
      values: [organization.id, organization.id, 'Medicine', 50, 50],
    });
  });

  it.each([undefined, ['2'], '', '0', '-1', '01', ' 2', '2.5', '1e2', '1000000000'])(
    'defaults invalid page %j to the first page',
    async (page) => {
      await expect(readImportedStock({ page })).resolves.toMatchObject({ page: 1, pages: 3 });
      expect(queryRaw.mock.calls[1]?.[0].values.slice(-2)).toEqual([50, 0]);
    }
  );

  it('trims then caps search at 160 characters and clamps the largest page request', async () => {
    const search = 'x'.repeat(160);
    await expect(
      readImportedStock({ q: `  ${search}y  `, page: '999999999' })
    ).resolves.toMatchObject({
      search,
      page: 3,
      pages: 3,
    });
    expect(queryRaw.mock.calls[1]?.[0].values.slice(-3)).toEqual([search, 50, 100]);
  });

  it.each([undefined, ['medicine'], '', ' \t '])(
    'uses an empty search for %j and keeps an empty result on page one',
    async (q) => {
      const empty = { importedRows: 0, matchingRows: 0, reportedStockRows: 0 };
      queryRaw.mockReset().mockResolvedValueOnce([empty]).mockResolvedValueOnce([]);
      await expect(readImportedStock({ q, page: '99' })).resolves.toStrictEqual({
        ...empty,
        search: '',
        page: 1,
        pages: 1,
        pageSize: 50,
        rows: [],
      });
    }
  );

  it.each([
    [50, 1],
    [51, 2],
    [100, 2],
    [101, 3],
  ])('uses %i matching rows to calculate %i pages', async (matchingRows, pages) => {
    queryRaw
      .mockReset()
      .mockResolvedValueOnce([{ ...totals, matchingRows }])
      .mockResolvedValueOnce([]);
    await expect(readImportedStock({ page: '99' })).resolves.toMatchObject({ page: pages, pages });
  });
});
