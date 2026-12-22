// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { CONVERTED_BRANCH_ACCESS_REASON_PREFIX } from '@/lib/team/converted-grant';
import { runInBranchReachScope } from './branch-reach-scope';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  admittedBranchIds,
  assertBranchReach,
  BRANCH_REACH_REFUSAL,
  branchReach,
  branchReachAuditAnnotation,
  GROUP_B_REACH,
  ORDERING_REACH,
  isAdmittedBranch,
  isBranchOwner,
  SWITCHED_PATH_REACH,
  mayReachAllBranchesWhere,
  reachesAllBranches,
  reachesBranch,
} from './branch-admission';

type Rule = {
  capability: string;
  effect: string;
  createdById?: string | null;
  reason?: string | null;
};
type Person = {
  status?: string;
  role?: string;
  roleKey?: string;
  rolePermissions?: Rule[];
  overrides?: Rule[];
  assigned?: string[];
};
const ALL = ['b1', 'b2', 'b3'];

function dbFor(person: Person | null) {
  const calls: { user?: unknown; branches?: unknown; assignments?: unknown } = {};
  const db = {
    user: {
      findFirst: async (args: unknown) => {
        calls.user = args;
        // The owner-kind lookup asks for role ADMIN + ACTIVE; honour it as the database would.
        const where = (args as { where: { role?: string; status?: string } }).where;
        if (where.role !== undefined && (person?.role ?? 'EMPLOYEE') !== where.role) return null;
        if (where.status !== undefined && (person?.status ?? 'ACTIVE') !== where.status)
          return null;
        return person
          ? {
              status: person.status ?? 'ACTIVE',
              role: person.role ?? 'EMPLOYEE',
              organizationRole: person.roleKey
                ? {
                    key: person.roleKey,
                    isSystem: true,
                    permissions: person.rolePermissions ?? [],
                  }
                : null,
              permissionOverrides: person.overrides ?? [],
            }
          : null;
      },
    },
    pharmacyBranch: {
      findMany: async (args: unknown) => {
        calls.branches = args;
        const wanted = (args as { where: { id?: { in: string[] } } }).where.id?.in;
        return ALL.filter((id) => !wanted || wanted.includes(id)).map((id) => ({ id }));
      },
    },
    pharmacyBranchAssignment: {
      findMany: async (args: unknown) => {
        calls.assignments = args;
        return (person?.assigned ?? []).map((branchId) => ({ branchId }));
      },
    },
  } as unknown as ScopedDb;
  return { db, calls };
}
const actor = { organizationId: 'org', actorId: 'u1' };
// The wide rule, opted into by name (the default is narrow); every assertion below is unchanged.
const reach = (person: Person | null) =>
  branchReach(dbFor(person).db, actor, undefined, ORDERING_REACH);
const allow = (...capabilities: string[]): Rule[] =>
  capabilities.map((capability) => ({ capability, effect: 'ALLOW' }));
const deny = (capability: string): Rule => ({ capability, effect: 'DENY' });

describe('OW2: branchReach', () => {
  it('gives the owner every active branch', async () => {
    expect(await reach({ role: 'ADMIN', roleKey: 'owner', assigned: ['b1'] })).toEqual({
      organisationWide: true,
      reason: 'owner',
      branchIds: ALL,
    });
  });
  it('gives a holder of the exact grant every active branch', async () => {
    expect(await reach({ overrides: allow('pharmacy:all-branches') })).toEqual({
      organisationWide: true,
      reason: 'all-branches-holder',
      branchIds: ALL,
    });
  });
  it.each([
    ['a DENY on the grant', [...allow('pharmacy:all-branches'), deny('pharmacy:all-branches')]],
    ['a wildcard DENY', [...allow('pharmacy:all-branches'), deny('pharmacy:*')]],
  ])('gives a holder with %s assignments only', async (_name, overrides) => {
    expect(await reach({ overrides, assigned: ['b1'] })).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: ['b1'],
    });
  });
  it('lets a DENY on the role defeat the grant', async () => {
    const r = await reach({
      roleKey: 'custom',
      rolePermissions: [deny('pharmacy:all-branches')],
      overrides: allow('pharmacy:all-branches'),
      assigned: ['b2'],
    });
    expect(r).toEqual({ organisationWide: false, reason: null, branchIds: ['b2'] });
  });
  it('ignores a role that carries the grant', async () => {
    const r = await reach({
      roleKey: 'custom',
      rolePermissions: allow('pharmacy:all-branches'),
      assigned: ['b2'],
    });
    expect(r.organisationWide).toBe(false);
    expect(r.branchIds).toEqual(['b2']);
  });
  it('asks only for unexpired overrides, evaluated now', async () => {
    const { db, calls } = dbFor({ assigned: [] });
    const now = new Date('2026-12-07T00:00:00Z');
    await branchReach(db, actor, now);
    expect(calls.user).toMatchObject({
      where: { id: 'u1', organizationId: 'org' },
      select: {
        permissionOverrides: { where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
      },
    });
  });
  it.each([
    ['an inactive owner', { status: 'INACTIVE', role: 'ADMIN', roleKey: 'owner' }],
    ['an inactive holder', { status: 'INACTIVE', overrides: allow('pharmacy:all-branches') }],
    ['a person who is not in this organisation', null],
  ])('gives %s nothing', async (_name, person) => {
    expect(await reach(person as Person | null)).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: [],
    });
  });
  it.each([
    ['a plain administrator', { role: 'ADMIN', roleKey: 'manager' }],
    ['an admin:access holder', { overrides: allow('admin:access') }],
    ['an ADMIN with pharmacy:* and no wildcard', { role: 'ADMIN', overrides: allow('pharmacy:*') }],
    ['an employee', {}],
  ])('gives %s their assignments only', async (_name, person) => {
    expect(await reach({ ...person, assigned: ['b3'] })).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: ['b3'],
    });
  });
  it('lists the organisation’s active branches per call, never a cached set', async () => {
    const { db, calls } = dbFor({ role: 'ADMIN', roleKey: 'owner' });
    await branchReach(db, actor);
    expect(calls.branches).toMatchObject({ where: { organizationId: 'org', active: true } });
  });
  it('scopes assignments to the organisation, active rows and active branches', async () => {
    const { db, calls } = dbFor({ assigned: ['b1'] });
    await branchReach(db, actor);
    expect(calls.assignments).toMatchObject({
      where: {
        organizationId: 'org',
        userId: 'u1',
        active: true,
        branch: { organizationId: 'org', active: true },
      },
    });
  });
});

describe('OW2: assertBranchReach', () => {
  it('admits a branch in reach', async () => {
    const r = await assertBranchReach(dbFor({ assigned: ['b1'] }).db, actor, 'b1');
    expect(r.branchIds).toEqual(['b1']);
  });
  it('refuses a missing, foreign, inactive and unassigned branch with one identical error', async () => {
    const messages = new Set<string>();
    for (const branch of ['b2', 'does-not-exist', 'other-org-branch', 'inactive-branch']) {
      const error = await assertBranchReach(dbFor({ assigned: ['b1'] }).db, actor, branch).catch(
        (e: unknown) => e as { code: string; message: string }
      );
      expect(error).toMatchObject({ code: 'FORBIDDEN' });
      messages.add((error as { message: string }).message);
    }
    expect([...messages]).toEqual([BRANCH_REACH_REFUSAL]);
  });
  it('refuses an owner a branch that is not an active branch of the organisation', async () => {
    await expect(
      assertBranchReach(dbFor({ role: 'ADMIN', roleKey: 'owner' }).db, actor, 'elsewhere')
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: BRANCH_REACH_REFUSAL });
  });
});

describe('OW2: branchReachAuditAnnotation', () => {
  it('annotates a holder with reason org-wide-holder', () => {
    expect(branchReachAuditAnnotation({ reason: 'all-branches-holder' }, 'b1')).toMatchObject({
      metadata: { branchId: 'b1', reason: 'org-wide-holder' },
    });
  });
  it('records who supports and who they act as', () => {
    const note = branchReachAuditAnnotation({ reason: 'all-branches-holder' }, 'b1', {
      supportSessionId: 's1',
      platformUserId: 'p1',
      actingAsTenantUserId: 'u1',
    });
    expect(note?.metadata).toMatchObject({ supportSessionId: 's1', actingAsTenantUserId: 'u1' });
  });
  it('writes nothing for the owner or an assigned person', () => {
    expect(branchReachAuditAnnotation({ reason: 'owner' }, 'b1')).toBeNull();
    expect(branchReachAuditAnnotation({ reason: null }, 'b1')).toBeNull();
  });
});

describe('OW3: admittedBranchIds, reachesBranch, reachesAllBranches', () => {
  const admitted = async (person: Person | null, ids?: string[]) =>
    [...(await admittedBranchIds(dbFor(person).db, actor, ids))].sort();

  it('refuses a mere other-admin a branch they are not assigned to', async () => {
    const admin: Person = { role: 'ADMIN', roleKey: 'manager', assigned: ['b1'] };
    expect(await admitted(admin, ['b2', 'b3'])).toEqual([]);
    expect(await admitted(admin)).toEqual(['b1']);
    expect(await reachesBranch(dbFor(admin).db, actor, 'b2')).toBe(false);
    expect(await reachesAllBranches(dbFor(admin).db, actor)).toBe(false);
  });
  it('admits a holder of the all-branches grant to every active branch', async () => {
    const holder: Person = { overrides: allow('pharmacy:all-branches'), assigned: ['b1'] };
    expect(await admitted(holder)).toEqual(ALL);
    expect(await admitted(holder, ['b2', 'b3'])).toEqual(['b2', 'b3']);
    expect(await reachesBranch(dbFor(holder).db, actor, 'b3')).toBe(true);
    expect(await reachesAllBranches(dbFor(holder).db, actor)).toBe(true);
  });
  it('admits only the owner (role ADMIN with all-capability access) to every active branch', async () => {
    expect(await admitted({ role: 'ADMIN', roleKey: 'owner' })).toEqual(ALL);
    expect(await admitted({ role: 'ADMIN', roleKey: 'owner' }, ['b2'])).toEqual(['b2']);
    expect(await isBranchOwner(dbFor({ role: 'ADMIN', roleKey: 'owner' }).db, actor)).toBe(true);
  });
  it('no longer admits the old legacy kinds: Owner / Operator, the admin role or no role at all', async () => {
    // OW5: an ADMIN with the Owner / Operator template, the system `admin` role, or no
    // organisation role has no all-capability access, so reaches only what they are assigned to.
    for (const person of [
      { role: 'ADMIN', roleKey: 'owner-operator', assigned: ['b1'] },
      { role: 'ADMIN', roleKey: 'admin', assigned: ['b1'] },
      { role: 'ADMIN', assigned: ['b1'] },
    ] satisfies Person[]) {
      expect(await admitted(person)).toEqual(['b1']);
      expect(await admitted(person, ['b2', 'b3'])).toEqual([]);
      expect(await isBranchOwner(dbFor(person).db, actor)).toBe(false);
    }
  });
  it('refuses a non-ADMIN holding the system Owner role template: not an owner', async () => {
    const person: Person = { role: 'EMPLOYEE', roleKey: 'owner', assigned: ['b2'] };
    expect(await admitted(person)).toEqual(['b2']);
    expect(await isBranchOwner(dbFor(person).db, actor)).toBe(false);
  });
  it('makes isBranchOwner the owner rule: false for a holder of the grant, an inactive owner or a missing user', async () => {
    expect(
      await isBranchOwner(dbFor({ overrides: allow('pharmacy:all-branches') }).db, actor)
    ).toBe(false);
    expect(
      await isBranchOwner(dbFor({ role: 'ADMIN', roleKey: 'owner', status: 'SUSPENDED' }).db, actor)
    ).toBe(false);
    expect(await isBranchOwner(dbFor(null).db, actor)).toBe(false);
  });
  it('gives an employee and an inactive holder their assignments or nothing', async () => {
    expect(await admitted({ assigned: ['b2'] })).toEqual(['b2']);
    expect(
      await admitted({ status: 'INACTIVE', overrides: allow('pharmacy:all-branches') })
    ).toEqual([]);
  });
  it('builds a candidate prefilter that is a superset: ADMIN, the owner role, or the grant', () => {
    const where = mayReachAllBranchesWhere('org');
    expect(where.OR).toEqual([
      { role: 'ADMIN' },
      { organizationRole: { key: 'owner', isSystem: true } },
      {
        permissionOverrides: {
          some: { organizationId: 'org', capability: 'pharmacy:all-branches', effect: 'ALLOW' },
        },
      },
    ]);
  });
});

const GRANT = 'pharmacy:all-branches';
const converted: Rule = {
  capability: GRANT,
  effect: 'ALLOW',
  createdById: null,
  reason: 'Converted from administrator branch exception on 2026-12-07; owner to review',
};
const kept: Rule = {
  capability: GRANT,
  effect: 'ALLOW',
  createdById: 'owner1',
  reason: 'Kept by the owner after the administrator conversion review',
};
const ownerGiven: Rule = {
  capability: GRANT,
  effect: 'ALLOW',
  createdById: 'owner1',
  reason: 'Head office',
};
const groupB = (person: Person | null) =>
  branchReach(dbFor(person).db, actor, undefined, GROUP_B_REACH);

describe('OW3: a conversion grant the owner has not kept does not count in Group B', () => {
  const admin = (rule: Rule): Person => ({
    role: 'ADMIN',
    roleKey: 'manager',
    overrides: [rule],
    assigned: ['b1'],
  });
  it('converted and unacknowledged: Group B keeps assignments only, the full check admits every branch', async () => {
    expect((await groupB(admin(converted))).branchIds).toEqual(['b1']);
    expect((await groupB(admin(converted))).organisationWide).toBe(false);
    expect((await reach(admin(converted))).organisationWide).toBe(true);
    expect(
      (await branchReach(dbFor(admin(converted)).db, actor, undefined, SWITCHED_PATH_REACH))
        .branchIds
    ).toEqual(ALL);
  });
  it('converted then kept: counts in Group B too', async () => {
    expect((await groupB(admin(kept))).branchIds).toEqual(ALL);
  });
  it('given by the owner personally: counts in Group B too', async () => {
    expect((await groupB(admin(ownerGiven))).branchIds).toEqual(ALL);
  });
  it("a converted row with a creator, or a reason that is not the conversion's, is not the marker", async () => {
    expect((await groupB(admin({ ...converted, createdById: 'owner1' }))).organisationWide).toBe(
      true
    );
    expect((await groupB(admin({ ...converted, reason: 'Head office' }))).organisationWide).toBe(
      true
    );
  });
});

describe('OW3: options that keep what a path admitted before', () => {
  it('a system Owner who is not role ADMIN is not the owner on any path, wide options included', async () => {
    const person: Person = { role: 'EMPLOYEE', roleKey: 'owner', assigned: ['b1'] };
    const legacy = await branchReach(dbFor(person).db, actor, undefined, SWITCHED_PATH_REACH);
    expect(legacy).toEqual({ organisationWide: false, reason: null, branchIds: ['b1'] });
    expect(await reach(person)).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: ['b1'],
    });
  });
  it('a system Owner with role ADMIN is the owner in every path', async () => {
    const person: Person = { role: 'ADMIN', roleKey: 'owner' };
    expect((await groupB(person)).branchIds).toEqual(ALL);
  });
  it('staff on leave keep their assigned branches where the path never checked status, but never cross branches', async () => {
    const onLeave: Person = { status: 'ON_LEAVE', assigned: ['b2'] };
    expect(
      (await branchReach(dbFor(onLeave).db, actor, undefined, SWITCHED_PATH_REACH)).branchIds
    ).toEqual(['b2']);
    expect((await reach(onLeave)).branchIds).toEqual([]);
    const suspended: Person = { status: 'SUSPENDED', assigned: ['b2'] };
    expect(
      (await branchReach(dbFor(suspended).db, actor, undefined, SWITCHED_PATH_REACH)).branchIds
    ).toEqual([]);
    const holderOnLeave: Person = { status: 'ON_LEAVE', overrides: allow(GRANT), assigned: ['b2'] };
    const r = await branchReach(dbFor(holderOnLeave).db, actor, undefined, SWITCHED_PATH_REACH);
    expect(r).toEqual({ organisationWide: false, reason: null, branchIds: ['b2'] });
    const ownerOnLeave: Person = {
      status: 'ON_LEAVE',
      role: 'ADMIN',
      roleKey: 'owner',
      assigned: ['b2'],
    };
    expect(
      (await branchReach(dbFor(ownerOnLeave).db, actor, undefined, GROUP_B_REACH)).organisationWide
    ).toBe(false);
  });
});

describe('OW3: Group B paths (admittedBranchIds) keep their earlier reach', () => {
  it('refuses a system Owner who is not role ADMIN at an unassigned branch', async () => {
    const person: Person = { role: 'EMPLOYEE', roleKey: 'owner', assigned: ['b1'] };
    expect([...(await admittedBranchIds(dbFor(person).db, actor))].sort()).toEqual(['b1']);
    expect(await isAdmittedBranch(dbFor(person).db, actor, 'b2')).toBe(false);
  });
  it('keeps a person on leave at their assigned branches', async () => {
    const person: Person = { status: 'ON_LEAVE', assigned: ['b2'] };
    expect([...(await admittedBranchIds(dbFor(person).db, actor))]).toEqual(['b2']);
    expect(await isAdmittedBranch(dbFor(person).db, actor, 'b2')).toBe(true);
  });
  it('does not count a converted, unacknowledged grant, but counts a kept or given one', async () => {
    const withGrant = (rule: Rule): Person => ({
      role: 'ADMIN',
      roleKey: 'manager',
      overrides: [rule],
      assigned: ['b1'],
    });
    expect([...(await admittedBranchIds(dbFor(withGrant(converted)).db, actor))]).toEqual(['b1']);
    expect((await admittedBranchIds(dbFor(withGrant(kept)).db, actor)).size).toBe(3);
    expect((await admittedBranchIds(dbFor(withGrant(ownerGiven)).db, actor)).size).toBe(3);
  });
});

describe('OW3: branchReach is memoised for one request only', () => {
  it('reads the person once per db, person and options inside one request scope', async () => {
    const { db } = dbFor({ assigned: ['b1'] });
    const spy = vi.spyOn(db.user, 'findFirst');
    await runInBranchReachScope(async () => {
      await branchReach(db, actor);
      await branchReach(db, actor);
      await reachesBranch(db, actor, 'b1');
      expect(spy).toHaveBeenCalledTimes(1);
      await branchReach(db, actor, undefined, GROUP_B_REACH);
      expect(spy).toHaveBeenCalledTimes(2);
      await branchReach(db, { organizationId: 'org', actorId: 'u2' });
      await branchReach(db, { organizationId: 'org2', actorId: 'u1' });
      expect(spy).toHaveBeenCalledTimes(4);
    });
  });
  it('memoises nothing outside a request scope, and never across scopes', async () => {
    const { db } = dbFor({ assigned: ['b1'] });
    const spy = vi.spyOn(db.user, 'findFirst');
    await branchReach(db, actor);
    await branchReach(db, actor);
    expect(spy).toHaveBeenCalledTimes(2);
    await runInBranchReachScope(() => branchReach(db, actor));
    await runInBranchReachScope(() => branchReach(db, actor));
    expect(spy).toHaveBeenCalledTimes(4);
  });
  it('never shares a result across db handles (requests)', async () => {
    const first = dbFor({ assigned: ['b1'] }).db;
    const second = dbFor({ assigned: ['b2'] }).db;
    await runInBranchReachScope(async () => {
      expect((await branchReach(first, actor)).branchIds).toEqual(['b1']);
      expect((await branchReach(second, actor)).branchIds).toEqual(['b2']);
    });
  });
  it('is not memoised when a clock is passed', async () => {
    const { db } = dbFor({ assigned: ['b1'] });
    const spy = vi.spyOn(db.user, 'findFirst');
    await runInBranchReachScope(async () => {
      await branchReach(db, actor, new Date());
      await branchReach(db, actor, new Date());
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('OW3: calling without options gives the narrow answer', () => {
  const converted = {
    capability: 'pharmacy:all-branches',
    effect: 'ALLOW',
    createdById: null,
    reason: `${CONVERTED_BRANCH_ACCESS_REASON_PREFIX} test`,
  };
  it('does not count an unacknowledged converted grant by default (a)', async () => {
    const person = { role: 'ADMIN', overrides: [converted], assigned: ['b1'] };
    expect(await branchReach(dbFor(person).db, actor)).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: ['b1'],
    });
    expect(
      await branchReach(dbFor(person).db, actor, undefined, { countUnacknowledgedConversion: true })
    ).toMatchObject({ organisationWide: true, reason: 'all-branches-holder' });
  });
  it('does not treat a non-ADMIN system Owner role holder as the owner by default (b)', async () => {
    const person = { role: 'EMPLOYEE', roleKey: 'owner', assigned: ['b2'] };
    expect(await branchReach(dbFor(person).db, actor)).toEqual({
      organisationWide: false,
      reason: null,
      branchIds: ['b2'],
    });
    // OW5: there is no wide option for it; the owner rule is the same on every path.
    expect(
      await branchReach(dbFor(person).db, actor, undefined, {
        ...SWITCHED_PATH_REACH,
        ...ORDERING_REACH,
      })
    ).toMatchObject({ organisationWide: false, reason: null });
  });
  it('keeps every option in the memoisation key', async () => {
    const { db } = dbFor({ role: 'EMPLOYEE', roleKey: 'owner', assigned: ['b1'] });
    const leave = dbFor({ status: 'ON_LEAVE', assigned: ['b1'] }).db;
    const conv = dbFor({ role: 'ADMIN', overrides: [converted], assigned: ['b1'] }).db;
    await runInBranchReachScope(async () => {
      expect((await branchReach(db, actor)).organisationWide).toBe(false);
      expect(
        (await branchReach(db, actor, undefined, { assignedWhileOnLeave: true })).organisationWide
      ).toBe(false);
      expect((await branchReach(leave, actor)).branchIds).toEqual([]);
      expect(
        (await branchReach(leave, actor, undefined, { assignedWhileOnLeave: true })).branchIds
      ).toEqual(['b1']);
      expect((await branchReach(conv, actor)).organisationWide).toBe(false);
      expect(
        (await branchReach(conv, actor, undefined, { countUnacknowledgedConversion: true }))
          .organisationWide
      ).toBe(true);
    });
  });
});
