ALTER TYPE "FinanceSourceKind" ADD VALUE 'HOTEL_FOLIO';
ALTER TYPE "FinanceSourceKind" ADD VALUE 'HOTEL_PAYMENT';
ALTER TYPE "FinanceAccountCode" ADD VALUE 'HOTEL_TAX_PAYABLE';
ALTER TYPE "HotelFolioEntryKind" ADD VALUE 'ADJUSTMENT';
ALTER TABLE hotel_properties ADD COLUMN "businessDate" date, ADD COLUMN "taxConfiguration" jsonb;
ALTER TABLE hotel_meal_plans ADD CONSTRAINT hotel_meal_plan_property_key UNIQUE ("organizationId","branchId",id);
ALTER TABLE hotel_rate_plans
  ADD COLUMN "mealPlanId" text,
  ADD COLUMN "billingCycle" text NOT NULL DEFAULT 'NIGHTLY' CHECK ("billingCycle" IN ('SLOT','NIGHTLY','WEEKLY','MONTHLY')),
  ADD COLUMN "extraAdultMinor" int NOT NULL DEFAULT 0 CHECK ("extraAdultMinor" >= 0),
  ADD COLUMN "minimumNights" int NOT NULL DEFAULT 1 CHECK ("minimumNights" BETWEEN 1 AND 400),
  ADD FOREIGN KEY ("organizationId","branchId","mealPlanId") REFERENCES hotel_meal_plans("organizationId","branchId",id) ON DELETE RESTRICT;
ALTER TABLE hotel_folio_entries ADD COLUMN "businessDate" date, ADD COLUMN "sourceKey" text;
CREATE UNIQUE INDEX hotel_folio_entries_source_key ON hotel_folio_entries("organizationId","branchId","folioId","sourceKey");
ALTER TABLE hotel_folio_payments ADD COLUMN "businessDate" date, ADD COLUMN reason text,
 ADD COLUMN tender text NOT NULL DEFAULT 'CASH' CHECK (tender IN ('CASH','EXTERNAL_CARD','BANK'));
CREATE TABLE hotel_audit_closes (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL,
 "businessDate" date NOT NULL, snapshot jsonb NOT NULL, "createdById" text NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY ("organizationId","branchId") REFERENCES hotel_properties("organizationId","branchId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX hotel_audit_closes_day_key ON hotel_audit_closes("organizationId","branchId","businessDate");
CREATE TRIGGER hotel_audit_closes_append_only BEFORE UPDATE OR DELETE ON hotel_audit_closes
 FOR EACH ROW EXECUTE FUNCTION hotel_money_append_only();

CREATE TABLE hotel_service_orders (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL, "roomId" text,
 category text NOT NULL CHECK(category IN ('REPAIR','LOST_FOUND')),
 title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 160),
 status text NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','IN_PROGRESS','RESOLVED')),
 "assignedToId" text, resolution text, "createdById" text NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL,
 FOREIGN KEY ("organizationId","branchId") REFERENCES hotel_properties("organizationId","branchId") ON DELETE RESTRICT ON UPDATE CASCADE,
 FOREIGN KEY ("organizationId","branchId","roomId") REFERENCES hotel_rooms("organizationId","branchId",id) ON DELETE RESTRICT
);
CREATE INDEX hotel_service_orders_queue_idx ON hotel_service_orders("organizationId","branchId",status);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hotel_audit_closes','hotel_service_orders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (
      current_setting(''app.is_platform_admin'', true) = ''true'' OR
      "organizationId" = NULLIF(current_setting(''app.current_organization_id'', true), '''')
    )',t || '_tenant_isolation', t);
  END LOOP;
END $$;

-- Financial writes and close contend on the same property row. Never accept
-- a back-dated financial posting, even when the service date is historical.
CREATE FUNCTION hotel_posting_business_date() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER hotel_charge_day BEFORE INSERT ON hotel_folio_entries FOR EACH ROW EXECUTE FUNCTION hotel_posting_business_date();
CREATE TRIGGER hotel_payment_day BEFORE INSERT ON hotel_folio_payments FOR EACH ROW EXECUTE FUNCTION hotel_posting_business_date();
