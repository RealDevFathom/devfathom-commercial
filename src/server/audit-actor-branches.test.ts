import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { auditActorBranches } from './audit-actor-branches';

type Member = {
  status: string;
  role: 'ADMIN' | 'EMPLOYEE';
  organizationRole: {
    key: string;
    isSystem: boolean;
    permissions: { capability: string; effect: string }[];
  } | null;
  permissionOverrides: { capability: string; effect: string }[];
};

function dbFor(member: Member | null, assigned: string[] = []) {
  return {
    user: { findFirst: vi.fn(async () => member) },
    pharmacyBranch: { findMany: vi.fn(async () => [{ id: 'b1' }, { id: 'b2' }]) },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => assigned.map((branchId) => ({ branchId }))),
    },
  } as unknown as ScopedDb;
}
const systemOwner = { key: 'owner', isSystem: true, permissions: [] };

describe('OW5: auditActorBranches follows the one owner rule', () => {
  it('treats role ADMIN with the system Owner role as the owner', async () => {
    const db = dbFor({
      status: 'ACTIVE',
      role: 'ADMIN',
      organizationRole: systemOwner,
      permissionOverrides: [],
    });
    expect(await auditActorBranches(db, 'org', 'u1')).toEqual({
      all: true,
      anyBranch: true,
      branchIds: [],
    });
  });

  it('treats role ADMIN holding * as the owner', async () => {
    const db = dbFor({
      status: 'ACTIVE',
      role: 'ADMIN',
      organizationRole: null,
      permissionOverrides: [{ capability: '*', effect: 'ALLOW' }],
    });
    expect((await auditActorBranches(db, 'org', 'u1')).all).toBe(true);
  });

  it('does not treat a non-ADMIN who holds the system Owner role as the owner', async () => {
    const db = dbFor(
      {
        status: 'ACTIVE',
        role: 'EMPLOYEE',
        organizationRole: systemOwner,
        permissionOverrides: [],
      },
      ['b2']
    );
    expect(await auditActorBranches(db, 'org', 'u1')).toEqual({
      all: false,
      anyBranch: false,
      branchIds: ['b2'],
    });
  });
});
