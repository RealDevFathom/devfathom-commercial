import { vi } from 'vitest';

/**
 * OW3: fixtures for tests that fake the database under code that now decides cross-branch access
 * through `branchReach` (src/lib/pharmacy/branch-admission.ts). `branchReach` reads three things:
 * the live user (`db.user.findFirst`), the active branches (`db.pharmacyBranch.findMany`) and the
 * person's active assignments (`db.pharmacyBranchAssignment.findMany`). The kinds of person:
 *
 * - `owner`: ACTIVE, the system `owner` role (definition A, owner of every branch)
 * - `holder`: ACTIVE, a personal ALLOW override of `pharmacy:all-branches` (every branch)
 * - `admin`: ACTIVE role ADMIN with an ordinary role and no grant: NOT organisation-wide, only
 *   assigned branches (the point of OW3)
 * - `staff`: ACTIVE employee, assigned branches only
 */
export type ReachKind = 'owner' | 'holder' | 'admin' | 'staff';

export function reachUserRow(kind: ReachKind, status = 'ACTIVE') {
  const base = {
    status,
    role: kind === 'owner' || kind === 'admin' ? 'ADMIN' : 'EMPLOYEE',
    organizationRole:
      kind === 'owner'
        ? {
            key: 'owner',
            isSystem: true,
            permissions: [] as { capability: string; effect: string }[],
          }
        : {
            key: 'staff',
            isSystem: false,
            permissions: [] as { capability: string; effect: string }[],
          },
    permissionOverrides:
      kind === 'holder'
        ? [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }]
        : ([] as { capability: string; effect: string }[]),
  };
  return base;
}

/**
 * The three methods `branchReach` calls, as mocks. Merge them into a fake db:
 * `Object.assign(db.user, reachFakes(...).user)` is rarely right; prefer
 * `const reach = reachFakes('admin', { branches: ['b1', 'b2'], assigned: ['b1'] })` and pass
 * `reach.user.findFirst` etc. where the fake db builds its `user`, `pharmacyBranch` and
 * `pharmacyBranchAssignment` objects.
 */
export function reachFakes(
  kind: ReachKind,
  options: { branches?: readonly string[]; assigned?: readonly string[]; status?: string } = {}
) {
  const branches = options.branches ?? ['branch-a'];
  const assigned = options.assigned ?? [];
  return {
    user: { findFirst: vi.fn().mockResolvedValue(reachUserRow(kind, options.status)) },
    pharmacyBranch: {
      findMany: vi.fn().mockResolvedValue(branches.map((id) => ({ id }))),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn().mockResolvedValue(assigned.map((branchId) => ({ branchId }))),
    },
  };
}
