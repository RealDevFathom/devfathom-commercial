-- P26 / R3.9: a customer spend-PIN reset is compare-and-set on this version, so a delayed
-- older reset cannot overwrite a newer PIN or clear the lockout counters it left.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_prepaid_accounts
  ADD COLUMN IF NOT EXISTS "pinVersion" INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pharmacy_prepaid_accounts_pin_version_check'
      AND conrelid = 'pharmacy_prepaid_accounts'::regclass
  ) THEN
    ALTER TABLE pharmacy_prepaid_accounts
      ADD CONSTRAINT pharmacy_prepaid_accounts_pin_version_check CHECK ("pinVersion" >= 0);
  END IF;
END $$;

COMMIT;
