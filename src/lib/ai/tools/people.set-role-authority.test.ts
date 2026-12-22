/* eslint-disable @typescript-eslint/no-explicit-any -- Partial delegates model only the operations these tool tests exercise. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/email', () => ({
  appUrl: vi.fn(() => 'https://www.devfathom.com'),
  sendEmail: vi.fn(),
  templates: { inviteMember: vi.fn(() => ({ subject: 's', html: 'h', text: 't' })) },
}));
vi.mock('@/lib/entitlements', () => ({
  assertSeatAvailable: vi.fn(),
  resolveOrganizationEntitlements: vi.fn(async () => ({ vertical: null, seatLimit: 5 })),
}));
vi.mock('@/lib/notifications', () => ({ notify: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));

import { buildPeopleTools } from './people';
import type { AssistantHelpers } from '@/lib/ai/context';

const userUpdate = vi.fn(async () => ({
  name: 'Target',
  role: 'HR',
  department: 'COUNTER',
  title: 'Lead',
}));
const userCreate = vi.fn();
const db: any = {
  $queryRaw: vi.fn(async () => [{ id: 'org_1' }]),
  user: {
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async () => ({
      id: 'user_t',
      name: 'Target',
      role: 'EMPLOYEE',
      department: 'COUNTER',
      title: 'Cashier',
      phone: null,
      bio: null,
      skills: [],
      status: 'ACTIVE',
    })),
    count: vi.fn(async () => 2),
    create: userCreate,
    update: userUpdate,
  },
  organizationDepartment: { findFirst: vi.fn(async () => ({ id: 'd' })) },
  organizationRole: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
  organization: {
    findUnique: vi.fn(async () => ({
      vertical: null,
      slug: 'acme',
      deploymentMode: 'SHARED',
      domains: [{ host: 'team.acme.test' }],
    })),
  },
  invitation: { create: vi.fn() },
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
};

function tools(canSetRole: boolean, held?: (action: string) => boolean) {
  const can = vi.fn(
    async (action: string) =>
      (held ? held(action) : true) && (action !== 'team:setRole' || canSetRole)
  );
  const h = {
    db,
    isAdmin: true,
    isHr: false,
    isAdminOrHr: true,
    ctx: { organizationId: 'org_1', userId: 'user_admin', name: 'Admin' },
    can,
    audit: vi.fn(),
    resolvePerson: vi.fn(async () => ({ kind: 'found', value: { id: 'user_t', name: 'Target' } })),
  } as unknown as AssistantHelpers;
  return { tools: buildPeopleTools(h) as any, can };
}

beforeEach(() => vi.clearAllMocks());

describe('assistant role-granting tools need team:setRole', () => {
  it('inviteMember refuses without it and creates nothing', async () => {
    const { tools: t, can } = tools(false);
    const out = await t.inviteMember.execute({
      name: 'New Person',
      email: 'new@x.test',
      role: 'HR',
      department: 'COUNTER',
      title: 'Cashier',
    });
    expect(out.error).toBe('You do not have permission to change member roles.');
    expect(can).toHaveBeenCalledWith('team:setRole', { type: 'User', targetRole: 'HR' });
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('updateMember refuses a role change without it and writes nothing', async () => {
    const { tools: t } = tools(false);
    const out = await t.updateMember.execute({ name: 'Target', role: 'ADMIN' });
    expect(out.error).toBe('You do not have permission to change member roles.');
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('updateMember still edits non-role fields without it', async () => {
    const { tools: t, can } = tools(false);
    await t.updateMember.execute({ name: 'Target', title: 'Lead' });
    expect(can).not.toHaveBeenCalledWith('team:setRole', expect.anything());
    expect(userUpdate).toHaveBeenCalledOnce();
  });

  it('updateMember changes the role for a holder of team:setRole', async () => {
    const { tools: t } = tools(true);
    const out = await t.updateMember.execute({ name: 'Target', role: 'HR' });
    expect(out.error).toBeUndefined();
    expect(userUpdate).toHaveBeenCalledOnce();
  });

  describe('inviteMember with a custom role', () => {
    const invite = {
      name: 'New Person',
      email: 'new@x.test',
      role: 'EMPLOYEE',
      organizationRoleId: 'role_fin',
      department: 'COUNTER',
      title: 'Cashier',
    };
    const grant = (capability: string) => {
      db.organizationRole.findFirst.mockResolvedValueOnce({
        id: 'role_fin',
        name: 'Fin',
        key: 'fin',
      });
      db.organizationRolePermission = {
        findMany: vi.fn(async () => [{ capability, effect: 'ALLOW' }]),
      };
    };

    it.each(['finance:read', '*', 'finance:*'])(
      'refuses a role granting %s that the inviter does not hold',
      async (capability) => {
        grant(capability);
        const { tools: t } = tools(true, (action) => !action.startsWith('finance:'));
        const out = await t.inviteMember.execute(invite);
        expect(out.error).toBe('You cannot grant a permission you do not hold yourself.');
        expect(userCreate).not.toHaveBeenCalled();
      }
    );

    it('invites when the inviter holds everything the role grants', async () => {
      grant('finance:*');
      userCreate.mockResolvedValueOnce({ id: 'user_n', name: 'New Person', role: 'EMPLOYEE' });
      const { tools: t } = tools(true);
      const out = await t.inviteMember.execute(invite);
      expect(out.error).toBeUndefined();
      expect(userCreate).toHaveBeenCalledOnce();
    });
  });
});
