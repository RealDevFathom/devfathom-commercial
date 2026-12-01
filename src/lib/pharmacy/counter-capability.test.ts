import { beforeEach, describe, expect, it, vi } from 'vitest';

const abac = vi.hoisted(() => ({ can: vi.fn(async () => true) }));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: abac.can,
}));

import {
  actorManagesBranchDrawers,
  requireControlledCounterBranch,
  requirePrescriptionFillBranch,
} from './counter-capability';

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
}) {
  return {
    user: {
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
    pharmacyBranchAssignment: {
      findFirst: vi.fn().mockResolvedValue(options.assigned === false ? null : { branchId: 'b-1' }),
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
    expect(db.pharmacyBranchAssignment.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        userId: 'user-1',
        branchId: 'b-1',
        active: true,
        branch: { organizationId: 'org-1', active: true },
      },
      select: { branchId: true },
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

  it('admits a session ADMIN of the organization on any of its branches', async () => {
    const db = fixture({ assigned: false });
    await expect(decide(db, { ...employee, role: 'ADMIN' })).resolves.toBe(true);
    expect(db.pharmacyBranchAssignment.findFirst).not.toHaveBeenCalled();
  });
});

describe('DEV-1021: full branch admission for controlled counter work', () => {
  const systemOwner = {
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
  };
  const clinicalAdmin = { ...systemOwner, organizationRole: null };
  function admissionDb(options: { member?: object | null; full?: boolean; clinical?: boolean }) {
    return {
      user: { findUnique: vi.fn().mockResolvedValue(options.member ?? null) },
      pharmacyBranchAssignment: {
        findFirst: vi.fn().mockResolvedValue(options.full ? { branchId: 'south' } : null),
      },
      pharmacyClinicalBranchAssignment: {
        findFirst: vi.fn().mockResolvedValue(options.clinical ? { branchId: 'south' } : null),
      },
      // Only org-1 owns South; any other business's lookup finds no branch.
      pharmacyBranch: {
        findFirst: vi.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
          where.id === 'south' && where.organizationId === 'org-1' ? { id: 'south' } : null
        ),
      },
    };
  }
  const south = { organizationId: 'org-1', branchId: 'south', actorId: 'owner-1' };
  const controlledLine = [{ prescriptionLineId: null, medicine: { controlled: true } }];
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };

  it('admits the System Owner at a branch with no assignment row outside a support session', async () => {
    const db = admissionDb({ member: systemOwner });
    await expect(
      requireControlledCounterBranch(db as never, south, { supportSession: false })
    ).resolves.toBeUndefined();
    await expect(
      requirePrescriptionFillBranch(db as never, south, controlledLine, { supportSession: false })
    ).resolves.toBeUndefined();
    expect(db.pharmacyBranch.findFirst).toHaveBeenCalledWith({
      where: { id: 'south', organizationId: 'org-1', active: true },
      select: { id: true },
    });
  });

  const refused: [string, Parameters<typeof admissionDb>[0], typeof south, unknown][] = [
    [
      'the System Owner in a support session',
      { member: systemOwner },
      south,
      { supportSession: true },
    ],
    [
      'a caller that cannot say it is outside a support session',
      { member: systemOwner },
      south,
      undefined,
    ],
    [
      'a clinical-only administrator',
      { member: clinicalAdmin, clinical: true },
      south,
      { supportSession: false },
    ],
    [
      'the System Owner at a branch of another business',
      { member: systemOwner },
      { ...south, organizationId: 'org-2' },
      { supportSession: false },
    ],
  ];
  it.each(refused)('refuses %s', async (_case, options, scope, actor) => {
    const db = admissionDb(options);
    await expect(
      requireControlledCounterBranch(db as never, scope, actor as never)
    ).rejects.toMatchObject(refusal);
    await expect(
      requirePrescriptionFillBranch(db as never, scope, controlledLine, actor as never)
    ).rejects.toMatchObject(refusal);
  });

  it('still admits an active full assignment row, whoever asks', async () => {
    const db = admissionDb({ full: true });
    await expect(
      requireControlledCounterBranch(db as never, south, { supportSession: true })
    ).resolves.toBeUndefined();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
