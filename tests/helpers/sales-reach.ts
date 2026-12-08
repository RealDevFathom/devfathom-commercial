import { vi } from 'vitest';
import { reachUserRow, type ReachKind } from './branch-reach-fakes';

/**
 * OW3: `branchReach` reads the live user through `db.user.findFirst`. Many counter fixtures already
 * fake `db.user.findUnique` with the member row (status, role rules, overrides); this derives the
 * `findFirst` row from the same fixture so the real resolver runs: an ACTIVE employee who reaches
 * only their assigned branches, unless the fixture row names its own `role` / role key.
 */
type MemberRow = {
  status?: string;
  role?: string;
  organizationRole?: {
    key?: string;
    isSystem?: boolean;
    permissions?: { capability: string; effect: string }[];
  } | null;
  permissionOverrides?: { capability: string; effect: string }[];
} | null;

export function reachRowFrom(row: MemberRow) {
  if (!row) return null;
  return {
    status: row.status,
    role: row.role ?? 'EMPLOYEE',
    organizationRole: {
      key: row.organizationRole?.key ?? 'staff',
      isSystem: row.organizationRole?.isSystem ?? false,
      permissions: row.organizationRole?.permissions ?? [],
    },
    permissionOverrides: row.permissionOverrides ?? [],
  };
}

type FindFirst = (args?: { select?: Record<string, unknown> }) => unknown;

/**
 * Adds the `findFirst` that `branchReach` calls. A fixture that already fakes `findFirst` for
 * another read (an approver or cashier lookup) keeps it for every call that does not select
 * `permissionOverrides`.
 */
export function withReachUser<
  T extends { findUnique: (...args: never[]) => unknown; findFirst?: unknown },
>(user: T, kind: ReachKind = 'staff') {
  const other = user.findFirst as FindFirst | undefined;
  const findFirst = vi.fn(async (args?: { select?: Record<string, unknown> }) =>
    other && !args?.select?.permissionOverrides
      ? other(args)
      : kind === 'staff'
        ? reachRowFrom((await (user.findUnique as () => unknown)()) as MemberRow)
        : reachUserRow(kind)
  );
  return { ...user, findFirst };
}
