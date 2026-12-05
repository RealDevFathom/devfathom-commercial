// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { hasPharmacyCameraBranchAccess } from './camera-access';

const user = { id: 'camera-user', role: 'EMPLOYEE', organizationId: 'org-a' };
const scope = { organizationId: 'org-a', branchId: 'branch-a', user };
type Db = Parameters<typeof hasPharmacyCameraBranchAccess>[0];

function fixture({ branch = true, assignment = true } = {}) {
  const findBranch = vi.fn().mockResolvedValue(branch ? { id: scope.branchId } : null);
  const findAssignment = vi.fn().mockResolvedValue(assignment ? { id: 'assignment-a' } : null);
  const db = {
    pharmacyBranch: { findFirst: findBranch },
    pharmacyBranchAssignment: { findFirst: findAssignment },
  } as unknown as Db;
  return { db, findBranch, findAssignment };
}

describe('hasPharmacyCameraBranchAccess', () => {
  it.each([
    ['empty organization', { ...scope, organizationId: '', user: { ...user, organizationId: '' } }],
    ['empty branch', { ...scope, branchId: '' }],
    ['empty user ID', { ...scope, user: { ...user, id: '' } }],
    ['missing user organization', { ...scope, user: { id: user.id } }],
    ['null user organization', { ...scope, user: { ...user, organizationId: null } }],
    ['foreign admin', { ...scope, user: { ...user, role: 'ADMIN', organizationId: 'org-b' } }],
  ])('refuses %s without making any lookup', async (_label, invalid) => {
    const { db, findBranch, findAssignment } = fixture();
    await expect(hasPharmacyCameraBranchAccess(db, invalid)).resolves.toBe(false);
    expect(findBranch).not.toHaveBeenCalled();
    expect(findAssignment).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'EMPLOYEE'])('refuses a missing active branch for %s', async (role) => {
    const { db, findBranch, findAssignment } = fixture({ branch: false });
    await expect(
      hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role } })
    ).resolves.toBe(false);
    expect(findBranch).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: scope.organizationId, id: scope.branchId, active: true },
      select: { id: true },
    });
    expect(findAssignment).not.toHaveBeenCalled();
  });

  it('allows a same-organization ADMIN without a branch assignment', async () => {
    const { db, findBranch, findAssignment } = fixture({ assignment: false });
    await expect(
      hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role: 'ADMIN' } })
    ).resolves.toBe(true);
    expect(findBranch).toHaveBeenCalledOnce();
    expect(findAssignment).not.toHaveBeenCalled();
  });

  it.each(['EMPLOYEE', 'admin', undefined, null])(
    'requires an exact active assignment for role %s',
    async (role) => {
      const { db, findAssignment } = fixture({ assignment: false });
      await expect(
        hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role } })
      ).resolves.toBe(false);
      expect(findAssignment).toHaveBeenCalledExactlyOnceWith({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          userId: user.id,
          active: true,
        },
        select: { id: true },
      });
    }
  );

  it('allows a non-admin when the active branch assignment is found', async () => {
    const { db } = fixture();
    await expect(hasPharmacyCameraBranchAccess(db, scope)).resolves.toBe(true);
  });
});
