import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';

import { originalCount, readImportedStock, type ImportedStockQuery } from './imported-stock';

const { can, createTRPCContext, resolveTenantActor } = vi.hoisted(() => ({
  can: vi.fn(async () => true),
  createTRPCContext: vi.fn(),
  resolveTenantActor: vi.fn(),
}));

vi.mock('@/lib/abac', () => ({ can, subjectFromSession: (user: unknown) => user }));

vi.mock('@/server/trpc', () => ({ createTRPCContext }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor }));
vi.mock('@/lib/tenancy/scoped-db', () => ({}));

const firstBusiness = 'synthetic-u14-business-a';
const secondBusiness = 'synthetic-u14-business-b';
const maxPaisa = Number.MAX_SAFE_INTEGER;
const zeroTotals = { importedRows: 0, reportedStockRows: 0, matchingRows: 0 };

function useBusiness(organizationId = firstBusiness) {
  const organization = Object.freeze({ id: organizationId });
  const user = Object.freeze({ id: 'synthetic-u14-user', organizationId, status: 'ACTIVE' });
  const session = Object.freeze({ user });
  const actor = Object.freeze({ organization, session, support: null });
  const queryRaw = vi.fn<(sql: Prisma.Sql) => Promise<unknown>>();
  const context = Object.freeze({
    organization,
    session,
    entitlements: Object.freeze({
      organizationId,
      enabledModules: Object.freeze(['pharmacy-inventory']),
    }),
    requestMeta: Object.freeze({ ip: '203.0.113.7' }),
    db: Object.freeze({ $queryRaw: queryRaw }),
  });

  resolveTenantActor.mockResolvedValue(actor);
  createTRPCContext.mockResolvedValue(context);
  return { actor, context, queryRaw };
}

function sourceRow(rowNumber: number) {
  return {
    id: `synthetic-u14-row-${rowNumber}`,
    sourceId: 'synthetic-u14-source',
    batchId: 'synthetic-u14-batch',
    rowNumber,
    productName: 'Synthetic compound',
    originalQty: '-.5000',
    originalPackQty: ' +2.12500 ',
    originalPackUnits: 'unmapped unit',
  };
}

beforeEach(() => {
  createTRPCContext.mockReset();
  resolveTenantActor.mockReset();
});

describe('originalCount', () => {
  it.each<[string, unknown, string | null]>([
    ['an empty string', '', null],
    ['only whitespace', ' \t\n ', null],
    ['null', null, null],
    ['undefined', undefined, null],
    ['a negative fraction and its trailing zeros', ' -0.12500 ', ' -0.12500 '],
    ['a signed fraction without a leading zero', '+.00700', '+.00700'],
    ['a nonnumeric unit', 'unmapped unit', null],
    ['numeric-looking text with a unit suffix', '2.5 cartons', null],
    ['exponent notation', '1e3', null],
    ['a decimal separator without digits', '.', null],
    [
      'paisa-sized decimal text below the safe integer limit',
      `${maxPaisa - 1}.00`,
      '9007199254740990.00',
    ],
    ['paisa-sized decimal text at the safe integer limit', `${maxPaisa}.01`, '9007199254740991.01'],
    ['a number at the safe integer limit, not original source text', maxPaisa, null],
    ['a frozen object with numeric text', Object.freeze({ value: '2.5' }), null],
    ['a frozen array with numeric text', Object.freeze(['2.5']), null],
  ])('handles %s without changing the input', (_case, input, expected) => {
    const before = structuredClone(input);
    expect(originalCount(input)).toBe(expected);
    expect(input).toStrictEqual(before);
  });
});

describe('readImportedStock', () => {
  it('J23: reads nothing for a member without the inventory capability', async () => {
    const { queryRaw } = useBusiness();
    can.mockResolvedValueOnce(false);
    await expect(readImportedStock({})).resolves.toBeNull();
    expect(can).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationId: firstBusiness }),
      'pharmacy:inventory',
      undefined,
      expect.anything()
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    query: ImportedStockQuery;
    matchingRows: number;
    search: string;
    page: number;
    pages: number;
    offset: number;
  }>([
    {
      name: 'empty input and empty results',
      query: {},
      matchingRows: 0,
      search: '',
      page: 1,
      pages: 1,
      offset: 0,
    },
    {
      name: 'explicit undefined fields',
      query: { q: undefined, page: undefined },
      matchingRows: 50,
      search: '',
      page: 1,
      pages: 1,
      offset: 0,
    },
    {
      name: 'repeated query parameters',
      query: { q: ['one', 'two'], page: ['2', '3'] },
      matchingRows: 51,
      search: '',
      page: 1,
      pages: 2,
      offset: 0,
    },
    {
      name: 'trimmed literal search and page two',
      query: { q: '  Compound_50%  ', page: '2' },
      matchingRows: 51,
      search: 'Compound_50%',
      page: 2,
      pages: 2,
      offset: 50,
    },
    {
      name: 'long search and a page beyond the end',
      query: { q: ` ${'x'.repeat(161)} `, page: '999999999' },
      matchingRows: 101,
      search: 'x'.repeat(160),
      page: 3,
      pages: 3,
      offset: 100,
    },
    {
      name: 'a fractional page',
      query: { q: '', page: '1.5' },
      matchingRows: 75,
      search: '',
      page: 1,
      pages: 2,
      offset: 0,
    },
    {
      name: 'a negative page',
      query: { page: '-2' },
      matchingRows: 75,
      search: '',
      page: 1,
      pages: 2,
      offset: 0,
    },
  ])(
    'normalizes $name without mutating the query',
    async ({ query, matchingRows, search, page, pages, offset }) => {
      const { queryRaw } = useBusiness();
      const before = structuredClone(query);
      if (Array.isArray(query.q)) Object.freeze(query.q);
      if (Array.isArray(query.page)) Object.freeze(query.page);
      Object.freeze(query);
      const totals = Object.freeze({ ...zeroTotals, importedRows: matchingRows, matchingRows });
      const rows = Object.freeze(matchingRows ? [Object.freeze(sourceRow(offset + 1))] : []);
      queryRaw.mockResolvedValueOnce(Object.freeze([totals])).mockResolvedValueOnce(rows);

      expect(await readImportedStock(query)).toStrictEqual({
        ...totals,
        search,
        page,
        pages,
        pageSize: 50,
        rows: rows.map((row) => ({ ...row, originalPackUnits: null })),
      });
      expect(query).toStrictEqual(before);
      expect(queryRaw).toHaveBeenCalledTimes(2);
      const [[count], [select]] = queryRaw.mock.calls;
      for (const statement of [count, select]) {
        const searchPosition = statement.text.match(/strpos\([^\n]+lower\(\$(\d+)\)\) > 0/)?.[1];
        expect(statement.values[Number(searchPosition) - 1]).toBe(search);
      }
      expect(select.values.slice(-3)).toEqual([search, 50, offset]);
    }
  );

  it.each([
    {
      label: 'two duplicate source lines',
      rows: [sourceRow(4), sourceRow(5)],
      expectedUnits: [null, null],
    },
    {
      label: 'a row with missing product and quantity data',
      rows: [
        {
          ...sourceRow(6),
          productName: null,
          originalQty: null,
          originalPackQty: null,
          originalPackUnits: null,
        },
      ],
      expectedUnits: [null],
    },
    {
      label: 'a row with numeric pack units',
      rows: [{ ...sourceRow(7), originalPackUnits: ' 12.00 ' }],
      expectedUnits: [' 12.00 '],
    },
  ])(
    'preserves reference identity and exact decimal text for $label',
    async ({ rows, expectedUnits }) => {
      const { queryRaw } = useBusiness();
      const before = structuredClone(rows);
      rows.forEach((row) => Object.freeze(row));
      Object.freeze(rows);
      queryRaw
        .mockResolvedValueOnce([
          {
            importedRows: rows.length,
            reportedStockRows: 0,
            matchingRows: rows.length,
          },
        ])
        .mockResolvedValueOnce(rows);

      const result = await readImportedStock(Object.freeze({}));
      expect(result?.rows).toStrictEqual(
        before.map((row, index) => ({ ...row, originalPackUnits: expectedUnits[index] }))
      );
      expect(result?.rows).not.toBe(rows);
      result?.rows.forEach((row, index) => expect(row).not.toBe(rows[index]));
      expect(rows).toStrictEqual(before);
    }
  );

  it.each([
    { expiryDate: '2000-01-01', amountPaisa: maxPaisa - 1 },
    { expiryDate: '2000-02-29', amountPaisa: maxPaisa },
  ])(
    'selects only stock references from a source with expiry $expiryDate and $amountPaisa paisa',
    async ({ expiryDate, amountPaisa }) => {
      const { queryRaw } = useBusiness();
      const source = Object.freeze({
        expiryDate,
        rawPayload: Object.freeze({
          QTY: '+2.12500',
          PackQty: '1.00',
          PackUnits: '12',
          amountPaisa,
        }),
      });
      const projected = Object.freeze({
        ...sourceRow(8),
        originalQty: source.rawPayload.QTY,
        originalPackQty: source.rawPayload.PackQty,
        originalPackUnits: source.rawPayload.PackUnits,
      });
      queryRaw
        .mockResolvedValueOnce([{ importedRows: 1, reportedStockRows: 1, matchingRows: 1 }])
        .mockResolvedValueOnce(Object.freeze([projected]));

      expect(await readImportedStock({})).toMatchObject({
        reportedStockRows: 1,
        rows: [projected],
      });
      const [[count], [select]] = queryRaw.mock.calls;
      // Raw expiry and money are out of scope. They must neither filter references nor be projected.
      for (const statement of [count, select]) {
        expect(statement.text).not.toMatch(/expiry|amountPaisa|price|cost|mrp|current_date|now\(/i);
      }
      expect(
        select.text
          .split(/\bFROM\b/i)[0]
          .replace(/\s+/g, ' ')
          .trim()
      ).toBe(
        'SELECT r.id, b."sourceId", r."batchId", r."rowNumber", r."productName", ' +
          'CASE WHEN jsonb_typeof(r."rawPayload"->\'QTY\') = \'string\' THEN r."rawPayload"->>\'QTY\' END AS "originalQty", ' +
          'CASE WHEN jsonb_typeof(r."rawPayload"->\'PackQty\') = \'string\' THEN r."rawPayload"->>\'PackQty\' END AS "originalPackQty", ' +
          'CASE WHEN jsonb_typeof(r."rawPayload"->\'PackUnits\') = \'string\' THEN r."rawPayload"->>\'PackUnits\' END AS "originalPackUnits"'
      );
    }
  );

  it('counts reported stock without a character set that a SQL_ASCII database would read byte by byte', async () => {
    const { queryRaw } = useBusiness();
    queryRaw.mockResolvedValueOnce([zeroTotals]).mockResolvedValueOnce([]);

    await readImportedStock({});

    const [[count]] = queryRaw.mock.calls;
    expect(count.text).not.toMatch(/btrim|ltrim|rtrim/i);
    const pattern = count.values.find(
      (value): value is string => typeof value === 'string' && value.startsWith('^(?:')
    );
    expect(pattern).toBeDefined();
    // Every multi-byte space is a whole alternative, never a member of a [...] class.
    const classes = [...pattern!.matchAll(/\[[^\]]*\]/g)].map((match) => match[0]);
    expect(classes.join('')).toMatch(/^[\x00-\x7f]*$/);
    expect(pattern).toContain('|\u00a0|');
    expect(pattern).not.toContain('\u0085');
    expect(pattern).not.toContain('[+-]');
  });

  it.each([
    [firstBusiness, secondBusiness],
    [secondBusiness, firstBusiness],
  ])(
    'binds the actor business %s in both statements',
    async (organizationId, otherOrganizationId) => {
      const { actor, queryRaw } = useBusiness(organizationId);
      queryRaw.mockResolvedValueOnce([zeroTotals]).mockResolvedValueOnce([]);

      await expect(readImportedStock({ q: 'synthetic compound' })).resolves.not.toBeNull();
      expect(createTRPCContext).toHaveBeenCalledExactlyOnceWith(actor);
      expect(queryRaw).toHaveBeenCalledTimes(2);
      for (const [statement] of queryRaw.mock.calls) {
        const tenantPositions = statement.text
          .match(/r\."organizationId" = \$(\d+)\s+AND b\."organizationId" = \$(\d+)/)
          ?.slice(1);
        expect(tenantPositions?.map((position) => statement.values[Number(position) - 1])).toEqual([
          organizationId,
          organizationId,
        ]);
        expect(statement.values).not.toContain(otherOrganizationId);
      }
    }
  );

  it.each([null, undefined])(
    'refuses an absent actor (%s) before creating a context',
    async (actor) => {
      const { queryRaw } = useBusiness();
      resolveTenantActor.mockResolvedValue(actor);
      await expect(readImportedStock({})).resolves.toBeNull();
      expect(createTRPCContext).not.toHaveBeenCalled();
      expect(queryRaw).not.toHaveBeenCalled();
    }
  );

  it.each(['actor', 'context', 'session', 'entitlements', 'license'] as const)(
    'refuses a mismatched or unavailable %s before querying',
    async (layer) => {
      const { actor, context, queryRaw } = useBusiness();
      const otherOrganization = { id: secondBusiness };
      const otherSession = { user: { ...actor.session.user, organizationId: secondBusiness } };
      if (layer === 'actor')
        resolveTenantActor.mockResolvedValue({ ...actor, session: otherSession });
      if (layer === 'context')
        createTRPCContext.mockResolvedValue({ ...context, organization: otherOrganization });
      if (layer === 'session')
        createTRPCContext.mockResolvedValue({ ...context, session: otherSession });
      if (layer === 'entitlements')
        createTRPCContext.mockResolvedValue({
          ...context,
          entitlements: { ...context.entitlements, organizationId: secondBusiness },
        });
      if (layer === 'license')
        createTRPCContext.mockResolvedValue({
          ...context,
          entitlements: { ...context.entitlements, enabledModules: [] },
        });

      await expect(readImportedStock({})).resolves.toBeNull();
      expect(queryRaw).not.toHaveBeenCalled();
    }
  );
});
