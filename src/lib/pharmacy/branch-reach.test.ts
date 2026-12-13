// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { branchReach } from './branch-admission';

type Rule = { capability: string; effect: string };
type Person = {
  status?: string;
  role?: string;
  roleKey?: string;
  rolePermissions?: Rule[];
  overrides?: Rule[];
  assigned?: string[];
};

/** A tenant db holding one person; the where clauses are captured for the isolation checks. */
function dbFor(person: Person | null) {
  const calls: { user?: unknown; assignments?: unknown } = {};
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
      findMany: async () => [{ id: 'b1' }, { id: 'b2' }],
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
const ALL = { organisationWide: true, branchIds: ['b1', 'b2'] };
const assigned = (...branchIds: string[]) => ({ organisationWide: false, branchIds });
const reach = async (person: Person | null) => {
  const { organisationWide, branchIds } = await branchReach(dbFor(person).db, {
    organizationId: 'org',
    actorId: 'u1',
  });
  return { organisationWide, branchIds };
};
const allow = (...capabilities: string[]): Rule[] =>
  capabilities.map((capability) => ({ capability, effect: 'ALLOW' }));

describe('OW1: branchReach', () => {
  it.each([
    ['the system owner', { role: 'ADMIN', roleKey: 'owner' }, ALL],
    ['an ADMIN with a live wildcard grant', { role: 'ADMIN', overrides: allow('*') }, ALL],
    ['a holder of the exact grant', { overrides: allow('pharmacy:all-branches') }, ALL],
    [
      'a role that carries the grant (OW2: ignored, a role never gives it)',
      { roleKey: 'custom', rolePermissions: allow('pharmacy:all-branches'), assigned: ['b1'] },
      assigned('b1'),
    ],
    [
      'an administrator without the wildcard',
      { role: 'ADMIN', roleKey: 'manager', assigned: ['b1'] },
      assigned('b1'),
    ],
    [
      'an admin:access holder',
      { overrides: allow('admin:access'), assigned: ['b2'] },
      assigned('b2'),
    ],
    [
      'a holder of pharmacy:* and *, which never grant it',
      { role: 'EMPLOYEE', overrides: allow('pharmacy:*', '*'), assigned: ['b1'] },
      assigned('b1'),
    ],
    [
      'a holder with a DENY on the grant',
      {
        overrides: [
          ...allow('pharmacy:all-branches'),
          { capability: 'pharmacy:all-branches', effect: 'DENY' },
        ],
        assigned: ['b1'],
      },
      assigned('b1'),
    ],
    [
      'a holder with a wildcard DENY',
      {
        overrides: [
          ...allow('pharmacy:all-branches'),
          { capability: 'pharmacy:*', effect: 'DENY' },
        ],
        assigned: ['b1'],
      },
      assigned('b1'),
    ],
    [
      'an owner who also carries a DENY',
      {
        role: 'ADMIN',
        roleKey: 'owner',
        overrides: [{ capability: 'reports:financial', effect: 'DENY' }],
        assigned: ['b1'],
      },
      assigned('b1'),
    ],
    ['an inactive owner', { status: 'INACTIVE', role: 'ADMIN', roleKey: 'owner' }, assigned()],
    [
      'an inactive holder',
      { status: 'INACTIVE', overrides: allow('pharmacy:all-branches') },
      assigned(),
    ],
    ['a person with no assignment', {}, assigned()],
    ['a person this tenant does not have', null, assigned()],
  ] as const)('%s', async (_name, person, expected) => {
    expect(await reach(person as Person | null)).toEqual(expected);
  });

  it('asks only for this organisation’s live person and active assignments to active branches', async () => {
    const { db, calls } = dbFor({ assigned: ['b1'] });
    await branchReach(db, { organizationId: 'org', actorId: 'u1' });
    expect(calls.user).toMatchObject({ where: { id: 'u1', organizationId: 'org' } });
    expect(calls.assignments).toMatchObject({
      where: {
        organizationId: 'org',
        userId: 'u1',
        active: true,
        branch: { organizationId: 'org', active: true },
      },
    });
  });

  it('covers every active branch for all, and only listed ones otherwise', async () => {
    expect((await reach({ role: 'ADMIN', roleKey: 'owner' })).branchIds).toContain('b2');
    const mine = await reach({ assigned: ['b1'] });
    expect(mine.branchIds.includes('b1')).toBe(true);
    expect(mine.branchIds.includes('b2')).toBe(false);
    expect((await reach({})).branchIds.includes('b1')).toBe(false);
  });
});
