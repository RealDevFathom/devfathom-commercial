BEGIN;
SET LOCAL lock_timeout = '5s';

-- A retried addPayment carries the same client-generated key and must not record
-- a second payment. Keys are unique per workspace; legacy rows keep NULL.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "payments_organizationId_idempotencyKey_key"
    ON "payments" ("organizationId", "idempotencyKey");

COMMIT;
