import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-817: the lost-sales chip tap and the settlement pass rewrite a branch's
// unfulfilled-demand rows and the customer's notify-when-back phone. The chip
// tap takes the counter's gate (canonical `pharmacy:counter`, the deny-wins
// counter family and an active branch assignment); settlement takes the
// manager or owner gate of the lost-sales summary. Both refuse before any
// demand row is read, and the chip tap never echoes the phone back.
// `can()` and the lost-sales module are not mocked; they run on the rows below.
// The other demand-event commands are mocked so each procedure's gate is tested alone.
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));

// Demand-event row with the customer's phone, as the lib returns it.
const DEMAND_ROW = {
  id: 'demand-1',
  status: 'OPEN',
  notifyOptIn: true,
  notifyPhone: '03001234567',
};
vi.mock('@/lib/pharmacy/sales', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/sales')>()),
  recordCounterDemand: vi.fn(async () => ({ id: 'record-1' })),
  captureDemand: vi.fn(async () => ({ ...DEMAND_ROW })),
  recoverDemandWithAlternate: vi.fn(async () => ({ ...DEMAND_ROW, status: 'RECOVERED' })),
  demandAggregate: vi.fn(async () => demandReport()),
  addRestockInterest: vi.fn(async () => ({ id: 'interest-1' })),
  // DEV-845: the whole notification row, as Prisma returns it without a select.
  captureSafeRestockArrival: vi.fn(async () => [
    {
      interestId: 'interest-1',
      reservation: null,
      notification: {
        id: 'notification-1',
        status: 'CAPTURED',
        channel: 'WHATSAPP',
        destination: '03001234567',
        idempotencyKey: 'restock:interest-1:lot-1',
      },
    },
  ]),
  optOutRestockInterest: vi.fn(async () => ({ id: 'interest-1' })),
  recoverRestockInterest: vi.fn(async () => ({ id: 'interest-1' })),
  restockRecoveryReport: vi.fn(async () => ({ rows: [] })),
}));
vi.mock('@/lib/pharmacy/substitute-finder', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/substitute-finder')>()),
  declineSubstitute: vi.fn(async () => ({ ...DEMAND_ROW, status: 'CLOSED' })),
}));

import {
  addRestockInterest,
  recordCounterDemand,
  captureDemand,
  captureSafeRestockArrival,
  demandAggregate,
  optOutRestockInterest,
  recoverDemandWithAlternate,
  recoverRestockInterest,
  restockRecoveryReport,
} from '@/lib/pharmacy/sales';
import { declineSubstitute } from '@/lib/pharmacy/substitute-finder';
import { reachUserRow, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { router, type TRPCContext } from '../trpc';
import { pharmacySalesRouter } from './pharmacy-sales';

const app = router({ pharmacySales: pharmacySalesRouter });

type Rule = { capability: string; effect: 'ALLOW' | 'DENY' };

const COUNTER: Rule = { capability: 'pharmacy:counter', effect: 'ALLOW' };
const MANAGER: Rule = { capability: 'pharmacy:manage', effect: 'ALLOW' };
const NO_PERMISSION = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const OUTSIDE = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const PHONE = '03001234567';

function fixture(
  roleRules: Rule[],
  options: {
    overrides?: Rule[];
    role?: 'EMPLOYEE' | 'ADMIN';
    assigned?: string[];
    kind?: ReachKind;
  } = {}
) {
  const member = {
    status: 'ACTIVE',
    organizationId: 'org-a',
    organizationRole: { permissions: roleRules },
    permissionOverrides: options.overrides ?? [],
  };
  const stored = {
    id: 'demand-1',
    organizationId: 'org-a',
    branchId: 'branch-a',
    quantity: 2,
    unitPricePkrMinor: 500,
    visitType: 'PARTIAL',
    createdAt: new Date(),
    outcome: 'UNKNOWN',
    substituteProductId: null,
    notifyOptIn: true,
    notifyPhone: PHONE,
    lossProbability: 0.43,
    estLossPkrMinor: 430,
  };
  // Prisma returns only the selected fields; without a select, the whole row.
  const project = (row: Record<string, unknown>, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row;
  const db = {
    $queryRaw: vi.fn(async () => []),
    user: {
      findUnique: vi.fn(async () => member),
      // OW3: the live row `branchReach` reads. A role ADMIN is a mere admin unless the test says owner.
      findFirst: vi.fn(async () =>
        reachUserRow(options.kind ?? (options.role === 'ADMIN' ? 'admin' : 'staff'))
      ),
    },
    pharmacyBranch: {
      findMany: vi.fn(
        async (args: { where: { id?: { in: string[] }; organizationId?: string } }) =>
          args.where.organizationId !== 'org-a'
            ? []
            : (args.where.id?.in ?? ['branch-a', 'branch-b']).map((id) => ({ id }))
      ),
      findFirst: vi.fn(async (args?: { where?: { id?: string; organizationId?: string } }) =>
        args?.where?.organizationId === 'org-a' ? { id: args.where.id ?? 'branch-a' } : null
      ),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => (options.assigned ?? []).map((branchId) => ({ branchId }))),
    },
    unfulfilledDemandEvent: {
      findFirst: vi.fn(async (args: { select?: Record<string, boolean> }) =>
        project(stored, args.select)
      ),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      update: vi.fn(
        async (args: { data: Record<string, unknown>; select?: Record<string, boolean> }) =>
          project({ ...stored, ...args.data }, args.select)
      ),
    },
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (fn: (inner: typeof db) => Promise<unknown>) => fn(db));
  const context = {
    db,
    entitlements: { organizationId: 'org-a', enabledModules: ['pharmacy-counter'], modules: [] },
    session: {
      expires: 'later',
      user: {
        id: 'user-a',
        role: options.role ?? 'EMPLOYEE',
        department: 'COUNTER',
        status: 'ACTIVE',
        organizationId: 'org-a',
      },
    },
    organization: { id: 'org-a', vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} as Record<string, unknown> },
  };
  return {
    db,
    caller: () => app.createCaller(context as unknown as TRPCContext).pharmacySales,
  };
}

type Caller = ReturnType<ReturnType<typeof fixture>['caller']>;

const chipTap = (caller: Caller, branchId = 'branch-a') =>
  caller.setDemandOutcome({ branchId, demandId: 'demand-1', outcome: 'WENT_ELSEWHERE' });
const settle = (caller: Caller, branchId = 'branch-a') => caller.settleLostSales({ branchId });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DEV-817 setDemandOutcome authorization', () => {
  it('admits an assigned counter member and never returns the notify phone', async () => {
    const { caller, db } = fixture([COUNTER], { assigned: ['branch-a'] });
    const result = await chipTap(caller());
    expect(db.unfulfilledDemandEvent.update).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      id: 'demand-1',
      outcome: 'WENT_ELSEWHERE',
      notifyOptIn: true,
      hasNotifyContact: true,
    });
    expect(result).not.toHaveProperty('notifyPhone');
    expect(JSON.stringify(result)).not.toContain(PHONE);
  });

  it('refuses a member without the counter grant before reading the event', async () => {
    const { caller, db } = fixture([{ capability: 'reports:financial', effect: 'ALLOW' }], {
      assigned: ['branch-a'],
    });
    await expect(chipTap(caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(db.unfulfilledDemandEvent.findFirst).not.toHaveBeenCalled();
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
  });

  it('refuses a counter member whose override denies the counter', async () => {
    const { caller, db } = fixture([COUNTER], {
      overrides: [{ capability: 'pharmacy:counter', effect: 'DENY' }],
      assigned: ['branch-a'],
    });
    await expect(chipTap(caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
  });

  it('refuses a counter member who is not assigned to the branch', async () => {
    const { caller, db } = fixture([COUNTER], { assigned: ['branch-b'] });
    await expect(chipTap(caller())).rejects.toMatchObject(OUTSIDE);
    expect(db.unfulfilledDemandEvent.findFirst).not.toHaveBeenCalled();
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
  });

  it('refuses a new notify phone from a member outside the branch', async () => {
    const { caller, db } = fixture([COUNTER], { assigned: [] });
    await expect(
      caller().setDemandOutcome({
        branchId: 'branch-a',
        demandId: 'demand-1',
        outcome: 'WILL_RETURN',
        notifyOptIn: true,
        notifyPhone: '03119876543',
      })
    ).rejects.toMatchObject(OUTSIDE);
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
  });
});

describe('OW3 a role ADMIN is not organisation-wide', () => {
  const adminRules = [MANAGER, COUNTER];

  it('refuses a role ADMIN who is not assigned to the branch, on the chip tap and settlement', async () => {
    const { caller, db } = fixture(adminRules, { role: 'ADMIN', assigned: ['branch-b'] });
    await expect(chipTap(caller())).rejects.toMatchObject(OUTSIDE);
    await expect(settle(caller())).rejects.toMatchObject(OUTSIDE);
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
    expect(db.unfulfilledDemandEvent.findMany).not.toHaveBeenCalled();
  });

  it.each(['owner', 'holder'] as const)(
    'admits the %s to an unassigned branch on the chip tap and settlement',
    async (kind) => {
      const { caller, db } = fixture(adminRules, { role: 'ADMIN', kind, assigned: [] });
      await expect(chipTap(caller())).resolves.toMatchObject({ id: 'demand-1' });
      await expect(settle(caller())).resolves.toMatchObject({ evaluated: 0, updated: 0 });
      expect(db.unfulfilledDemandEvent.update).toHaveBeenCalledOnce();
    }
  );
});

describe('DEV-817 settleLostSales authorization', () => {
  it('admits an assigned manager', async () => {
    const { caller, db } = fixture([MANAGER, COUNTER], { assigned: ['branch-a'] });
    await expect(settle(caller())).resolves.toMatchObject({ evaluated: 0, updated: 0 });
    expect(db.unfulfilledDemandEvent.findMany).toHaveBeenCalledOnce();
  });

  it('refuses a cashier holding only the counter grant', async () => {
    const { caller, db } = fixture([COUNTER], { assigned: ['branch-a'] });
    await expect(settle(caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(db.unfulfilledDemandEvent.findMany).not.toHaveBeenCalled();
    expect(db.unfulfilledDemandEvent.update).not.toHaveBeenCalled();
  });

  it('refuses a manager who is not assigned to the branch', async () => {
    const { caller, db } = fixture([MANAGER, COUNTER], { assigned: ['branch-b'] });
    await expect(settle(caller())).rejects.toMatchObject(OUTSIDE);
    expect(db.unfulfilledDemandEvent.findMany).not.toHaveBeenCalled();
  });
});

type GatedPath = {
  name: string;
  run: (caller: Caller, branchId?: string) => Promise<unknown>;
  command: () => unknown;
};

const SALE_LINE = { saleUnit: 'PACK', quantity: 1, inventoryRuleSnapshot: {} } as const;

// DEV-817: every counter procedure that reads or writes a demand event.
const counterPaths: GatedPath[] = [
  {
    name: 'recordCounterDemand',
    run: (c, branchId = 'branch-a') =>
      c.recordCounterDemand({
        branchId,
        requestId: '10000000-0000-4000-8000-000000000001',
        requestedText: 'Unlisted',
        quantity: 2,
        reason: 'NOT_CARRIED',
      }),
    command: () => recordCounterDemand,
  },
  {
    name: 'captureDemand',
    run: (caller, branchId = 'branch-a') =>
      caller.captureDemand({
        branchId,
        requestedText: 'Requested item',
        reason: 'STOCKOUT',
        notifyOptIn: true,
        notifyPhone: PHONE,
        ...SALE_LINE,
      }),
    command: () => captureDemand,
  },
  {
    name: 'declineSubstitute',
    run: (caller, branchId = 'branch-a') =>
      caller.declineSubstitute({
        branchId,
        requestedMedicineId: 'med-1',
        requestedText: 'Requested item',
        ...SALE_LINE,
      }),
    command: () => declineSubstitute,
  },
  {
    name: 'recoverDemand',
    run: (caller, branchId = 'branch-a') =>
      caller.recoverDemand({ branchId, demandId: 'demand-1', saleLineId: 'line-1' }),
    command: () => recoverDemandWithAlternate,
  },
  {
    name: 'addRestockInterest',
    run: (caller, branchId = 'branch-a') =>
      caller.addRestockInterest({ branchId, demandEventId: 'demand-1', quantityUnits: 1 }),
    command: () => addRestockInterest,
  },
  {
    name: 'captureSafeRestockArrival',
    run: (caller, branchId = 'branch-a') =>
      caller.captureSafeRestockArrival({ branchId, inventoryLotId: 'lot-1' }),
    command: () => captureSafeRestockArrival,
  },
  {
    name: 'optOutRestockInterest',
    run: (caller, branchId = 'branch-a') =>
      caller.optOutRestockInterest({ branchId, interestId: 'interest-1' }),
    command: () => optOutRestockInterest,
  },
  {
    name: 'recoverRestockInterest',
    run: (caller, branchId = 'branch-a') =>
      caller.recoverRestockInterest({ branchId, interestId: 'interest-1', saleLineId: 'line-1' }),
    command: () => recoverRestockInterest,
  },
];

// DEV-817: branch reports over demand events are manager or owner views.
const managerPaths: GatedPath[] = [
  {
    name: 'demandAggregate',
    run: (caller, branchId = 'branch-a') =>
      caller.demandAggregate({
        branchId,
        from: new Date('2026-11-01T00:00:00.000Z'),
        to: new Date('2026-11-08T00:00:00.000Z'),
      }),
    command: () => demandAggregate,
  },
  {
    name: 'restockRecoveryReport',
    run: (caller, branchId = 'branch-a') => caller.restockRecoveryReport({ branchId }),
    command: () => restockRecoveryReport,
  },
];

describe('DEV-817 demand-event counter procedures', () => {
  it.each(counterPaths)('$name admits an assigned counter member', async (path) => {
    const { caller } = fixture([COUNTER], { assigned: ['branch-a'] });
    const result = await path.run(caller());
    expect(path.command()).toHaveBeenCalledOnce();
    expect(result).not.toHaveProperty('notifyPhone');
    expect(JSON.stringify(result)).not.toContain(PHONE);
  });

  it.each(counterPaths)('$name refuses a member without the counter grant', async (path) => {
    const { caller } = fixture([{ capability: 'reports:financial', effect: 'ALLOW' }], {
      assigned: ['branch-a'],
    });
    await expect(path.run(caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(path.command()).not.toHaveBeenCalled();
  });

  it.each(counterPaths)('$name refuses a counter member outside the branch', async (path) => {
    const { caller } = fixture([COUNTER], { assigned: ['branch-b'] });
    await expect(path.run(caller())).rejects.toMatchObject(OUTSIDE);
    expect(path.command()).not.toHaveBeenCalled();
  });

  it.each(['captureDemand', 'declineSubstitute', 'recoverDemand'])(
    '%s reports only whether a contact is on file',
    async (name) => {
      const path = counterPaths.find((candidate) => candidate.name === name)!;
      const { caller } = fixture([COUNTER], { assigned: ['branch-a'] });
      const result = await path.run(caller());
      expect(result).toMatchObject({ id: 'demand-1', hasNotifyContact: true });
      expect(result).not.toHaveProperty('notifyPhone');
    }
  );
});

describe('DEV-817 demand-event manager reports', () => {
  it.each(managerPaths)('$name admits an assigned manager', async (path) => {
    const { caller } = fixture([MANAGER, COUNTER], { assigned: ['branch-a'] });
    const result = await path.run(caller());
    expect(path.command()).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(PHONE);
  });

  it.each(managerPaths)('$name refuses a cashier holding only the counter grant', async (path) => {
    const { caller } = fixture([COUNTER], { assigned: ['branch-a'] });
    await expect(path.run(caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(path.command()).not.toHaveBeenCalled();
  });

  it.each(managerPaths)('$name refuses a manager outside the branch', async (path) => {
    const { caller } = fixture([MANAGER, COUNTER], { assigned: ['branch-b'] });
    await expect(path.run(caller())).rejects.toMatchObject(OUTSIDE);
    expect(path.command()).not.toHaveBeenCalled();
  });
});

function demandReport(redacted = false) {
  return {
    label: 'Estimate',
    rows: [
      {
        requestedMedicineId: 'med-1',
        medicineName: 'Synthetic item',
        requestedText: null,
        reason: 'STOCKOUT',
        _count: { _all: 3 },
        _sum: {
          quantity: 5,
          estimatedValueMinor: redacted ? null : 2500,
          estimatedMarginMinor: redacted ? null : 430,
        },
      },
      {
        requestedMedicineId: null,
        medicineName: null,
        requestedText: 'Unlisted item',
        reason: 'NOT_CARRIED',
        _count: { _all: 1 },
        _sum: { quantity: 2, estimatedValueMinor: redacted ? null : 0, estimatedMarginMinor: null },
      },
    ],
  };
}

describe('demandAggregate financial visibility', () => {
  const { run } = managerPaths.find((path) => path.name === 'demandAggregate')!;
  const financial: Rule = { capability: 'reports:financial', effect: 'ALLOW' };

  it('keeps demand details but hides both estimates for an assigned manager without financial access', async () => {
    const { caller } = fixture([MANAGER], { assigned: ['branch-a'] });
    await expect(run(caller())).resolves.toEqual(demandReport(true));
  });

  it.each(['reports:financial', 'reports:*'])(
    'preserves amounts, zero and null until a %s override denies the next request',
    async (capability) => {
      const overrides: Rule[] = [];
      const { caller } = fixture([MANAGER, financial], { assigned: ['branch-a'], overrides });
      await expect(run(caller())).resolves.toEqual(demandReport());
      overrides.push({ capability, effect: 'DENY' });
      await expect(run(caller())).resolves.toEqual(demandReport(true));
    }
  );

  it('refuses financial access alone before reading demand', async () => {
    const { caller } = fixture([financial], { assigned: ['branch-a'] });
    await expect(run(caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(demandAggregate).not.toHaveBeenCalled();
  });

  it('refuses a manager with financial access outside the assigned branch', async () => {
    const { caller } = fixture([MANAGER, financial], { assigned: ['branch-b'] });
    await expect(run(caller())).rejects.toMatchObject(OUTSIDE);
    expect(demandAggregate).not.toHaveBeenCalled();
  });
});

describe('DEV-845 captureSafeRestockArrival never returns the destination phone', () => {
  it.each([
    { label: 'an assigned counter member', rules: [COUNTER], role: 'EMPLOYEE' as const },
    { label: 'an assigned manager', rules: [MANAGER, COUNTER], role: 'EMPLOYEE' as const },
    { label: 'a tenant admin', rules: [MANAGER, COUNTER], role: 'ADMIN' as const },
  ])('returns only id, status and hasContact to $label', async ({ rules, role }) => {
    const { caller } = fixture(rules, { role, assigned: ['branch-a'] });
    const result = await caller().captureSafeRestockArrival({
      branchId: 'branch-a',
      inventoryLotId: 'lot-1',
    });
    expect(result).toEqual([
      {
        interestId: 'interest-1',
        reservation: null,
        notification: { id: 'notification-1', status: 'CAPTURED', hasContact: true },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(PHONE);
  });
});

describe('Counter v2 server features require a counter grant', () => {
  const input = {
    branchId: 'branch-a',
    saleId: 'sale-1',
    saleLineId: 'line-1',
    requestId: '10000000-0000-4000-8000-000000000001',
  };
  const calls: Array<(c: Caller) => Promise<unknown>> = [
    (c) =>
      c.checkBillLinePack({
        branchId: input.branchId,
        saleId: input.saleId,
        saleLineId: input.saleLineId,
        payload: 'test-pack',
      }),
    (c) => c.discountBillLine({ ...input, discount: { kind: 'AMOUNT', minor: 1 } }),
    (c) =>
      c.returnLines({
        branchId: input.branchId,
        saleId: input.saleId,
        requestId: input.requestId,
        reason: 'Test',
        managerPin: '1234',
        lines: ['line-1', 'line-2'].map((saleLineId) => ({
          saleLineId,
          canonicalUnits: 1,
          disposition: 'QUARANTINE',
          integrityDecision: 'Held for inspection',
        })),
      }),
    (c) =>
      c.recordCounterDemand({
        branchId: input.branchId,
        requestId: input.requestId,
        reason: 'NOT_CARRIED',
        requestedText: 'Synthetic',
        quantity: 1,
      }),
  ];
  it.each(calls)(
    'refuses a receipt-only operator before opening the write transaction',
    async (call) => {
      const { caller, db } = fixture([{ capability: 'pharmacy:receipt', effect: 'ALLOW' }], {
        assigned: ['branch-a'],
      });
      await expect(call(caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  );
});
