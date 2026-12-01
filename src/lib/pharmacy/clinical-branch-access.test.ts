import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacySopEvidenceReadDecision } from './sop-evidence';
import { branchAdmissionActor, clinicalBranchAssignmentDenial } from './clinical-branch-access';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async () => true),
}));

describe('clinical and SOP admission with independent capability checks', () => {
  it.each([false, true])(
    'only full admission (%s) opens evidence; either admission opens clinical work',
    async (full) => {
      const db = {
        user: { findUnique: vi.fn().mockResolvedValue(null) },
        pharmacySopSite: { findFirst: vi.fn().mockResolvedValue({ pharmacyBranchId: 'north' }) },
        pharmacyBranchAssignment: {
          findFirst: vi.fn().mockResolvedValue(full ? { branchId: 'north', id: 'full' } : null),
        },
        pharmacyClinicalBranchAssignment: {
          findFirst: vi.fn().mockResolvedValue(full ? null : { branchId: 'north' }),
        },
      } as unknown as ScopedDb;
      const user = { id: 'member', role: 'ADMIN', status: 'ACTIVE' };
      expect(
        await clinicalBranchAssignmentDenial(db, user, 'tenant', 'north', {
          supportSession: false,
        })
      ).toBeNull();
      expect(
        await pharmacySopEvidenceReadDecision(db, {
          organizationId: 'tenant',
          user,
          evidence: {
            uploaderStaffProfileId: null,
            occurrence: {
              branchId: 'sop-north',
              templateVersionId: 'v1',
              assignedStaffProfileId: null,
              claimedByStaffProfileId: null,
            },
          },
        })
      ).toBe(full ? 'ALLOW' : 'DENY');
    }
  );
});

describe('System Owner clinical admission and support sessions (DEV-1021)', () => {
  function ownerDb() {
    const findUnique = vi.fn().mockResolvedValue({
      role: 'ADMIN',
      status: 'ACTIVE',
      organizationRole: { key: 'owner', isSystem: true, permissions: [] },
      permissionOverrides: [],
    });
    return {
      user: { findUnique },
      pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ id: 'north' }) },
      pharmacyBranchAssignment: { findFirst: vi.fn().mockResolvedValue(null) },
      pharmacyClinicalBranchAssignment: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as ScopedDb;
  }

  it.each(['ADMIN', undefined])(
    'admits the unassigned System Owner outside a support session (session role %s)',
    async (role) => {
      const owner = { id: 'owner', role };
      expect(
        await clinicalBranchAssignmentDenial(ownerDb(), owner, 'tenant', 'north', {
          supportSession: false,
        })
      ).toBeNull();
    }
  );

  it.each([
    ['ctx.support', { support: { supportSessionId: 's1', platformUserId: 'p1' } }],
    ['session.user.isSupportSession', { session: { user: { isSupportSession: true } } }],
  ])('refuses the unassigned System Owner inside a support session (%s)', async (_, carrier) => {
    for (const role of ['ADMIN', undefined]) {
      expect(
        await clinicalBranchAssignmentDenial(
          ownerDb(),
          { id: 'owner', role },
          'tenant',
          'north',
          branchAdmissionActor(carrier)
        )
      ).toBe('branch_forbidden');
    }
  });

  it('still admits an assignment row inside a support session', async () => {
    const db = ownerDb();
    vi.mocked(db.pharmacyBranchAssignment.findFirst).mockResolvedValue({
      branchId: 'north',
    } as never);
    expect(
      await clinicalBranchAssignmentDenial(db, { id: 'owner', role: 'ADMIN' }, 'tenant', 'north', {
        supportSession: true,
      })
    ).toBeNull();
  });
});
