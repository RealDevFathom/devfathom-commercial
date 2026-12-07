import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  licensed: vi.fn(),
  branches: vi.fn(),
  branch: vi.fn(),
  account: vi.fn(),
  queryRaw: vi.fn(),
  ledger: vi.fn(),
  remind: vi.fn(),
  annotateAudit: vi.fn(),
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: mocks.can,
}));
vi.mock('@/lib/entitlements', () => ({
  hasModule: mocks.licensed,
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
  annotateAudit: mocks.annotateAudit,
}));
vi.mock('@/lib/pharmacy/family-khata', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/family-khata')>(
    '@/lib/pharmacy/family-khata'
  )),
  listKhataLedger: mocks.ledger,
}));
vi.mock('@/lib/pharmacy/whatsapp/khata-reminders', () => ({
  processDueWhatsAppKhataReminders: mocks.remind,
}));
import type { TRPCContext } from '@/server/trpc';
import { pharmacyKhataRouter } from './khata-router';
import { withReach, type ReachKind } from '../../../../../tests/helpers/branch-reach-fakes';

/** OW4: by default a role ADMIN assigned to branch-a only. */
function caller({
  role = 'ADMIN',
  organizationId = 'org-a',
  vertical = 'PHARMACY',
  kind = 'admin' as ReachKind,
  assigned = ['branch-a'],
} = {}) {
  const base = {
    pharmacyBranch: { findMany: mocks.branches, findFirst: mocks.branch },
    pharmacyFamilyAccount: { findFirst: mocks.account },
    $queryRaw: mocks.queryRaw,
    $transaction: (run: (tx: unknown) => unknown) => run(db),
  };
  const db: typeof base = withReach(base as never, kind, {
    branches: ['branch-a', 'branch-b'],
    assigned,
  });
  return pharmacyKhataRouter.createCaller({
    db,
    session: {
      expires: 'later',
      user: { id: 'owner-a', organizationId, role, status: 'ACTIVE' },
    },
    entitlements: { organizationId: 'org-a', modules: [], enabledModules: ['pharmacy-counter'] },
    organization: { id: 'org-a', vertical },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}
const trusted = { organizationId: 'org-a', actorId: 'owner-a', branchId: 'branch-a' };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockResolvedValue(true);
  mocks.licensed.mockReturnValue(true);
  mocks.branches.mockResolvedValue([{ id: 'branch-a', name: 'Main' }]);
  mocks.branch.mockResolvedValue({ id: 'branch-a' });
  mocks.account.mockResolvedValue({ id: 'fam-a' });
  mocks.queryRaw.mockResolvedValue([]);
  mocks.ledger.mockResolvedValue({ accounts: [], truncated: false });
  mocks.remind.mockResolvedValue({ configured: true, sent: 1 });
});

describe('DEV-730 Khata router', () => {
  it('reads the ledger with trusted scope after binding the branch', async () => {
    await caller().ledger({ branchId: 'branch-a' });
    expect(mocks.branch).toHaveBeenCalledWith({
      where: { id: 'branch-a', organizationId: 'org-a', active: true },
      select: { id: true },
    });
    expect(mocks.queryRaw.mock.calls[0]![0].values).toEqual(['branch-a']);
    expect(mocks.ledger).toHaveBeenCalledWith(expect.anything(), trusted);
  });

  it('P34: returns branch totals from one aggregate on the same bound transaction', async () => {
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ owedMinor: BigInt(1_007_777), owingCount: 501, overdueCount: 1 }]);
    const result = await caller().ledger({ branchId: 'branch-a' });
    expect(result.totals).toEqual({ owedMinor: 1_007_777, owingCount: 501, overdueCount: 1 });
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    const totals = mocks.queryRaw.mock.calls[1]![0] as { sql: string; values: unknown[] };
    expect(totals.sql).toContain('"pharmacy_family_accounts"');
    expect(totals.values).toEqual(expect.arrayContaining(['org-a', 'branch-a']));
  });

  it('denies a non-owner before any Khata read or write', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller({ role: 'MEMBER' }).ledger({ branchId: 'branch-a' })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      caller({ role: 'MEMBER' }).sendReminder({ branchId: 'branch-a', familyAccountId: 'fam-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.ledger).not.toHaveBeenCalled();
    expect(mocks.remind).not.toHaveBeenCalled();
  });

  it('denies without the counter package, another tenant, or a non-pharmacy workspace', async () => {
    mocks.licensed.mockImplementation((_: unknown, key: string) => key !== 'pharmacy-counter');
    await expect(caller().ledger({ branchId: 'branch-a' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    mocks.licensed.mockReturnValue(true);
    await expect(
      caller({ organizationId: 'org-b' }).ledger({ branchId: 'branch-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller({ vertical: 'HOTEL' }).ledger({ branchId: 'branch-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.ledger).not.toHaveBeenCalled();
  });

  it('refuses an inactive or foreign branch', async () => {
    mocks.branch.mockResolvedValue(null);
    await expect(caller().ledger({ branchId: 'branch-x' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      caller().sendReminder({ branchId: 'branch-x', familyAccountId: 'fam-a' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mocks.ledger).not.toHaveBeenCalled();
    expect(mocks.remind).not.toHaveBeenCalled();
  });

  it('exposes no money path: payments are taken only at the counter', () => {
    expect(Object.keys(pharmacyKhataRouter._def.procedures).sort()).toEqual([
      'branches',
      'ledger',
      'sendReminder',
    ]);
  });

  it('sends a reminder for exactly the selected account through the gated job', async () => {
    await caller().sendReminder({ branchId: 'branch-a', familyAccountId: 'fam-a' });
    expect(mocks.account).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', branchId: 'branch-a', id: 'fam-a', active: true },
      select: { id: true },
    });
    expect(mocks.remind).toHaveBeenCalledWith({
      limit: 1,
      account: { organizationId: 'org-a', branchId: 'branch-a', familyAccountId: 'fam-a' },
    });
  });

  it('requires the CRM package and a live account before reminding', async () => {
    mocks.licensed.mockImplementation((_: unknown, key: string) => key !== 'pharmacy-crm');
    await expect(
      caller().sendReminder({ branchId: 'branch-a', familyAccountId: 'fam-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    mocks.licensed.mockReturnValue(true);
    mocks.account.mockResolvedValue(null);
    await expect(
      caller().sendReminder({ branchId: 'branch-a', familyAccountId: 'fam-x' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mocks.remind).not.toHaveBeenCalled();
  });
});

describe('OW4 Khata branch reach', () => {
  it.each([
    ['ledger', (api: ReturnType<typeof caller>) => api.ledger({ branchId: 'branch-b' })],
    [
      'sendReminder',
      (api: ReturnType<typeof caller>) =>
        api.sendReminder({ branchId: 'branch-b', familyAccountId: 'fam-a' }),
    ],
  ] as const)('%s refuses an administrator assigned only to another branch', async (_n, run) => {
    await expect(run(caller())).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Branch unavailable.',
    });
    expect(mocks.branch).not.toHaveBeenCalled();
    expect(mocks.ledger).not.toHaveBeenCalled();
    expect(mocks.remind).not.toHaveBeenCalled();
  });

  it('refuses an administrator with no assignment, with the same answer as a missing branch', async () => {
    const unassigned = await caller({ assigned: [] })
      .ledger({ branchId: 'branch-a' })
      .catch((error) => error);
    const missing = await caller({ assigned: [] })
      .ledger({ branchId: 'nowhere' })
      .catch((error) => error);
    expect(unassigned.message).toBe(missing.message);
    expect(mocks.ledger).not.toHaveBeenCalled();
  });

  it.each(['owner', 'holder'] as const)(
    '%s reads the ledger of a branch they are not assigned to',
    async (kind) => {
      mocks.branch.mockResolvedValue({ id: 'branch-b' });
      await caller({ kind, assigned: [] }).ledger({ branchId: 'branch-b' });
      expect(mocks.ledger).toHaveBeenCalledWith(expect.anything(), {
        ...trusted,
        branchId: 'branch-b',
      });
    }
  );

  it('lists only the reached branches', async () => {
    await caller().branches();
    expect(mocks.branches).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true, id: { in: ['branch-a'] } },
      })
    );
  });
});
