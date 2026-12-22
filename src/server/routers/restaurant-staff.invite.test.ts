/**
 * DEV-253 — /restaurant/staff must be able to invite a brand-new waiter or
 * manager, not only link an account that already exists. The invite creates an
 * INVITED account (seat-checked) carrying the chosen role template, links a new
 * staff profile to it, and never lets a manager hand out more access than they
 * hold themselves.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
  resolveStaffCapabilities: vi.fn(),
  annotateAudit: vi.fn(),
  sendEmail: vi.fn(),
  raw: vi.fn(),
  staffFindMany: vi.fn(),
  staffFindFirst: vi.fn(),
  staffCreate: vi.fn(),
  staffCount: vi.fn(),
  branchFindMany: vi.fn(),
  branchFindUnique: vi.fn(),
  userFindFirst: vi.fn(),
  // DEV-974: live hierarchy reads for a pending-invitation refresh.
  userFindUnique: vi.fn(),
  userCreate: vi.fn(),
  userUpdate: vi.fn(),
  userCount: vi.fn(),
  invitationCreate: vi.fn(),
  roleFindMany: vi.fn(),
  organizationFindUnique: vi.fn(),
  departmentFindMany: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
  annotateAudit: mocks.annotateAudit,
  diffChanges: vi.fn(() => ({})),
}));
vi.mock('@/lib/email', () => ({
  appUrl: vi.fn(() => 'https://www.devfathom.com'),
  sendEmail: mocks.sendEmail,
  templates: { inviteMember: vi.fn(() => ({ subject: 's', html: 'h', text: 't' })) },
}));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: mocks.can };
});
vi.mock('@/lib/restaurant/job-roles', async () => ({
  ...(await vi.importActual<typeof import('@/lib/restaurant/job-roles')>(
    '@/lib/restaurant/job-roles'
  )),
  resolveStaffCapabilities: mocks.resolveStaffCapabilities,
}));

import { templates } from '@/lib/email';
import { restaurantStaffRouter } from './restaurant-staff';
import type { TRPCContext } from '../trpc';

// Delegates share the mocks, but each client gets its own delegate objects so a
// test can tell a write made through the request client from one made through
// the transaction handle the invite opened (`mock.contexts`).
function makeClient() {
  return {
    $queryRaw: mocks.raw,
    restaurantStaffProfile: {
      findMany: mocks.staffFindMany,
      findFirst: mocks.staffFindFirst,
      create: mocks.staffCreate,
      count: mocks.staffCount,
    },
    restaurantBranch: { findMany: mocks.branchFindMany, findUnique: mocks.branchFindUnique },
    user: {
      findFirst: mocks.userFindFirst,
      findUnique: mocks.userFindUnique,
      create: mocks.userCreate,
      update: mocks.userUpdate,
      count: mocks.userCount,
    },
    invitation: { create: mocks.invitationCreate },
    organizationRole: { findMany: mocks.roleFindMany },
    organization: { findUnique: mocks.organizationFindUnique },
    organizationDepartment: { findMany: mocks.departmentFindMany },
  };
}

type Client = ReturnType<typeof makeClient> & {
  $transaction: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
};

/** Every transaction this request client opened, in order. */
const transactions: Client[] = [];

// A nested `$transaction` on a transaction handle reuses it, as the scoped
// request client does; the outer client opens a new transaction per call.
function makeTransaction(): Client {
  const tx: Client = { ...makeClient(), $transaction: async (run) => run(tx) };
  transactions.push(tx);
  return tx;
}

const db: Client = {
  ...makeClient(),
  $transaction: async (run) => run(makeTransaction()),
};

const ROLES = [
  {
    id: 'role_owner',
    key: 'owner',
    name: 'Owner / Administrator',
    permissions: [{ capability: '*', effect: 'ALLOW' }],
  },
  {
    id: 'role_gm',
    key: 'general-manager',
    name: 'General Manager',
    permissions: [
      { capability: 'restaurant:configure', effect: 'ALLOW' },
      { capability: 'staff:manage', effect: 'ALLOW' },
    ],
  },
  {
    id: 'role_server',
    key: 'server',
    name: 'Server',
    permissions: [
      { capability: 'orders:take', effect: 'ALLOW' },
      { capability: 'payments:refund', effect: 'DENY' },
    ],
  },
];

function caller(role: 'ADMIN' | 'EMPLOYEE' = 'ADMIN') {
  return restaurantStaffRouter.createCaller({
    db,
    entitlements: {
      organizationId: 'org_workspace',
      enabledModules: ['restaurant-core'],
      activeSeats: 1,
      seatLimit: 10,
      modules: [],
      limits: { 'restaurant.operators.max': 50 },
    },
    session: {
      expires: 'later',
      user: { id: 'user_actor', name: 'Owner', role, department: 'OPERATIONS', status: 'ACTIVE' },
    },
    organization: { id: 'org_workspace' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

/** A branch manager: staff:manage + orders:take at branch_1, nothing organization-wide. */
function asBranchManager() {
  mocks.can.mockImplementation(async (...args) =>
    ['staff:manage', 'orders:take'].includes(args[1] as string)
  );
  mocks.staffFindMany.mockResolvedValue([
    {
      id: 'staff_manager',
      primaryBranchId: 'branch_1',
      jobRoles: [{ branchId: 'branch_1' }],
      directCapabilityGrants: [],
    },
  ]);
  return caller('EMPLOYEE');
}

beforeEach(() => {
  vi.clearAllMocks();
  transactions.length = 0;
  // DEV-974: the acting administrator and the pending invitees are ordinary members.
  mocks.userFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    role: where.id === 'user_actor' ? 'ADMIN' : 'EMPLOYEE',
    email: 'pending@example.com',
    invitation: null,
    status: 'ACTIVE',
    organizationRole: null,
    permissionOverrides: [],
  }));
  mocks.can.mockResolvedValue(true);
  mocks.resolveStaffCapabilities.mockResolvedValue(new Set(['staff:manage']));
  mocks.raw.mockResolvedValue([{ id: 'org_workspace' }]);
  mocks.staffFindMany.mockResolvedValue([]);
  mocks.staffFindFirst.mockResolvedValue(null);
  mocks.staffCount.mockResolvedValue(0);
  mocks.staffCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'staff_new',
    ...data,
  }));
  mocks.branchFindMany.mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) => {
    const ids = args?.where?.id?.in;
    return ids ? ids.map((id) => ({ id })) : [{ id: 'branch_1' }];
  });
  mocks.branchFindUnique.mockResolvedValue({ id: 'branch_1' });
  // No staff-linked account, no existing account, then the new INVITED user is in scope.
  mocks.userFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    where.id === 'user_invited' ? { id: 'user_invited' } : null
  );
  mocks.userCount.mockResolvedValue(1);
  mocks.userCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'user_invited',
    ...data,
  }));
  mocks.invitationCreate.mockResolvedValue({});
  mocks.roleFindMany.mockResolvedValue(ROLES);
  // The vertical's default department is absent from this tenant's catalog, so
  // the invitee is filed under the tenant's first active department.
  mocks.organizationFindUnique.mockResolvedValue({
    vertical: 'AGENCY',
    slug: 'diner',
    deploymentMode: 'SHARED',
    domains: [{ host: 'staff.diner.test' }],
  });
  mocks.departmentFindMany.mockResolvedValue([{ key: 'FRONT_OF_HOUSE' }]);
  mocks.sendEmail.mockResolvedValue(undefined);
});

describe('restaurantStaff.invite', () => {
  it('invites a new waiter: INVITED account with the role, linked profile, emailed link', async () => {
    const result = await caller().invite({
      displayName: 'Sara Waiter',
      email: ' Sara@Example.com ',
      organizationRoleId: 'role_server',
      primaryBranchId: 'branch_1',
    });

    expect(result).toEqual({
      staffProfileId: 'staff_new',
      userId: 'user_invited',
      inviteUrl: expect.stringMatching(/^https:\/\/staff\.diner\.test\/invite\/.+/),
    });
    expect(mocks.userCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: 'sara@example.com',
        name: 'Sara Waiter',
        role: 'EMPLOYEE',
        organizationRoleId: 'role_server',
        department: 'FRONT_OF_HOUSE',
        title: 'Server',
        password: null,
        status: 'INVITED',
      }),
    });
    expect(mocks.invitationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'user_invited', invitedById: 'user_actor' }),
      })
    );
    // The profile links the still-INVITED account — the ordinary link path refuses it.
    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'user_invited',
        status: { in: ['ACTIVE', 'INVITED'] },
        restaurantStaffProfiles: { none: {} },
      },
      select: { id: true },
    });
    expect(mocks.staffCreate).toHaveBeenCalledWith({
      data: {
        displayName: 'Sara Waiter',
        email: 'sara@example.com',
        userId: 'user_invited',
        primaryBranchId: 'branch_1',
        status: 'ACTIVE',
      },
    });
    expect(templates.inviteMember).toHaveBeenCalledWith(
      expect.objectContaining({ acceptUrl: result.inviteUrl })
    );
    expect(mocks.organizationFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'org_workspace' },
        select: expect.objectContaining({ domains: expect.anything() }),
      })
    );
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: { email: 'sara@example.com', name: 'Sara Waiter' } })
    );
    expect(mocks.annotateAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetType: 'RestaurantStaffProfile',
        targetId: 'staff_new',
        metadata: expect.objectContaining({ invitedUserId: 'user_invited' }),
      })
    );
  });

  it('creates the account and the profile through the same transaction handle', async () => {
    await caller().invite({
      displayName: 'Sara Waiter',
      email: 'sara@example.com',
      organizationRoleId: 'role_server',
    });
    expect(transactions).toHaveLength(1);
    const [tx] = transactions;
    expect(mocks.userCreate.mock.contexts).toEqual([tx!.user]);
    expect(mocks.invitationCreate.mock.contexts).toEqual([tx!.invitation]);
    expect(mocks.staffCreate.mock.contexts).toEqual([tx!.restaurantStaffProfile]);
  });

  it("does not let a branch manager take over someone else's pending invitation", async () => {
    mocks.userFindFirst.mockImplementation(async ({ where }: { where: { email?: string } }) =>
      where.email === 'pending@example.com' && !('restaurantStaffProfiles' in where)
        ? { id: 'user_pending', status: 'INVITED' }
        : null
    );
    await expect(
      asBranchManager().invite({
        displayName: 'Pending Person',
        email: 'pending@example.com',
        organizationRoleId: 'role_server',
        primaryBranchId: 'branch_1',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.invitationCreate).not.toHaveBeenCalled();
    expect(mocks.staffCreate).not.toHaveBeenCalled();
  });

  it('DEV-974: refuses an administrator re-sending the pending invitation of another administrator', async () => {
    mocks.userFindFirst.mockImplementation(
      async ({ where }: { where: { id?: string; email?: string } }) =>
        where.email === 'pending@example.com' && !('restaurantStaffProfiles' in where)
          ? { id: 'user_pending', status: 'INVITED' }
          : null
    );
    mocks.userFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      role: 'ADMIN',
      status: 'ACTIVE',
      organizationRole: null,
      permissionOverrides: [],
      id: where.id,
    }));
    await expect(
      caller().invite({
        displayName: 'Pending Admin',
        email: 'pending@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.invitationCreate).not.toHaveBeenCalled();
  });

  it('lets an administrator re-send a pending invitation as a staff invite', async () => {
    mocks.userFindFirst.mockImplementation(
      async ({ where }: { where: { id?: string; email?: string } }) => {
        if (where.id === 'user_pending') return { id: 'user_pending' };
        return where.email === 'pending@example.com' && !('restaurantStaffProfiles' in where)
          ? { id: 'user_pending', status: 'INVITED' }
          : null;
      }
    );
    mocks.userUpdate.mockImplementation(
      async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
        id: where.id,
        ...data,
      })
    );
    await expect(
      caller().invite({
        displayName: 'Pending Person',
        email: 'pending@example.com',
        organizationRoleId: 'role_server',
      })
    ).resolves.toMatchObject({ userId: 'user_pending' });
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: 'user_pending', status: 'INVITED', email: 'pending@example.com' },
      data: expect.objectContaining({ organizationRoleId: 'role_server', status: 'INVITED' }),
    });
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it('lets a branch manager invite a waiter at their own branch', async () => {
    await expect(
      asBranchManager().invite({
        displayName: 'Sara Waiter',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
        primaryBranchId: 'branch_1',
      })
    ).resolves.toMatchObject({ staffProfileId: 'staff_new' });
  });

  it.each(['role_gm', 'role_owner'])(
    'refuses a branch manager inviting %s, whose grants exceed their own',
    async (organizationRoleId) => {
      await expect(
        asBranchManager().invite({
          displayName: 'New Boss',
          email: 'boss@example.com',
          organizationRoleId,
          primaryBranchId: 'branch_1',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.userCreate).not.toHaveBeenCalled();
      expect(mocks.staffCreate).not.toHaveBeenCalled();
    }
  );

  it('refuses a branch manager inviting outside their branch scope', async () => {
    mocks.branchFindMany.mockImplementation(async () => [{ id: 'branch_1' }]);
    await expect(
      asBranchManager().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
        primaryBranchId: 'branch_2',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      asBranchManager().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it('refuses a role outside the tenant catalog', async () => {
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_elsewhere',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it('refuses an email already on a staff member and points at an existing account', async () => {
    mocks.userFindFirst.mockResolvedValueOnce({ id: 'user_linked' });
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    mocks.userFindFirst.mockImplementation(async ({ where }: { where: { email?: string } }) =>
      where.email === 'sara@example.com' && !('restaurantStaffProfiles' in where)
        ? { id: 'user_active', status: 'ACTIVE' }
        : null
    );
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.userCreate).not.toHaveBeenCalled();
    expect(mocks.staffCreate).not.toHaveBeenCalled();
  });

  it('enforces the organization seat limit', async () => {
    mocks.userCount.mockResolvedValue(10);
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.userCreate).not.toHaveBeenCalled();
  });

  it('still returns the link when the email cannot be delivered', async () => {
    mocks.sendEmail.mockImplementationOnce(async () => {
      throw new Error(vi.mocked(templates.inviteMember).mock.calls[0]![0].acceptUrl);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).resolves.toMatchObject({ inviteUrl: expect.stringContaining('/invite/') });
    expect(error.mock.calls).toEqual([['[restaurantStaff.invite] invite email failed.']]);
    error.mockRestore();
  });

  it('rejects every invite when the ABAC decision denies staff:manage', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(
      caller().invite({
        displayName: 'Sara',
        email: 'sara@example.com',
        organizationRoleId: 'role_server',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller().listInviteRoles()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('restaurantStaff.listInviteRoles', () => {
  it('offers an administrator every tenant role', async () => {
    await expect(caller().listInviteRoles()).resolves.toEqual([
      { id: 'role_owner', key: 'owner', name: 'Owner / Administrator' },
      { id: 'role_gm', key: 'general-manager', name: 'General Manager' },
      { id: 'role_server', key: 'server', name: 'Server' },
    ]);
    expect(mocks.roleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_workspace' } })
    );
  });

  it('offers a branch manager only roles within their own grants', async () => {
    await expect(asBranchManager().listInviteRoles()).resolves.toEqual([
      { id: 'role_server', key: 'server', name: 'Server' },
    ]);
  });
});
