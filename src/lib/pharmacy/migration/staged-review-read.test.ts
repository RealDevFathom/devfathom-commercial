import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  assertReviewBranch,
  listStagedMedicines,
  reviewBatchInput,
  reviewListInput,
  reviewScopeInput,
  stagedMedicineDetail,
} from './staged-review-read';

const org = 'synthetic-org';
const input = { branchId: 'branch-a', sourceId: 'source-a', batchId: 'batch-a' };
const base = { organizationId: org, batchId: input.batchId, targetModelKey: 'med.product' };
const hash = 'a'.repeat(64);
const batch = {
  id: input.batchId,
  label: 'Synthetic',
  status: 'PROFILED',
  profilerVersion: 'manual-columns/test',
  quantityUnit: 'PACKS',
  quantityColumn: 'Qty',
  source: { id: input.sourceId, contentHash: hash, fileName: 'synthetic.csv' },
};
const row = {
  id: 'row-1',
  sourceKey: `sha256:${hash}:row:2`,
  rowNumber: 2,
  productName: ' Synthetic   medicine ',
  packLabel: '10 tabs',
  packFactor: BigInt(10),
  quantityCanonical: BigInt(30),
  batchNumber: 'S-001',
  expiryDate: new Date('2028-02-29T00:00:00.000Z'),
  rawPayload: { __source_sha256: hash, __source_row: '2', Qty: '3', saleprice: '001.20' },
  exceptions: [{ bucket: 'MISSING_MRP', status: 'OPEN', severity: 'BLOCKING' }],
};

function mockDb(total = 1) {
  const calls = {
    pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ id: input.branchId }) },
    pharmacyMigrationBatch: { findFirst: vi.fn().mockResolvedValue(batch) },
    pharmacyMigrationRow: {
      count: vi.fn().mockResolvedValueOnce(total).mockResolvedValueOnce(26),
      findMany: vi.fn().mockResolvedValue([row]),
      findFirst: vi.fn().mockResolvedValue(row),
    },
    pharmacyStagedMedicineLink: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    pharmacyMigrationException: {
      groupBy: vi.fn().mockResolvedValue([{ bucket: 'MISSING_MRP', _count: { _all: 2 } }]),
    },
  };
  return { calls, db: calls as unknown as ScopedDb };
}

describe('staged review input', () => {
  it('trims identifiers and search text, and defaults page and filter', () => {
    expect(reviewListInput.parse({ branchId: ' b ', sourceId: ' s ', batchId: ' a ' })).toEqual({
      branchId: 'b',
      sourceId: 's',
      batchId: 'a',
      query: '',
      page: 1,
      filter: 'all',
    });
    expect(reviewListInput.parse({ ...input, query: '  Synthetic  ' }).query).toBe('Synthetic');
  });

  it('accepts maximum identifier lengths, query length and page', () => {
    const id = 'a'.repeat(128);
    const query = 'q'.repeat(120);
    const value = { branchId: id, sourceId: id, batchId: id, query, page: 10000 };
    expect(reviewListInput.parse(value)).toMatchObject(value);
  });

  it.each(['branchId', 'sourceId', 'batchId'] as const)('rejects blank or oversized %s', (key) => {
    for (const value of ['', ' ', 'x'.repeat(129)]) {
      expect(reviewBatchInput.safeParse({ ...input, [key]: value }).success).toBe(false);
    }
  });

  it.each([0, -1, 1.5, 10001, '2', Infinity, NaN])('refuses invalid page %j', (page) => {
    expect(reviewListInput.safeParse({ ...input, page }).success).toBe(false);
  });

  it.each([{ query: 'x'.repeat(121) }, { filter: 'unknown' }, { organizationId: org }])(
    'refuses invalid or extra list input %j',
    (extra) => expect(reviewListInput.safeParse({ ...input, ...extra }).success).toBe(false)
  );

  it('does not allow caller-supplied organization scope', () => {
    expect(
      reviewScopeInput.safeParse({ branchId: input.branchId, organizationId: org }).success
    ).toBe(false);
    expect(reviewBatchInput.safeParse({ ...input, organizationId: org }).success).toBe(false);
  });
});

describe('staged review queries', () => {
  it('requires an active branch belonging to the supplied organization', async () => {
    const { db, calls } = mockDb();
    await expect(assertReviewBranch(db, org, input.branchId)).resolves.toBeUndefined();
    expect(calls.pharmacyBranch.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: input.branchId, organizationId: org, active: true },
      select: { id: true },
    });
  });

  it('refuses list and detail before reading the source if branch validation fails', async () => {
    const { db, calls } = mockDb();
    calls.pharmacyBranch.findFirst.mockResolvedValue(null);
    const refused = { code: 'FORBIDDEN', message: 'Choose an active branch in this workspace.' };
    await expect(listStagedMedicines(db, org, reviewListInput.parse(input))).rejects.toMatchObject(
      refused
    );
    await expect(stagedMedicineDetail(db, org, { ...input, rowId: row.id })).rejects.toMatchObject(
      refused
    );
    expect(calls.pharmacyMigrationBatch.findFirst).not.toHaveBeenCalled();
  });

  it('refuses list and detail when no batch matches source and workspace', async () => {
    const { db, calls } = mockDb();
    calls.pharmacyMigrationBatch.findFirst.mockResolvedValue(null);
    const refused = { code: 'NOT_FOUND', message: 'Source and batch not found in this workspace.' };
    await expect(listStagedMedicines(db, org, reviewListInput.parse(input))).rejects.toMatchObject(
      refused
    );
    await expect(stagedMedicineDetail(db, org, { ...input, rowId: row.id })).rejects.toMatchObject(
      refused
    );
    expect(calls.pharmacyMigrationBatch.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: org,
          source: { organizationId: org },
          id: input.batchId,
          sourceId: input.sourceId,
        },
      })
    );
    expect(calls.pharmacyMigrationRow.findFirst).not.toHaveBeenCalled();
    expect(calls.pharmacyMigrationRow.findMany).not.toHaveBeenCalled();
  });

  it.each([
    { page: 1, query: undefined },
    { page: 2, query: '   ' },
  ])('uses one batch count for unfiltered page $page', async ({ page, query }) => {
    const { db, calls } = mockDb(26);
    const result = await listStagedMedicines(
      db,
      org,
      reviewListInput.parse({ ...input, page, query })
    );

    expect(calls.pharmacyMigrationRow.count).toHaveBeenCalledExactlyOnceWith({ where: base });
    expect(calls.pharmacyStagedMedicineLink.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: org, outcome: 'NOT_CREATED', sourceKey: { in: [row.sourceKey] } },
      select: { sourceKey: true, notCreatedReason: true },
    });
    expect(result).toMatchObject({
      total: 26,
      candidateCount: 26,
      page,
      rows: [{ id: row.id, notCreatedReason: null }],
    });
  });

  it('separates filtered totals, batch totals and open exception counts and preserves source evidence', async () => {
    const { db, calls } = mockDb();
    calls.pharmacyStagedMedicineLink.findMany.mockResolvedValue([
      { sourceKey: row.sourceKey, notCreatedReason: 'Synthetic reason' },
    ]);
    const result = await listStagedMedicines(
      db,
      org,
      reviewListInput.parse({
        ...input,
        page: 2,
        query: '00A',
      })
    );
    const where = {
      ...base,
      OR: [
        { productName: { contains: '00A', mode: 'insensitive' } },
        { sourceKey: { contains: '00A', mode: 'insensitive' } },
        { rawPayload: { path: ['aliasname'], string_contains: '00A' } },
        { rawPayload: { path: ['Name'], string_contains: '00A', mode: 'insensitive' } },
      ],
    };
    expect(calls.pharmacyMigrationRow.count).toHaveBeenCalledTimes(2);
    expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(1, { where });
    expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(2, { where: base });
    expect(calls.pharmacyMigrationRow.findMany).toHaveBeenCalledExactlyOnceWith({
      where,
      skip: 25,
      take: 25,
      orderBy: [{ rowNumber: 'asc' }, { id: 'asc' }],
      include: {
        exceptions: {
          where: { organizationId: org },
          select: { bucket: true, status: true, severity: true },
        },
      },
    });
    expect(calls.pharmacyMigrationException.groupBy).toHaveBeenCalledExactlyOnceWith({
      by: ['bucket'],
      where: { organizationId: org, batchId: batch.id, status: 'OPEN' },
      _count: { _all: true },
    });
    expect(result).toMatchObject({
      batch,
      total: 1,
      candidateCount: 26,
      page: 2,
      pageSize: 25,
      exceptions: [{ bucket: 'MISSING_MRP', count: 2, workflow: 'Verified price' }],
      rows: [
        {
          id: row.id,
          sourceId: input.sourceId,
          batchId: batch.id,
          sourceKey: row.sourceKey,
          lineage: 'Source lineage matches',
          normalizedNamePreview: 'Synthetic medicine',
          references: { saleprice: '001.20' },
          expiryLabel: '2028-02-29',
          batchLabel: 'S-001',
          notCreatedReason: 'Synthetic reason',
          sellable: false,
          verified: false,
          quantityReview: { unit: 'PACKS', packs: '3', units: '30', unitsPerPack: '10' },
        },
      ],
    });
  });

  it.each([
    ['stock', ['MISSING_BATCH', 'MISSING_EXPIRY', 'EXPIRED_STOCK']],
    ['price', ['MISSING_MRP']],
  ] as const)('queries only open %s exceptions', async (filter, buckets) => {
    const { db, calls } = mockDb();
    await listStagedMedicines(db, org, reviewListInput.parse({ ...input, filter }));
    expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(1, {
      where: {
        ...base,
        exceptions: { some: { organizationId: org, status: 'OPEN', bucket: { in: buckets } } },
      },
    });
  });

  it('recognizes both collision sources and combines them with search', async () => {
    const { db, calls } = mockDb();
    await listStagedMedicines(
      db,
      org,
      reviewListInput.parse({ ...input, query: 'abc', filter: 'collision' })
    );
    expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(1, {
      where: {
        ...base,
        OR: expect.arrayContaining([{ productName: { contains: 'abc', mode: 'insensitive' } }]),
        AND: [
          {
            OR: [
              { exceptions: { some: { organizationId: org, bucket: 'DUPLICATE_PRODUCT' } } },
              {
                rawPayload: {
                  path: ['__review_flags'],
                  string_contains: 'NORMALIZED_NAME_COLLISION_NO_MERGE',
                },
              },
            ],
          },
        ],
      },
    });
  });

  it.each([
    ['not-created', { outcome: 'NOT_CREATED' }],
    [
      'codes-not-added',
      { OR: [{ aliasesNotAdded: { isEmpty: false } }, { barcodeAttached: false }] },
    ],
  ] as const)(
    'restricts %s to source keys linked to the requested batch',
    async (filter, criterion) => {
      const { db, calls } = mockDb();
      calls.pharmacyStagedMedicineLink.findMany.mockResolvedValueOnce([
        { sourceKey: row.sourceKey },
      ]);
      await listStagedMedicines(db, org, reviewListInput.parse({ ...input, filter }));
      expect(calls.pharmacyStagedMedicineLink.findMany).toHaveBeenNthCalledWith(1, {
        where: { organizationId: org, batchId: batch.id, ...criterion },
        select: { sourceKey: true },
      });
      expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(1, {
        where: { ...base, sourceKey: { in: [row.sourceKey] } },
      });
    }
  );

  it.each(['stock', 'price', 'collision', 'not-created', 'codes-not-added'] as const)(
    'keeps both counts and skips refusal enrichment on an empty %s page',
    async (filter) => {
      const { db, calls } = mockDb();
      calls.pharmacyMigrationRow.findMany.mockResolvedValue([]);
      calls.pharmacyStagedMedicineLink.findMany.mockResolvedValue([{ sourceKey: row.sourceKey }]);
      const result = await listStagedMedicines(
        db,
        org,
        reviewListInput.parse({ ...input, filter, page: 2 })
      );

      expect(calls.pharmacyMigrationRow.count).toHaveBeenCalledTimes(2);
      expect(calls.pharmacyMigrationRow.count).not.toHaveBeenNthCalledWith(1, { where: base });
      expect(calls.pharmacyMigrationRow.count).toHaveBeenNthCalledWith(2, { where: base });
      const selectsKeys = filter === 'not-created' || filter === 'codes-not-added';
      expect(calls.pharmacyStagedMedicineLink.findMany).toHaveBeenCalledTimes(selectsKeys ? 1 : 0);
      expect(result).toEqual({
        batch,
        total: 1,
        candidateCount: 26,
        page: 2,
        pageSize: 25,
        exceptions: [{ bucket: 'MISSING_MRP', count: 2, workflow: 'Verified price' }],
        rows: [],
      });
    }
  );

  it('returns an empty page at the maximum offset without changing the candidate total', async () => {
    const { db, calls } = mockDb(26);
    calls.pharmacyMigrationRow.findMany.mockResolvedValue([]);
    const result = await listStagedMedicines(
      db,
      org,
      reviewListInput.parse({ ...input, page: 10000 })
    );
    expect(calls.pharmacyMigrationRow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 249975, take: 25 })
    );
    expect(calls.pharmacyMigrationRow.count).toHaveBeenCalledExactlyOnceWith({ where: base });
    expect(calls.pharmacyStagedMedicineLink.findMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      total: 26,
      candidateCount: 26,
      page: 10000,
      exceptions: [{ bucket: 'MISSING_MRP', count: 2, workflow: 'Verified price' }],
      rows: [],
    });
  });

  it('refuses missing or mismatched rows without looking up a catalogue link', async () => {
    const { db, calls } = mockDb();
    calls.pharmacyMigrationRow.findFirst.mockResolvedValue(null);
    await expect(
      stagedMedicineDetail(db, org, { ...input, rowId: 'outside' })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Candidate not found in this batch.',
    });
    expect(calls.pharmacyMigrationRow.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...base, id: 'outside' },
      })
    );
    expect(calls.pharmacyStagedMedicineLink.findFirst).not.toHaveBeenCalled();
  });

  it('returns a linked outcome for the same organization and source key, or null when absent', async () => {
    const { db, calls } = mockDb();
    const detailInput = { ...input, rowId: row.id };
    expect((await stagedMedicineDetail(db, org, detailInput)).catalogueMedicine).toBeNull();
    const link = {
      medicineId: 'synthetic-medicine',
      mrpMinor: 0,
      outcome: 'CREATED',
      aliasesNotAdded: [],
    };
    calls.pharmacyStagedMedicineLink.findFirst.mockResolvedValue(link);
    expect(await stagedMedicineDetail(db, org, detailInput)).toMatchObject({
      id: row.id,
      sourceId: input.sourceId,
      catalogueMedicine: link,
    });
    expect(calls.pharmacyStagedMedicineLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: org, sourceKey: row.sourceKey },
      })
    );
  });
});
