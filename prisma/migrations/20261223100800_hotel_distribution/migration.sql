BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS hotel_partners (
  id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  kind text NOT NULL CHECK (kind IN ('AGENT','CHANNEL','API')),
  "commissionBps" integer NOT NULL DEFAULT 0 CHECK ("commissionBps" BETWEEN 0 AND 10000),
  active boolean NOT NULL DEFAULT true, "keyHash" text, "expiresAt" timestamp(3),
  "createdById" text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((kind='API' AND "expiresAt" IS NOT NULL AND ("keyHash" IS NOT NULL OR NOT active))
    OR (kind<>'API' AND "expiresAt" IS NULL AND "keyHash" IS NULL)),
  FOREIGN KEY ("organizationId","branchId") REFERENCES hotel_properties("organizationId","branchId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_partners_scope_key UNIQUE ("organizationId","branchId",id),
  CONSTRAINT hotel_partners_name_key UNIQUE ("organizationId","branchId",kind,name)
);
CREATE TABLE IF NOT EXISTS hotel_referrals (
  id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL, "partnerId" text NOT NULL,
  "reservationId" text NOT NULL, reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 100),
  "commissionBps" integer NOT NULL CHECK ("commissionBps" BETWEEN 0 AND 10000),
  "createdById" text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("organizationId","branchId","partnerId") REFERENCES hotel_partners("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("organizationId","branchId","reservationId") REFERENCES hotel_reservations("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_referrals_reservation_key UNIQUE ("organizationId","branchId","reservationId"),
  CONSTRAINT hotel_referrals_external_key UNIQUE ("organizationId","branchId","partnerId",reference)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hotel_partners','hotel_referrals'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (
      current_setting(''app.is_platform_admin'', true) = ''true'' OR
      "organizationId" = NULLIF(current_setting(''app.current_organization_id'', true), '''')
    )',t || '_tenant_isolation', t);
  END LOOP;
END $$;

COMMIT;
