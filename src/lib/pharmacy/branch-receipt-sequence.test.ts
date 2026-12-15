import { describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { allocateBranchReceiptNumbers, branchReceiptNumberTaken } from './branch-receipt-sequence';

const scope = { organizationId: 'synthetic-org', branchId: 'synthetic-branch' };

function database() {
  const query = vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>();
  const lock = vi.fn<(sql: TemplateStringsArray, key: string) => Promise<number>>();
  lock.mockResolvedValue(0);
  return { db: { $queryRaw: query, $executeRaw: lock } as unknown as ScopedDb, query, lock };
}

describe('allocateBranchReceiptNumbers', () => {
  it.each([1, 1000])(
    'binds scope and count for a draw of %i and returns the first number',
    async (count) => {
      const { db, query, lock } = database();
      query.mockResolvedValueOnce([{ receipt_number: 41 }]);
      await expect(allocateBranchReceiptNumbers(db, scope, count)).resolves.toBe(41);
      expect(query).toHaveBeenCalledTimes(1);
      const [sql] = query.mock.calls[0];
      expect(sql.sql).toMatch(
        /pharmacy_allocate_branch_receipt_numbers\(\s*\?::text, \?::text, \?::integer\s*\)/
      );
      expect(sql.values).toEqual([scope.organizationId, scope.branchId, count]);
      expect(lock).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1])('propagates the allocator refusal for count %i', async (count) => {
    const { db, query } = database();
    const refusal = new Error('RECEIPT_ALLOCATION_INVALID');
    query.mockRejectedValueOnce(refusal);
    await expect(allocateBranchReceiptNumbers(db, scope, count)).rejects.toBe(refusal);
  });
});

describe('branchReceiptNumberTaken', () => {
  it.each([
    { receipt: 1, rows: [{ taken: true }], expected: true },
    { receipt: 0, rows: [{ taken: false }], expected: false },
    { receipt: -1, rows: [{ taken: false }], expected: false },
    { receipt: 2147483647, rows: [], expected: false },
  ])(
    'returns $expected for receipt $receipt after locking the scope',
    async ({ receipt, rows, expected }) => {
      const { db, query, lock } = database();
      query.mockResolvedValueOnce(rows);
      await expect(branchReceiptNumberTaken(db, scope, receipt)).resolves.toBe(expected);
      expect(lock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        'pharmacy-receipt-number:synthetic-org:synthetic-branch'
      );
      expect(lock.mock.calls[0][0].join('?')).toContain(
        'pg_advisory_xact_lock(hashtextextended(?, 0))'
      );
      expect(lock).toHaveBeenCalledBefore(query);
      expect(query).toHaveBeenCalledTimes(1);
      const [sql] = query.mock.calls[0];
      expect(sql.sql).toMatch(
        /"organizationId" = \?\s+AND "branchId" = \?\s+AND "receiptNumber" = \?::integer/
      );
      expect(sql.values).toEqual([scope.organizationId, scope.branchId, receipt]);
    }
  );

  it('refuses to check without the advisory lock', async () => {
    const { db, query, lock } = database();
    const refusal = new Error('Synthetic lock error');
    lock.mockRejectedValueOnce(refusal);
    await expect(branchReceiptNumberTaken(db, scope, 1)).rejects.toBe(refusal);
    expect(query).not.toHaveBeenCalled();
  });

  it('propagates lookup errors instead of treating them as availability', async () => {
    const { db, query } = database();
    const refusal = new Error('Synthetic receipt lookup error');
    query.mockRejectedValueOnce(refusal);
    await expect(branchReceiptNumberTaken(db, scope, 1)).rejects.toBe(refusal);
  });
});
