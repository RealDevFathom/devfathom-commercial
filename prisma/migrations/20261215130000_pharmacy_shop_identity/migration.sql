BEGIN;
SET LOCAL lock_timeout = '5s';

-- DEV-1061. This public identifier is a locator only. No public access is granted.
CREATE TABLE IF NOT EXISTS "pharmacy_shops" (
  "organizationId" TEXT NOT NULL DEFAULT current_setting('app.current_organization_id', true),
  "shopKey" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pharmacy_shops_pkey" PRIMARY KEY ("organizationId"),
  CONSTRAINT "pharmacy_shops_organizationId_fkey" FOREIGN KEY ("organizationId")
    REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "pharmacy_shops_shopKey_format" CHECK (
    "shopKey" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_shops_shopKey_key" ON "pharmacy_shops" ("shopKey");

ALTER TABLE "pharmacy_shops" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pharmacy_shops" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pharmacy_shop_tenant ON "pharmacy_shops";
CREATE POLICY pharmacy_shop_tenant ON "pharmacy_shops"
  USING ("organizationId" = NULLIF(current_setting('app.current_organization_id', true), ''))
  WITH CHECK (
    "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "organizations" AS org
      WHERE org."id" = "pharmacy_shops"."organizationId"
        AND org."vertical" = 'PHARMACY'
        AND org."status" NOT IN ('PURGING', 'PURGED')
    )
  );

-- An ordinary delete and re-create must not rotate the shop's address.
-- The retention worker names the purging tenant and enters that tenant's scope.
DROP POLICY IF EXISTS pharmacy_shop_purge ON "pharmacy_shops";
CREATE POLICY pharmacy_shop_purge ON "pharmacy_shops" AS RESTRICTIVE FOR DELETE
  USING (
    "organizationId" = NULLIF(current_setting('app.purging_organization_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "organizations" AS org
      WHERE org."id" = "pharmacy_shops"."organizationId" AND org."status" = 'PURGING'
    )
  );

CREATE OR REPLACE FUNCTION pharmacy_shop_identity_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW."shopKey" IS DISTINCT FROM OLD."shopKey"
    OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId" THEN
    RAISE EXCEPTION 'Pharmacy shop identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS pharmacy_shop_identity_guard ON "pharmacy_shops";
CREATE TRIGGER pharmacy_shop_identity_guard
  BEFORE UPDATE OF "shopKey", "organizationId" ON "pharmacy_shops"
  FOR EACH ROW EXECUTE FUNCTION pharmacy_shop_identity_guard();

-- The migration owner also obeys FORCE RLS. Enumerate organizations using
-- platform scope, then write each identity only in its owning tenant's scope.
DO $$
DECLARE
  pharmacy_ids TEXT[];
  tenant_id TEXT;
BEGIN
  PERFORM set_config('app.is_platform_admin', 'true', true);
  pharmacy_ids := ARRAY(
    SELECT "id" FROM "organizations"
    WHERE "vertical" = 'PHARMACY' AND "status" NOT IN ('PURGING', 'PURGED')
    ORDER BY "id"
  );
  PERFORM set_config('app.is_platform_admin', 'false', true);
  FOREACH tenant_id IN ARRAY pharmacy_ids LOOP
    PERFORM set_config('app.current_organization_id', tenant_id, true);
    INSERT INTO "pharmacy_shops" ("organizationId") VALUES (tenant_id)
    ON CONFLICT ("organizationId") DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_organization_id', '', true);
END $$;

COMMIT;
