BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS "pettyCashAllowanceMinor" integer NOT NULL DEFAULT 0 CHECK ("pettyCashAllowanceMinor" >= 0);
COMMIT;
