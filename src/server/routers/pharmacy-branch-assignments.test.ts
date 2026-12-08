import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const audit = vi.hoisted(() => ({ annotateAudit: vi.fn() }));
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return {
    ...actual,
    recordTrpcAudit: vi.fn(),
    annotateAudit: (
      ctx: Parameters<typeof actual.annotateAudit>[0],
      detail: Parameters<typeof actual.annotateAudit>[1]
    ) => {
      audit.annotateAudit(ctx, detail);
      actual.annotateAudit(ctx, detail);
    },
  };
});

import { withReach, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import {
  BRANCH_ASSIGNMENT_AUTHORITY_REFUSAL,
  BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL,
  BRANCH_ASSIGNMENT_SELF_REFUSAL,
} from './pharmacy-branch-assignments';
import { OPEN_ATTEMPT_STATUSES } from '@/lib/pharmacy/card-terminal/open-attempts';
import type { TRPCContext } from '../trpc';
import { pharmacyBranchAssignmentsRouter } from './pharmacy-branch-assignments';

const cashierRole = {
  key: 'cashier',
  name: 'Cashier',
  permissions: [
    { capability: 'pharmacy.counter', effect: 'ALLOW' },
    { capability: 'pharmacy:orders', effect: 'ALLOW' },
  ],
};

/**
 * OW4: by default the signed-in person is a role ADMIN assigned to branch-a only. Assigning is for
 * the owner or an all-branches holder, so tests about assigning pass `kind`.
 */
function fixture(
  role: 'ADMIN' | 'EMPLOYEE' = 'ADMIN',
  kind: ReachKind = 'admin',
  assigned: string[] = ['branch-a']
) {
  const base = {
    pharmacyBranch: {
      findMany: vi.fn(async () => [{ id: 'branch-a', code: 'A', name: 'Counter A' }]),
      findFirst: vi.fn(async (args?: { where?: { id?: string } }) =>
        args?.where?.id === 'branch-a' ? { id: 'branch-a' } : null
      ),
    },
    user: {
      findUnique: vi.fn(async () => ({
        organizationRole: { permissions: cashierRole.permissions },
        permissionOverrides: [],
      })),
      findMany: vi.fn(async () => [
        {
          id: 'cashier-1',
          name: 'Amina',
          email: 'amina@example.test',
          organizationRole: cashierRole,
        },
        {
          id: 'stranger-1',
          name: 'Stranger',
          email: 'stranger@example.test',
          organizationRole: { key: 'waiter', name: 'Waiter', permissions: [] },
        },
      ]),
      findFirst: vi.fn(async (args?: { where?: { id?: string } }) => {
        if (args?.where?.id !== 'cashier-1') return null;
        return {
          id: 'cashier-1',
          name: 'Amina',
          email: 'amina@example.test',
          organizationRole: cashierRole,
        };
      }),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => [{ id: 'pba-1', branchId: 'branch-a', userId: 'cashier-1' }]),
      findFirst: vi.fn(async (args?: { where?: { id?: string } }) =>
        args?.where?.id === 'pba-1'
          ? { id: 'pba-1', branchId: 'branch-a', userId: 'cashier-1' }
          : null
      ),
      upsert: vi.fn(async () => ({ id: 'pba-1' })),
      update: vi.fn(async () => ({ id: 'pba-1' })),
    },
  };
  const db = withReach(base, kind, { branches: ['branch-a', 'branch-b'], assigned });
  const context = {
    db,
    entitlements: { organizationId: 'org-a', enabledModules: ['pharmacy-core'], modules: [] },
    session: {
      expires: 'later',
      user: {
        id: 'admin-1',
        role,
        department: 'LEADERSHIP',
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
    caller: pharmacyBranchAssignmentsRouter.createCaller(context as unknown as TRPCContext),
  };
}

beforeEach(() => {
  audit.annotateAudit.mockClear();
});

describe('pharmacy branch assignments', () => {
  it('lists active pharmacy members and their assignments', async () => {
    const f = fixture();
    await expect(f.caller.list()).resolves.toEqual({
      mayAssign: false,
      currentUserId: 'admin-1',
      branches: [{ id: 'branch-a', code: 'A', name: 'Counter A' }],
      members: [
        { id: 'cashier-1', name: 'Amina', email: 'amina@example.test', roleName: 'Cashier' },
      ],
      assignments: [
        {
          id: 'pba-1',
          branchId: 'branch-a',
          userId: 'cashier-1',
          branchName: 'Counter A',
          userName: 'Amina',
        },
      ],
    });
  });

  it('assigns and unassigns inside the session organization and records the audit', async () => {
    const f = fixture('ADMIN', 'owner');
    await expect(f.caller.assign({ branchId: 'branch-a', userId: 'cashier-1' })).resolves.toEqual({
      id: 'pba-1',
    });
    expect(f.db.pharmacyBranchAssignment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId_branchId_userId: {
            organizationId: 'org-a',
            branchId: 'branch-a',
            userId: 'cashier-1',
          },
        },
        update: { active: true },
      })
    );
    expect(audit.annotateAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetType: 'PharmacyBranchAssignment',
        targetId: 'pba-1',
        metadata: { action: 'assign', branchId: 'branch-a', userId: 'cashier-1' },
      })
    );

    await expect(f.caller.unassign({ assignmentId: 'pba-1' })).resolves.toEqual({ id: 'pba-1' });
    expect(f.db.pharmacyBranchAssignment.update).toHaveBeenCalledWith({
      where: { id: 'pba-1' },
      data: { active: false },
    });
  });

  it('refuses another organization, a closed branch, and a member without a pharmacy role', async () => {
    const foreign = fixture('ADMIN', 'owner');
    foreign.context.session.user.organizationId = 'org-b';
    await expect(
      foreign.caller.assign({ branchId: 'branch-a', userId: 'cashier-1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(foreign.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();

    const closed = fixture('ADMIN', 'owner');
    await expect(
      closed.caller.assign({ branchId: 'closed-branch', userId: 'cashier-1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });

    const stranger = fixture('ADMIN', 'owner');
    await expect(
      stranger.caller.assign({ branchId: 'branch-a', userId: 'stranger-1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(stranger.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();

    const missing = fixture('ADMIN', 'owner');
    await expect(missing.caller.unassign({ assignmentId: 'missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('refuses a session that is not an administrator', async () => {
    const f = fixture('EMPLOYEE');
    await expect(f.caller.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('OW4 who may change branch assignments', () => {
  const assign = { branchId: 'branch-a', userId: 'cashier-1' };
  const authority = { code: 'FORBIDDEN', message: BRANCH_ASSIGNMENT_AUTHORITY_REFUSAL };

  it.each([
    ['an administrator assigned to the branch', 'admin'],
    ['an administrator assigned to no branch', 'admin-none'],
  ] as const)('refuses %s: assign and unassign never reach the database', async (_label, who) => {
    const f = fixture('ADMIN', 'admin', who === 'admin-none' ? [] : ['branch-a']);
    await expect(f.caller.assign(assign)).rejects.toMatchObject(authority);
    await expect(f.caller.unassign({ assignmentId: 'pba-1' })).rejects.toMatchObject(authority);
    expect(f.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();
    expect(f.db.pharmacyBranchAssignment.update).not.toHaveBeenCalled();
    expect(f.db.pharmacyBranchAssignment.findFirst).not.toHaveBeenCalled();
  });

  // OW5: an administrator whose only all-branches access is the conversion's, not yet kept by the
  // owner, is still refused (assign does not count it), but is told plainly what to do.
  it('refuses a converted-but-unkept administrator and says who can confirm the access', async () => {
    const f = fixture('ADMIN', 'converted', []);
    const awaiting = { code: 'FORBIDDEN', message: BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL };
    await expect(f.caller.assign(assign)).rejects.toMatchObject(awaiting);
    await expect(f.caller.unassign({ assignmentId: 'pba-1' })).rejects.toMatchObject(awaiting);
    expect(f.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();
    expect(f.db.pharmacyBranchAssignment.update).not.toHaveBeenCalled();
    expect(BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL).toMatch(/Keep access/);
    expect(BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL).toMatch(/no owner yet/);
  });

  it('a refused administrator learns nothing about whether the branch or assignment exists', async () => {
    const f = fixture();
    const present = await f.caller.assign(assign).catch((error) => error);
    const absent = await f.caller
      .assign({ ...assign, branchId: 'no-such' })
      .catch((error) => error);
    expect(present.message).toBe(absent.message);
    const a = await f.caller.unassign({ assignmentId: 'pba-1' }).catch((error) => error);
    const b = await f.caller.unassign({ assignmentId: 'missing' }).catch((error) => error);
    expect(a.message).toBe(b.message);
  });

  it.each(['owner', 'holder'] as const)(
    'admits the %s to assign and unassign anywhere',
    async (kind) => {
      const f = fixture('ADMIN', kind, []);
      await expect(f.caller.assign({ ...assign, branchId: 'branch-a' })).resolves.toEqual({
        id: 'pba-1',
      });
      await expect(f.caller.unassign({ assignmentId: 'pba-1' })).resolves.toEqual({ id: 'pba-1' });
    }
  );

  it.each(['owner', 'holder'] as const)(
    'the %s cannot assign themselves to a branch',
    async (kind) => {
      const f = fixture('ADMIN', kind, []);
      await expect(
        f.caller.assign({ branchId: 'branch-a', userId: 'admin-1' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: BRANCH_ASSIGNMENT_SELF_REFUSAL });
      expect(f.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();
    }
  );

  it('a holder cannot give a branch wider than their own reach', async () => {
    // A branch outside the organisation's active branches is outside every reach.
    const f = fixture('ADMIN', 'holder', []);
    await expect(
      f.caller.assign({ branchId: 'branch-elsewhere', userId: 'cashier-1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
    expect(f.db.pharmacyBranchAssignment.upsert).not.toHaveBeenCalled();
  });

  it('OW4b: list reports the narrow assign decision and leaves the caller out of the members', async () => {
    const caller = {
      id: 'admin-1',
      name: 'Owner',
      email: 'o@example.test',
      organizationRole: cashierRole,
    };
    for (const [kind, expected] of [
      ['owner', true],
      ['holder', true],
      ['admin', false],
    ] as const) {
      const f = fixture('ADMIN', kind);
      const people = await f.db.user.findMany();
      vi.mocked(f.db.user.findMany).mockResolvedValue([caller, ...people] as never);
      const result = await f.caller.list();
      expect(result.mayAssign).toBe(expected);
      expect(result.currentUserId).toBe('admin-1');
      expect(result.members.map((member) => member.id)).toEqual(['cashier-1']);
    }
  });

  it('list shows an administrator only the branches they reach, the owner every branch', async () => {
    const admin = fixture('ADMIN', 'admin', ['branch-a']);
    await admin.caller.list();
    expect(admin.db.pharmacyBranch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true, id: { in: ['branch-a'] } },
      })
    );
    expect(admin.db.pharmacyBranchAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true, branchId: { in: ['branch-a'] } },
      })
    );
    const none = fixture('ADMIN', 'admin', []);
    await none.caller.list();
    expect(none.db.pharmacyBranch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true, id: { in: [] } },
      })
    );
    const owner = fixture('ADMIN', 'owner', []);
    await owner.caller.list();
    expect(owner.db.pharmacyBranch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', active: true, id: { in: ['branch-a', 'branch-b'] } },
      })
    );
  });
});

describe('branch cash mode', () => {
  function cashModeFixture(enabled = false) {
    const f = fixture();
    const branch = { id: 'branch-a', name: 'Counter A', cashShiftsEnabled: enabled };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const create = vi.fn(async () => ({}));
    const tx = {
      pharmacyBranch: { findFirst: vi.fn(async () => branch), updateMany },
      pharmacyCardTerminalAttempt: { count: vi.fn(async () => 0) },
      pharmacyDrawerSession: { count: vi.fn(async () => 0) },
      pharmacyCashShift: { count: vi.fn(async () => 0) },
      auditLog: { create },
      user: {
        findFirst: vi.fn(async () => ({
          id: 'admin-1',
          organizationId: 'org-a',
          role: 'ADMIN',
          status: 'ACTIVE',
          organizationRole: { key: 'owner', isSystem: true, permissions: [] },
          permissionOverrides: [],
        })),
      },
      $queryRaw: vi.fn(async () => []),
    };
    Object.assign(f.db, { $transaction: (work: (db: typeof tx) => unknown) => work(tx) });
    return { ...f, tx, updateMany, create };
  }

  it('saves the chosen mode on the active branch and audits who changed it', async () => {
    const f = cashModeFixture();
    await expect(f.caller.setCashMode({ branchId: 'branch-a', enabled: true })).resolves.toEqual({
      enabled: true,
    });
    expect(f.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', id: 'branch-a', active: true, cashShiftsEnabled: false },
      data: { cashShiftsEnabled: true },
    });
    expect(f.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: 'admin-1',
        organizationId: 'org-a',
        targetId: 'branch-a',
        changes: { cashShiftsEnabled: { before: false, after: true } },
      }),
    });
  });

  it('OW4b: refuses all-capability access that is not role ADMIN', async () => {
    const f = cashModeFixture();
    f.tx.user.findFirst.mockResolvedValue({
      id: 'admin-1',
      organizationId: 'org-a',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      organizationRole: { key: 'owner', isSystem: true, permissions: [] },
      permissionOverrides: [],
    } as never);
    await expect(
      f.caller.setCashMode({ branchId: 'branch-a', enabled: true })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.updateMany).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'refuses to switch to shifts=%s during an open terminal payment',
    async (enabled) => {
      const f = cashModeFixture(!enabled);
      f.tx.pharmacyCardTerminalAttempt.count.mockResolvedValue(1);
      await expect(f.caller.setCashMode({ branchId: 'branch-a', enabled })).rejects.toMatchObject({
        code: 'CONFLICT',
        message:
          'A card payment at this branch is still being finished. Settle or resolve it, then change how the branch closes.',
      });
      expect(f.tx.pharmacyCardTerminalAttempt.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-a',
          branchId: 'branch-a',
          status: { in: [...OPEN_ATTEMPT_STATUSES] },
        },
      });
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
    }
  );

  it.each(['pharmacyDrawerSession', 'pharmacyCashShift'] as const)(
    'refuses an open %s before updating or auditing',
    async (model) => {
      const f = cashModeFixture();
      f.tx[model].count.mockResolvedValue(1);
      await expect(
        f.caller.setCashMode({ branchId: 'branch-a', enabled: true })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.tx[model].count).toHaveBeenCalledWith({
        where: { organizationId: 'org-a', branchId: 'branch-a', status: 'OPEN' },
      });
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
    }
  );

  it('hides modes from a non-owner and refuses a support session before writing', async () => {
    const f = cashModeFixture();
    await expect(f.caller.cashModes()).resolves.toBeNull();
    expect(f.db.pharmacyBranch.findMany).not.toHaveBeenCalled();
    Object.assign(f.context.session.user, { isSupportSession: true });
    await expect(
      f.caller.setCashMode({ branchId: 'branch-a', enabled: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.tx.user.findFirst).not.toHaveBeenCalled();
    expect(f.updateMany).not.toHaveBeenCalled();
  });

  it('keeps a repeat save idempotent, and refuses an administrator without owner authority', async () => {
    const f = cashModeFixture();
    await f.caller.setCashMode({ branchId: 'branch-a', enabled: false });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.updateMany).not.toHaveBeenCalled();
    f.tx.user.findFirst.mockResolvedValueOnce({
      id: 'admin-1',
      organizationId: 'org-a',
      role: 'ADMIN',
      status: 'ACTIVE',
      organizationRole: { key: 'manager', isSystem: true, permissions: [] },
      permissionOverrides: [],
    });
    await expect(
      f.caller.setCashMode({ branchId: 'branch-a', enabled: true })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.updateMany).not.toHaveBeenCalled();
  });
});
