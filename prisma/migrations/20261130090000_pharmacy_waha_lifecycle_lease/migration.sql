BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_waha_sessions
  ADD COLUMN IF NOT EXISTS "operationToken" uuid,
  ADD COLUMN IF NOT EXISTS "operationUntil" timestamptz;

COMMIT;
