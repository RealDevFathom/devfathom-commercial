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
 * - `converted`: ACTIVE role ADMIN holding only the administrator conversion's all-branches grant,
 *   which the owner has not kept yet (no creator, the conversion's reason text)
 * - `staff`: ACTIVE employee, assigned branches only
 */
export type ReachKind = 'owner' | 'holder' | 'admin' | 'staff' | 'converted';

export function reachUserRow(kind: ReachKind, status = 'ACTIVE') {
  const base = {
    status,
    role: kind === 'owner' || kind === 'admin' || kind === 'converted' ? 'ADMIN' : 'EMPLOYEE',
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
        : kind === 'converted'
          ? [
              {
                capability: 'pharmacy:all-branches',
                effect: 'ALLOW',
                createdById: null,
                reason:
                  'Converted from administrator branch exception on 2026-12-07; owner to review',
              },
            ]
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

type AnyFn = (args?: never) => unknown;
type FakeDb = Record<string, Record<string, unknown> | undefined>;

/**
 * OW4: adds the three reads `branchReach` makes to a fake database that already fakes other
 * reads of the same tables. A call is the reach read only when it has the reach read's shape
 * (`user.findFirst` selecting `permissionOverrides`, `pharmacyBranch.findMany` selecting only `id`
 * ordered by id, `pharmacyBranchAssignment.findMany` selecting only `branchId`); every other call
 * goes to the fake the test already had.
 */
export function withReach<T extends FakeDb>(
  db: T,
  kind: ReachKind,
  options: { branches?: readonly string[]; assigned?: readonly string[]; status?: string } = {}
): T {
  const reach = reachFakes(kind, options);
  const wrap = (
    table: 'user' | 'pharmacyBranch' | 'pharmacyBranchAssignment',
    method: 'findFirst' | 'findMany',
    isReachCall: (args: Record<string, unknown> | undefined) => boolean,
    fake: AnyFn
  ) => {
    const original = db[table]?.[method] as ((args?: unknown) => unknown) | undefined;
    return vi.fn((args?: Record<string, unknown>) =>
      isReachCall(args) || !original ? (fake as (a?: unknown) => unknown)(args) : original(args)
    );
  };
  const select = (args?: Record<string, unknown>) =>
    (args?.select ?? {}) as Record<string, unknown>;
  return {
    ...db,
    user: {
      ...db.user,
      findFirst: wrap(
        'user',
        'findFirst',
        (args) => 'permissionOverrides' in select(args),
        reach.user.findFirst as AnyFn
      ),
    },
    pharmacyBranch: {
      ...db.pharmacyBranch,
      findMany: wrap(
        'pharmacyBranch',
        'findMany',
        (args) =>
          Object.keys(select(args)).join() === 'id' &&
          (args?.orderBy as { id?: string } | undefined)?.id === 'asc',
        reach.pharmacyBranch.findMany as AnyFn
      ),
    },
    pharmacyBranchAssignment: {
      ...db.pharmacyBranchAssignment,
      findMany: wrap(
        'pharmacyBranchAssignment',
        'findMany',
        (args) => Object.keys(select(args)).join() === 'branchId',
        reach.pharmacyBranchAssignment.findMany as AnyFn
      ),
    },
  } as T;
}
