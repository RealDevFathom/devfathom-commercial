BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE pharmacy_bookkeeping_transactions ADD COLUMN IF NOT EXISTS "outflowSupplierId" text;
CREATE INDEX IF NOT EXISTS pharmacy_outflow_posted_at_idx ON pharmacy_bookkeeping_transactions ("organizationId", "postedAt");
COMMIT;
