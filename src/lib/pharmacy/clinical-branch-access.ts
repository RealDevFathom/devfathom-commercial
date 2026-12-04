import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  isSupportSessionActor,
  type SupportSessionCarrier,
} from '@/lib/tenancy/support-session-rule';
import { actorIsPharmacyOwner } from './procurement-access';

export function isClinicalOwner(
  db: Pick<ScopedDb, 'user'>,
  organizationId: string,
  userId: string
) {
  return actorIsPharmacyOwner(db, organizationId, userId, 'system-owner');
}

/**
 * DEV-1021: whether the request is a platform support session. The System Owner's all-branch
 * admission below never applies inside one. A caller that cannot tell passes nothing, and then
 * only an assignment row admits.
 */
export type BranchAdmissionActor = { supportSession: boolean };

export function branchAdmissionActor(carrier: SupportSessionCarrier): BranchAdmissionActor {
  return { supportSession: isSupportSessionActor(carrier) };
}

type FullAdmissionDb = Pick<ScopedDb, 'user' | 'pharmacyBranchAssignment' | 'pharmacyBranch'>;

const fullAssignmentWhere = (organizationId: string, userId: string) => ({
  organizationId,
  userId,
  active: true,
  user: { organizationId, status: 'ACTIVE' as const },
  branch: { organizationId, active: true },
});

/** The owner decision applies only when the caller says this is not a support session. */
export async function ownerCountsAsFullyAssigned(
  db: Pick<ScopedDb, 'user'>,
  organizationId: string,
  userId: string,
  actor: BranchAdmissionActor | undefined
) {
  return actor?.supportSession === false && isClinicalOwner(db, organizationId, userId);
}

/**
 * DEV-1021 owner decision: the installed System Owner counts as fully assigned to every active
 * branch of their business, with no assignment row, except in a support session. Everyone else,
 * a clinical-only administrator included, needs an active full assignment. The System Owner
 * still needs each action's own permission; this answers only "which branches". Null means
 * every active branch of the business.
 */
export async function fullAssignmentBranchIds(
  db: Pick<ScopedDb, 'user' | 'pharmacyBranchAssignment'>,
  organizationId: string,
  userId: string,
  actor?: BranchAdmissionActor
): Promise<string[] | null> {
  if (await ownerCountsAsFullyAssigned(db, organizationId, userId, actor)) return null;
  const grants = await db.pharmacyBranchAssignment.findMany({
    where: fullAssignmentWhere(organizationId, userId),
    select: { branchId: true },
  });
  return grants.map((row) => row.branchId);
}

/** `fullAssignmentBranchIds` for one branch, which must be an active branch of the business. */
export async function hasFullBranchAssignment(
  db: FullAdmissionDb,
  scope: { organizationId: string; branchId: string; userId: string },
  actor?: BranchAdmissionActor
): Promise<boolean> {
  const { organizationId, branchId, userId } = scope;
  const assignment = await db.pharmacyBranchAssignment.findFirst({
    where: { ...fullAssignmentWhere(organizationId, userId), branchId },
    select: { branchId: true },
  });
  if (assignment?.branchId === branchId) return true;
  if (!(await ownerCountsAsFullyAssigned(db, organizationId, userId, actor))) return false;
  const branch = await db.pharmacyBranch.findFirst({
    where: { id: branchId, organizationId, active: true },
    select: { id: true },
  });
  return branch?.id === branchId;
}

type ClinicalDb = Pick<ScopedDb, 'pharmacyBranchAssignment' | 'pharmacyClinicalBranchAssignment'>;

export async function assignedClinicalBranchIds(
  db: ClinicalDb,
  organizationId: string,
  userId: string,
  selected?: string[]
) {
  const query = {
    where: {
      organizationId,
      userId,
      active: true,
      branch: { organizationId, active: true },
      user: { organizationId, status: 'ACTIVE' as const },
      ...(selected ? { branchId: { in: selected } } : {}),
    },
    select: { branchId: true },
  };
  const [full, clinical] = await Promise.all([
    db.pharmacyBranchAssignment.findMany(query),
    db.pharmacyClinicalBranchAssignment.findMany({
      ...query,
      where: { ...query.where, user: { ...query.where.user, role: 'ADMIN' } },
    }),
  ]);
  return [...new Set([...full, ...clinical].map((row) => row.branchId))];
}

/**
 * Clinical admission at one branch: an active full assignment, an active clinical-only grant held
 * by an active administrator, or (DEV-1021) the installed System Owner. The owner's admission
 * follows the same rule as `fullAssignmentBranchIds`: it never applies inside a support session
 * (`actor`, from `branchAdmissionActor`), so there only an assignment row admits.
 */
export async function clinicalBranchAssignmentDenial(
  db: ScopedDb,
  user: { id: string; role?: string },
  organizationId: string,
  branchId: string,
  actor: BranchAdmissionActor | undefined
): Promise<'branch_forbidden' | null> {
  async function ownsBranch() {
    if (!(await ownerCountsAsFullyAssigned(db, organizationId, user.id, actor))) return false;
    return Boolean(
      await db.pharmacyBranch.findFirst({
        where: { id: branchId, organizationId },
        select: { id: true },
      })
    );
  }
  // Check the usual admission path first. A session role only orders the live checks.
  if (user.role === 'ADMIN' && (await ownsBranch())) return null;
  const query = {
    where: {
      organizationId,
      userId: user.id,
      branchId,
      active: true,
      branch: { organizationId, active: true },
      user: { organizationId, status: 'ACTIVE' as const },
    },
    select: { branchId: true },
  };
  const assignment = await db.pharmacyBranchAssignment.findFirst(query);
  if (assignment?.branchId === branchId) return null;
  const clinical = await db.pharmacyClinicalBranchAssignment.findFirst({
    ...query,
    where: { ...query.where, user: { ...query.where.user, role: 'ADMIN' } },
  });
  if (clinical?.branchId === branchId) return null;
  if (user.role !== 'ADMIN' && (await ownsBranch())) return null;
  return 'branch_forbidden';
}
