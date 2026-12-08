// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { reachFakes, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { hasPharmacyCameraBranchAccess, pharmacyCameraBranchFilter } from './camera-access';

const user = { id: 'camera-user', role: 'EMPLOYEE', organizationId: 'org-a' };
const scope = { organizationId: 'org-a', branchId: 'branch-a', user };
type Db = Parameters<typeof hasPharmacyCameraBranchAccess>[0];

/** OW3: the fake database `branchReach` reads (live user, active branches, assignments). */
function fixture(
  kind: ReachKind,
  options: { assigned?: string[]; branches?: string[]; status?: string } = {}
) {
  const reach = reachFakes(kind, {
    branches: options.branches ?? ['branch-a', 'branch-b'],
    assigned: options.assigned ?? [],
    status: options.status,
  });
  return { db: reach as unknown as Db, reach };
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
    const { db, reach } = fixture('owner');
    await expect(hasPharmacyCameraBranchAccess(db, invalid)).resolves.toBe(false);
    expect(reach.user.findFirst).not.toHaveBeenCalled();
    expect(reach.pharmacyBranch.findMany).not.toHaveBeenCalled();
    expect(reach.pharmacyBranchAssignment.findMany).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'EMPLOYEE'])('refuses a missing active branch for %s', async (role) => {
    const { db } = fixture('staff', { assigned: [] });
    await expect(
      hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role } })
    ).resolves.toBe(false);
  });

  it('refuses a same-organization ADMIN without a branch assignment (OW3: role ADMIN does not cross branches)', async () => {
    const { db, reach } = fixture('admin', { assigned: [] });
    await expect(
      hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role: 'ADMIN' } })
    ).resolves.toBe(false);
    expect(reach.user.findFirst).toHaveBeenCalledOnce();
    expect(reach.pharmacyBranchAssignment.findMany).toHaveBeenCalledOnce();
    expect(reach.pharmacyBranch.findMany).not.toHaveBeenCalled();
  });

  it('allows an ADMIN assigned to the branch', async () => {
    const { db } = fixture('admin', { assigned: ['branch-a'] });
    await expect(
      hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role: 'ADMIN' } })
    ).resolves.toBe(true);
  });

  it.each(['EMPLOYEE', 'admin', undefined, null])(
    'requires an exact active assignment for role %s',
    async (role) => {
      const { db, reach } = fixture('staff', { assigned: ['branch-b'] });
      await expect(
        hasPharmacyCameraBranchAccess(db, { ...scope, user: { ...user, role } })
      ).resolves.toBe(false);
      expect(reach.pharmacyBranchAssignment.findMany).toHaveBeenCalledExactlyOnceWith({
        where: {
          organizationId: scope.organizationId,
          userId: user.id,
          active: true,
          branch: { organizationId: scope.organizationId, active: true },
        },
        select: { branchId: true },
        orderBy: { branchId: 'asc' },
      });
    }
  );

  it('allows a non-admin when the active branch assignment is found', async () => {
    const { db } = fixture('staff', { assigned: ['branch-a'] });
    await expect(hasPharmacyCameraBranchAccess(db, scope)).resolves.toBe(true);
  });

  it.each<[string, ReachKind]>([
    ['the owner', 'owner'],
    ['a non-owner holding the personal all-branches grant', 'holder'],
  ])('allows %s at a branch they are not assigned to', async (_label, kind) => {
    const { db, reach } = fixture(kind, { assigned: [] });
    await expect(hasPharmacyCameraBranchAccess(db, scope)).resolves.toBe(true);
    expect(reach.pharmacyBranchAssignment.findMany).not.toHaveBeenCalled();
  });

  it('refuses an inactive branch for the owner (not among the active branches)', async () => {
    const { db } = fixture('owner', { branches: ['branch-b'] });
    await expect(hasPharmacyCameraBranchAccess(db, scope)).resolves.toBe(false);
  });

  it('refuses an inactive user row whatever the kind', async () => {
    const { db } = fixture('owner', { status: 'SUSPENDED' });
    await expect(hasPharmacyCameraBranchAccess(db, scope)).resolves.toBe(false);
  });
});

describe('pharmacyCameraBranchFilter', () => {
  it('lists only the active assignments of a mere ADMIN', async () => {
    const { db } = fixture('admin', { assigned: ['branch-b'] });
    await expect(
      pharmacyCameraBranchFilter(db, { organizationId: 'org-a', user: { ...user, role: 'ADMIN' } })
    ).resolves.toEqual({ organizationId: 'org-a', active: true, id: { in: ['branch-b'] } });
  });

  it.each<[string, ReachKind]>([
    ['the owner', 'owner'],
    ['a holder of the all-branches grant', 'holder'],
  ])('lists every active branch for %s', async (_label, kind) => {
    const { db } = fixture(kind, { assigned: [] });
    await expect(
      pharmacyCameraBranchFilter(db, { organizationId: 'org-a', user })
    ).resolves.toEqual({
      organizationId: 'org-a',
      active: true,
      id: { in: ['branch-a', 'branch-b'] },
    });
  });

  it('matches nothing for a foreign organization user or an empty id, without a lookup', async () => {
    const { db, reach } = fixture('owner');
    await expect(
      pharmacyCameraBranchFilter(db, {
        organizationId: 'org-a',
        user: { ...user, organizationId: 'org-b' },
      })
    ).resolves.toMatchObject({ id: { in: [] } });
    await expect(
      pharmacyCameraBranchFilter(db, { organizationId: 'org-a', user: { ...user, id: '' } })
    ).resolves.toMatchObject({ id: { in: [] } });
    expect(reach.user.findFirst).not.toHaveBeenCalled();
  });
});
