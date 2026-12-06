BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE approval_authenticators
  ADD COLUMN IF NOT EXISTS "failedAttempts" integer NOT NULL DEFAULT 0 CHECK ("failedAttempts" >= 0),
  ADD COLUMN IF NOT EXISTS "lockedUntil" timestamp(3);
COMMIT;
