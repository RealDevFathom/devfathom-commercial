import 'server-only';

import { TRPCError } from '@trpc/server';
import { AccessChangeError, guardPharmacyAccessChanges } from '@/lib/team/pharmacy-access-guard';
import { type ScopedDb, withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { workspaceDateRange } from '@/lib/timezone';

// The HR date picker sends YYYY-MM-DD as UTC midnight. Preserve an explicit
// timestamp from a caller that supplied a time of day.
export function resignationDueAt(day: Date, zone?: string | null) {
  const iso = day.toISOString();
  if (!iso.endsWith('T00:00:00.000Z')) return day;
  const date = iso.slice(0, 10);
  return workspaceDateRange(date, date, zone).from;
}

class ProtectedAdministrator extends TRPCError {
  constructor() {
    super({
      code: 'BAD_REQUEST',
      message: 'Cannot deactivate the last active administrator or pharmacy owner.',
    });
  }
}

// Both callers lock the organization before the member, in team-management
// order. The pharmacy guard additionally checks the effective owner roster.
export async function deactivateResignee(
  db: ScopedDb,
  organizationId: string,
  pharmacy: boolean,
  member: { id: string; role: string; status: string },
  action: 'resignations.decide' | 'resignations.offboard'
) {
  if (member.role === 'ADMIN' && member.status === 'ACTIVE') {
    const other = await db.user.findFirst({
      where: { organizationId, role: 'ADMIN', status: 'ACTIVE', id: { not: member.id } },
      select: { id: true },
    });
    if (!other) throw new ProtectedAdministrator();
  }
  const deactivate = async () => {
    await db.user.update({
      where: { organizationId_id: { organizationId, id: member.id } },
      data: { status: 'INACTIVE', tokenVersion: { increment: 1 } },
      select: { id: true },
    });
  };
  if (!pharmacy) return deactivate();
  await guardPharmacyAccessChanges(
    db,
    {
      organizationId,
      actor: { kind: 'system', source: 'RESIGNATION' },
      targetIds: [member.id],
      pinVerified: false,
      mode: 'role',
      action,
      describe: (person) => `Resignation approval deactivated ${person}`,
    },
    async () => {
      await deactivate();
      return { targetIds: [member.id], value: null };
    }
  );
}

type Candidate = { id: string; organizationId: string; userId: string };
const due = (now: Date) => ({
  status: 'APPROVED' as const,
  lastWorkingDay: { not: null },
  offboardingDueAt: { lte: now },
  offboardedAt: null,
});

async function applySchedule(db: ScopedDb, candidate: Candidate, now: Date) {
  const { organizationId, userId, id } = candidate;
  const [organization] = await db.$queryRaw<Array<{ vertical: string }>>`
    SELECT vertical::text FROM organizations WHERE id = ${organizationId} FOR UPDATE`;
  if (!organization) return false;
  const [member] = await db.$queryRaw<
    Array<{ id: string; role: string; status: string; tokenVersion: number }>
  >`
    SELECT id, role::text, status::text, "tokenVersion" FROM users
    WHERE id = ${userId} AND "organizationId" = ${organizationId} FOR NO KEY UPDATE`;
  if (!member || (member.status !== 'ACTIVE' && member.status !== 'ON_LEAVE')) return false;

  // Claim in the same tenant transaction as revocation and the system audit.
  // A replay or a concurrent exit cannot consume the schedule twice.
  const claim = await db.resignation.updateMany({
    where: { ...candidate, ...due(now) },
    data: { offboardedAt: now, offboardingDueAt: null },
  });
  if (!claim.count) return false;
  // The target may have been promoted during the notice period. HR cannot
  // approve an administrator's exit, even if another active admin would remain.
  if (member.role === 'ADMIN') {
    const approved = await db.resignation.findFirst({
      where: {
        id,
        organizationId,
        reviewedBy: { organizationId, role: 'ADMIN', status: 'ACTIVE', id: { not: userId } },
      },
      select: { id: true },
    });
    if (!approved) throw new ProtectedAdministrator();
  }
  await deactivateResignee(
    db,
    organizationId,
    organization.vertical === 'PHARMACY',
    member,
    'resignations.offboard'
  );
  await db.auditLog.create({
    data: {
      organizationId,
      actorType: 'SYSTEM',
      source: 'SYSTEM',
      category: 'RESIGNATIONS',
      operation: 'UPDATE',
      action: 'resignations.offboard',
      targetType: 'User',
      targetId: userId,
      description: 'Offboarded user on the approved resignation schedule',
      changes: {
        status: { before: member.status, after: 'INACTIVE' },
        tokenVersion: { before: member.tokenVersion, after: member.tokenVersion + 1 },
      },
      metadata: { resignationIds: [id] },
    },
  });
  return true;
}

export async function processDueResignationOffboarding(
  now = new Date(),
  maxJobs = 25,
  onlyOrganizationId?: string
) {
  const candidates = await withPlatformDb((db) =>
    db.resignation.findMany({
      where: { ...due(now), organizationId: onlyOrganizationId },
      select: { id: true, organizationId: true, userId: true },
      orderBy: [{ offboardingDueAt: 'asc' }, { id: 'asc' }],
      take: Math.max(1, Math.min(100, Math.floor(maxJobs))),
    })
  );
  let offboarded = 0;
  let blocked = 0;
  for (const candidate of candidates) {
    try {
      if (await withTenantDb(candidate.organizationId, (db) => applySchedule(db, candidate, now)))
        offboarded++;
    } catch (error) {
      if (!(error instanceof ProtectedAdministrator || error instanceof AccessChangeError))
        throw error;
      // The refusal rolled back both claim and access changes. Retry later so
      // a protected owner cannot indefinitely block the next batch of notices.
      const retry = await withTenantDb(candidate.organizationId, (db) =>
        db.resignation.updateMany({
          where: { ...candidate, ...due(now) },
          data: { offboardingDueAt: new Date(now.getTime() + 3600000) },
        })
      );
      blocked += retry.count;
    }
  }
  return { offboarded, blocked };
}
