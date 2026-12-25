BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "FinanceSourceKind" ADD VALUE IF NOT EXISTS 'HOTEL_FOLIO';
ALTER TYPE "FinanceSourceKind" ADD VALUE IF NOT EXISTS 'HOTEL_PAYMENT';
ALTER TYPE "FinanceAccountCode" ADD VALUE IF NOT EXISTS 'HOTEL_TAX_PAYABLE';
ALTER TYPE "HotelFolioEntryKind" ADD VALUE IF NOT EXISTS 'ADJUSTMENT';
ALTER TABLE hotel_properties ADD COLUMN IF NOT EXISTS "businessDate" date, ADD COLUMN IF NOT EXISTS "taxConfiguration" jsonb;
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_meal_plans'::regclass
      AND conname = 'hotel_meal_plan_property_key'
  ) THEN
    ALTER TABLE hotel_meal_plans ADD CONSTRAINT hotel_meal_plan_property_key UNIQUE ("organizationId","branchId",id);
  END IF;
END $constraints$;
ALTER TABLE hotel_rate_plans
  ADD COLUMN IF NOT EXISTS "mealPlanId" text,
  ADD COLUMN IF NOT EXISTS "billingCycle" text NOT NULL DEFAULT 'NIGHTLY' CHECK ("billingCycle" IN ('SLOT','NIGHTLY','WEEKLY','MONTHLY')),
  ADD COLUMN IF NOT EXISTS "extraAdultMinor" int NOT NULL DEFAULT 0 CHECK ("extraAdultMinor" >= 0),
  ADD COLUMN IF NOT EXISTS "minimumNights" int NOT NULL DEFAULT 1 CHECK ("minimumNights" BETWEEN 1 AND 400);
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_rate_plans'::regclass
      AND conname = 'hotel_rate_plans_organizationId_branchId_mealPlanId_fkey'
  ) THEN
    ALTER TABLE hotel_rate_plans ADD CONSTRAINT "hotel_rate_plans_organizationId_branchId_mealPlanId_fkey" FOREIGN KEY ("organizationId","branchId","mealPlanId") REFERENCES hotel_meal_plans("organizationId","branchId",id) ON DELETE RESTRICT;
  END IF;
END $constraints$;
ALTER TABLE hotel_folio_entries ADD COLUMN IF NOT EXISTS "businessDate" date, ADD COLUMN IF NOT EXISTS "sourceKey" text;
CREATE UNIQUE INDEX IF NOT EXISTS hotel_folio_entries_source_key ON hotel_folio_entries("organizationId","branchId","folioId","sourceKey");
ALTER TABLE hotel_folio_payments ADD COLUMN IF NOT EXISTS "businessDate" date, ADD COLUMN IF NOT EXISTS reason text,
 ADD COLUMN IF NOT EXISTS tender text NOT NULL DEFAULT 'CASH' CHECK (tender IN ('CASH','EXTERNAL_CARD','BANK'));
CREATE TABLE IF NOT EXISTS hotel_audit_closes (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL,
 "businessDate" date NOT NULL, snapshot jsonb NOT NULL, "createdById" text NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY ("organizationId","branchId") REFERENCES hotel_properties("organizationId","branchId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS hotel_audit_closes_day_key ON hotel_audit_closes("organizationId","branchId","businessDate");
CREATE OR REPLACE TRIGGER hotel_audit_closes_append_only BEFORE UPDATE OR DELETE ON hotel_audit_closes
 FOR EACH ROW EXECUTE FUNCTION hotel_money_append_only();

CREATE TABLE IF NOT EXISTS hotel_service_orders (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL, "roomId" text,
 category text NOT NULL CHECK(category IN ('REPAIR','LOST_FOUND')),
 title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 160),
 status text NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','IN_PROGRESS','RESOLVED')),
 "assignedToId" text, resolution text, "createdById" text NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL,
 FOREIGN KEY ("organizationId","branchId") REFERENCES hotel_properties("organizationId","branchId") ON DELETE RESTRICT ON UPDATE CASCADE,
 FOREIGN KEY ("organizationId","branchId","roomId") REFERENCES hotel_rooms("organizationId","branchId",id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS hotel_service_orders_queue_idx ON hotel_service_orders("organizationId","branchId",status);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hotel_audit_closes','hotel_service_orders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (
      current_setting(''app.is_platform_admin'', true) = ''true'' OR
      "organizationId" = NULLIF(current_setting(''app.current_organization_id'', true), '''')
    )',t || '_tenant_isolation', t);
  END LOOP;
END $$;

-- Financial writes and close contend on the same property row. Never accept
-- a back-dated financial posting, even when the service date is historical.
CREATE OR REPLACE FUNCTION hotel_posting_business_date() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d date;
BEGIN
  SELECT coalesce(p."businessDate", (CURRENT_TIMESTAMP AT TIME ZONE p.timezone - p."auditTime"::interval)::date)
    INTO STRICT d FROM hotel_properties p
    WHERE p."organizationId"=NEW."organizationId" AND p."branchId"=NEW."branchId" FOR UPDATE;
  IF (NEW."businessDate" IS NOT NULL AND NEW."businessDate" <> d)
      OR EXISTS (SELECT 1 FROM hotel_audit_closes WHERE "organizationId"=NEW."organizationId"
        AND "branchId"=NEW."branchId" AND "businessDate"=d)
  THEN RAISE EXCEPTION 'Business date is closed' USING ERRCODE='23514'; END IF;
  NEW."businessDate" := d;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER hotel_charge_day BEFORE INSERT ON hotel_folio_entries FOR EACH ROW EXECUTE FUNCTION hotel_posting_business_date();
CREATE OR REPLACE TRIGGER hotel_payment_day BEFORE INSERT ON hotel_folio_payments FOR EACH ROW EXECUTE FUNCTION hotel_posting_business_date();

COMMIT;
