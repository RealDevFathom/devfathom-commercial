import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { RateQuoteDb } from './hotel-rate-quote';
import type { HotelWriteScope } from './hotel-reservation-service';

export type UnitSelection = {
  roomId: string;
  bedId: string | null;
  roomNumber: string;
  bedLabel: string | null;
  status: string;
};

type UnitRequest = {
  roomTypeId: string;
  arrivalDate: string;
  departureDate: string;
  slotStart?: string | null;
  slotEnd?: string | null;
  gender?: string | null;
  excludeId?: string;
  readyOnly?: boolean;
};

/**
 * A quote, sale, extension, move and check-in all ask the same question.
 * Intersect *physical* units across the whole interval, not per-day counts.
 * Holding or selling future dates does not require a clean room today.
 */
export function availableStayUnits(db: RateQuoteDb, scope: HotelWriteScope, input: UnitRequest) {
  return db.$queryRaw<UnitSelection[]>(Prisma.sql`
    SELECT r.id AS "roomId", b.id AS "bedId", r.number AS "roomNumber", b.label AS "bedLabel",
      COALESCE(b.status, r.status)::text AS status
    FROM hotel_rooms r
    JOIN hotel_properties p ON p."branchId"=r."branchId" AND p."organizationId"=r."organizationId"
    LEFT JOIN hotel_beds b ON b."roomId"=r.id AND b."organizationId"=r."organizationId" AND b."branchId"=r."branchId"
    WHERE r."organizationId"=${scope.organizationId} AND r."branchId"=${scope.branchId}
      AND r."roomTypeId"=${input.roomTypeId} AND r.active AND p.active
      AND r.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE')
      AND (r."inventoryKind"<>'BED' OR (b.active AND b.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE')))
      AND (r."genderPolicy"='ANY' OR r."genderPolicy"::text=${input.gender ?? null})
      AND (NOT ${Boolean(input.readyOnly)} OR COALESCE(b.status,r.status) IN ('VACANT_CLEAN','INSPECTED'))
      AND NOT EXISTS (
        SELECT FROM hotel_room_blocks k
        WHERE k."organizationId"=r."organizationId" AND k."branchId"=r."branchId" AND k."roomId"=r.id
          AND k."releasedAt" IS NULL AND k."startDate" < ${input.departureDate}::date AND k."endDate" > ${input.arrivalDate}::date
      )
      AND NOT EXISTS (
        SELECT FROM hotel_reservations s
        WHERE s."organizationId"=r."organizationId" AND s."branchId"=r."branchId"
          AND s."roomId"=r.id AND s."bedId" IS NOT DISTINCT FROM b.id AND s.id IS DISTINCT FROM ${input.excludeId ?? null}::text
          AND (s.status IN ('CHECKED_IN','CONFIRMED') OR (s.status='HOLD' AND s."holdExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))
          AND s."inventoryEnd" > ${input.arrivalDate}::date + COALESCE(${input.slotStart ?? null}::text, p."checkInTime")::time
          AND s."inventoryStart" < ${input.slotEnd ? input.arrivalDate : input.departureDate}::date + COALESCE(${input.slotEnd ?? null}::text, p."checkOutTime")::time
      )
    ORDER BY CASE WHEN COALESCE(b.status,r.status) IN ('VACANT_CLEAN','INSPECTED') THEN 0 ELSE 1 END,
      r.number, b.label, r.id, b.id`);
}

/**
 * Run under the property lock before allocating units and before closing the day.
 * Release capacity even when a cashier still needs to reconcile a deposit.
 */
export async function expireHolds(db: RateQuoteDb, scope: HotelWriteScope) {
  await db.$queryRaw(Prisma.sql`
    WITH expired AS (
      UPDATE hotel_reservations SET status='CANCELLED', version=version+1, "updatedAt"=CURRENT_TIMESTAMP
      WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId}
        AND status='HOLD' AND "holdExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
      RETURNING id
    )
    UPDATE hotel_folios f SET status='CLOSED',version=version+1,"updatedAt"=CURRENT_TIMESTAMP
    FROM expired e
    WHERE f."organizationId"=${scope.organizationId} AND f."branchId"=${scope.branchId}
      AND f."reservationId"=e.id AND f.status='OPEN'
      AND NOT EXISTS (SELECT FROM hotel_folio_entries a WHERE a."folioId"=f.id)
      AND NOT EXISTS (SELECT FROM hotel_folio_payments a WHERE a."folioId"=f.id)
    RETURNING f.id`);
}
