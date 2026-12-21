import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import {
  reachFakes,
  reachUserRow,
  type ReachKind,
} from '../../../../../tests/helpers/branch-reach-fakes';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  licensed: vi.fn(),
  annotateAudit: vi.fn(),
  managerGate: vi.fn(),
  setMembership: vi.fn(),
  customers: vi.fn(),
  customer: vi.fn(),
  branch: vi.fn(),
  aggregate: vi.fn(),
  count: vi.fn(),
  entries: vi.fn(),
  reconciliations: vi.fn(),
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
vi.mock('@/server/routers/pharmacy-sales', () => ({
  requireDrawerManagerAccess: mocks.managerGate,
}));
vi.mock('@/lib/pharmacy/loyalty-membership', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/loyalty-membership')>(
    '@/lib/pharmacy/loyalty-membership'
  )),
  setLoyaltyMembership: mocks.setMembership,
}));
vi.mock('@/lib/pharmacy/customer-loyalty', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/customer-loyalty')>(
    '@/lib/pharmacy/customer-loyalty'
  )),
  listLoyaltyCustomers: mocks.customers,
}));
import type { TRPCContext } from '@/server/trpc';
import { pharmacyLoyaltyRouter } from './loyalty-router';

/** OW3: who the live record says the caller is. `admin` is role ADMIN with no grant. */
function caller(kind: ReachKind, assigned: string[] = [], live?: ReturnType<typeof reachUserRow>) {
  const reach = reachFakes(kind, { branches: ['branch-a', 'branch-b'], assigned });
  if (live) reach.user.findFirst.mockResolvedValue(live);
  const db = {
    $transaction: (run: (tx: unknown) => unknown) => run(db),
    ...reach,
    pharmacyBranch: { ...reach.pharmacyBranch, findFirst: mocks.branch },
    pharmacyCustomer: { findFirst: mocks.customer },
    pharmacyLoyaltyPointsEntry: {
      aggregate: mocks.aggregate,
      count: mocks.count,
      findMany: mocks.entries,
    },
    pharmacyLoyaltyBalanceReconciliation: { findMany: mocks.reconciliations },
  };
  return pharmacyLoyaltyRouter.createCaller({
    db,
    session: {
      expires: 'later',
      user: {
        id: 'user-a',
        organizationId: 'org-a',
        role: kind === 'owner' || kind === 'admin' ? 'ADMIN' : 'EMPLOYEE',
        status: 'ACTIVE',
      },
    },
    entitlements: { organizationId: 'org-a', modules: [], enabledModules: ['pharmacy-crm'] },
    organization: { id: 'org-a' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockResolvedValue(true);
  mocks.licensed.mockReturnValue(true);
  mocks.managerGate.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  mocks.customers.mockResolvedValue([]);
  mocks.branch.mockResolvedValue({ id: 'branch-b' });
  mocks.customer.mockResolvedValue({ id: 'customer-a', displayName: 'Retail customer' });
  mocks.aggregate.mockResolvedValue({ _sum: { points: 300 } });
  mocks.count.mockResolvedValue(1);
  mocks.entries.mockResolvedValue([]);
  mocks.reconciliations.mockResolvedValue([]);
});

const adjust = {
  branchId: 'branch-b',
  customerId: 'customer-a',
  points: 10,
  reason: 'Goodwill credit',
  idempotencyKey: 'ow3-key-0001',
};
const history = { branchId: 'branch-b', customerId: 'customer-a' };

describe('OW3 loyalty: role ADMIN with admin:access no longer crosses branches', () => {
  it('refuses a mere ADMIN adjusting points at an unassigned branch (the manager gate refuses)', async () => {
    await expect(caller('admin', ['branch-a']).adjustPoints(adjust)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.managerGate).toHaveBeenCalledWith(expect.anything(), 'branch-b');
  });
  it('refuses a mere ADMIN membership enrolment at an unassigned branch', async () => {
    await expect(
      caller('admin', ['branch-a']).setMembership({
        branchId: 'branch-b',
        customerId: 'customer-a',
        active: true,
        reason: 'Asked to join',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
  it('refuses a mere ADMIN issuing a card at an unassigned branch', async () => {
    await expect(
      caller('admin', ['branch-a']).issueCard({ branchId: 'branch-b', customerId: 'customer-a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('refuses a mere ADMIN the history of an unassigned branch', async () => {
    await expect(caller('admin', ['branch-a']).history(history)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.entries).not.toHaveBeenCalled();
  });
  it('limits a mere ADMIN manager to the history of the branches they reach', async () => {
    mocks.managerGate.mockResolvedValue({
      organizationId: 'org-a',
      branchId: 'branch-a',
      actorId: 'user-a',
    });
    await caller('admin', ['branch-a', 'branch-c']).history({ ...history, branchId: 'branch-a' });
    expect(JSON.stringify(mocks.entries.mock.calls[0]![0].where)).toContain('branch-c');
    expect(JSON.stringify(mocks.entries.mock.calls[0]![0].where)).not.toContain('branch-b');
  });
  it('refuses a mere ADMIN the customers of an unassigned branch', async () => {
    await expect(
      caller('admin', ['branch-a']).customers({ branchId: 'branch-b', query: '' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
    expect(mocks.customers).not.toHaveBeenCalled();
  });
  it('lets a mere ADMIN read the customers of an assigned branch', async () => {
    await caller('admin', ['branch-b']).customers({ branchId: 'branch-b', query: '' });
    expect(mocks.customers).toHaveBeenCalled();
  });
  it('refuses a mere ADMIN the organisation-wide deactivation', async () => {
    await expect(
      caller('admin', ['branch-b']).setMembership({
        branchId: 'branch-b',
        customerId: 'customer-a',
        active: false,
        reason: 'Asked to leave',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
});

describe.each(['owner', 'holder'] as const)('OW3 loyalty: the %s', (kind) => {
  it('reads the customers and the history of any branch without a manager gate', async () => {
    await caller(kind).customers({ branchId: 'branch-b', query: '' });
    expect(mocks.customers).toHaveBeenCalled();
    await caller(kind).history(history);
    expect(mocks.managerGate).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.entries.mock.calls[0]![0].where)).not.toContain('branchId');
  });
});

describe('OW3 loyalty: the organisation-wide deactivation stays the owner’s alone', () => {
  const off = {
    branchId: 'branch-b',
    customerId: 'customer-a',
    active: false,
    reason: 'Asked to leave',
  };
  it('refuses a holder of the all-branches grant', async () => {
    await expect(caller('holder').setMembership(off)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
  it('admits the owner', async () => {
    mocks.setMembership.mockResolvedValue({
      customer: { id: 'customer-a' },
      before: true,
      after: false,
      pointsBalance: 1,
      changed: true,
    });
    await expect(caller('owner').setMembership(off)).resolves.toMatchObject({
      loyaltyActive: false,
    });
  });
  const sameRefusal = {
    code: 'FORBIDDEN',
    message: 'Only the owner may deactivate a member for the whole organisation.',
  };
  it('admits an ADMIN who holds every capability (the real owner by the star grant)', async () => {
    mocks.setMembership.mockResolvedValue({
      customer: { id: 'customer-a' },
      before: true,
      after: false,
      pointsBalance: 1,
      changed: true,
    });
    const live = {
      ...reachUserRow('admin'),
      permissionOverrides: [{ capability: '*', effect: 'ALLOW' }],
    };
    await expect(caller('admin', [], live).setMembership(off)).resolves.toMatchObject({
      loyaltyActive: false,
    });
  });
  it('refuses a non-ADMIN holder of the system Owner role, as on develop', async () => {
    const live = { ...reachUserRow('owner'), role: 'EMPLOYEE' };
    await expect(caller('owner', [], live).setMembership(off)).rejects.toMatchObject(sameRefusal);
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
  it('refuses a mere ADMIN without owner capabilities with the same error', async () => {
    await expect(caller('admin', ['branch-b']).setMembership(off)).rejects.toMatchObject(
      sameRefusal
    );
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
  it('refuses a pharmacy:all-branches grant holder who is not the owner with the same error', async () => {
    await expect(caller('holder').setMembership(off)).rejects.toMatchObject(sameRefusal);
    expect(mocks.setMembership).not.toHaveBeenCalled();
  });
});
