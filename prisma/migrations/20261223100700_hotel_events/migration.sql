BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "FinanceSourceKind" ADD VALUE IF NOT EXISTS 'HOTEL_EVENT';

-- Claims keep using the existing, trigger-maintained exclusion range. Pin each
-- event to a claim on its own space and property, including under concurrent use.
CREATE UNIQUE INDEX IF NOT EXISTS "hotel_space_bookings_scope_key"
  ON "hotel_space_bookings" ("organizationId","branchId","spaceId","id");

CREATE TABLE IF NOT EXISTS "hotel_events" (
  "id" TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "branchId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL, "bookingId" TEXT, "title" TEXT NOT NULL, "organizer" TEXT NOT NULL,
  "eventDate" DATE NOT NULL, "startsAt" TIMESTAMPTZ(3) NOT NULL, "endsAt" TIMESTAMPTZ(3) NOT NULL,
  "layout" TEXT NOT NULL, "attendance" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'CONFIRMED', "quote" JSONB NOT NULL,
  "netMinor" INTEGER NOT NULL, "taxMinor" INTEGER NOT NULL, "totalMinor" INTEGER NOT NULL,
  "currency" TEXT NOT NULL, "cancellationReason" TEXT, "completedOn" DATE,
  "version" INTEGER NOT NULL DEFAULT 1, "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "hotel_event_space_fk" FOREIGN KEY ("organizationId","branchId","spaceId")
    REFERENCES "hotel_function_spaces" ("organizationId","branchId","id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "hotel_event_booking_fk" FOREIGN KEY ("organizationId","branchId","spaceId","bookingId")
    REFERENCES "hotel_space_bookings" ("organizationId","branchId","spaceId","id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "hotel_event_state_ck" CHECK (
    "status" IN ('CONFIRMED','CANCELLED','COMPLETED')
    AND ("status" = 'CANCELLED') = ("bookingId" IS NULL)
    AND ("status" = 'CANCELLED') = ("cancellationReason" IS NOT NULL)
    AND ("status" = 'COMPLETED') = ("completedOn" IS NOT NULL)
  ),
  CONSTRAINT "hotel_event_price_ck" CHECK ("netMinor" >= 0 AND "taxMinor" >= 0
    AND "totalMinor" > 0 AND "totalMinor" = "netMinor" + "taxMinor"),
  CONSTRAINT "hotel_event_schedule_ck" CHECK ("startsAt" < "endsAt" AND "attendance" BETWEEN 1 AND 100000)
);
CREATE UNIQUE INDEX IF NOT EXISTS "hotel_event_scope_key" ON "hotel_events" ("organizationId","branchId","id");
CREATE UNIQUE INDEX IF NOT EXISTS "hotel_event_booking_key" ON "hotel_events" ("organizationId","branchId","spaceId","bookingId");
CREATE INDEX IF NOT EXISTS "hotel_event_diary_idx" ON "hotel_events" ("organizationId","branchId","eventDate");
CREATE INDEX IF NOT EXISTS "hotel_event_close_idx" ON "hotel_events" ("organizationId","branchId","completedOn");

CREATE TABLE IF NOT EXISTS "hotel_event_payments" (
  "id" TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "branchId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL, "businessDate" DATE NOT NULL, "amountMinor" INTEGER NOT NULL,
  "tender" TEXT NOT NULL, "reference" TEXT, "refundsPaymentId" TEXT,
  "reason" TEXT, "createdById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "hotel_event_payment_event_fk" FOREIGN KEY ("organizationId","branchId","eventId")
    REFERENCES "hotel_events" ("organizationId","branchId","id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "hotel_event_payment_amount_ck" CHECK ("amountMinor">0 AND "tender" IN ('CASH','BANK','EXTERNAL_CARD')),
  CONSTRAINT "hotel_event_payment_source_ck" CHECK (
    ("refundsPaymentId" IS NULL AND "reason" IS NULL AND ("tender"='CASH' OR "reference" IS NOT NULL))
    OR ("refundsPaymentId" IS NOT NULL AND "reference" IS NULL AND "reason" IS NOT NULL AND "refundsPaymentId"<>"id")
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS "hotel_event_payment_scope_key" ON "hotel_event_payments" ("organizationId","branchId","eventId","id");
CREATE UNIQUE INDEX IF NOT EXISTS "hotel_event_payment_ref_key" ON "hotel_event_payments" ("organizationId","branchId","tender","reference");
CREATE INDEX IF NOT EXISTS "hotel_event_payment_register_idx" ON "hotel_event_payments" ("organizationId","branchId","businessDate");
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_event_payments'::regclass
      AND conname = 'hotel_event_payment_original_fk'
  ) THEN
    ALTER TABLE "hotel_event_payments" ADD CONSTRAINT "hotel_event_payment_original_fk"
      FOREIGN KEY ("organizationId","branchId","eventId","refundsPaymentId")
      REFERENCES "hotel_event_payments" ("organizationId","branchId","eventId","id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $constraints$;

ALTER TABLE "hotel_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hotel_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hotel_events_tenant_isolation" ON "hotel_events";
CREATE POLICY "hotel_events_tenant_isolation" ON "hotel_events"
  USING (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''))
  WITH CHECK (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''));

ALTER TABLE "hotel_event_payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hotel_event_payments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "hotel_event_payments_tenant_isolation" ON "hotel_event_payments";
CREATE POLICY "hotel_event_payments_tenant_isolation" ON "hotel_event_payments"
  USING (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''))
  WITH CHECK (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''));

COMMIT;
