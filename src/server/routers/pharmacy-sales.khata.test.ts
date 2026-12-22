import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
// DEV-647: the manager/owner refund gate has its own suite (pharmacy-sales.refund-pin.test.ts).
vi.mock('@/lib/pharmacy/refund-authorization', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/refund-authorization')>()),
  actorMayRefund: async () => true,
  authenticateRefundPin: async () => ({ verified: true }),
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  recordAudit: vi.fn(),
}));
vi.mock('@/lib/pharmacy/settlement', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/settlement')>()),
  refundPharmacyTender: vi.fn(),
  applyPharmacyTender: vi.fn(),
  readPharmacyTenderOutcome: vi.fn(),
}));
// DEV-290: the till's PIN approval has its own suite (counter-line-approval.test.ts).
vi.mock('@/lib/pharmacy/counter-line-approval', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/counter-line-approval')>()),
  authorizeCounterApproval: vi.fn(),
  confirmCounterApproval: vi.fn(),
  listCounterApprovers: vi.fn(),
  // DEV-806: the real shared approver check, observed so the password route is seen to use it.
  mayApproveCounterLine: vi.fn(
    (await original<typeof import('@/lib/pharmacy/counter-line-approval')>()).mayApproveCounterLine
  ),
  // Most fixtures model a solo owner/manager; the second-person tests override this.
  isSoleActiveApprover: vi.fn(async () => true),
}));
vi.mock('@/lib/pharmacy/khata-repayment', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/khata-repayment')>()),
  recordKhataRepayment: vi.fn(),
  searchKhataRepaymentAccounts: vi.fn(),
}));
import {
  applyPharmacyTender,
  readPharmacyTenderOutcome,
  refundPharmacyTender,
} from '@/lib/pharmacy/settlement';
import { APPROVAL_AUTHENTICATOR_SETUP_MESSAGE } from '@/lib/auth/session-state';
import { NO_PIN_SET_MESSAGE } from '@/lib/pharmacy/own-pin-policy';
import { FinancePostingError } from '@/lib/finance/journal';
import { FamilyKhataError } from '@/lib/pharmacy/family-khata';
import {
  authorizeCounterApproval,
  confirmCounterApproval,
  CounterApprovalDenied,
  isSoleActiveApprover,
  listCounterApprovers,
  mayApproveCounterLine,
} from '@/lib/pharmacy/counter-line-approval';
import { recordKhataRepayment, searchKhataRepaymentAccounts } from '@/lib/pharmacy/khata-repayment';
import { can, subjectFromSession } from '@/lib/abac';
import * as abac from '@/lib/abac';
import { pharmacyRegulatoryFixture } from '@/lib/test-support/pharmacy-regulatory';
import { recordAudit } from '@/server/audit';
import { router, type TRPCContext } from '../trpc';
import { pharmacySalesRouter } from './pharmacy-sales';
const canSpy = vi.spyOn(abac, 'can');
const app = router({ pharmacySales: pharmacySalesRouter });
const input = {
  branchId: 'branch-a',
  saleId: 'sale-a',
  deviceId: 'device-a',
  businessDate: new Date('2026-10-02'),
  type: 'KHATA' as const,
  amountMinor: 100,
  idempotencyKey: 'key-a',
  familyAccountId: 'family-a',
};
type Permission = { capability: string; effect: 'ALLOW' | 'DENY' };

function fixture(
  permissions: Permission[] = [{ capability: 'pharmacy:counter', effect: 'ALLOW' }],
  role: 'ADMIN' | 'EMPLOYEE' = 'ADMIN',
  overrides: Permission[] = []
) {
  const member = {
    status: 'ACTIVE',
    organizationId: 'org-a',
    organizationRole: {
      permissions: [...permissions] as { capability: string; effect: string }[],
    },
    permissionOverrides: [...overrides] as { capability: string; effect: string }[],
  };
  const { rules, profile } = pharmacyRegulatoryFixture('branch-a');
  const db = {
    organization: {
      findUnique: vi.fn().mockResolvedValue({ status: 'ACTIVE' }),
      findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: true }),
    },
    restaurantOperatorCredential: { findFirst: vi.fn().mockResolvedValue({ id: 'own-pin' }) },
    approvalAuthenticator: { findFirst: vi.fn().mockResolvedValue(null) },
    branchRegulatoryProfile: {
      findFirst: vi.fn().mockResolvedValue({
        ...profile,
        branch: { active: true, provinceCode: 'PB', addressLine: '1 Test Road', city: 'Lahore' },
        jurisdictionRuleSet: rules,
      }),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: vi.fn(),
    user: {
      findUnique: vi.fn(async () => member),
      // OW3: `branchReach` reads this live row; `role` is the database role.
      findFirst: vi.fn(async () => ({ ...member, role })),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => [{ branchId: 'branch-a' }]),
      // DEV-821: the drawer-manager decision's branch assignment.
      findFirst: vi.fn(async () => ({ branchId: 'branch-a' })),
    },
    pharmacyBranch: {
      findFirst: vi.fn().mockResolvedValue({ id: 'branch-a' }),
      // `branchReach` lists the active branches of the organization for an owner or a holder.
      findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
        (where.id?.in ?? ['branch-a']).map((id) => ({ id }))
      ),
    },
    pharmacyTender: { findFirst: vi.fn().mockResolvedValue({ type: 'CREDIT' }) },
    pharmacySale: { findFirst: vi.fn().mockResolvedValue({ customerId: 'customer-a' }) },
    pharmacyFamilyAccount: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'family-a',
          displayName: 'Family',
          creditLimitMinor: 100,
          members: [{ id: 'member-a' }],
        },
      ]),
      update: vi.fn().mockResolvedValue({}),
    },
    pharmacyKhataEvent: {
      findFirst: vi.fn(),
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
    },
    pharmacyKhataLimitDecision: { create: vi.fn().mockResolvedValue({}) },
  };
  db.$transaction.mockImplementation(async (callback) => callback(db));
  const user = {
    id: 'owner-a',
    role,
    status: 'ACTIVE',
    organizationId: 'org-a',
    passwordAuthenticatedAt: Date.now(),
  };
  const context = {
    db,
    entitlements: { organizationId: 'org-a', enabledModules: ['pharmacy-counter'], modules: [] },
    session: { expires: 'later', user },
    organization: { id: 'org-a', vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
  return {
    db,
    member,
    user,
    context,
    caller: () => app.createCaller(context as unknown as TRPCContext).pharmacySales,
  };
}
// DEV-806: a tenant ADMIN approves an over-limit charge only through a live pharmacy:manage grant.
const managingAdmin = (): Permission[] => [
  { capability: 'pharmacy:counter', effect: 'ALLOW' },
  { capability: 'pharmacy:manage', effect: 'ALLOW' },
];
// DEV-630: counter money writes book on the current business day, so the clock is
// pinned to the fixture's day (the fixture organization has no zone, so UTC).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-02T09:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readPharmacyTenderOutcome).mockResolvedValue({
    status: 'NOT_FOUND',
    replayUnsafe: true,
  });
  vi.mocked(applyPharmacyTender).mockResolvedValue({
    tenderId: 'tender-a',
    settled: false,
    receiptNumber: null,
    remainingMinor: 100,
    replayed: false,
  });
  vi.mocked(refundPharmacyTender).mockResolvedValue({
    refundId: 'refund-a',
    originalTenderId: 'tender-a',
    amountMinor: 50,
    replayed: false,
  });
});

describe('sale-scoped Khata account search (#2397)', () => {
  const sale = { branchId: input.branchId, saleId: input.saleId };

  function expectNoWrites(db: ReturnType<typeof fixture>['db']) {
    expect(db.pharmacyFamilyAccount.update).not.toHaveBeenCalled();
    expect(db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    expect(db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
    expect(recordKhataRepayment).not.toHaveBeenCalled();
  }

  it.each([
    { query: 'Saad', filter: { displayName: { contains: 'Saad', mode: 'insensitive' } } },
    { query: '987', filter: { payer: { phoneLast4: { contains: '987' } } } },
  ])('returns one masked page for the trimmed query "$query"', async ({ query, filter }) => {
    const { db, caller } = fixture(undefined, 'EMPLOYEE');
    const accounts = Array.from({ length: 11 }, (_, i) => ({
      id: `account-${i}`,
      displayName: `Saad ${i}`,
      creditLimitMinor: 2000,
      members: [{ id: `member-${i}` }],
      payerCustomerId: `payer-${i}`,
      payer: { phoneLast4: '9876' },
    }));
    db.pharmacyFamilyAccount.findMany
      .mockImplementationOnce(async ({ take }: { take: number }) => accounts.slice(0, take))
      .mockResolvedValueOnce([]);

    const page = await caller().khataAccounts({ ...sale, query: `  ${query}  ` });
    expect(db.$queryRaw).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: expect.stringContaining('app.current_branch_id'),
        values: [sale.branchId],
      })
    );
    expect(db.pharmacySale.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: sale.saleId, organizationId: 'org-a', branchId: sale.branchId },
      })
    );
    const eligible = {
      organizationId: 'org-a',
      branchId: sale.branchId,
      active: true,
      members: { some: { customerId: 'customer-a' } },
    };
    const pageOptions = {
      select: {
        id: true,
        displayName: true,
        creditLimitMinor: true,
        payerCustomerId: true,
        payer: { select: { phoneLast4: true } },
        members: { where: { customerId: 'customer-a' }, select: { id: true } },
      },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      take: 10,
    };
    expect(db.pharmacyFamilyAccount.findMany).toHaveBeenCalledTimes(2);
    expect(db.pharmacyFamilyAccount.findMany).toHaveBeenNthCalledWith(1, {
      ...pageOptions,
      where: { ...eligible, OR: expect.arrayContaining([filter]) },
    });
    expect(db.pharmacyFamilyAccount.findMany).toHaveBeenNthCalledWith(2, {
      ...pageOptions,
      where: { ...eligible, displayName: { equals: query, mode: 'insensitive' } },
    });
    expect(page).toEqual(
      accounts.slice(0, 10).map(({ id, displayName, creditLimitMinor, members }) => ({
        id,
        displayName,
        creditLimitMinor,
        memberId: members[0]!.id,
        maskedPhone: '•••• 9876',
        balanceMinor: 0,
      }))
    );
    expectNoWrites(db);
  });

  it('merges overlapping exact hits once and reads balances only for the final ten', async () => {
    const { db, caller } = fixture(undefined, 'EMPLOYEE');
    const accounts = Array.from({ length: 11 }, (_, i) => ({
      id: 'family-' + String(i).padStart(2, '0'),
      displayName: i < 9 ? 'A Saad ' + i : 'Saad',
      creditLimitMinor: 2000,
      members: [{ id: 'member-' + i }],
      payerCustomerId: 'payer-' + i,
      payer: { phoneLast4: '9876' },
    }));
    db.pharmacyFamilyAccount.findMany
      .mockResolvedValueOnce(accounts.slice(0, 10))
      .mockResolvedValueOnce(accounts.slice(9));

    const page = await caller().khataAccounts({ ...sale, query: 'saad' });
    const ids = [...accounts.slice(9), ...accounts.slice(0, 8)].map(({ id }) => id);
    expect(page.map(({ id }) => id)).toEqual(ids);
    expect(db.pharmacyFamilyAccount.findMany).toHaveBeenCalledTimes(2);
    expect(db.pharmacyKhataEvent.groupBy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', branchId: sale.branchId, familyAccountId: { in: ids } },
      })
    );
    expectNoWrites(db);
  });

  it('accepts 120 characters after trimming and rejects 121 before another search', async () => {
    const { db, caller } = fixture();
    const query = 'a'.repeat(120);
    await expect(caller().khataAccounts({ ...sale, query: ` ${query} ` })).resolves.toHaveLength(1);
    await expect(caller().khataAccounts({ ...sale, query: query + 'b' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(db.pharmacySale.findFirst).toHaveBeenCalledTimes(1);
    expect(db.pharmacyFamilyAccount.findMany).toHaveBeenCalledTimes(1);
    expectNoWrites(db);
  });
});

describe('Khata read and write permissions (#831)', () => {
  const finance: Permission[] = [{ capability: 'reports:financial', effect: 'ALLOW' }];
  // DEV-647: the manager PIN is checked by the router and never reaches settlement.
  const settlement = {
    branchId: 'branch-a',
    originalTenderId: 'tender-a',
    deviceId: 'device-a',
    businessDate: input.businessDate,
    amountMinor: 50,
    reason: 'Return',
    idempotencyKey: 'refund-a',
  };
  const refund = { ...settlement, managerPin: '1234' };

  it('allows reports-only account, statement and tender-outcome reads without posting', async () => {
    const f = fixture(finance, 'EMPLOYEE');
    const account = {
      id: 'family-a',
      displayName: 'Family',
      creditLimitMinor: 100,
      memberId: 'member-a',
      balanceMinor: 0,
    };
    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).resolves.toEqual([account]);
    await expect(
      f.caller().khataStatement({
        branchId: 'branch-a',
        saleId: 'sale-a',
        familyAccountId: 'family-a',
      })
    ).resolves.toEqual({ account, generatedAt: expect.any(Date), truncated: false, entries: [] });
    await expect(f.caller().tenderOutcome(input)).resolves.toEqual({
      status: 'NOT_FOUND',
      replayUnsafe: true,
    });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
  });

  it.each(['KHATA', 'CREDIT'] as const)(
    'denies reports-only %s charges before writing',
    async (type) => {
      const f = fixture(finance, 'EMPLOYEE');
      await expect(f.caller().tender({ ...input, type })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Pharmacy counter permission required.',
      });
      expect(f.db.$transaction).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
    }
  );

  it('denies a reports-only credit refund before opening a transaction', async () => {
    const f = fixture(finance, 'EMPLOYEE');
    f.db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-a' }]);
    await expect(f.caller().refundTender(refund)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
  });

  it.each(['pharmacy:receipt', 'pharmacy:dispense'])(
    'does not let finance plus %s authorize a credit refund',
    async (capability) => {
      const f = fixture([...finance, { capability, effect: 'ALLOW' }], 'EMPLOYEE');
      f.db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-a' }]);
      await expect(f.caller().refundTender(refund)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Pharmacy counter permission required.',
      });
      expect(f.db.pharmacyTender.findFirst).toHaveBeenCalled();
      expect(refundPharmacyTender).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    }
  );

  it.each(['*', 'pharmacy:*', 'pharmacy:counter'])(
    'preserves owner %s access to charges and credit refunds',
    async (capability) => {
      const f = fixture([{ capability, effect: 'ALLOW' }]);
      await expect(f.caller().tender(input)).resolves.toMatchObject({ tenderId: 'tender-a' });
      expect(applyPharmacyTender).toHaveBeenCalledExactlyOnceWith(
        f.db,
        { organizationId: 'org-a', branchId: 'branch-a', actorId: 'owner-a' },
        { ...input, type: 'CREDIT' },
        undefined,
        { requireCurrentBusinessDate: true }
      );
      expect(f.db.pharmacyKhataEvent.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ kind: 'CHARGE', amountMinor: 100 }),
      });

      vi.mocked(refundPharmacyTender).mockResolvedValue({
        refundId: 'refund-a',
        originalTenderId: 'tender-a',
        amountMinor: 50,
        replayed: false,
      });
      f.db.pharmacyKhataEvent.findFirst.mockResolvedValueOnce({
        id: 'khata:tender-a',
        familyAccountId: 'family-a',
      });
      await expect(f.caller().refundTender(refund)).resolves.toMatchObject({
        refundId: 'refund-a',
      });
      expect(refundPharmacyTender).toHaveBeenCalledExactlyOnceWith(
        f.db,
        { organizationId: 'org-a', branchId: 'branch-a', actorId: 'owner-a' },
        settlement,
        { requireCurrentBusinessDate: true }
      );
      expect(f.db.pharmacyKhataEvent.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ kind: 'PAYMENT', amountMinor: 50 }),
      });
    }
  );

  it.each(['*', 'pharmacy:*', 'pharmacy:counter'])(
    'lets a counter DENY override owner %s and financial access for writes',
    async (capability) => {
      const f = fixture([...finance, { capability, effect: 'ALLOW' }], 'ADMIN', [
        { capability: 'pharmacy:counter', effect: 'DENY' },
      ]);
      await expect(f.caller().tender(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(f.caller().refundTender(refund)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(f.db.$transaction).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
      expect(refundPharmacyTender).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    }
  );

  it('lets a role counter DENY beat a user counter ALLOW and financial access', async () => {
    const f = fixture(
      [...finance, { capability: 'pharmacy:counter', effect: 'DENY' }],
      'EMPLOYEE',
      [{ capability: 'pharmacy:counter', effect: 'ALLOW' }]
    );
    await expect(f.caller().tender(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
  });
});

type Caller = ReturnType<ReturnType<typeof fixture>['caller']>;
const khataPaths: { name: string; run: (caller: Caller, branchId: string) => Promise<unknown> }[] =
  [
    {
      name: 'accounts',
      run: (c, branchId) => c.khataAccounts({ branchId, saleId: input.saleId }),
    },
    {
      name: 'statement',
      run: (c, branchId) =>
        c.khataStatement({
          branchId,
          saleId: input.saleId,
          familyAccountId: input.familyAccountId,
        }),
    },
    { name: 'Khata charge', run: (c, branchId) => c.tender({ ...input, branchId }) },
    {
      name: 'credit charge',
      run: (c, branchId) => c.tender({ ...input, branchId, type: 'CREDIT' }),
    },
    { name: 'Khata outcome', run: (c, branchId) => c.tenderOutcome({ ...input, branchId }) },
    {
      name: 'credit outcome',
      run: (c, branchId) => c.tenderOutcome({ ...input, branchId, type: 'CREDIT' }),
    },
    {
      name: 'legacy credit outcome without a family account',
      run: (c, branchId) =>
        c.tenderOutcome({ ...input, branchId, type: 'CREDIT', familyAccountId: undefined }),
    },
    {
      name: 'credit refund',
      run: (c, branchId) =>
        c.refundTender({
          branchId,
          originalTenderId: 'tender-a',
          deviceId: input.deviceId,
          businessDate: input.businessDate,
          amountMinor: 50,
          reason: 'Return',
          idempotencyKey: 'refund-a',
          managerPin: '1234',
        }),
    },
  ];

describe.each(khataPaths)('Khata $name authorization', ({ run }) => {
  it('allows the assigned branch with real counter permissions and no dispense grant', async () => {
    const f = fixture();
    f.user.role = 'EMPLOYEE';
    await expect(run(f.caller(), 'branch-a')).resolves.toBeDefined();
  });

  it.each(['user', 'role'])(
    'keeps a %s clinical DENY separate from counter access',
    async (source) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      const denial = { capability: 'pharmacy:dispense', effect: 'DENY' };
      if (source === 'user') f.member.permissionOverrides = [denial];
      else f.member.organizationRole.permissions.push(denial);

      await expect(run(f.caller(), 'branch-a')).resolves.toBeDefined();
    }
  );

  it.each(['branch-b', 'unassigned'])(
    'denies a cashier assigned to %s before Khata data or money operations',
    async (assignment) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.db.pharmacyBranchAssignment.findMany.mockResolvedValue(
        assignment === 'unassigned' ? [] : [{ branchId: assignment }]
      );
      // Both branches are active in org-a; only branch assignment differs.
      await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your scope.',
      });
      expect(f.db.pharmacySale.findFirst).not.toHaveBeenCalled();
      expect(f.db.pharmacyFamilyAccount.findMany).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.findFirst).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.findMany).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
      expect(f.db.$queryRaw).not.toHaveBeenCalled();
      expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
      expect(refundPharmacyTender).not.toHaveBeenCalled();
    }
  );

  it.each(['user', 'role'])('honors a %s DENY despite another counter ALLOW', async (source) => {
    const f = fixture();
    f.user.role = 'EMPLOYEE';
    if (source === 'user') {
      f.member.permissionOverrides = [{ capability: 'pharmacy:counter', effect: 'DENY' }];
    } else {
      f.member.organizationRole.permissions = [{ capability: 'pharmacy:counter', effect: 'DENY' }];
      f.member.permissionOverrides = [{ capability: 'pharmacy:counter', effect: 'ALLOW' }];
    }
    await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
  });

  it.each(['pharmacy:dispense', 'pharmacy.counter'])(
    'rejects %s without a canonical counter grant',
    async (capability) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.member.organizationRole.permissions = [{ capability, effect: 'ALLOW' }];
      await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
      expect(refundPharmacyTender).not.toHaveBeenCalled();
    }
  );

  it.each(['session', 'database'])('rejects an inactive %s user', async (source) => {
    const f = fixture();
    if (source === 'session') f.user.status = 'INACTIVE';
    else f.member.status = 'INACTIVE';
    await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
  });

  // OW3: role ADMIN alone no longer reaches an unassigned branch (it used to succeed and be audited).
  it.each([{ assignments: [] }, { assignments: [{ branchId: 'branch-b' }] }])(
    'refuses a mere tenant administrator with assignments $assignments',
    async ({ assignments }) => {
      const f = fixture();
      f.db.pharmacyBranchAssignment.findMany.mockResolvedValue(assignments);
      await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your scope.',
      });
      expect(f.context.audit.detail).not.toHaveProperty('targetType');
    }
  );

  it.each([
    { who: 'owner', assignments: [] },
    { who: 'owner', assignments: [{ branchId: 'branch-b' }] },
    { who: 'holder', assignments: [] },
    { who: 'holder', assignments: [{ branchId: 'branch-b' }] },
  ])('preserves and audits $who access with assignments $assignments', async (c) => {
    const f =
      c.who === 'owner'
        ? fixture([{ capability: '*', effect: 'ALLOW' }], 'ADMIN')
        : fixture(undefined, 'EMPLOYEE', [
            { capability: 'pharmacy:all-branches', effect: 'ALLOW' },
          ]);
    f.db.pharmacyBranchAssignment.findMany.mockResolvedValue(c.assignments);
    await expect(run(f.caller(), 'branch-a')).resolves.toBeDefined();
    expect(f.context.audit.detail).toMatchObject({
      targetType: 'PharmacyBranch',
      targetId: 'branch-a',
      metadata: { branchId: 'branch-a' },
    });
  });
});

describe.each(
  khataPaths.filter(
    ({ name }) => name === 'accounts' || name === 'statement' || name.includes('outcome')
  )
)('Khata finance $name authorization', ({ run }) => {
  it('allows an assigned finance-only member to read', async () => {
    const f = fixture();
    f.user.role = 'EMPLOYEE';
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];
    await expect(run(f.caller(), 'branch-a')).resolves.toBeDefined();
  });

  it.each(['user', 'role'])(
    'keeps a %s clinical DENY separate from financial reads',
    async (source) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.member.organizationRole.permissions = [
        { capability: 'reports:financial', effect: 'ALLOW' },
      ];
      const denial = { capability: 'pharmacy:dispense', effect: 'DENY' };
      if (source === 'user') f.member.permissionOverrides = [denial];
      else f.member.organizationRole.permissions.push(denial);

      await expect(run(f.caller(), 'branch-a')).resolves.toBeDefined();
    }
  );

  it.each([{ assignments: [] }, { assignments: [{ branchId: 'branch-b' }] }])(
    'denies finance reads outside assignments $assignments',
    async ({ assignments }) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.member.organizationRole.permissions = [
        { capability: 'reports:financial', effect: 'ALLOW' },
      ];
      f.db.pharmacyBranchAssignment.findMany.mockResolvedValue(assignments);
      await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your scope.',
      });
      expect(f.db.pharmacySale.findFirst).not.toHaveBeenCalled();
      expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
    }
  );

  it('denies inactive finance members before reading evidence', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];
    f.member.status = 'INACTIVE';
    await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.pharmacySale.findFirst).not.toHaveBeenCalled();
    expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
  });

  it('does not let financial access bypass an explicit counter DENY', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];
    f.member.permissionOverrides = [{ capability: 'pharmacy:counter', effect: 'DENY' }];
    await expect(run(f.caller(), 'branch-a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.db.pharmacySale.findFirst).not.toHaveBeenCalled();
    expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
  });
});

describe('Khata router trust and recovery boundary', () => {
  it.each(['KHATA', 'CREDIT'] as const)(
    'refuses %s for onboarding organizations and branches without a profile, even with owner override',
    async (type) => {
      const f = fixture();
      f.db.organization.findUnique.mockResolvedValue({ status: 'ONBOARDING' });
      await expect(
        f.caller().tender({ ...input, type, ownerOverride: true })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'ORGANIZATION_NOT_ACTIVE',
      });
      expect(f.db.branchRegulatoryProfile.findFirst).not.toHaveBeenCalled();

      f.db.organization.findUnique.mockResolvedValue({ status: 'ACTIVE' });
      f.db.branchRegulatoryProfile.findFirst.mockResolvedValue(null);
      await expect(
        f.caller().tender({ ...input, type, ownerOverride: true })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'PROFILE_MISSING',
      });
      for (const errorCode of ['ORGANIZATION_NOT_ACTIVE', 'PROFILE_MISSING'])
        expect(recordAudit).toHaveBeenCalledWith(
          expect.objectContaining({ organizationId: 'org-a', targetId: 'branch-a', errorCode })
        );
      expect(applyPharmacyTender).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      // Only the gate's share locks ran; the sale row was never locked for a charge.
      const statements = f.db.$queryRaw.mock.calls.map(([sql]) =>
        Array.isArray(sql) ? sql.join('?') : String((sql as { sql?: string }).sql)
      );
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement).toContain('FOR SHARE');
        expect(statement).not.toContain('pharmacy_sales');
      }
    }
  );

  it.each(['CASH', 'CARD', 'BANK_TRANSFER', 'WALLET'])(
    'preserves the receipt permission boundary for a %s refund',
    async (type) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.member.permissionOverrides = [{ capability: 'pharmacy:dispense', effect: 'DENY' }];
      f.db.pharmacyTender.findFirst.mockResolvedValue({ type });

      await expect(
        f.caller().refundTender({
          branchId: input.branchId,
          originalTenderId: 'tender-a',
          deviceId: input.deviceId,
          businessDate: input.businessDate,
          amountMinor: 50,
          reason: 'Return',
          idempotencyKey: 'refund-a',
          managerPin: '1234',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(refundPharmacyTender).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['bootstrap admin wildcard', '*', ['pharmacy:counter']],
    ['counter operator', 'pharmacy:counter', ['pharmacy:counter']],
    ['finance operator', 'reports:financial', ['pharmacy:counter', 'reports:financial']],
  ])(
    'admits a %s without requiring clinical dispense permission',
    async (_name, grant, actions) => {
      const f = fixture();
      f.member.organizationRole.permissions = [{ capability: grant, effect: 'ALLOW' }];

      await expect(
        f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
      ).resolves.toEqual([expect.objectContaining({ id: 'family-a' })]);
      expect(canSpy.mock.calls.map(([, action]) => action)).toEqual(actions);
      expect(can).not.toHaveBeenCalledWith(
        expect.anything(),
        'pharmacy:dispense',
        expect.anything(),
        expect.anything()
      );
    }
  );

  it('does not treat clinical dispense permission as Khata access', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'pharmacy:dispense', effect: 'ALLOW' }];

    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Pharmacy counter or financial reports permission required.',
    });
    expect(canSpy.mock.calls.map(([, action]) => action)).toEqual([
      'pharmacy:counter',
      'reports:financial',
    ]);
    expect(can).not.toHaveBeenCalledWith(
      expect.anything(),
      'pharmacy:dispense',
      expect.anything(),
      expect.anything()
    );
  });

  it('lets a finance-only operator read statements and tender outcomes', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];

    await expect(
      f.caller().khataStatement({
        branchId: 'branch-a',
        saleId: 'sale-a',
        familyAccountId: 'family-a',
      })
    ).resolves.toBeDefined();
    await expect(f.caller().tenderOutcome(input)).resolves.toMatchObject({
      status: 'NOT_FOUND',
    });
    expect(readPharmacyTenderOutcome).toHaveBeenCalledWith(
      f.db,
      expect.objectContaining({ organizationId: 'org-a', branchId: 'branch-a' }),
      { ...input, type: 'CREDIT' }
    );
    expect(canSpy.mock.calls.map(([, action]) => action)).toEqual([
      'pharmacy:counter',
      'reports:financial',
      'pharmacy:counter',
      'reports:financial',
    ]);
  });

  it('allows a cashier with counter access to read and charge Khata without dispense access', async () => {
    const f = fixture();
    f.user.role = 'EMPLOYEE';
    await expect(
      can(subjectFromSession(f.user), 'pharmacy:dispense', undefined, { db: f.db as never })
    ).resolves.toBe(false);

    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).resolves.toEqual([
      expect.objectContaining({ id: 'family-a', balanceMinor: 0, creditLimitMinor: 100 }),
    ]);
    await expect(f.caller().tender(input)).resolves.toMatchObject({ tenderId: 'tender-a' });
    await expect(f.caller().tenderOutcome(input)).resolves.toEqual({
      status: 'NOT_FOUND',
      replayUnsafe: true,
    });

    expect(f.db.pharmacyBranchAssignment.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        userId: f.user.id,
        active: true,
        branch: { organizationId: 'org-a', active: true },
      },
      select: { branchId: true },
    });
  });
  it('uses server tenant, CREDIT settlement and an atomic member charge', async () => {
    const f = fixture();
    await f.caller().tender(input);
    expect(applyPharmacyTender).toHaveBeenCalledWith(
      f.db,
      { organizationId: 'org-a', branchId: 'branch-a', actorId: 'owner-a' },
      { ...input, type: 'CREDIT' },
      undefined,
      { requireCurrentBusinessDate: true }
    );
    expect(f.db.pharmacyKhataEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: 'khata:tender-a',
        memberId: 'member-a',
        dueAt: input.businessDate,
        familyAccountId: 'family-a',
        kind: 'CHARGE',
        amountMinor: 100,
      }),
    });
  });
  it('does not let a finance-only operator create or refund Khata tenders', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];
    const refund = {
      branchId: 'branch-a',
      originalTenderId: 'tender-a',
      deviceId: 'device-a',
      businessDate: input.businessDate,
      amountMinor: 50,
      reason: 'Return',
      idempotencyKey: 'refund-a',
      managerPin: '1234',
    };

    await expect(f.caller().tender(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Pharmacy counter permission required.',
    });
    await expect(f.caller().refundTender(refund)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You do not have permission for this action.',
    });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(refundPharmacyTender).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
  });
  it('hands only the fresh server-session claim to the audited owner gate', async () => {
    const f = fixture(managingAdmin());
    await f.caller().tender({
      ...input,
      amountMinor: 101,
      ownerOverride: true,
      overrideReason: 'Regular family',
    });
    expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        reasons: expect.objectContaining({
          ownerAuthorizedByUserId: 'owner-a',
          ownerReauthenticatedAt: new Date(f.user.passwordAuthenticatedAt).toISOString(),
          overrideReason: 'Regular family',
        }),
      }),
    });
  });
  describe('DEV-290: owner or manager over-limit approval', () => {
    const counter = { capability: 'pharmacy:counter', effect: 'ALLOW' } as const;
    const overLimit = {
      ...input,
      amountMinor: 101,
      ownerOverride: true,
      overrideReason: 'Paying on Friday',
    };

    it.each([
      ['manager', [counter, { capability: 'pharmacy:manage', effect: 'ALLOW' }]],
      ['owner', [{ capability: 'pharmacy:*', effect: 'ALLOW' }]],
    ] as [string, Permission[]][])(
      'lets a non-ADMIN %s approve with a reason and audits the approver',
      async (_name, permissions) => {
        const f = fixture(permissions, 'EMPLOYEE');
        await f.caller().tender(overLimit);
        expect(f.db.pharmacyFamilyAccount.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { creditLimitMinor: 101 } })
        );
        expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            kind: 'OVERRIDDEN',
            appliedLimitMinor: 101,
            ownerActorId: 'owner-a',
            reasons: expect.objectContaining({
              ownerAuthorizedByUserId: 'owner-a',
              ownerReauthenticatedAt: new Date(f.user.passwordAuthenticatedAt).toISOString(),
              overrideReason: 'Paying on Friday',
            }),
          }),
        });
        expect(applyPharmacyTender).toHaveBeenCalledOnce();
        expect(f.db.pharmacyKhataEvent.create).toHaveBeenCalledOnce();
      }
    );

    it('keeps a cashier capped at the credit limit even with a reason', async () => {
      const f = fixture([counter], 'EMPLOYEE');
      await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'OWNER_ACTION_REQUIRED',
      });
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    });

    it('lets an explicit pharmacy:manage DENY revoke an owner wildcard approval', async () => {
      const f = fixture([{ capability: 'pharmacy:*', effect: 'ALLOW' }], 'EMPLOYEE', [
        { capability: 'pharmacy:manage', effect: 'DENY' },
      ]);
      await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
        message: 'OWNER_ACTION_REQUIRED',
      });
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
    });

    it('refuses a tenant ADMIN without pharmacy:manage, as the PIN route does (DEV-806)', async () => {
      const f = fixture([counter], 'ADMIN');
      await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'OWNER_ACTION_REQUIRED',
      });
      expect(mayApproveCounterLine).toHaveBeenCalledWith(
        f.db,
        expect.objectContaining({ id: 'owner-a', role: 'ADMIN' }),
        'KHATA_OVER_LIMIT',
        { source: 'TRPC' }
      );
      expect(isSoleActiveApprover).not.toHaveBeenCalled();
      expect(f.db.pharmacyFamilyAccount.update).not.toHaveBeenCalled();
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    });

    it('refuses a tenant ADMIN whose pharmacy:manage is explicitly denied (DEV-806)', async () => {
      const f = fixture(managingAdmin(), 'ADMIN', [
        { capability: 'pharmacy:manage', effect: 'DENY' },
      ]);
      await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
        message: 'OWNER_ACTION_REQUIRED',
      });
      expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    });

    it('lets a sole tenant ADMIN holding pharmacy:manage self-approve, audited (DEV-806)', async () => {
      const f = fixture(managingAdmin(), 'ADMIN');
      await f.caller().tender(overLimit);
      expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          ownerActorId: 'owner-a',
          reasons: expect.objectContaining({
            approvalPolicy: 'SOLE_APPROVER_PASSWORD_REAUTH',
            selfApproved: true,
          }),
        }),
      });
      expect(f.context.audit.detail).toMatchObject({
        metadata: {
          khataOverLimitApproval: {
            approvedByUserId: 'owner-a',
            approvalPolicy: 'SOLE_APPROVER_PASSWORD_REAUTH',
            selfApproved: true,
          },
        },
      });
      expect(applyPharmacyTender).toHaveBeenCalledOnce();
    });

    it('refuses a manager approval whose re-authentication is stale', async () => {
      const f = fixture([counter, { capability: 'pharmacy:manage', effect: 'ALLOW' }], 'EMPLOYEE');
      f.user.passwordAuthenticatedAt -= 301000;
      await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
        message: 'OWNER_ACTION_REQUIRED',
      });
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    });

    it.each([undefined, ' '])(
      'refuses an ADMIN or manager approval without a reason (%j)',
      async (overrideReason) => {
        for (const f of [
          fixture(managingAdmin()),
          fixture([counter, { capability: 'pharmacy:manage', effect: 'ALLOW' }], 'EMPLOYEE'),
        ]) {
          await expect(
            f.caller().tender({ ...overLimit, overrideReason } as never)
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
          expect(f.db.pharmacyFamilyAccount.update).not.toHaveBeenCalled();
          expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
        }
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      }
    );

    describe('password route: second-person rule', () => {
      const manager = [counter, { capability: 'pharmacy:manage', effect: 'ALLOW' }] as Permission[];

      it.each([
        [true, APPROVAL_AUTHENTICATOR_SETUP_MESSAGE],
        [false, NO_PIN_SET_MESSAGE],
      ] as const)(
        'requires a solo owner without either approval credential to set up first (authenticator required: %s)',
        async (required, message) => {
          const f = fixture([{ capability: '*', effect: 'ALLOW' }]);
          f.db.restaurantOperatorCredential.findFirst.mockResolvedValue(null);
          f.db.organization.findFirst.mockResolvedValue({ requireApprovalAuthenticator: required });
          await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message,
          });
          expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
          expect(applyPharmacyTender).not.toHaveBeenCalled();
        }
      );

      it('requires authenticator setup for a sole owner who already has a PIN', async () => {
        const f = fixture([{ capability: '*', effect: 'ALLOW' }]);
        await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: APPROVAL_AUTHENTICATOR_SETUP_MESSAGE,
        });
        expect(f.db.restaurantOperatorCredential.findFirst).not.toHaveBeenCalled();
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      });

      it('refuses a manager ringing the sale while another owner or manager exists', async () => {
        vi.mocked(isSoleActiveApprover).mockResolvedValueOnce(false);
        const f = fixture(manager, 'EMPLOYEE');
        await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'OWNER_ACTION_REQUIRED',
        });
        expect(isSoleActiveApprover).toHaveBeenCalledWith(
          f.db,
          expect.objectContaining({
            organizationId: 'org-a',
            branchId: 'branch-a',
            actorId: 'owner-a',
          }),
          'KHATA_OVER_LIMIT'
        );
        expect(f.db.pharmacyFamilyAccount.update).not.toHaveBeenCalled();
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      });

      it('refuses a tenant ADMIN self-approving while another owner or manager exists', async () => {
        vi.mocked(isSoleActiveApprover).mockResolvedValueOnce(false);
        const f = fixture(managingAdmin());
        await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
          message: 'OWNER_ACTION_REQUIRED',
        });
        expect(isSoleActiveApprover).toHaveBeenCalledOnce();
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      });

      it('lets the sole owner or manager self-approve, audited as self-approved', async () => {
        vi.mocked(isSoleActiveApprover).mockResolvedValueOnce(true);
        const f = fixture(manager, 'EMPLOYEE');
        await f.caller().tender(overLimit);
        expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            ownerActorId: 'owner-a',
            reasons: expect.objectContaining({
              ownerAuthorizedByUserId: 'owner-a',
              ownerReauthenticatedAt: new Date(f.user.passwordAuthenticatedAt).toISOString(),
              approvalPolicy: 'SOLE_APPROVER_PASSWORD_REAUTH',
              selfApproved: true,
              overrideReason: 'Paying on Friday',
            }),
          }),
        });
        expect(applyPharmacyTender).toHaveBeenCalledOnce();
      });

      it("checks the signed-in approver with the PIN route's shared approver check", async () => {
        const f = fixture(manager, 'EMPLOYEE');
        await f.caller().tender(overLimit);
        expect(mayApproveCounterLine).toHaveBeenCalledWith(
          f.db,
          expect.objectContaining({ id: 'owner-a', role: 'EMPLOYEE' }),
          'KHATA_OVER_LIMIT',
          { source: 'TRPC' }
        );
        expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledOnce();
      });

      it('does not consult the sole rule for a cashier, who is refused outright', async () => {
        const f = fixture([counter], 'EMPLOYEE');
        await expect(f.caller().tender(overLimit)).rejects.toMatchObject({
          message: 'OWNER_ACTION_REQUIRED',
        });
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      });
    });

    describe("manager or owner PIN at the cashier's till", () => {
      const managerPin = { staffProfileId: 'staff-manager', pin: '2468' };
      const pinApproval = {
        approvedByUserId: 'manager-a',
        approvalPolicy: 'MANAGER_PIN',
        selfApproved: false,
        credentialId: 'cred-manager',
      };
      const tillCharge = { ...overLimit, overLimitApproval: managerPin };

      it('refuses an anonymous approval without till proof before any charge or credential check', async () => {
        const f = fixture([counter], 'EMPLOYEE');
        await expect(
          f.caller().tender({ ...overLimit, overLimitApproval: { pin: '000000' } })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: expect.stringContaining('Choose the approver by name'),
        });
        expect(authorizeCounterApproval).not.toHaveBeenCalled();
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      });

      it('rejects code-only approval on tenderOutcome before reading the ledger', async () => {
        const f = fixture([counter], 'EMPLOYEE');
        await expect(
          f.caller().tenderOutcome({ ...overLimit, overLimitApproval: { pin: '000000' } })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('only accepted when taking payment'),
        });
        expect(readPharmacyTenderOutcome).not.toHaveBeenCalled();
        expect(authorizeCounterApproval).not.toHaveBeenCalled();
      });

      it('lets a cashier charge over the limit once a manager approves with their PIN', async () => {
        vi.mocked(authorizeCounterApproval).mockResolvedValue(pinApproval);
        // A cashier: counter access only, no pharmacy:manage and no tenant ADMIN.
        const f = fixture([counter], 'EMPLOYEE');
        await f.caller().tender(tillCharge);
        expect(authorizeCounterApproval).toHaveBeenCalledWith(
          f.db,
          expect.objectContaining({
            organizationId: 'org-a',
            branchId: 'branch-a',
            actorId: 'owner-a',
          }),
          'KHATA_OVER_LIMIT',
          managerPin
        );
        expect(confirmCounterApproval).toHaveBeenCalledWith(
          f.db,
          expect.objectContaining({ actorId: 'owner-a' }),
          'KHATA_OVER_LIMIT',
          pinApproval
        );
        expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            kind: 'OVERRIDDEN',
            appliedLimitMinor: 101,
            ownerActorId: 'manager-a',
            reasons: expect.objectContaining({
              ownerAuthorizedByUserId: 'manager-a',
              approvalPolicy: 'MANAGER_PIN',
              approvalCredentialId: 'cred-manager',
              selfApproved: false,
              operatorUserId: 'owner-a',
              overrideReason: 'Paying on Friday',
            }),
          }),
        });
        // The PIN is never part of the idempotent ledger payload.
        for (const call of [
          ...vi.mocked(applyPharmacyTender).mock.calls,
          ...vi.mocked(readPharmacyTenderOutcome).mock.calls,
        ])
          expect(call[2]).not.toHaveProperty('overLimitApproval');
        expect(f.db.pharmacyKhataEvent.create).toHaveBeenCalledOnce();
      });

      it('refuses a wrong or ineligible PIN before any Khata work', async () => {
        vi.mocked(authorizeCounterApproval).mockRejectedValue(
          new CounterApprovalDenied('KHATA_OVER_LIMIT')
        );
        const f = fixture([counter], 'EMPLOYEE');
        await expect(f.caller().tender(tillCharge)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message:
            'Charging over the Khata credit limit needs a manager or owner to approve it with their PIN.',
        });
        expect(f.db.$transaction).not.toHaveBeenCalled();
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      });

      it('refuses when the approver lost the right before the charge', async () => {
        vi.mocked(authorizeCounterApproval).mockResolvedValue(pinApproval);
        vi.mocked(confirmCounterApproval).mockRejectedValueOnce(
          new CounterApprovalDenied('KHATA_OVER_LIMIT')
        );
        const f = fixture([counter], 'EMPLOYEE');
        await expect(f.caller().tender(tillCharge)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
        expect(applyPharmacyTender).not.toHaveBeenCalled();
      });

      it('still requires a reason with a PIN approval', async () => {
        vi.mocked(authorizeCounterApproval).mockResolvedValue(pinApproval);
        const f = fixture([counter], 'EMPLOYEE');
        await expect(
          f.caller().tender({ ...tillCharge, overrideReason: undefined })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'OVERRIDE_REASON_REQUIRED' });
        expect(f.db.pharmacyKhataLimitDecision.create).not.toHaveBeenCalled();
      });

      it('records a solo owner self-approving with their own fresh PIN', async () => {
        vi.mocked(authorizeCounterApproval).mockResolvedValue({
          approvedByUserId: 'owner-a',
          approvalPolicy: 'SOLE_APPROVER_PIN_REAUTH',
          selfApproved: true,
          credentialId: 'cred-owner',
        });
        const f = fixture([{ capability: 'pharmacy:*', effect: 'ALLOW' }], 'EMPLOYEE');
        await f.caller().tender(tillCharge);
        expect(f.db.pharmacyKhataLimitDecision.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            ownerActorId: 'owner-a',
            reasons: expect.objectContaining({
              approvalPolicy: 'SOLE_APPROVER_PIN_REAUTH',
              selfApproved: true,
            }),
          }),
        });
      });

      it('lists the approvers for the till behind the Khata counter gate', async () => {
        vi.mocked(listCounterApprovers).mockResolvedValue([
          { id: 'staff-manager', name: 'Manager Sana', self: false },
        ]);
        const f = fixture([counter], 'EMPLOYEE');
        await expect(f.caller().khataOverLimitApprovers({ branchId: 'branch-a' })).resolves.toEqual(
          [{ id: 'staff-manager', name: 'Manager Sana', self: false }]
        );
        expect(listCounterApprovers).toHaveBeenCalledWith(
          f.db,
          expect.objectContaining({ organizationId: 'org-a', branchId: 'branch-a' }),
          'KHATA_OVER_LIMIT'
        );
        const finance = fixture([{ capability: 'reports:financial', effect: 'ALLOW' }], 'EMPLOYEE');
        await expect(
          finance.caller().khataOverLimitApprovers({ branchId: 'branch-a' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      });
    });

    it('rejects an override reason on a non-Khata tender', async () => {
      const f = fixture();
      await expect(
        f.caller().tender({
          branchId: input.branchId,
          saleId: input.saleId,
          deviceId: input.deviceId,
          businessDate: input.businessDate,
          type: 'CASH',
          amountMinor: 100,
          idempotencyKey: 'cash-a',
          overrideReason: 'Paying on Friday',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Khata fields require Khata tender.',
      });
      await expect(
        f.caller().tender({
          branchId: input.branchId,
          saleId: input.saleId,
          deviceId: input.deviceId,
          businessDate: input.businessDate,
          type: 'CASH',
          amountMinor: 100,
          idempotencyKey: 'cash-a',
          overLimitApproval: { staffProfileId: 'staff-manager', pin: '2468' },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Khata fields require Khata tender.',
      });
      expect(authorizeCounterApproval).not.toHaveBeenCalled();
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    });
  });
  it.each(['passwordAuthenticatedAt', 'organizationId', 'ownerAuthorizedByUserId'])(
    'rejects client %s',
    async (field) => {
      const f = fixture();
      await expect(
        f.caller().tender({ ...input, [field]: 'forged' } as never)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(applyPharmacyTender).not.toHaveBeenCalled();
    }
  );
  it('rejects stale owner evidence and non-owner override', async () => {
    const f = fixture(managingAdmin());
    f.user.passwordAuthenticatedAt -= 301000;
    await expect(
      f.caller().tender({ ...input, amountMinor: 101, ownerOverride: true })
    ).rejects.toMatchObject({ message: 'OWNER_ACTION_REQUIRED' });
    const nonOwner = fixture();
    nonOwner.user.role = 'EMPLOYEE';
    await expect(
      nonOwner.caller().tender({ ...input, amountMinor: 101, ownerOverride: true })
    ).rejects.toMatchObject({ message: 'OWNER_ACTION_REQUIRED' });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
  });
  it('replays exact accepted evidence without reauthorizing or duplicating a charge', async () => {
    const f = fixture();
    f.user.passwordAuthenticatedAt = 0;
    const result = { tenderId: 'tender-a', settled: true, receiptNumber: 1, remainingMinor: 0 };
    vi.mocked(readPharmacyTenderOutcome).mockResolvedValue({
      status: 'ACCEPTED',
      replayUnsafe: true,
      result,
    });
    expect(await f.caller().tender({ ...input, ownerOverride: true })).toEqual({
      ...result,
      replayed: true,
    });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(f.db.pharmacyKhataEvent.create).not.toHaveBeenCalled();
    await f.caller().tenderOutcome(input);
    expect(readPharmacyTenderOutcome).toHaveBeenLastCalledWith(
      f.db,
      expect.objectContaining({ organizationId: 'org-a' }),
      { ...input, type: 'CREDIT' }
    );
  });
  it('denies inactive branches, absent capability and a different vertical before money writes', async () => {
    const f = fixture();
    f.db.pharmacyBranch.findFirst.mockResolvedValue(null as never);
    await expect(f.caller().tender(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.db.pharmacyBranch.findFirst.mockResolvedValue({ id: 'branch-a' });
    f.member.organizationRole.permissions = [];
    await expect(f.caller().tender(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.member.organizationRole.permissions = [{ capability: 'pharmacy:counter', effect: 'ALLOW' }];
    f.context.organization.vertical = 'RESTAURANT';
    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
  });
  it('gates Khata with counter or finance access, never clinical dispense access', async () => {
    const f = fixture();
    f.member.organizationRole.permissions = [{ capability: 'reports:financial', effect: 'ALLOW' }];

    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).resolves.toEqual([expect.objectContaining({ id: 'family-a' })]);
    expect(can).toHaveBeenCalledWith(subjectFromSession(f.user), 'pharmacy:counter', undefined, {
      db: f.db,
      source: 'TRPC',
    });
    expect(can).toHaveBeenCalledWith(subjectFromSession(f.user), 'reports:financial', undefined, {
      db: f.db,
      source: 'TRPC',
    });
    expect(canSpy.mock.calls.map(([, action]) => action)).not.toContain('pharmacy:dispense');

    f.member.organizationRole.permissions = [{ capability: 'pharmacy:dispense', effect: 'ALLOW' }];
    await expect(
      f.caller().khataAccounts({ branchId: 'branch-a', saleId: 'sale-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('appends a refund payment once without editing the original charge', async () => {
    const f = fixture();
    const charge = { id: 'khata:tender-a', familyAccountId: 'family-a' };
    f.db.pharmacyKhataEvent.findFirst
      .mockResolvedValueOnce(charge)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(charge)
      .mockResolvedValueOnce({ id: 'khata-refund:refund-a' });
    vi.mocked(refundPharmacyTender).mockResolvedValue({
      refundId: 'refund-a',
      originalTenderId: 'tender-a',
      amountMinor: 50,
      replayed: false,
    });
    const refund = {
      branchId: 'branch-a',
      originalTenderId: 'tender-a',
      deviceId: 'device-a',
      businessDate: input.businessDate,
      amountMinor: 50,
      reason: 'Return',
      idempotencyKey: 'refund-a',
      managerPin: '1234',
    };
    await f.caller().refundTender(refund);
    await f.caller().refundTender(refund);
    expect(f.db.pharmacyKhataEvent.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        id: 'khata-refund:refund-a',
        kind: 'PAYMENT',
        settlesChargeId: 'khata:tender-a',
        amountMinor: 50,
      }),
    });
  });
});

describe('DEV-716 khataSignup', () => {
  const signup = {
    branchId: 'branch-a',
    saleId: 'sale-a',
    displayName: 'Ayesha',
    phone: '0300 1234567',
    consentGranted: true as const,
  };
  function signupDb(f: ReturnType<typeof fixture>) {
    const db = f.db as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
    db.pharmacyPatient = {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi
        .fn()
        .mockResolvedValue({ id: 'patient-a', displayName: 'Ayesha', phone: '03001234567' }),
    };
    let consented = false;
    db.patientConsent = {
      findFirst: vi.fn(async () => (consented ? { granted: true, revokedAt: null } : null)),
      findMany: vi.fn(async () =>
        consented
          ? [{ granted: true, revokedAt: null, recordedAt: new Date('2026-01-01T00:00:00.000Z') }]
          : []
      ),
      create: vi.fn(async () => {
        consented = true;
        return { id: 'consent-a' };
      }),
    };
    db.pharmacySaleLine = { findFirst: vi.fn().mockResolvedValue(null) };
    db.pharmacyCustomer = {
      upsert: vi
        .fn()
        .mockResolvedValue({ id: 'customer-a', displayName: 'Ayesha', phoneLast4: '4567' }),
    };
    db.pharmacySale = {
      findFirst: vi.fn().mockResolvedValue({ id: 'sale-a', status: 'OPEN' }),
      update: vi.fn().mockResolvedValue({}),
    };
    db.pharmacyFamilyAccount.findFirst = vi.fn().mockResolvedValue(null);
    db.pharmacyFamilyAccount.create = vi.fn().mockResolvedValue({ id: 'family-new' });
    db.pharmacyFamilyMember = { create: vi.fn().mockResolvedValue({ id: 'member-new' }) };
    db.pharmacyLoyaltyPointsEntry = { findFirst: vi.fn().mockResolvedValue(null) };
    f.db.$queryRaw.mockResolvedValue([{ id: 'patient-a' }]);
    return db;
  }

  it('lets a counter cashier open a 0-limit account linked to the sale', async () => {
    const f = fixture([{ capability: 'pharmacy:counter', effect: 'ALLOW' }], 'EMPLOYEE');
    const db = signupDb(f);
    await expect(f.caller().khataSignup(signup)).resolves.toEqual({
      customerId: 'customer-a',
      familyAccountId: 'family-new',
      created: true,
    });
    expect(db.patientConsent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ purpose: 'LOYALTY', granted: true, patientId: 'patient-a' }),
    });
    expect(db.pharmacySale.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { customerId: 'customer-a' } })
    );
    expect(db.pharmacyFamilyAccount.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ creditLimitMinor: 0 }) })
    );
  });

  it('rejects a client-supplied limit and missing consent at the input boundary', async () => {
    const f = fixture();
    const db = signupDb(f);
    await expect(
      f.caller().khataSignup({ ...signup, creditLimitMinor: 500000 } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      f.caller().khataSignup({ ...signup, consentGranted: false } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.caller().khataSignup({ ...signup, phone: undefined })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(db.pharmacyFamilyAccount.create).not.toHaveBeenCalled();
  });

  it('denies finance-only and dispense-only operators before any write', async () => {
    for (const capability of ['reports:financial', 'pharmacy:dispense']) {
      const f = fixture([{ capability, effect: 'ALLOW' }], 'EMPLOYEE');
      const db = signupDb(f);
      await expect(f.caller().khataSignup(signup)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(f.db.$transaction).not.toHaveBeenCalled();
      expect(db.pharmacyPatient.create).not.toHaveBeenCalled();
      expect(db.pharmacyFamilyAccount.create).not.toHaveBeenCalled();
    }
  });

  it('refuses a sale that is no longer open without opening an account', async () => {
    const f = fixture();
    const db = signupDb(f);
    db.pharmacySale.findFirst.mockResolvedValue(null);
    await expect(f.caller().khataSignup(signup)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(db.pharmacyFamilyAccount.create).not.toHaveBeenCalled();
  });
});

describe('K4 counter khata repayment (DEV-731)', () => {
  const payment = {
    branchId: 'branch-a',
    familyAccountId: 'family-a',
    amountMinor: 500,
    tender: 'CASH' as const,
    deviceId: 'device-a',
    businessDate: input.businessDate,
    idempotencyKey: 'khata-payment:1',
  };
  const slip = {
    receiptReference: 'KP-0123456789',
    familyAccountId: 'family-a',
    accountName: 'Family',
    amountMinor: 500,
    tender: 'CASH' as const,
    payerReference: null,
    balanceAfterMinor: 0,
    recordedAt: new Date('2026-11-15T06:00:00.000Z'),
    currency: 'PKR',
    replayed: false,
  };
  const counterScope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'owner-a' };

  it('records a counter repayment in one transaction bound to the branch', async () => {
    vi.mocked(recordKhataRepayment).mockResolvedValue(slip);
    const f = fixture();
    await expect(f.caller().recordKhataPayment(payment)).resolves.toEqual(slip);
    expect(f.db.$transaction).toHaveBeenCalledTimes(1);
    expect(f.db.$queryRaw).toHaveBeenCalled();
    // DEV-821: a counter-only user may pay only into a till they run.
    expect(recordKhataRepayment).toHaveBeenCalledExactlyOnceWith(f.db, counterScope, payment, {
      kind: 'COUNTER',
      actorIsManager: false,
    });
  });

  // DEV-821: a client-sent device only reaches a drawer through the caller's own
  // assigned branch, so an unassigned or other-branch user never reaches the drawer.
  it.each(['branch-b', 'unassigned'])(
    'refuses a cash repayment from a cashier assigned to %s before any drawer read',
    async (assignment) => {
      const f = fixture();
      f.user.role = 'EMPLOYEE';
      f.db.pharmacyBranchAssignment.findMany.mockResolvedValue(
        assignment === 'unassigned' ? [] : [{ branchId: assignment }]
      );
      await expect(f.caller().recordKhataPayment(payment)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your scope.',
      });
      expect(f.db.$transaction).not.toHaveBeenCalled();
      expect(recordKhataRepayment).not.toHaveBeenCalled();
    }
  );

  it('lists repayment accounts for counter users without a sale', async () => {
    vi.mocked(searchKhataRepaymentAccounts).mockResolvedValue([]);
    const f = fixture();
    await expect(
      f.caller().khataPaymentAccounts({ branchId: 'branch-a', query: 'Khan' })
    ).resolves.toEqual([]);
    expect(searchKhataRepaymentAccounts).toHaveBeenCalledExactlyOnceWith(
      f.db,
      counterScope,
      'Khan',
      undefined
    );
  });

  it('looks up an exact family only after confirming the assigned branch', async () => {
    vi.mocked(searchKhataRepaymentAccounts).mockResolvedValue([]);
    const f = fixture();
    f.user.role = 'EMPLOYEE';
    const input = { branchId: 'branch-a', familyAccountId: 'family-a' };
    f.db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-b' }]);
    await expect(f.caller().khataPaymentAccounts(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(searchKhataRepaymentAccounts).not.toHaveBeenCalled();
    f.db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-a' }]);
    await expect(f.caller().khataPaymentAccounts(input)).resolves.toEqual([]);
    expect(searchKhataRepaymentAccounts).toHaveBeenCalledExactlyOnceWith(
      f.db,
      counterScope,
      '',
      'family-a'
    );
  });

  it('denies reports-only users the repayment write before opening a transaction', async () => {
    const f = fixture([{ capability: 'reports:financial', effect: 'ALLOW' }], 'EMPLOYEE');
    await expect(f.caller().recordKhataPayment(payment)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Pharmacy counter permission required.',
    });
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(recordKhataRepayment).not.toHaveBeenCalled();
  });

  it('lets a counter DENY override owner access for repayments', async () => {
    const f = fixture([{ capability: '*', effect: 'ALLOW' }], 'ADMIN', [
      { capability: 'pharmacy:counter', effect: 'DENY' },
    ]);
    await expect(f.caller().recordKhataPayment(payment)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(recordKhataRepayment).not.toHaveBeenCalled();
  });

  it('answers ledger refusals as typed bad requests', async () => {
    vi.mocked(recordKhataRepayment).mockRejectedValue(
      new FamilyKhataError('PAYMENT_EXCEEDS_BALANCE')
    );
    const f = fixture();
    await expect(f.caller().recordKhataPayment(payment)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'PAYMENT_EXCEEDS_BALANCE',
    });
  });

  it('rejects a khata (credit) tender as the repayment tender', async () => {
    const f = fixture();
    await expect(
      f.caller().recordKhataPayment({ ...payment, tender: 'KHATA' as never })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.db.$transaction).not.toHaveBeenCalled();
    expect(recordKhataRepayment).not.toHaveBeenCalled();
  });
});

// DEV-821: whether the actor may use any open till of the branch is the counter's
// drawer-manager decision, where an explicit DENY wins; no request input can set it.
describe('DEV-821 the drawer operator decision', () => {
  const cash = {
    branchId: 'branch-a',
    saleId: 'sale-a',
    deviceId: 'device-a',
    businessDate: new Date('2026-10-02'),
    type: 'CASH' as const,
    amountMinor: 100,
    cashReceivedMinor: 100,
    idempotencyKey: 'cash-a',
  };
  const repayment = {
    branchId: 'branch-a',
    familyAccountId: 'family-a',
    amountMinor: 500,
    tender: 'CASH' as const,
    deviceId: 'device-a',
    businessDate: new Date('2026-10-02'),
    idempotencyKey: 'khata-payment:2',
  };
  const operatorOf = () => vi.mocked(applyPharmacyTender).mock.calls[0]![4];

  it("passes 'not a manager' for a cashier's cash tender", async () => {
    const f = fixture([{ capability: 'pharmacy:counter', effect: 'ALLOW' }], 'EMPLOYEE');
    await f.caller().tender(cash);
    expect(operatorOf()).toEqual({
      requireCurrentBusinessDate: true,
      drawerOperator: { kind: 'COUNTER', actorIsManager: false },
    });
  });

  it('passes manager for a manager or owner on the branch', async () => {
    const f = fixture(managingAdmin(), 'EMPLOYEE');
    await f.caller().tender(cash);
    expect(operatorOf()).toMatchObject({
      drawerOperator: { kind: 'COUNTER', actorIsManager: true },
    });
  });

  it('lets an explicit DENY on the manager family win over a manager ALLOW', async () => {
    const f = fixture(managingAdmin(), 'ADMIN', [
      { capability: 'pharmacy.manage', effect: 'DENY' },
    ]);
    await f.caller().tender(cash);
    expect(operatorOf()).toMatchObject({
      drawerOperator: { kind: 'COUNTER', actorIsManager: false },
    });
  });

  it('decides a khata cash repayment the same way', async () => {
    vi.mocked(recordKhataRepayment).mockResolvedValue({} as never);
    const f = fixture(managingAdmin(), 'EMPLOYEE');
    await f.caller().recordKhataPayment(repayment);
    expect(vi.mocked(recordKhataRepayment).mock.calls[0]![3]).toEqual({
      kind: 'COUNTER',
      actorIsManager: true,
    });
  });

  it('refuses a request that tries to supply the drawer operator itself', async () => {
    const f = fixture(managingAdmin());
    const replay = { drawerOperator: { kind: 'REGISTERED_DEVICE_REPLAY' } };
    await expect(f.caller().tender({ ...cash, ...replay } as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      f.caller().recordKhataPayment({ ...repayment, ...replay } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(applyPharmacyTender).not.toHaveBeenCalled();
    expect(recordKhataRepayment).not.toHaveBeenCalled();
  });
});

// DEV-877: the shared tRPC middleware maps the journal's closed-period refusal.
describe('DEV-877 counter period refusal', () => {
  it('returns a typed PERIOD_CLOSED refusal for a new tender', async () => {
    const f = fixture();
    vi.mocked(applyPharmacyTender).mockRejectedValueOnce(new FinancePostingError('PERIOD_CLOSED'));
    await expect(
      f.caller().tender({ ...input, type: 'CASH', familyAccountId: undefined })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'PERIOD_CLOSED' });
  });
});
