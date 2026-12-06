BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "OrganizationVertical" ADD VALUE IF NOT EXISTS 'UNIVERSITY';

COMMIT;
