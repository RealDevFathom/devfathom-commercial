/* eslint-disable @typescript-eslint/no-explicit-any -- Partial Prisma delegates model only the operations exercised by these boundary tests. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  assertSeatAvailable: vi.fn(),
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/secret-crypto', () => ({ encryptSecret: vi.fn() }));
vi.mock('bcryptjs', () => ({ hash: vi.fn(async () => 'hashed') }));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: mocks.can };
});

import type { TRPCContext } from '../trpc';
import { organizationAdminRouter } from './organization-admin';

const role = { id: 'role_a', organizationId: 'org_a', isSystem: false, name: 'Old role' };
const db: any = {
  $queryRaw: vi.fn(async () => [{ id: 'org_a' }]),
  user: {
    findFirst: vi.fn(),
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 2),
    create: vi.fn(async () => ({ id: 'user_new', email: 'n@x.test', name: 'New' })),
    update: vi.fn(async () => ({ id: 'member_1', email: 'm@x.test' })),
  },
  organizationDepartment: { findFirst: vi.fn(async () => ({ id: 'dept' })) },
  organizationRole: {
    findFirst: vi.fn(),
    update: vi.fn(async ({ data }: any) => ({ ...role, ...data })),
    create: vi.fn(async ({ data }: any) => ({ ...role, ...data })),
  },
  organizationRolePermission: {
    findMany: vi.fn(async () => []),
    createMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  pharmacyBranch: { findMany: vi.fn(async () => []) },
  pharmacyBranchAssignment: { createMany: vi.fn() },
  $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run(db)),
};

function caller() {
  return organizationAdminRouter.createCaller({
    db,
    entitlements: { enabledModules: [], activeSeats: 1, seatLimit: 50 },
    session: {
      expires: 'later',
      user: {
        id: 'admin_a',
        organizationId: 'org_a',
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
      },
    },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

const roleInput = {
  id: 'role_a',
  key: 'finance-team',
  name: 'Finance team',
  description: null,
  permissions: [{ capability: 'finance:read', effect: 'ALLOW' as const }],
};
const updateInput = {
  id: 'member_1',
  role: 'HR' as const,
  status: 'ACTIVE' as const,
  organizationRoleId: null,
  title: 'Lead',
  department: 'COUNTER',
};
const createInput = {
  name: 'New Person',
  email: 'n@x.test',
  password: 'Temporary-123456',
  title: 'Cashier',
  role: 'EMPLOYEE' as const,
  department: 'COUNTER',
  organizationRoleId: null,
};

const denySetRole = () =>
  mocks.can.mockImplementation(async (_s: unknown, action: unknown) => action !== 'team:setRole');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockImplementation(async () => true);
  db.user.findFirst.mockImplementation(async ({ where }: any) =>
    where.email
      ? null
      : {
          id: 'member_1',
          status: 'ACTIVE',
          role: 'EMPLOYEE',
          email: 'm@x.test',
          organizationRoleId: null,
        }
  );
  db.organizationRole.findFirst.mockResolvedValue(role);
});

describe('member role writes need team:setRole (admin access alone is not enough)', () => {
  it('refuses upsertRole without team:setRole and writes nothing', async () => {
    denySetRole();
    await expect(caller().upsertRole(roleInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.organizationRole.update).not.toHaveBeenCalled();
    expect(db.organizationRole.create).not.toHaveBeenCalled();
  });

  it('refuses updateMember changing the base role without team:setRole', async () => {
    denySetRole();
    await expect(caller().updateMember(updateInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('refuses updateMember assigning a custom role without team:setRole', async () => {
    denySetRole();
    await expect(
      caller().updateMember({ ...updateInput, role: 'EMPLOYEE', organizationRoleId: 'role_a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('refuses createMember without team:setRole', async () => {
    denySetRole();
    await expect(caller().createMember(createInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('still saves a status/profile edit that leaves the roles unchanged', async () => {
    denySetRole();
    await caller().updateMember({ ...updateInput, role: 'EMPLOYEE', title: 'Senior' });
    expect(db.user.update).toHaveBeenCalledOnce();
  });

  it('lets a holder of team:setRole do all three', async () => {
    await caller().upsertRole(roleInput);
    await caller().updateMember(updateInput);
    await caller().createMember(createInput);
    expect(db.organizationRole.update).toHaveBeenCalledOnce();
    expect(db.user.update).toHaveBeenCalledOnce();
    expect(db.user.create).toHaveBeenCalledOnce();
  });
});

describe('nobody grants a permission they do not hold', () => {
  const holdsAllBut = (missing: string) =>
    mocks.can.mockImplementation(async (_s: unknown, action: unknown) => action !== missing);

  it('refuses a role edit that adds a capability the editor lacks', async () => {
    holdsAllBut('finance:read');
    await expect(caller().upsertRole(roleInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.organizationRole.update).not.toHaveBeenCalled();
  });

  it('refuses assigning a custom role holding a capability the assigner lacks', async () => {
    db.organizationRolePermission.findMany.mockResolvedValueOnce([
      { capability: 'finance:read', effect: 'ALLOW' },
    ]);
    holdsAllBut('finance:read');
    await expect(
      caller().updateMember({ ...updateInput, role: 'EMPLOYEE', organizationRoleId: 'role_a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('refuses creating a member into a role the creator cannot fully grant', async () => {
    db.organizationRolePermission.findMany.mockResolvedValueOnce([
      { capability: 'finance:read', effect: 'ALLOW' },
    ]);
    holdsAllBut('finance:read');
    await expect(
      caller().createMember({ ...createInput, organizationRoleId: 'role_a' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.create).not.toHaveBeenCalled();
  });
});
