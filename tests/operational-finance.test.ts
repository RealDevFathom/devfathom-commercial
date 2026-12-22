/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { TRPCContext } from '@/server/trpc';
import { operationalSummary, pharmacyFigures } from '@/server/routers/operational-finance';

const h = vi.hoisted(() => ({
  allowed: vi.fn(),
  ledger: vi.fn(),
  reached: vi.fn(),
  branches: vi.fn(),
  sales: vi.fn(),
  purchases: vi.fn(),
  active: vi.fn(),
  sql: vi.fn(),
}));
vi.mock('@/lib/abac', () => ({ can: h.allowed, subjectFromSession: (user: unknown) => user }));
vi.mock('@/lib/pharmacy/finance-access', () => ({ canReadPharmacyLedger: h.ledger }));
vi.mock('@/lib/pharmacy/finance-branch-reach', () => ({ reachedBranchIds: h.reached }));
vi.mock('@/server/routers/restaurant-reports', () => ({ availableReportBranches: h.branches }));
vi.mock('@/lib/restaurant/reports', () => ({
  readPaymentsReport: h.sales,
  readPurchasingReport: h.purchases,
}));

function ctx(vertical: string, enabledModules: string[], role = 'ADMIN') {
  return {
    organization: { id: 'a', vertical, timezone: 'UTC', currency: 'PKR' },
    entitlements: { organizationId: 'a', vertical, enabledModules },
    session: { user: { id: 'admin', organizationId: 'a', role } },
    db: { pharmacyBranch: { findMany: h.active }, $queryRaw: h.sql },
    requestMeta: { ip: null },
  } as unknown as TRPCContext;
}
const branches = [{ id: 'b1', name: 'Branch 1' }];
const pharmacy = ['finance', 'pharmacy-finance', 'pharmacy-reports'];
const restaurant = ['finance', 'restaurant-core', 'restaurant-pos', 'restaurant-purchasing'];

describe('operational figures in shared Finance', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.branches.mockResolvedValue({ branches });
    h.allowed.mockResolvedValue(true);
    h.ledger.mockResolvedValue(true);
    h.reached.mockResolvedValue(['b1']);
    h.active.mockResolvedValue(branches);
    h.sql.mockResolvedValue([]);
    h.sales.mockResolvedValue({
      freshness: { closedDayCount: 1, expectedDayCount: 3 },
      netSales: '90.00',
      refundTotal: '10.00',
      tenders: [{ tenderType: 'CARD', amount: '90.00' }],
      cashExpected: '0.00',
      cashCounted: '0.00',
      cashVariance: '0.00',
      cashCountCoverage: { status: 'INCOMPLETE' },
    });
    h.purchases.mockResolvedValue({ receivedSupplierSpend: '25.00', receiptCount: 1 });
  });

  it('requires workspace finance, administrative access and matching organizations', async () => {
    const other = ctx('PHARMACY', pharmacy);
    other.entitlements.organizationId = 'other';
    for (const input of [
      ctx('PHARMACY', pharmacy.slice(1)),
      ctx('PHARMACY', pharmacy, 'EMPLOYEE'),
      other,
    ])
      await expect(operationalSummary(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.ledger).not.toHaveBeenCalled();
  });

  it('stays independent for standalone Finance, unrelated verticals and denied source capabilities', async () => {
    h.allowed.mockResolvedValue(false);
    h.ledger.mockResolvedValue(false);
    for (const input of [
      ctx('RESTAURANT', ['finance']),
      ctx('PHARMACY', pharmacy.slice(0, 2)),
      ctx('HOSPITALITY', restaurant),
      ctx('FUTURE_FIXTURE', pharmacy),
      ctx('RESTAURANT', restaurant),
      ctx('PHARMACY', pharmacy),
    ])
      expect(await operationalSummary(input)).toBeNull();
    expect(h.branches).not.toHaveBeenCalled();
    expect(h.reached).not.toHaveBeenCalled();
    expect(h.sql).not.toHaveBeenCalled();
  });

  it('rejects an out-of-scope selection before reading either ledger', async () => {
    for (const input of [ctx('RESTAURANT', restaurant), ctx('PHARMACY', pharmacy)])
      await expect(operationalSummary(input, 'hidden')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    expect(h.sql).not.toHaveBeenCalled();
    expect(h.sales).not.toHaveBeenCalled();
    expect(h.purchases).not.toHaveBeenCalled();
  });

  it('uses closed sales and independent purchasing totals, withholding incomplete cash counts', async () => {
    const result = await operationalSummary(ctx('RESTAURANT', restaurant));
    expect(result?.coverage).toMatch(/1 of 3 business days closed.*incomplete/);
    expect(result?.figures.map((f) => f.label)).toEqual([
      'Net sales',
      'Refunds',
      'CARD payments',
      'Expected cash',
      'Goods received',
    ]);
    expect(result?.figures[0]).toMatchObject({ amount: '90.00', currency: 'PKR' });
    expect(h.sales).toHaveBeenCalledWith(expect.anything(), {
      branchIds: ['b1'],
      from: result?.from,
      to: result?.to,
    });
    expect(result?.href).toContain('/restaurant/reports?branch=b1');
  });

  it('allows purchasing alone without reading sales', async () => {
    h.allowed.mockImplementation((_user, action) => action === 'reports:operational');
    const result = await operationalSummary(ctx('RESTAURANT', restaurant));
    expect(result?.figures).toEqual([
      { label: 'Goods received', amount: '25.00', currency: 'PKR' },
    ]);
    expect(h.sales).not.toHaveBeenCalled();
  });

  it('restricts active pharmacy branches by actor, organization and reach', async () => {
    const result = await operationalSummary(ctx('PHARMACY', pharmacy));
    expect(h.reached).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'a',
      actorId: 'admin',
    });
    expect(h.active).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'a', active: true, id: { in: ['b1'] } } })
    );
    expect(h.sql.mock.calls[0][0].values.slice(0, 2)).toEqual(['a', 'b1']);
    expect(result?.figures).toEqual([]);
  });

  it.runIf(
    process.env.TEST_DATABASE_URL && process.env.DATABASE_URL === process.env.TEST_DATABASE_URL
  )(
    'reads posted branch lines once, including a reversed posting, without writing workspace income',
    async () => {
      const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
      const id = 'finance_summary_' + randomUUID();
      const rollback = new Error('rollback fixture');
      await expect(
        withTenantDb(id, async (db) => {
          await db.organization.create({
            data: { id, slug: id, displayName: id, legalName: id, vertical: 'PHARMACY' },
          });
          const actor = ctx('PHARMACY', pharmacy);
          actor.organization!.id = id;
          actor.entitlements.organizationId = id;
          actor.session!.user.organizationId = id;
          h.sql.mockImplementation((query) => db.$queryRaw(query));
          const post = async (
            branchId: string,
            currency: 'PKR' | 'USD',
            amountMinor: number,
            reversesEntryId?: string
          ) => {
            const entryId = randomUUID();
            await db.financeJournalEntry.create({
              data: {
                id: entryId,
                organizationId: id,
                sourceKind: 'PHARMACY_TENDER',
                sourceId: entryId,
                idempotencyKey: entryId,
                actorId: id,
                description: 'test receipt',
                occurredAt: new Date(),
                currency,
                reversesEntryId,
                reversalReason: reversesEntryId ? 'Test reversal' : undefined,
                lines: {
                  create: [
                    {
                      accountCode: 'CASH',
                      side: reversesEntryId ? 'CREDIT' : 'DEBIT',
                      amountMinor,
                      branchId,
                    },
                    {
                      accountCode: 'SALES_CLEARING',
                      side: reversesEntryId ? 'DEBIT' : 'CREDIT',
                      amountMinor,
                      branchId,
                    },
                  ],
                },
              },
            });
            return entryId;
          };
          const prior = await post('b1', 'PKR', 1100);
          await post('b1', 'PKR', 1100, prior);
          await post('b1', 'USD', 302);
          await post('another', 'USD', 5000);
          for (let count = 0; count < 2; count++) {
            const result = await operationalSummary(actor);
            expect(
              result?.figures.filter((row) => row.label === 'Net cash and bank movement')
            ).toEqual([
              { label: 'Net cash and bank movement', amount: '0.00', currency: 'PKR' },
              { label: 'Net cash and bank movement', amount: '3.02', currency: 'USD' },
            ]);
          }
          expect(await db.transaction.count()).toBe(0);
          throw rollback;
        })
      ).rejects.toBe(rollback);
    }
  );

  it('keeps currencies separate and preserves signed reversals and discounts in minor units', () => {
    const row = {
      currency: 'PKR',
      accountCode: 'SALES_REVENUE',
      debit: BigInt(100),
      credit: BigInt(900),
      purchases: BigInt(0),
      payments: BigInt(0),
    };
    const figures = pharmacyFigures([
      row,
      { ...row, accountCode: 'SALES_DISCOUNT', credit: BigInt(0) },
      { ...row, currency: 'USD', credit: BigInt(0) },
    ]);
    expect(figures.filter((f) => f.label === 'Net revenue')).toEqual([
      { currency: 'PKR', amount: '7.00', label: 'Net revenue' },
      { currency: 'USD', amount: '-1.00', label: 'Net revenue' },
    ]);
  });
});
