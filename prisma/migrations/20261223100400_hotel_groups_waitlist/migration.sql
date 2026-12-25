BEGIN;
SET LOCAL lock_timeout = '5s';

-- Members of a group are separately checkable stays with independent folios.
ALTER TABLE "hotel_reservations" ADD COLUMN IF NOT EXISTS "groupId" TEXT;
CREATE INDEX IF NOT EXISTS "hotel_reservations_group_idx" ON "hotel_reservations" ("organizationId","branchId","groupId");

-- A waitlist request consumes no stock and has no ledger. Promotion records the
-- first allocated reservation after rechecking price and physical availability.
CREATE TABLE IF NOT EXISTS "hotel_waitlist_entries" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "guestId" TEXT NOT NULL,
  "roomTypeId" TEXT NOT NULL,
  "ratePlanId" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "arrivalDate" DATE NOT NULL,
  "departureDate" DATE NOT NULL,
  "slotStart" TEXT, "slotEnd" TEXT, "gender" TEXT,
  "adults" INTEGER NOT NULL,
  "children" INTEGER NOT NULL,
  "source" "HotelReservationSource" NOT NULL,
  "specialRequests" TEXT,
  "reservationId" TEXT,
  "cancelledAt" TIMESTAMP(3),
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "hotel_waitlist_party_ck" CHECK ("quantity" BETWEEN 1 AND 10 AND "adults" BETWEEN 1 AND 20 AND "children" BETWEEN 0 AND 20),
  CONSTRAINT "hotel_waitlist_dates_ck" CHECK ("arrivalDate"<"departureDate"),
  CONSTRAINT "hotel_waitlist_outcome_ck" CHECK ("cancelledAt" IS NULL OR "reservationId" IS NULL),
  CONSTRAINT "hotel_waitlist_guest_fkey" FOREIGN KEY ("organizationId","branchId","guestId") REFERENCES "hotel_guests" ("organizationId","branchId","id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "hotel_waitlist_rate_fkey" FOREIGN KEY ("organizationId","branchId","ratePlanId","roomTypeId") REFERENCES "hotel_rate_plans" ("organizationId","branchId","id","roomTypeId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "hotel_waitlist_reservation_fkey" FOREIGN KEY ("organizationId","branchId","reservationId") REFERENCES "hotel_reservations" ("organizationId","branchId","id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "hotel_waitlist_queue_idx" ON "hotel_waitlist_entries" ("organizationId","branchId","createdAt");
ALTER TABLE "hotel_waitlist_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hotel_waitlist_entries" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hotel_waitlist_entries_tenant_isolation" ON "hotel_waitlist_entries";
CREATE POLICY "hotel_waitlist_entries_tenant_isolation" ON "hotel_waitlist_entries"
  USING (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''))
  WITH CHECK (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''));

COMMIT;
