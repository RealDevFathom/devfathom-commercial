import 'server-only';
import {
  branchAdmissionActor,
  fullAssignmentBranchIds,
} from '@/lib/pharmacy/clinical-branch-access';
import type { TRPCContext } from './trpc';

/**
 * DEV-1021: the branches whose controlled register (views, corrections, inspection packs and
 * incident approvals) the caller may use. An active full assignment admits; the installed System
 * Owner counts as fully assigned to every active branch of the business, except in a support
 * session, where only assignment rows admit. Null means every active branch.
 */
export function registerBranchScope(ctx: TRPCContext, organizationId: string, userId: string) {
  return fullAssignmentBranchIds(ctx.db, organizationId, userId, branchAdmissionActor(ctx));
}

/**
 * `registerBranchScope` applied to the given branches, keeping their order: the register branches
 * the dashboard tile counts and the approvals page lists, the same ones
 * `pharmacySafety.approveRegisterIncident` admits.
 */
export async function admittedRegisterBranchIds(
  ctx: TRPCContext,
  organizationId: string,
  userId: string,
  branchIds: readonly string[]
): Promise<string[]> {
  if (!branchIds.length) return [];
  const scope =
    (await registerBranchScope(ctx, organizationId, userId)) ??
    (
      await ctx.db.pharmacyBranch.findMany({
        where: { organizationId, active: true, id: { in: [...branchIds] } },
        select: { id: true },
      })
    ).map((branch) => branch.id);
  return branchIds.filter((id) => scope.includes(id));
}
