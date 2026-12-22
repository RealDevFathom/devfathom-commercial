import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { calculateAvailability } from '@/lib/hotel/reservations';
import { loadAvailabilityFacts } from './hotel-reservation-store';

export function partnerDigest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}
export function commissionMinor(
  entries: { kind: string; netMinor: bigint; reversesEntryId: string | null }[],
  bps: number
) {
  const net = entries
    .filter((e) => e.kind === 'ROOM_NIGHT')
    .reduce((sum, e) => sum + (e.reversesEntryId ? -e.netMinor : e.netMinor), BigInt(0));
  return net <= 0 ? BigInt(0) : (net * BigInt(bps) + BigInt(5000)) / BigInt(10000);
}

export async function sellableInventory(
  db: Prisma.TransactionClient,
  where: { organizationId: string; branchId: string },
  from: string,
  to: string
) {
  const types = await db.hotelRoomType.findMany({
    where: { ...where, active: true },
    select: { id: true, code: true, name: true },
    orderBy: { code: 'asc' },
  });
  const facts = await loadAvailabilityFacts(db, where, from, to);
  const rows = calculateAvailability(
    facts,
    from,
    to,
    types.map((t) => t.id)
  );
  return types.map((type) => {
    const days = rows.filter((d) => d.roomTypeId === type.id);
    return {
      code: type.code,
      name: type.name,
      minimum: Math.min(...days.map((d) => d.available)),
      days: days.map(({ date, available, demand }) => ({ date, available, demand })),
    };
  });
}
