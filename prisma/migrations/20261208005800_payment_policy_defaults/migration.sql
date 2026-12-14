BEGIN;
SET LOCAL lock_timeout = '5s';
-- New businesses get the petty-cash allowance. Existing values are not changed.
-- The supplier payment approval limit stays NULL until an administrator sets it.
ALTER TABLE organizations ALTER COLUMN "pettyCashAllowanceMinor" SET DEFAULT 500000;
COMMIT;
