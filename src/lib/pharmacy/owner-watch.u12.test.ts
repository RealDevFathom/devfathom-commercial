import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { ApAgingRow, ApAgingTotals, ApAgingView } from './accounts/ap-aging';
import { readApAging } from './accounts/ap-aging';
import { countOutstandingCardAttempts } from './card-terminal/open-attempts';
import { listKhataLedger, type KhataLedgerRow } from './family-khata';
import type { DashboardPeriod } from './owner-trading';
import { readCustomerPosition, readOpenWork, readSupplierPosition } from './owner-watch';
import { readKhataAgingMinor } from './reports';
import { roleDashboard } from './stock-signals-operations';
import { countLegacySupplierDispatches } from './supplier-returns-operations';

vi.mock('./accounts/ap-aging', () => ({ readApAging: vi.fn() }));
vi.mock('./card-terminal/open-attempts', () => ({ countOutstandingCardAttempts: vi.fn() }));
vi.mock('./family-khata', () => ({ listKhataLedger: vi.fn() }));
vi.mock('./reports', async (load) => ({
  ...(await load<typeof import('./reports')>()),
  readKhataAgingMinor: vi.fn(),
}));
vi.mock('./stock-signals-operations', () => ({ roleDashboard: vi.fn() }));
vi.mock('./supplier-returns-operations', () => ({ countLegacySupplierDispatches: vi.fn() }));

const scope = Object.freeze({ organizationId: 'org-u12', actorId: 'actor-u12' });
const friday = '2026-10-09';
const sunday = '2026-10-11';
const monday = '2026-10-12';
const at = new Date('2026-10-11T22:00:00Z');
const maxPaisa = Number.MAX_SAFE_INTEGER;

function freezeRows<T extends object>(rows: T[]): T[] {
  rows.forEach((row) => Object.freeze(row));
  Object.freeze(rows);
  return rows;
}

function branch(id: string, today = friday, timeZone?: string | null): DashboardPeriod {
  return {
    id,
    name: id,
    today,
    asOf: at,
    clock: Object.freeze({ timeZone, dayEnd: undefined }),
  };
}

function agingView(
  today: string,
  data: { rows?: ApAgingRow[]; totals?: ApAgingTotals[]; complete?: boolean } = {}
): ApAgingView {
  const { rows = [], totals = [], complete = true } = data;
  return Object.freeze({
    asOf: today,
    complete,
    scannedInvoices: rows.length,
    rows: freezeRows(rows),
    totals: freezeRows(totals),
  });
}

function invoice(dueDate: string, daysPastDue: number, amount: number): ApAgingRow {
  return {
    invoiceId: dueDate,
    reference: dueDate,
    payeeName: 'Synthetic supplier',
    supplierInvoiceRef: dueDate,
    invoiceDate: friday,
    dueDate,
    currency: 'PKR',
    amountMinor: amount,
    paidMinor: 0,
    setOffMinor: 0,
    outstandingMinor: amount,
    daysPastDue,
    bucket: daysPastDue > 0 ? 'DAYS_1_30' : 'CURRENT',
  };
}

function agingTotal(total: number, overdue = 0, currency = 'PKR'): ApAgingTotals {
  return {
    currency,
    CURRENT: total - overdue,
    DAYS_1_30: overdue,
    DAYS_31_60: 0,
    DAYS_61_90: 0,
    DAYS_OVER_90: 0,
    TOTAL: total,
  };
}

function ledgerAccount(
  id: string,
  balanceMinor: number,
  oldestOverdueAt: Date | null
): KhataLedgerRow {
  return {
    id,
    displayName: 'Synthetic account',
    payerName: 'Synthetic payer',
    phoneLast4: null,
    balanceMinor,
    creditLimitMinor: maxPaisa,
    lastPaymentAt: null,
    oldestOverdueAt,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('readSupplierPosition', () => {
  it.each([
    {
      name: 'no branches and no reads',
      periods: [],
      views: [],
    },
    {
      name: 'one branch with no sales or supplier activity and an undefined timezone',
      periods: [branch('quiet')],
      views: [agingView(friday)],
    },
    {
      name: 'one branch with no activity and a null timezone',
      periods: [branch('quiet', friday, null)],
      views: [agingView(friday)],
    },
  ])('returns empty balances for $name', async ({ periods, views }) => {
    views.forEach((view) => vi.mocked(readApAging).mockResolvedValueOnce(view));
    const db = Object.freeze({}) as ScopedDb;
    const inputs = freezeRows(periods);
    const snapshot = structuredClone({ inputs, at });
    await expect(readSupplierPosition(db, scope.organizationId, inputs, at)).resolves.toEqual({
      balances: [],
      due: 0,
      complete: true,
    });
    expect(readApAging).toHaveBeenCalledTimes(views.length);
    for (const period of inputs) {
      expect(readApAging).toHaveBeenCalledWith(
        db,
        { organizationId: scope.organizationId, branchId: period.id },
        period.today,
        at,
        period.clock.timeZone
      );
    }
    expect({ inputs, at }).toStrictEqual(snapshot);
  });

  it.each([
    { today: sunday, window: [0, -1], timeZone: 'UTC', due: 1 },
    { today: monday, window: [0, -1], timeZone: 'Asia/Karachi', due: 2 },
  ])(
    'applies the branch-local week boundary on $today',
    async ({ today, window, timeZone, due }) => {
      const db = Object.freeze({}) as ScopedDb;
      const periods = freezeRows([branch('cutoff', today, timeZone)]);
      const dates = today === sunday ? [sunday, monday] : [monday, '2026-10-13'];
      const view = agingView(today, {
        rows: [invoice(dates[0], window[0], 1), invoice(dates[1], window[1], 1)],
        totals: [agingTotal(2)],
      });
      vi.mocked(readApAging).mockResolvedValueOnce(view);
      await expect(readSupplierPosition(db, scope.organizationId, periods, at)).resolves.toEqual({
        balances: [{ currency: 'PKR', total: 2, overdue: 0 }],
        due,
        complete: true,
      });
    }
  );

  it('adds same-currency paisa exactly near the safe-integer limit and keeps currencies separate', async () => {
    vi.mocked(readApAging)
      .mockResolvedValueOnce(
        agingView(friday, { totals: [agingTotal(maxPaisa - 2, maxPaisa - 3)] })
      )
      .mockResolvedValueOnce(
        agingView(friday, { totals: [agingTotal(2, 2), agingTotal(7, 1, 'USD')] })
      );
    const db = Object.freeze({}) as ScopedDb;
    const periods = freezeRows([branch('first'), branch('second')]);
    await expect(readSupplierPosition(db, scope.organizationId, periods, at)).resolves.toEqual({
      balances: [
        { currency: 'PKR', total: maxPaisa, overdue: maxPaisa - 1 },
        { currency: 'USD', total: 7, overdue: 1 },
      ],
      due: 0,
      complete: true,
    });
  });

  it('discards earlier branch figures and stops reading when a branch aging view is incomplete', async () => {
    vi.mocked(readApAging)
      .mockResolvedValueOnce(agingView(friday, { totals: [agingTotal(10)] }))
      .mockResolvedValueOnce(agingView(friday, { complete: false }));
    const db = Object.freeze({}) as ScopedDb;
    const periods = freezeRows([branch('complete'), branch('incomplete'), branch('not-read')]);
    await expect(readSupplierPosition(db, scope.organizationId, periods, at)).resolves.toEqual({
      balances: [],
      due: null,
      complete: false,
    });
    expect(readApAging).toHaveBeenCalledTimes(2);
  });
});

function customerDb(previousId: string | null | undefined, eventCounts: number[]) {
  const changedBranches: string[] = [];
  const checkedBranches: string[] = [];
  const $queryRaw = vi.fn((sql: TemplateStringsArray, ...values: [string, number?] | []) => {
    if (sql[0].includes("current_setting('app.current_branch_id'")) {
      return Promise.resolve(previousId === undefined ? [] : [{ id: previousId }]);
    }
    if (sql[0].includes("set_config('app.current_branch_id'")) {
      changedBranches.push(values[0]!);
      return Promise.resolve([]);
    }
    if (sql[0].includes('pharmacy_khata_events')) {
      checkedBranches.push(values[0]!);
      expect(values[1]).toBe(10_001);
      const events = eventCounts[checkedBranches.length - 1];
      expect(events).toBeDefined();
      return Promise.resolve([{ events }]);
    }
    throw new Error('Unexpected SQL in the customer position fixture');
  });
  const tx = Object.freeze({ $queryRaw });
  const db = Object.freeze({
    $transaction: vi.fn((read: (transaction: typeof tx) => unknown) => read(tx)),
  });
  return { db: db as unknown as ScopedDb, tx, changedBranches, checkedBranches };
}

describe('readCustomerPosition', () => {
  it.each([
    { name: 'no branches', ids: [], previous: 'original', restored: 'original' },
    { name: 'one branch with no sales or accounts', ids: ['quiet'], previous: null, restored: '' },
    { name: 'no previous setting row', ids: ['quiet'], previous: undefined, restored: '' },
  ])('returns zero for $name', async ({ ids, previous, restored }) => {
    const { db, tx, changedBranches, checkedBranches } = customerDb(
      previous,
      ids.map(() => 0)
    );
    vi.mocked(listKhataLedger).mockResolvedValue({ accounts: freezeRows([]), truncated: false });
    vi.mocked(readKhataAgingMinor).mockResolvedValue(0);
    const periods = freezeRows(ids.map((id) => branch(id)));
    const snapshot = structuredClone({ periods, at });
    await expect(
      readCustomerPosition(db, scope.organizationId, periods, scope.actorId, at)
    ).resolves.toEqual({ total: 0, overdue: 0, count: 0 });
    expect(checkedBranches).toEqual(ids);
    expect(changedBranches).toEqual([...ids, restored]);
    expect(listKhataLedger).toHaveBeenCalledTimes(ids.length);
    expect(readKhataAgingMinor).toHaveBeenCalledTimes(ids.length);
    for (const id of ids) {
      expect(listKhataLedger).toHaveBeenCalledWith(tx, { ...scope, branchId: id }, at);
      expect(readKhataAgingMinor).toHaveBeenCalledWith(tx, [id]);
    }
    expect({ periods, at }).toStrictEqual(snapshot);
  });

  it.each([
    { name: 'exactly at the history limit', events: 10_000, truncated: false, accepts: true },
    { name: 'one event over the history limit', events: 10_001, truncated: false, accepts: false },
    {
      name: 'a truncated ledger below the history limit',
      events: 5,
      truncated: true,
      accepts: false,
    },
  ])(
    'handles $name without mutating input or leaking partial totals',
    async ({ events, truncated, accepts }) => {
      const periods = freezeRows([branch('first'), branch('second')]);
      const snapshot = structuredClone({ periods, at });
      const { db, changedBranches, checkedBranches } = customerDb('original', [1, events]);
      vi.mocked(listKhataLedger)
        .mockResolvedValueOnce(
          Object.freeze({
            accounts: freezeRows([
              ledgerAccount('owing', maxPaisa - 2, at),
              ledgerAccount('settled', 0, at),
              ledgerAccount('credit', -1, at),
            ]),
            truncated: false,
          })
        )
        .mockResolvedValueOnce(
          Object.freeze({
            accounts: freezeRows([ledgerAccount('current', 2, null)]),
            truncated,
          })
        );
      vi.mocked(readKhataAgingMinor)
        .mockResolvedValueOnce(maxPaisa - 4)
        .mockResolvedValueOnce(0);
      await expect(
        readCustomerPosition(db, scope.organizationId, periods, scope.actorId, at)
      ).resolves.toEqual(accepts ? { total: maxPaisa, overdue: maxPaisa - 4, count: 1 } : null);
      expect(checkedBranches).toEqual(['first', 'second']);
      expect(changedBranches).toEqual(['first', 'second', 'original']);
      expect(listKhataLedger).toHaveBeenCalledTimes(events > 10_000 ? 1 : 2);
      expect(readKhataAgingMinor).toHaveBeenCalledTimes(accepts ? 2 : 1);
      expect({ periods, at }).toStrictEqual(snapshot);
    }
  );

  it('restores the caller branch when a ledger read rejects', async () => {
    const { db, changedBranches } = customerDb('original', [0]);
    const error = new Error('Synthetic ledger read error');
    vi.mocked(listKhataLedger).mockRejectedValueOnce(error);
    await expect(
      readCustomerPosition(
        db,
        scope.organizationId,
        freezeRows([branch('selected')]),
        scope.actorId,
        at
      )
    ).rejects.toBe(error);
    expect(changedBranches).toEqual(['selected', 'original']);
    expect(readKhataAgingMinor).not.toHaveBeenCalled();
  });
});

const noAccess = Object.freeze({
  inventory: false,
  counter: false,
  purchasing: false,
  controlled: false,
  includeUnscoped: false,
});

describe('readOpenWork', () => {
  it.each([
    { name: 'no branches', ids: [], inventory: true, evaluated: null, expected: [0, 0] },
    {
      name: 'no enabled sections',
      ids: ['quiet'],
      inventory: false,
      evaluated: null,
      expected: [],
    },
    {
      name: 'one branch with no sales or prior evaluation',
      ids: ['quiet'],
      inventory: true,
      evaluated: null,
      expected: [null, null],
    },
    {
      name: 'one evaluated branch with no open inventory rows',
      ids: ['quiet'],
      inventory: true,
      evaluated: { id: 'previous' },
      expected: [0, 0],
    },
    {
      name: 'a missing evaluation in one of two branches',
      ids: ['known', 'quiet'],
      inventory: true,
      evaluated: null,
      expected: [null, null],
    },
  ])(
    'distinguishes zero from unavailable inventory for $name',
    async ({ ids, inventory, evaluated, expected }) => {
      const findFirst = vi.fn().mockResolvedValue(evaluated);
      const db = Object.freeze({
        pharmacyStockSignal: Object.freeze({ findFirst }),
      }) as unknown as ScopedDb;
      const periods = freezeRows(ids.map((id) => branch(id)));
      const access = Object.freeze({ ...noAccess, inventory });
      const snapshot = structuredClone({ scope, periods, access, at });
      vi.mocked(roleDashboard).mockImplementation(async (_db, { branchId }) =>
        branchId === 'known'
          ? [
              {
                kind: 'STOCKOUT',
                ownerUserId: scope.actorId,
                open: 1,
                acknowledged: 0,
                snoozed: 0,
                stale: 0,
                overdue: 0,
              },
            ]
          : []
      );
      const rows = await readOpenWork(db, scope, periods, access, at);
      expect(rows.map(({ label, value }) => [label, value])).toEqual(
        expected.map((value, index) => [index === 0 ? 'Low stock' : 'Expiring soon', value])
      );
      expect(roleDashboard).toHaveBeenCalledTimes(inventory ? ids.length : 0);
      expect(findFirst).toHaveBeenCalledTimes(inventory && ids.length ? 1 : 0);
      if (inventory && ids.length) {
        expect(findFirst).toHaveBeenCalledWith({
          where: { organizationId: scope.organizationId, branchId: 'quiet' },
          select: { id: true },
        });
      }
      expect(countOutstandingCardAttempts).not.toHaveBeenCalled();
      expect(countLegacySupplierDispatches).not.toHaveBeenCalled();
      expect({ scope, periods, access, at }).toStrictEqual(snapshot);
    }
  );

  it.each([{ includeUnscoped: false }, { includeUnscoped: true }])(
    'counts only submitted orders in the requested scope (includeUnscoped=$includeUnscoped)',
    async ({ includeUnscoped }) => {
      const count = vi.fn().mockResolvedValue(1);
      const db = Object.freeze({
        pharmacyPurchaseOrder: Object.freeze({ count }),
      }) as unknown as ScopedDb;
      const periods = freezeRows([branch('selected')]);
      const access = Object.freeze({ ...noAccess, purchasing: true, includeUnscoped });
      const rows = await readOpenWork(db, scope, periods, access, at);
      expect(rows).toEqual([
        {
          label: 'Approvals waiting',
          value: 1,
          href: '/pharmacy/purchasing/orders',
          period: 'Purchase orders awaiting approval now',
          group: 'attention',
        },
      ]);
      expect(count).toHaveBeenCalledExactlyOnceWith({
        where: {
          organizationId: scope.organizationId,
          status: 'SUBMITTED',
          OR: [
            { branchId: { in: ['selected'] } },
            ...(includeUnscoped ? [{ branchId: null }] : []),
          ],
          AND: [
            {
              OR: [
                { requisitionId: null },
                { requisition: { branchId: null } },
                { requisition: { branchId: { in: ['selected'] } } },
              ],
            },
          ],
        },
      });
    }
  );

  it.each([
    { first: 0, second: 0, values: [0, 0, 0] },
    { first: 2, second: 3, values: [0, 0, 5] },
    { first: 2, second: null, values: [0, 0] },
  ])(
    'keeps counter rows when controlled counts are $first and $second',
    async ({ first, second, values }) => {
      const count = vi.fn().mockResolvedValue(0);
      const db = Object.freeze({
        pharmacyDrawerSession: Object.freeze({ count }),
        pharmacyCashShift: Object.freeze({ count }),
      }) as unknown as ScopedDb;
      const periods = freezeRows([branch('first'), branch('second')]);
      const access = Object.freeze({ ...noAccess, counter: true, controlled: true });
      vi.mocked(countOutstandingCardAttempts).mockResolvedValue(0);
      vi.mocked(countLegacySupplierDispatches)
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second);
      const rows = await readOpenWork(db, scope, periods, access, at);
      expect(rows.map(({ label, value }) => [label, value])).toEqual(
        values.map((value, index) => [
          [
            'Drawers or shifts still open',
            'Card payments unresolved',
            'Controlled-register entries waiting',
          ][index],
          value,
        ])
      );
      expect(countLegacySupplierDispatches).toHaveBeenNthCalledWith(1, db, {
        ...scope,
        branchId: 'first',
      });
      expect(countLegacySupplierDispatches).toHaveBeenNthCalledWith(2, db, {
        ...scope,
        branchId: 'second',
      });
    }
  );
});
