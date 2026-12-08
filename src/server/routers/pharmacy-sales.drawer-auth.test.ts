import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-279 / DEV-659: opening, moving cash in or out of, and closing a cash drawer
// take the same gate as cash tender. The router asks the canonical `can()` for
// `pharmacy:counter`, then checks the counter capability family, then an active
// branch assignment, all before the settlement transaction starts. Both
// capability checks are deny-wins: an explicit DENY, from the role or from a
// user override, beats every ALLOW. A user ALLOW must never beat a role DENY.
// `can()` is not mocked here; it reads the same member rows the router reads.
vi.mock('server-only', () => ({}));
// The branch's licence gate has its own suites (regulatory.test.ts); here it admits the branch.
vi.mock('@/lib/pharmacy/regulatory', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/regulatory')>()),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));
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
  annotateAudit: (
    ctx: { audit?: { detail: Record<string, unknown> } },
    detail: { metadata?: Record<string, unknown>; targetType?: string; targetId?: string }
  ) => {
    if (!ctx?.audit) return;
    const current = ctx.audit.detail;
    current.metadata = {
      ...((current.metadata as Record<string, unknown> | undefined) ?? {}),
      ...(detail.metadata ?? {}),
    };
    if (detail.targetType) current.targetType = detail.targetType;
    if (detail.targetId) current.targetId = detail.targetId;
  },
}));
vi.mock('@/lib/pharmacy/settlement', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/settlement')>()),
  openPharmacyDrawer: vi.fn(async () => ({ id: 'drawer-1', status: 'OPEN' })),
  recordPharmacyCashMovement: vi.fn(async () => ({ id: 'movement-1' })),
  closePharmacyDrawer: vi.fn(async () => ({ id: 'drawer-1', status: 'CLOSED' })),
  handoverPharmacyDrawer: vi.fn(async () => ({
    drawer: { id: 'drawer-1' },
    handover: { id: 'handover-1' },
  })),
  applyPharmacyTender: vi.fn(async () => ({ tenderId: 'tender-1' })),
}));
vi.mock('@/lib/pharmacy/counter-capability', async (original) => {
  const actual = await original<typeof import('@/lib/pharmacy/counter-capability')>();
  return { ...actual, counterOperatorDenial: vi.fn(actual.counterOperatorDenial) };
});
vi.mock('@/lib/pharmacy/counter', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/counter')>()),
  readCounterCart: vi.fn(async () => ({ saleId: 'sale-a', lines: [] })),
}));
vi.mock('@/lib/pharmacy/receipt-print', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/receipt-print')>()),
  readPharmacyReceiptFormat: vi.fn(async () => ({ layout: { paperWidth: 32 }, revision: 1 })),
}));

import { hasModule } from '@/lib/entitlements';
import { counterOperatorDenial } from '@/lib/pharmacy/counter-capability';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import { readCounterCart } from '@/lib/pharmacy/counter';
import { readPharmacyReceiptFormat } from '@/lib/pharmacy/receipt-print';
import {
  applyPharmacyTender,
  closePharmacyDrawer,
  handoverPharmacyDrawer,
  openPharmacyDrawer,
  recordPharmacyCashMovement,
} from '@/lib/pharmacy/settlement';
import { reachUserRow, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { router, type TRPCContext } from '../trpc';
import { pharmacySalesRouter } from './pharmacy-sales';

const app = router({ pharmacySales: pharmacySalesRouter });

type Rule = { capability: string; effect: 'ALLOW' | 'DENY' };

const COUNTER: Rule = { capability: 'pharmacy:counter', effect: 'ALLOW' };
const NO_PERMISSION = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const OUTSIDE = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };

function fixture(
  roleRules: Rule[],
  options: {
    overrides?: Rule[];
    role?: 'EMPLOYEE' | 'ADMIN';
    assigned?: string[];
    memberStatus?: string;
    /** OW3: who the live user row says the caller is; a role ADMIN is a mere admin by default. */
    kind?: ReachKind;
  } = {}
) {
  const member = {
    status: options.memberStatus ?? 'ACTIVE',
    organizationId: 'org-a',
    organizationRole: { permissions: roleRules },
    permissionOverrides: options.overrides ?? [],
  };
  const db = {
    $queryRaw: vi.fn(async () => []),
    // Both `can()` and the router's member check read this row.
    user: {
      findUnique: vi.fn(async () => member),
      // OW3: the live row `branchReach` reads.
      findFirst: vi.fn(async () =>
        reachUserRow(
          options.kind ?? (options.role === 'ADMIN' ? 'admin' : 'staff'),
          options.memberStatus
        )
      ),
    },
    pharmacyBranch: {
      findMany: vi.fn(
        async (args: { where: { id?: { in: string[] }; organizationId?: string } }) =>
          args.where.organizationId !== 'org-a'
            ? []
            : (args.where.id?.in ?? ['branch-a', 'branch-b'])
                .filter((id) => id !== 'foreign-branch')
                .map((id) => ({ id }))
      ),
      findFirst: vi.fn(async (args?: { where?: { id?: string; organizationId?: string } }) => {
        const where = args?.where ?? {};
        if (where.organizationId !== 'org-a' || where.id === 'foreign-branch') return null;
        return { id: where.id ?? 'branch-a', name: 'Counter' };
      }),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => (options.assigned ?? []).map((branchId) => ({ branchId }))),
    },
    // DEV-1056: the drawer's device id names no registered counter computer.
    pharmacyRegisteredDevice: { findFirst: vi.fn(async () => null) },
    organization: { findUnique: vi.fn(async () => ({ currency: 'PKR' })) },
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
    context,
    caller: () => app.createCaller(context as unknown as TRPCContext).pharmacySales,
  };
}

type Caller = ReturnType<ReturnType<typeof fixture>['caller']>;

const settlement = () => [
  openPharmacyDrawer,
  recordPharmacyCashMovement,
  closePharmacyDrawer,
  handoverPharmacyDrawer,
];

type DrawerPath = {
  name: string;
  run: (caller: Caller, branchId?: string) => Promise<unknown>;
  command: () => unknown;
  /** Arguments the router passes after the input (DEV-630: today's business day only). */
  options?: unknown[];
};

// DEV-31: a cashier on the counter grant opens an empty drawer and nothing else.
const drawerPaths: DrawerPath[] = [
  {
    name: 'openDrawer',
    run: (caller, branchId = 'branch-a') =>
      caller.openDrawer({
        branchId,
        deviceId: 'device-a',
        businessDate: new Date('2026-10-01T00:00:00.000Z'),
        openingFloatMinor: 0,
      }),
    command: () => openPharmacyDrawer,
    options: [{ requireCurrentBusinessDate: true }],
  },
];

// DEV-31: declaring a float, moving cash in or out and closing a drawer with its
// count are manager or owner actions (`pharmacy:manage`).
const managerDrawerPaths: DrawerPath[] = [
  {
    name: 'openDrawer with a float',
    run: (caller, branchId = 'branch-a') =>
      caller.openDrawer({
        branchId,
        deviceId: 'device-a',
        businessDate: new Date('2026-10-01T00:00:00.000Z'),
        openingFloatMinor: 500,
      }),
    command: () => openPharmacyDrawer,
    options: [{ requireCurrentBusinessDate: true }],
  },
  {
    name: 'drawerMovement',
    run: (caller, branchId = 'branch-a') =>
      caller.drawerMovement({
        idempotencyKey: 'test-key-drawer-auth-01',
        branchId,
        drawerSessionId: 'drawer-1',
        kind: 'PAID_OUT',
        amountMinor: 100,
        reason: 'Petty cash',
      }),
    command: () => recordPharmacyCashMovement,
    // DEV-821: a manager's paid-in/out may use any open drawer of the branch.
    options: [{ kind: 'COUNTER', actorIsManager: true }],
  },
  {
    // DEV-821: naming someone else to run the till is a manager's, as is a float.
    name: 'openDrawer naming another cashier',
    run: (caller, branchId = 'branch-a') =>
      caller.openDrawer({
        branchId,
        deviceId: 'device-a',
        businessDate: new Date('2026-10-01T00:00:00.000Z'),
        openingFloatMinor: 0,
        operatingCashierId: 'cashier-b',
      }),
    command: () => openPharmacyDrawer,
    options: [{ requireCurrentBusinessDate: true }],
  },
  {
    // DEV-821: handing an open till to another cashier.
    name: 'handoverDrawer',
    run: (caller, branchId = 'branch-a') =>
      caller.handoverDrawer({
        branchId,
        drawerSessionId: 'drawer-1',
        toCashierId: 'cashier-b',
        reason: 'Shift change',
      }),
    command: () => handoverPharmacyDrawer,
  },
  {
    name: 'closeDrawer',
    run: (caller, branchId = 'branch-a') =>
      caller.closeDrawer({ branchId, drawerSessionId: 'drawer-1', countedCashMinor: 400 }),
    command: () => closePharmacyDrawer,
  },
];

/**
 * Each case holds an ALLOW that would admit the caller on its own, and a DENY
 * from the role or from a user override. The DENY must win in every case.
 */
const denyWins: { name: string; role: Rule[]; overrides: Rule[] }[] = [
  {
    name: 'a role DENY beats a user ALLOW',
    role: [{ capability: 'pharmacy:counter', effect: 'DENY' }],
    overrides: [COUNTER],
  },
  {
    name: 'a user DENY beats a role ALLOW',
    role: [COUNTER],
    overrides: [{ capability: 'pharmacy:counter', effect: 'DENY' }],
  },
  {
    name: 'a role DENY beats a role ALLOW on the same capability',
    role: [COUNTER, { capability: 'pharmacy:counter', effect: 'DENY' }],
    overrides: [],
  },
  {
    name: 'a role wildcard DENY beats a user ALLOW',
    role: [{ capability: 'pharmacy:*', effect: 'DENY' }],
    overrides: [COUNTER],
  },
  {
    name: 'a user all-capability DENY beats a role ALLOW',
    role: [COUNTER],
    overrides: [{ capability: '*', effect: 'DENY' }],
  },
  {
    name: 'a role DENY on the legacy pharmacy.counter alias beats a user ALLOW',
    role: [{ capability: 'pharmacy.counter', effect: 'DENY' }],
    overrides: [COUNTER],
  },
  {
    name: 'a role DENY on pharmacy:receipt beats a user ALLOW on pharmacy:counter',
    role: [{ capability: 'pharmacy:receipt', effect: 'DENY' }],
    overrides: [COUNTER],
  },
  {
    name: 'a user DENY on the legacy pharmacy.* wildcard beats a role ALLOW',
    role: [COUNTER],
    overrides: [{ capability: 'pharmacy.*', effect: 'DENY' }],
  },
  {
    // The counter family includes dispensing, as cash tender already does.
    name: 'a user DENY on pharmacy:dispense beats a role ALLOW on pharmacy:counter',
    role: [COUNTER],
    overrides: [{ capability: 'pharmacy:dispense', effect: 'DENY' }],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hasModule).mockReturnValue(true);
});

describe('cash drawer authorization (DEV-279, DEV-659)', () => {
  // Positive control for the DENY-wins cases below: a user-override ALLOW on its own
  // admits, so those cases fail on the DENY, not because overrides are ignored.
  it.each(drawerPaths)(
    '$name admits a counter grant held only as a user override',
    async (path) => {
      const f = fixture([], { overrides: [COUNTER], assigned: ['branch-a'] });
      await expect(path.run(f.caller())).resolves.toBeDefined();
      expect(f.db.$transaction).toHaveBeenCalledTimes(1);
    }
  );

  it.each(drawerPaths)('$name allows an assigned counter operator', async (path) => {
    const f = fixture([COUNTER], { assigned: ['branch-a'] });
    await expect(path.run(f.caller())).resolves.toBeDefined();
    expect(f.db.$transaction).toHaveBeenCalledTimes(1);
    expect(path.command()).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-a', branchId: 'branch-a', actorId: 'user-a' },
      expect.objectContaining({ branchId: 'branch-a' }),
      ...(path.options ?? [])
    );
  });

  it.each(
    drawerPaths.flatMap((path) =>
      ['*', 'pharmacy:*'].map((capability) => ({ ...path, capability }))
    )
  )('$name accepts the canonical $capability grant', async ({ run, capability }) => {
    const f = fixture([{ capability, effect: 'ALLOW' }], { assigned: ['branch-a'] });
    await expect(run(f.caller())).resolves.toBeDefined();
    expect(f.db.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each(drawerPaths)('$name reads only unexpired permission overrides', async (path) => {
    const f = fixture([COUNTER], { assigned: ['branch-a'] });
    await path.run(f.caller());
    const unexpired = { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] };
    // Both reads, the canonical can() and the counter family check, filter expiry.
    expect(f.db.user.findUnique).toHaveBeenCalledTimes(2);
    for (const [args] of f.db.user.findUnique.mock.calls as unknown as [
      { select: { permissionOverrides: { where: unknown } } },
    ][])
      expect(args.select.permissionOverrides.where).toEqual(unexpired);
  });

  it.each(drawerPaths)(
    '$name authorizes before the settlement transaction starts',
    async (path) => {
      const f = fixture([COUNTER], { assigned: ['branch-a'] });
      await path.run(f.caller());
      const [lastAuthorizationRead] =
        f.db.pharmacyBranchAssignment.findMany.mock.invocationCallOrder;
      const [transaction] = f.db.$transaction.mock.invocationCallOrder;
      expect(lastAuthorizationRead).toBeLessThan(transaction);
    }
  );

  it.each(drawerPaths)('$name denies a member with no counter grant', async (path) => {
    const f = fixture([], { assigned: ['branch-a'] });
    await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(f.db.$transaction).not.toHaveBeenCalled();
    for (const command of settlement()) expect(command).not.toHaveBeenCalled();
  });

  it.each(
    drawerPaths.flatMap((path) =>
      [
        { capability: 'pharmacy:dispense', effect: 'ALLOW' as const },
        { capability: 'pharmacy:receipt', effect: 'ALLOW' as const },
        { capability: 'pharmacy.counter', effect: 'ALLOW' as const },
      ].map((grant) => ({ ...path, grant }))
    )
  )('$name does not accept $grant.capability as counter authority', async ({ run, grant }) => {
    const f = fixture([grant], { assigned: ['branch-a'] });
    await expect(run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it.each(drawerPaths)(
    '$name denies a counter operator with no branch assignment',
    async (path) => {
      const f = fixture([COUNTER]);
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)(
    '$name denies a counter operator assigned only to another branch',
    async (path) => {
      const f = fixture([COUNTER], { assigned: ['branch-b'] });
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)(
    '$name refuses another tenant’s branch before reading the member',
    async (path) => {
      const f = fixture([COUNTER], { assigned: ['foreign-branch'] });
      await expect(path.run(f.caller(), 'foreign-branch')).rejects.toMatchObject(OUTSIDE);
      expect(f.db.user.findUnique).not.toHaveBeenCalled();
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)('$name denies an inactive member', async (path) => {
    const f = fixture([COUNTER], { assigned: ['branch-a'], memberStatus: 'SUSPENDED' });
    await expect(path.run(f.caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it.each(drawerPaths.flatMap((path) => denyWins.map((rules) => ({ ...path, rules }))))(
    '$name: $rules.name',
    async ({ run, rules }) => {
      const f = fixture(rules.role, { overrides: rules.overrides, assigned: ['branch-a'] });
      await expect(run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
      for (const command of settlement()) expect(command).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)(
    '$name keeps an explicit DENY binding on an organization administrator',
    async (path) => {
      const f = fixture([{ capability: 'pharmacy:counter', effect: 'DENY' }], {
        role: 'ADMIN',
        overrides: [COUNTER],
      });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)(
    '$name does not let a session ADMIN without a counter grant open the drawer family',
    async (path) => {
      const f = fixture([], { role: 'ADMIN' });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(drawerPaths)(
    '$name refuses a counter-capable role ADMIN with no assignment and no all-branches grant',
    async (path) => {
      const f = fixture([COUNTER], { role: 'ADMIN' });
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(
    drawerPaths.flatMap((path) => (['owner', 'holder'] as const).map((kind) => ({ ...path, kind })))
  )(
    '$name keeps the audited administrator branch exception for the counter-capable $kind',
    async ({ run, kind }) => {
      const f = fixture([COUNTER], { role: 'ADMIN', kind });
      await expect(run(f.caller())).resolves.toBeDefined();
      expect(f.context.audit.detail).toMatchObject({
        targetType: 'PharmacyBranch',
        targetId: 'branch-a',
        metadata: {
          branchId: 'branch-a',
          reason: 'org-admin-receipt-access-without-branch-assignment',
        },
      });
    }
  );

  it.each(drawerPaths)(
    '$name refuses a counter-capable role ADMIN assigned elsewhere',
    async (path) => {
      const f = fixture([COUNTER], { role: 'ADMIN', assigned: ['branch-b'] });
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(
    drawerPaths.flatMap((path) => (['owner', 'holder'] as const).map((kind) => ({ ...path, kind })))
  )(
    '$name lets the counter-capable $kind assigned elsewhere use this branch, audited',
    async ({ run, kind }) => {
      const f = fixture([COUNTER], { role: 'ADMIN', kind, assigned: ['branch-b'] });
      await expect(run(f.caller())).resolves.toBeDefined();
      expect(f.context.audit.detail).toMatchObject({
        targetId: 'branch-a',
        metadata: { reason: 'org-admin-receipt-access' },
      });
    }
  );
});

const MANAGE: Rule = { capability: 'pharmacy:manage', effect: 'ALLOW' };

/** Each case holds a manager ALLOW that admits on its own, and a DENY that must win. */
const managerDenyWins: { name: string; role: Rule[]; overrides: Rule[] }[] = [
  {
    name: 'a role DENY beats a user ALLOW',
    role: [{ capability: 'pharmacy:manage', effect: 'DENY' }],
    overrides: [MANAGE],
  },
  {
    name: 'a user DENY beats a role ALLOW',
    role: [MANAGE],
    overrides: [{ capability: 'pharmacy:manage', effect: 'DENY' }],
  },
  {
    name: 'a role wildcard DENY beats a user ALLOW',
    role: [{ capability: 'pharmacy:*', effect: 'DENY' }],
    overrides: [MANAGE],
  },
  {
    name: 'a user all-capability DENY beats a role ALLOW',
    role: [MANAGE],
    overrides: [{ capability: '*', effect: 'DENY' }],
  },
  {
    name: 'a role DENY on the legacy pharmacy.manage alias beats a user ALLOW',
    role: [{ capability: 'pharmacy.manage', effect: 'DENY' }],
    overrides: [MANAGE],
  },
  {
    name: 'a user DENY on pharmacy:counter still binds a manager',
    role: [MANAGE, COUNTER],
    overrides: [{ capability: 'pharmacy:counter', effect: 'DENY' }],
  },
];

describe('drawer cash control is manager or owner only (DEV-31)', () => {
  it.each(managerDrawerPaths)(
    '$name refuses an assigned cashier holding only the counter grant',
    async (path) => {
      const f = fixture([COUNTER, { capability: 'pharmacy:orders', effect: 'ALLOW' }], {
        assigned: ['branch-a'],
      });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
      for (const command of settlement()) expect(command).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)(
    '$name refuses a pharmacist holding the counter and day-close grants',
    async (path) => {
      const f = fixture([COUNTER, { capability: 'pharmacy:close', effect: 'ALLOW' }], {
        assigned: ['branch-a'],
      });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)('$name allows an assigned manager', async (path) => {
    const f = fixture([MANAGE], { assigned: ['branch-a'] });
    await expect(path.run(f.caller())).resolves.toBeDefined();
    expect(f.db.$transaction).toHaveBeenCalledTimes(1);
    expect(path.command()).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org-a', branchId: 'branch-a', actorId: 'user-a' },
      expect.objectContaining({ branchId: 'branch-a' }),
      ...(path.options ?? [])
    );
  });

  it.each(managerDrawerPaths)(
    '$name admits a manager grant held only as a user override',
    async (path) => {
      const f = fixture([], { overrides: [MANAGE], assigned: ['branch-a'] });
      await expect(path.run(f.caller())).resolves.toBeDefined();
      expect(f.db.$transaction).toHaveBeenCalledTimes(1);
    }
  );

  it.each(
    managerDrawerPaths.flatMap((path) =>
      ['*', 'pharmacy:*'].map((capability) => ({ ...path, capability }))
    )
  )('$name accepts the owner’s $capability grant', async ({ run, capability }) => {
    const f = fixture([{ capability, effect: 'ALLOW' }], { assigned: ['branch-a'] });
    await expect(run(f.caller())).resolves.toBeDefined();
    expect(f.db.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each(managerDrawerPaths)('$name lets a solo owner use any branch, audited', async (path) => {
    const f = fixture([{ capability: 'pharmacy:*', effect: 'ALLOW' }], {
      role: 'ADMIN',
      kind: 'owner',
    });
    await expect(path.run(f.caller())).resolves.toBeDefined();
    expect(f.context.audit.detail).toMatchObject({
      targetType: 'PharmacyBranch',
      targetId: 'branch-a',
      metadata: { reason: 'org-admin-receipt-access-without-branch-assignment' },
    });
  });

  it.each(managerDrawerPaths)(
    '$name refuses a role ADMIN holding pharmacy:* with no assignment and no all-branches grant',
    async (path) => {
      const f = fixture([{ capability: 'pharmacy:*', effect: 'ALLOW' }], { role: 'ADMIN' });
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)(
    '$name lets a holder of the personal all-branches grant use any branch, audited',
    async (path) => {
      const f = fixture([MANAGE], { kind: 'holder' });
      await expect(path.run(f.caller())).resolves.toBeDefined();
      expect(f.context.audit.detail).toMatchObject({
        targetId: 'branch-a',
        metadata: { reason: 'org-admin-receipt-access-without-branch-assignment' },
      });
    }
  );

  it.each(managerDrawerPaths)(
    '$name does not let a session ADMIN without a manager grant through',
    async (path) => {
      const f = fixture([COUNTER], { role: 'ADMIN' });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)(
    '$name does not accept the legacy pharmacy.manage alias as manager authority',
    async (path) => {
      const f = fixture([{ capability: 'pharmacy.manage', effect: 'ALLOW' }], {
        assigned: ['branch-a'],
      });
      await expect(path.run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)('$name denies a manager with no branch assignment', async (path) => {
    const f = fixture([MANAGE]);
    await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it.each(managerDrawerPaths)(
    '$name denies a manager assigned only to another branch',
    async (path) => {
      const f = fixture([MANAGE], { assigned: ['branch-b'] });
      await expect(path.run(f.caller())).rejects.toMatchObject(OUTSIDE);
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)(
    '$name refuses another tenant’s branch before reading the member',
    async (path) => {
      const f = fixture([MANAGE], { assigned: ['foreign-branch'] });
      await expect(path.run(f.caller(), 'foreign-branch')).rejects.toMatchObject(OUTSIDE);
      expect(f.db.user.findUnique).not.toHaveBeenCalled();
      expect(f.db.$transaction).not.toHaveBeenCalled();
    }
  );

  it.each(managerDrawerPaths)('$name denies an inactive manager', async (path) => {
    const f = fixture([MANAGE], { assigned: ['branch-a'], memberStatus: 'SUSPENDED' });
    await expect(path.run(f.caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it.each(
    managerDrawerPaths.flatMap((path) => managerDenyWins.map((rules) => ({ ...path, rules })))
  )('$name: $rules.name', async ({ run, rules }) => {
    const f = fixture(rules.role, { overrides: rules.overrides, assigned: ['branch-a'] });
    await expect(run(f.caller())).rejects.toMatchObject(NO_PERMISSION);
    expect(f.db.$transaction).not.toHaveBeenCalled();
    for (const command of settlement()) expect(command).not.toHaveBeenCalled();
  });
});

const cashTender = (caller: Caller) =>
  caller.tender({
    branchId: 'branch-a',
    saleId: 'sale-a',
    deviceId: 'device-a',
    businessDate: new Date('2026-10-01T00:00:00.000Z'),
    type: 'CASH',
    amountMinor: 100,
    idempotencyKey: 'deny-wins-cash',
  });

const counterPaths: { name: string; run: (caller: Caller) => Promise<unknown>; read: unknown }[] = [
  {
    name: 'counterCart',
    run: (caller) => caller.counterCart({ branchId: 'branch-a', saleId: 'sale-a' }),
    read: readCounterCart,
  },
  {
    name: 'counterReceiptFormat',
    run: (caller) => caller.counterReceiptFormat({ branchId: 'branch-a' }),
    read: readPharmacyReceiptFormat,
  },
  { name: 'cash tender', run: cashTender, read: applyPharmacyTender },
];

describe('counter receipt reads and cash tender keep DENY over ALLOW (DEV-659)', () => {
  it.each(counterPaths)(
    '$name admits a counter grant held only as a user override',
    async (path) => {
      const f = fixture([], { overrides: [COUNTER], assigned: ['branch-a'] });
      await expect(path.run(f.caller())).resolves.toBeDefined();
      expect(path.read).toHaveBeenCalledTimes(1);
    }
  );

  it.each(counterPaths)('$name admits an assigned counter operator', async (path) => {
    const f = fixture([COUNTER], { assigned: ['branch-a'] });
    await expect(path.run(f.caller())).resolves.toBeDefined();
    expect(path.read).toHaveBeenCalledTimes(1);
  });

  it.each(counterPaths.flatMap((path) => denyWins.map((rules) => ({ ...path, rules }))))(
    '$name: $rules.name',
    async ({ run, read, rules }) => {
      const f = fixture(rules.role, { overrides: rules.overrides, assigned: ['branch-a'] });
      await expect(run(f.caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(read).not.toHaveBeenCalled();
    }
  );
});

describe('settlementAccess decides who sees the counter payment controls (DEV-97)', () => {
  const roleRules = (key: string): Rule[] =>
    PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!.capabilities.map((capability) => ({
      capability,
      effect: 'ALLOW',
    }));

  it.each([
    ['pharmacist', false],
    ['cashier', true],
  ])('answers for the default %s role: %s', async (key, authorized) => {
    const f = fixture(roleRules(key));
    await expect(f.caller().settlementAccess()).resolves.toEqual({
      authorized,
      userId: 'user-a',
      organizationId: 'org-a',
    });
    expect(f.db.$transaction).not.toHaveBeenCalled();
  });

  it('allows a pharmacist an owner granted pharmacy:counter, without changing the role', async () => {
    const f = fixture(roleRules('pharmacist'), { overrides: [COUNTER] });
    await expect(f.caller().settlementAccess()).resolves.toMatchObject({ authorized: true });
  });

  it('honours an explicit counter DENY over the cashier grant', async () => {
    const f = fixture(roleRules('cashier'), {
      overrides: [{ capability: 'pharmacy:counter', effect: 'DENY' }],
    });
    await expect(f.caller().settlementAccess()).resolves.toMatchObject({ authorized: false });
  });

  it.each([
    { type: 'CASH' as const, amountMinor: 100, cashReceivedMinor: 100 },
    {
      type: 'CARD' as const,
      amountMinor: 100,
      providerRef: '4242',
      approvalCode: 'A1B2C3',
    },
  ])(
    'refuses $type tender to a default pharmacist before any payment is written',
    async (tender) => {
      const f = fixture(roleRules('pharmacist'), { assigned: ['branch-a'] });
      await expect(
        f.caller().tender({
          branchId: 'branch-a',
          saleId: 'sale-a',
          deviceId: 'device-a',
          businessDate: new Date('2026-10-01T00:00:00.000Z'),
          idempotencyKey: `dev-97-${tender.type}`,
          ...tender,
        })
      ).rejects.toMatchObject(NO_PERMISSION);
      expect(f.db.$transaction).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    }
  );

  it('keeps the payment controls for the opt-in Pharmacist and cashier role (DEV-622)', async () => {
    const f = fixture(roleRules('pharmacist-cashier'), { assigned: ['branch-a'] });
    await expect(f.caller().settlementAccess()).resolves.toEqual({
      authorized: true,
      userId: 'user-a',
      organizationId: 'org-a',
    });
    await expect(cashTender(f.caller())).resolves.toMatchObject({ tenderId: 'tender-1' });
    expect(applyPharmacyTender).toHaveBeenCalledOnce();
  });

  it('still refuses a drawer to a default pharmacist on the server', async () => {
    const f = fixture(roleRules('pharmacist'), { assigned: ['branch-a'] });
    await expect(
      f.caller().openDrawer({
        branchId: 'branch-a',
        deviceId: 'device-a',
        businessDate: new Date(),
        openingFloatMinor: 0,
      })
    ).rejects.toMatchObject(NO_PERMISSION);
  });
});

describe('drawerCashiers lists only people who can take payments (QA pack 05)', () => {
  const MANAGE: Rule = { capability: 'pharmacy:manage', effect: 'ALLOW' };

  it('drops assigned members the counter gate refuses', async () => {
    const f = fixture([MANAGE], { assigned: ['branch-a'] });
    const row = (id: string, name: string) => ({
      branchId: 'branch-a',
      user: { id, name, role: 'EMPLOYEE', department: 'COUNTER', status: 'ACTIVE' },
    });
    f.db.pharmacyBranchAssignment.findMany = vi.fn(async () => [
      row('cashier-1', 'Zara'),
      row('stockist-1', 'Adil'),
      row('cashier-2', 'Bilal'),
    ]) as never;
    vi.mocked(counterOperatorDenial).mockImplementation(async (_db, user) =>
      user.id === 'stockist-1' ? 'forbidden' : null
    );
    try {
      await expect(f.caller().drawerCashiers({ branchId: 'branch-a' })).resolves.toEqual([
        { id: 'cashier-2', name: 'Bilal' },
        { id: 'cashier-1', name: 'Zara' },
      ]);
    } finally {
      const actual = await vi.importActual<typeof import('@/lib/pharmacy/counter-capability')>(
        '@/lib/pharmacy/counter-capability'
      );
      vi.mocked(counterOperatorDenial).mockImplementation(actual.counterOperatorDenial);
    }
  });
});
