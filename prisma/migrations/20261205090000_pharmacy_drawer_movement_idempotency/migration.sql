BEGIN;
SET LOCAL lock_timeout = '5s';

-- X1: a paid-in or paid-out carries the client's idempotency key, unique within its drawer
-- (a drawer belongs to one organisation and branch). Existing rows and system-written
-- movements keep a null key, which the unique index ignores.
ALTER TABLE "pharmacy_drawer_movements" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_drawer_movements_idempotency_key"
  ON "pharmacy_drawer_movements" ("organizationId", "drawerSessionId", "idempotencyKey");

COMMIT;
