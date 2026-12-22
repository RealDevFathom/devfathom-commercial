import { TRPCError } from '@trpc/server';
import type { Prisma } from '@/generated/prisma/client';

const OCCUPIED_SEAT_STATUSES = ['ACTIVE', 'ON_LEAVE', 'INVITED'] as const;

export function occupiesSeat(status: string): boolean {
  return (OCCUPIED_SEAT_STATUSES as readonly string[]).includes(status);
}

/** Non-tRPC entry points can translate capacity refusals without swallowing other errors. */
export class OrganizationSeatLimitError extends TRPCError {
  constructor(occupied: number, limit: number) {
    super({
      code: 'PRECONDITION_FAILED',
      message: `Seat limit reached (${occupied}/${limit}).`,
    });
  }
}

type Tx = Prisma.TransactionClient;

async function checkSeat(
  tx: Tx,
  organizationId: string,
  existingUserId: string | undefined,
  limit: number | 'platform'
): Promise<void> {
  const [organization] = await tx.$queryRaw<
    { id: string; seatLimit: number; vertical: string; platformAdmin: string | null }[]
  >`SELECT "id", "seatLimit", current_setting('app.is_platform_admin', true) AS "platformAdmin", "vertical"
    FROM "organizations" WHERE "id" = ${organizationId} FOR UPDATE`;
  if (organization?.id !== organizationId)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
  if (limit === 'platform' && organization.platformAdmin !== 'true')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Platform access required.' });

  if (existingUserId) {
    const current = await tx.user.findFirst({
      where: { id: existingUserId, organizationId },
      select: { status: true },
    });
    if (current && occupiesSeat(current.status)) return;
  }

  let seatLimit: number;
  if (limit !== 'platform') seatLimit = limit;
  else if (organization.vertical === 'HOSPITALITY') {
    const { resolvePlatformOrganizationEntitlements } = await import('./entitlements');
    seatLimit = (await resolvePlatformOrganizationEntitlements(organizationId, tx)).seatLimit;
  } else seatLimit = await platformLimit(tx, organizationId, organization.seatLimit);
  await assertSeatAvailableUnderLock(tx, organizationId, seatLimit);
}

/** Only for a writer already holding the organization row lock with a confirmed new occupant. */
export async function assertSeatAvailableUnderLock(
  tx: Tx,
  organizationId: string,
  seatLimit: number
): Promise<void> {
  const occupied = await tx.user.count({
    where: { organizationId, status: { in: [...OCCUPIED_SEAT_STATUSES] } },
  });
  if (occupied >= seatLimit) throw new OrganizationSeatLimitError(occupied, seatLimit);
}

// Mirror resolveOrganizationEntitlements' live contract window and maximum. Calling that
// resolver while holding this lock would check out a second connection for control data.
async function platformLimit(tx: Tx, organizationId: string, base: number) {
  const now = new Date();
  const { _max } = await tx.platformContract.aggregate({
    where: {
      organizationId,
      status: { in: ['ACTIVE', 'GRACE', 'RENEWAL_DUE'] },
      startDate: { lte: now },
      OR: [{ endDate: { gte: now } }, { graceUntil: { gte: now } }],
    },
    _max: { seatLimit: true },
  });
  return Math.max(base, _max.seatLimit ?? base);
}

/**
 * Before writing an occupied status, pass the tenant's effective entitlement limit and
 * the target id for an update. Never trust a pre-lock status or occupied count.
 * The lock lasts only through this transaction. Perform the write on the same tx.
 */
export function lockOrganizationSeat(
  tx: Tx,
  organizationId: string,
  seatLimit: number,
  existingUserId?: string
): Promise<void> {
  return checkSeat(tx, organizationId, existingUserId, seatLimit);
}

/** Platform commands only. Resolve commercial seats inside the existing privileged tx. */
export function lockPlatformOrganizationSeat(
  tx: Tx,
  organizationId: string,
  existingUserId?: string
): Promise<void> {
  return checkSeat(tx, organizationId, existingUserId, 'platform');
}
