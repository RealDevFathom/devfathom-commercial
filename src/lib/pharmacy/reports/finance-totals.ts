import 'server-only';
import { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { BranchActor } from '../branch-admission';

// This is only a restriction. The live permission and module checks still run on each read.
// A custom role named "Finance" must never acquire access by matching a display name.
export async function financeTotalsOnly(db: ScopedDb, actor: BranchActor) {
  const user = await db.user.findUnique({
    where: { id: actor.actorId, organizationId: actor.organizationId },
    select: { organizationRole: { select: { key: true, isSystem: true } } },
  });
  if (!user)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Report access is no longer available.' });
  return user.organizationRole?.isSystem === true && user.organizationRole.key === 'finance';
}

export function isCashRefundMetric(key: string) {
  return key === 'cashVarianceMinor' || key === 'refundsMinor';
}

// Only narrow a report's already-authorized branches. Undefined keeps the ordinary
// report policy. An empty list withholds both measures without discarding sales.
// A live ADMIN wildcard can yield owner-like reach even on the system Finance role.
export async function cashRefundScope(
  db: ScopedDb,
  actor: BranchActor,
  branches: readonly string[]
) {
  if (!(await financeTotalsOnly(db, actor))) return undefined;
  const assignments = await db.pharmacyBranchAssignment.findMany({
    where: {
      organizationId: actor.organizationId,
      userId: actor.actorId,
      active: true,
      branch: { organizationId: actor.organizationId, active: true },
    },
    select: { branchId: true },
  });
  const assigned = new Set(assignments.map((row) => row.branchId));
  return branches.filter((id) => assigned.has(id));
}

export function isCashRefundSignal(row: { kind: string }) {
  return ['CASH_VARIANCE', 'GHOST_RETURN', 'TENDER_MISMATCH'].includes(row.kind);
}
