// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  assertBranchReach,
  BRANCH_REACH_REFUSAL,
  branchReach,
  branchReachAuditAnnotation,
} from './branch-admission';

type Rule = { capability: string; effect: string };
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
        return ALL.map((id) => ({ id }));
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
const reach = (person: Person | null) => branchReach(dbFor(person).db, actor);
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
