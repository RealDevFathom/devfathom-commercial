-- P37: a retried place-order or subscribe request carries the same client key and is
-- answered with the first result instead of placing or subscribing again. Keys are scoped
-- to the organization and the person who sent the request. Re-runnable.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "pharmacy_customer_orders"
  ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT,
  ADD COLUMN IF NOT EXISTS "requestHash" TEXT;
ALTER TABLE "pharmacy_refill_subscriptions"
  ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT,
  ADD COLUMN IF NOT EXISTS "requestHash" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_customer_orders_idempotency_ck') THEN
    ALTER TABLE "pharmacy_customer_orders" ADD CONSTRAINT "pharmacy_customer_orders_idempotency_ck"
      CHECK (("idempotencyKey" IS NULL AND "requestHash" IS NULL)
        OR (length("idempotencyKey") BETWEEN 1 AND 160 AND "requestHash" ~ '^[0-9a-f]{64}$'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_refill_subscriptions_idempotency_ck') THEN
    ALTER TABLE "pharmacy_refill_subscriptions" ADD CONSTRAINT "pharmacy_refill_subscriptions_idempotency_ck"
      CHECK (("idempotencyKey" IS NULL AND "requestHash" IS NULL)
        OR (length("idempotencyKey") BETWEEN 1 AND 160 AND "requestHash" ~ '^[0-9a-f]{64}$'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_customer_orders_idempotency_key"
  ON "pharmacy_customer_orders" ("organizationId", "placedByUserId", "idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_refill_subscriptions_idempotency_key"
  ON "pharmacy_refill_subscriptions" ("organizationId", "createdByUserId", "idempotencyKey");

COMMIT;
