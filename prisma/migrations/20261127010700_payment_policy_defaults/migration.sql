BEGIN;
SET LOCAL lock_timeout = '5s';
-- Use the existing organization maintenance policy for this one-time backfill.
SELECT set_config('app.is_platform_admin', 'true', true);
LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  -- Once installed, NULL can be an administrator's deliberate choice. Replaying this
  -- migration must preserve that choice and all previously configured amounts.
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'organizations'::regclass AND attname = 'supplierPaymentApprovalLimitMinor'
               AND NOT atthasdef AND NOT attisdropped) THEN
    UPDATE organizations SET "supplierPaymentApprovalLimitMinor" = 5000000
      WHERE "supplierPaymentApprovalLimitMinor" IS NULL;
    ALTER TABLE organizations ALTER COLUMN "supplierPaymentApprovalLimitMinor" SET DEFAULT 5000000,
                             ALTER COLUMN "pettyCashAllowanceMinor" SET DEFAULT 500000;
  END IF;
END $$;
COMMIT;
