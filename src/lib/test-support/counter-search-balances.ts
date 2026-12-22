import { expect, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';

type Scope = { organizationId: string; branchId: string };
type StockTransaction = { $queryRaw: (query: Prisma.Sql) => Promise<unknown> };
type Balance = Scope & {
  inventoryLotId: string;
  stockLocationId: string;
  disposition: string;
  onHandUnits: number;
  sealedPacks: number;
};

/** Net stock rows for catalog tests. Hold arithmetic is exercised against PostgreSQL. */
export function counterSearchBalances(scope: Scope, balances: Balance[]) {
  const { organizationId, branchId } = scope;
  return {
    $transaction: vi.fn(async (run: (tx: StockTransaction) => Promise<unknown>) => {
      let branch = '';
      let reads = 0;
      const result = await run({
        async $queryRaw({ sql, values }) {
          if (sql.includes("current_setting('app.current_branch_id'")) {
            return [{ branchId: branch || null }];
          }
          if (sql.includes("set_config('app.current_branch_id'")) {
            expect(values).toEqual([branch ? '' : branchId]);
            branch = String(values[0]);
            return [];
          }
          expect(branch).toBe(branchId);
          expect(sql).toContain('FROM pharmacy_stock_balances');
          expect(sql).toContain('FROM pharmacy_supplier_claims');
          expect(sql).toContain('FROM pharmacy_restock_reservations');
          // Each source must be restricted to the same organization, branch and matched lots.
          const lotIds = values[2];
          if (!Array.isArray(lotIds) || !lotIds.length) throw new Error('Missing catalog lot IDs');
          const filter = [organizationId, branchId, lotIds];
          expect(values).toEqual([...filter, ...filter, ...filter]);
          reads++;
          return balances.filter(
            (row) =>
              row.organizationId === organizationId &&
              row.branchId === branchId &&
              lotIds.includes(row.inventoryLotId)
          );
        },
      });
      expect(reads).toBe(1);
      expect(branch).toBe('');
      return result;
    }),
  };
}
