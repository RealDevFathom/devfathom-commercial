BEGIN;
SET LOCAL lock_timeout = '5s';

-- Use the existing migration-only platform scope for the tenant-wide backfill.
SELECT set_config('app.is_platform_admin', 'true', true);

ALTER TABLE "invoices"
  ALTER COLUMN "clientId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "billingName" TEXT,
  ADD COLUMN IF NOT EXISTS "billingEmail" TEXT;

-- A bill must still identify its recipient after Clients is switched off.
-- CRM contact addresses stay in CRM and require live access when sending.
UPDATE "invoices" AS i
   SET "billingName" = c.name
  FROM "clients" AS c
 WHERE i."billingName" IS NULL
   AND c.id = i."clientId" AND c."organizationId" = i."organizationId";

-- Capture the same name in every writer, including contracts, imports and
-- clients running the previous app version during a rolling deployment.
CREATE OR REPLACE FUNCTION snapshot_invoice_client_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."clientId" IS NOT NULL THEN
    SELECT c.name INTO NEW."billingName"
      FROM "clients" AS c
     WHERE c.id = NEW."clientId" AND c."organizationId" = NEW."organizationId";
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER invoice_client_name_on_insert
BEFORE INSERT ON "invoices"
FOR EACH ROW EXECUTE FUNCTION snapshot_invoice_client_name();

DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'invoices'::regclass
      AND conname = 'invoice_billing_recipient'
  ) THEN
    ALTER TABLE "invoices" ADD CONSTRAINT invoice_billing_recipient CHECK (
      "billingName" IS NOT NULL AND (
        ("clientId" IS NOT NULL AND "billingEmail" IS NULL) OR
        ("clientId" IS NULL AND length(btrim("billingName")) BETWEEN 1 AND 200
          AND ("billingEmail" IS NULL OR length(btrim("billingEmail")) BETWEEN 1 AND 254))
      )
    );
  END IF;
END $constraints$;
COMMIT;
