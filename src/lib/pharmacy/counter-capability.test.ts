import { beforeEach, describe, expect, it, vi } from 'vitest';

const abac = vi.hoisted(() => ({ can: vi.fn(async () => true) }));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: abac.can,
}));

import { reachFakes, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { actorManagesBranchDrawers, counterBranchAssignmentDenial } from './counter-capability';

type Rule = { capability: string; effect: 'ALLOW' | 'DENY' };
const manager: Rule[] = [
  { capability: 'pharmacy:counter', effect: 'ALLOW' },
  { capability: 'pharmacy:manage', effect: 'ALLOW' },
];

function fixture(options: {
  roleRules?: Rule[];
  overrides?: Rule[];
  member?: { status: string; organizationId: string } | null;
  assigned?: boolean;
  kind?: ReachKind;
  reachStatus?: string;
}) {
  const reach = reachFakes(options.kind ?? 'staff', {
    branches: ['b-1', 'b-2'],
    assigned: options.assigned === false ? [] : ['b-1'],
    status: options.reachStatus,
  });
  return {
    ...reach,
    user: {
      ...reach.user,
      findUnique: vi.fn().mockResolvedValue(
        options.member === null
          ? null
          : {
              status: 'ACTIVE',
              organizationId: 'org-1',
              ...options.member,
              organizationRole: { permissions: options.roleRules ?? manager },
              permissionOverrides: options.overrides ?? [],
            }
      ),
    },
  };
}
const employee = { id: 'user-1', role: 'EMPLOYEE', status: 'ACTIVE' };
const decide = (db: ReturnType<typeof fixture>, user: typeof employee = employee) =>
  actorManagesBranchDrawers(db as never, user, 'org-1', 'b-1', { source: 'TRPC' });

describe('actorManagesBranchDrawers (DEV-821)', () => {
  beforeEach(() => {
    abac.can.mockReset().mockResolvedValue(true);
  });

  it('admits a manager or owner assigned to the branch', async () => {
    const db = fixture({});
    await expect(decide(db)).resolves.toBe(true);
    expect(abac.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      'pharmacy:manage',
      undefined,
      expect.objectContaining({ db, source: 'TRPC' })
    );
    expect(db.pharmacyBranchAssignment.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        userId: 'user-1',
        active: true,
        branch: { organizationId: 'org-1', active: true },
      },
      select: { branchId: true },
      orderBy: { branchId: 'asc' },
    });
  });

  it('refuses a cashier without the canonical manager grant', async () => {
    abac.can.mockResolvedValue(false);
    const db = fixture({});
    await expect(decide(db)).resolves.toBe(false);
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  type Options = Parameters<typeof fixture>[0];
  const denials: [string, Options][] = [
    [
      'a user DENY on the manager family',
      { overrides: [{ capability: 'pharmacy.manage', effect: 'DENY' }] },
    ],
    [
      'a role DENY on the counter family',
      { roleRules: [...manager, { capability: 'pharmacy:counter', effect: 'DENY' }] },
    ],
    [
      'no manager ALLOW in the member rules',
      { roleRules: [{ capability: 'pharmacy:counter', effect: 'ALLOW' }] },
    ],
  ];
  it.each(denials)('lets %s win over the organization-wide grant', async (_case, options) => {
    await expect(decide(fixture(options))).resolves.toBe(false);
  });

  const refusals: [string, Options][] = [
    ['an inactive member', { member: { status: 'SUSPENDED', organizationId: 'org-1' } }],
    ['a member of another organization', { member: { status: 'ACTIVE', organizationId: 'org-2' } }],
    ['an unknown user', { member: null }],
    ['a manager not assigned to the branch', { assigned: false }],
  ];
  it.each(refusals)('refuses %s', async (_case, options) => {
    await expect(decide(fixture(options))).resolves.toBe(false);
  });

  it('refuses a mere session ADMIN at a branch they are not assigned to (OW3)', async () => {
    const db = fixture({ assigned: false, kind: 'admin' });
    await expect(decide(db, { ...employee, role: 'ADMIN' })).resolves.toBe(false);
    expect(db.pharmacyBranchAssignment.findMany).toHaveBeenCalledOnce();
  });

  it('admits a mere ADMIN at a branch they are assigned to', async () => {
    const db = fixture({ kind: 'admin' });
    await expect(decide(db, { ...employee, role: 'ADMIN' })).resolves.toBe(true);
  });

  it.each<[string, ReachKind]>([
    ['the owner', 'owner'],
    ['a holder of the all-branches grant', 'holder'],
  ])('admits %s at an unassigned branch', async (_label, kind) => {
    const db = fixture({ assigned: false, kind });
    await expect(decide(db)).resolves.toBe(true);
    expect(db.pharmacyBranchAssignment.findMany).not.toHaveBeenCalled();
  });

  it('refuses when the live branch-reach user row is not ACTIVE', async () => {
    const db = fixture({ kind: 'owner', reachStatus: 'SUSPENDED' });
    await expect(decide(db)).resolves.toBe(false);
  });
});

describe('counterBranchAssignmentDenial (OW3)', () => {
  const denial = (db: ReturnType<typeof fixture>, branchId = 'b-1') =>
    counterBranchAssignmentDenial(db as never, employee, 'org-1', branchId);

  it.each<[string, ReachKind]>([
    ['the owner', 'owner'],
    ['a holder of the all-branches grant', 'holder'],
  ])('passes %s at an unassigned branch', async (_label, kind) => {
    await expect(denial(fixture({ assigned: false, kind }))).resolves.toBeNull();
  });

  it('refuses a mere ADMIN at an unassigned branch', async () => {
    const db = fixture({ assigned: false, kind: 'admin' });
    await expect(
      counterBranchAssignmentDenial(db as never, { ...employee, role: 'ADMIN' }, 'org-1', 'b-1')
    ).resolves.toBe('branch_forbidden');
  });

  it('passes an assigned user and refuses another branch', async () => {
    await expect(denial(fixture({}))).resolves.toBeNull();
    await expect(denial(fixture({}), 'b-2')).resolves.toBe('branch_forbidden');
  });

  it('keeps a person on leave at the branch they are assigned to, and nowhere else', async () => {
    const db = () => fixture({ kind: 'staff', reachStatus: 'ON_LEAVE' });
    await expect(denial(db())).resolves.toBeNull();
    await expect(denial(db(), 'b-2')).resolves.toBe('branch_forbidden');
  });

  it('never gives an owner or a holder on leave every branch', async () => {
    for (const kind of ['owner', 'holder'] as const)
      await expect(
        denial(fixture({ assigned: false, kind, reachStatus: 'ON_LEAVE' }))
      ).resolves.toBe('branch_forbidden');
  });

  it('refuses a person holding the system Owner role who is not role ADMIN, as before (assigned branches only)', async () => {
    const db = fixture({ assigned: false, kind: 'staff' });
    db.user.findFirst.mockResolvedValue({
      status: 'ACTIVE',
      role: 'EMPLOYEE',
      organizationRole: { key: 'owner', isSystem: true, permissions: [] },
      permissionOverrides: [],
    });
    await expect(denial(db)).resolves.toBe('branch_forbidden');
  });

  it('refuses an inactive user', async () => {
    await expect(denial(fixture({ kind: 'owner', reachStatus: 'SUSPENDED' }))).resolves.toBe(
      'branch_forbidden'
    );
  });
});
