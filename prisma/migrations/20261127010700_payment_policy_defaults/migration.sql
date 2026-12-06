BEGIN;
SET LOCAL lock_timeout = '5s';
-- PostgreSQL 16 stores a constant missing value in the catalog. Existing rows
-- start eligible; new rows omit the marker and immediately get the new defaults.
DO $install$
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'organizations'::regclass
             AND attname = 'supplierPaymentApprovalLimitMinor' AND NOT atthasdef AND NOT attisdropped) THEN
    ALTER TABLE organizations ADD COLUMN IF NOT EXISTS "_dev1034LegacyLimit" boolean DEFAULT true;
    ALTER TABLE organizations ALTER COLUMN "_dev1034LegacyLimit" DROP DEFAULT,
      ALTER COLUMN "supplierPaymentApprovalLimitMinor" SET DEFAULT 5000000,
      ALTER COLUMN "pettyCashAllowanceMinor" SET DEFAULT 500000;
    -- A concurrent administrator's explicit setting (including NULL) takes precedence.
    CREATE OR REPLACE FUNCTION dev1034_keep_payment_limit() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        NEW."_dev1034LegacyLimit" := NULL;
        RETURN NEW;
      END;
    $fn$;
    CREATE TRIGGER dev1034_keep_payment_limit BEFORE UPDATE OF "supplierPaymentApprovalLimitMinor"
      ON organizations FOR EACH ROW EXECUTE FUNCTION dev1034_keep_payment_limit();
  END IF;
END $install$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('app.is_platform_admin', 'true', true);
-- Only row locks are needed for the backfill. Advance through the primary key;
-- the marker survives interruption and excludes new or explicitly edited rows.
DO $backfill$
DECLARE
  last_id text;
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'organizations'::regclass
             AND attname = '_dev1034LegacyLimit' AND NOT attisdropped) THEN
    LOOP
      WITH batch AS (
        SELECT id FROM organizations
        WHERE "_dev1034LegacyLimit" AND "supplierPaymentApprovalLimitMinor" IS NULL
          AND (last_id IS NULL OR id > last_id)
        ORDER BY id LIMIT 500 FOR UPDATE
      ), updated AS (
        UPDATE organizations o SET "supplierPaymentApprovalLimitMinor" = 5000000
        FROM batch WHERE o.id = batch.id RETURNING o.id
      ) SELECT max(id) INTO last_id FROM updated;
      EXIT WHEN last_id IS NULL;
    END LOOP;
  END IF;
END $backfill$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
DO $cleanup$
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'organizations'::regclass
             AND attname = '_dev1034LegacyLimit' AND NOT attisdropped) THEN
    DROP TRIGGER dev1034_keep_payment_limit ON organizations;
    ALTER TABLE organizations DROP COLUMN "_dev1034LegacyLimit";
    DROP FUNCTION dev1034_keep_payment_limit();
  END IF;
END $cleanup$;
COMMIT;
