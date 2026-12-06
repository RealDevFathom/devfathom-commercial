BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_customer_orders
    ADD COLUMN IF NOT EXISTS "clientRequestKey" TEXT,
    ADD COLUMN IF NOT EXISTS "requestFingerprint" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS pharmacy_customer_orders_org_customer_request_key
    ON pharmacy_customer_orders ("organizationId", "customerId", "clientRequestKey");

COMMIT;
