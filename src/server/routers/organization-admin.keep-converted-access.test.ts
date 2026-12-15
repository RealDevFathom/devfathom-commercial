/* eslint-disable @typescript-eslint/no-explicit-any -- Partial Prisma delegates model only the operations exercised by these boundary tests. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
  verifyPin: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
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
vi.mock('@/lib/team/member-sub-role-edit', async (original) => ({
  ...(await original<typeof import('@/lib/team/member-sub-role-edit')>()),
  verifyAccessPin: mocks.verifyPin,
}));

import type { TRPCContext } from '../trpc';
import { organizationAdminRouter } from './organization-admin';

/**
 * OW4: the owner check runs BEFORE the PIN is verified, so a person who is not the owner can
 * never burn the owner's PIN attempts or trigger the lockout. No PIN check is made for them.
 */
function party(over: Record<string, unknown> = {}) {
  return {
    id: 'actor_1',
    name: 'Actor',
    status: 'ACTIVE',
    role: 'ADMIN',
    department: 'LEADERSHIP',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
    ...over,
  };
}

function caller(actor: Record<string, unknown> | null) {
  const db: any = {
    user: { findFirst: vi.fn(async () => actor) },
    userPermissionOverride: {
      findFirst: vi.fn(async () => ({ id: 'row_1', user: { name: 'Converted' } })),
      update: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(async (run: (tx: any) => Promise<unknown>) => run(db)),
  };
  const api = organizationAdminRouter.createCaller({
    db,
    entitlements: { enabledModules: [], activeSeats: 1, seatLimit: 50, vertical: 'PHARMACY' },
    session: {
      expires: 'later',
      user: {
        id: 'actor_1',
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
  return { api, db };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockImplementation(async () => true);
  mocks.verifyPin.mockImplementation(async () => true);
});

describe('keepConvertedBranchAccess owner check comes before the PIN', () => {
  it.each([
    [
      'an administrator who is not the owner',
      party({ organizationRole: { key: 'manager', isSystem: false, permissions: [] } }),
    ],
    ['a person who is not an administrator', party({ role: 'EMPLOYEE' })],
    ['someone who no longer exists', null],
    [
      'an owner with a live deny',
      party({ permissionOverrides: [{ capability: 'pharmacy:all-branches', effect: 'DENY' }] }),
    ],
  ])('refuses %s without any PIN verification call', async (_label, actor) => {
    const { api, db } = caller(actor as Record<string, unknown> | null);
    await expect(
      api.keepConvertedBranchAccess({ userId: 'user_2', pin: '123456' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can keep this access.',
    });
    expect(mocks.verifyPin).not.toHaveBeenCalled();
    expect(db.userPermissionOverride.update).not.toHaveBeenCalled();
  });

  it('verifies the PIN for the owner, then keeps the access', async () => {
    const { api, db } = caller(party());
    await expect(
      api.keepConvertedBranchAccess({ userId: 'user_2', pin: '123456' })
    ).resolves.toEqual({
      kept: true,
    });
    expect(mocks.verifyPin).toHaveBeenCalledTimes(1);
    expect(db.userPermissionOverride.update).toHaveBeenCalled();
  });

  it('an owner with a wrong PIN is refused by the PIN, and nothing is kept', async () => {
    mocks.verifyPin.mockResolvedValue(false);
    const { api, db } = caller(party());
    await expect(
      api.keepConvertedBranchAccess({ userId: 'user_2', pin: '000000' })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Enter your own PIN to keep this access.',
    });
    expect(db.userPermissionOverride.update).not.toHaveBeenCalled();
  });
});
