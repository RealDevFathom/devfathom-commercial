BEGIN;
SET LOCAL lock_timeout = '5s';

-- A retried addPayment carries the same client-generated key and must not record
-- a second payment. Keys are unique per workspace; legacy rows keep NULL.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "payments_organizationId_idempotencyKey_key"
    ON "payments" ("organizationId", "idempotencyKey");

-- A posted recurring cycle names its expense, so the financial summary takes off
-- the run-rate only the amount still in the ledger (an edited or deleted posting
-- no longer hides the charge). Legacy rows stay NULL.
ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "recurringExpenseId" TEXT;

CREATE INDEX IF NOT EXISTS "transactions_organizationId_recurringExpenseId_idx"
    ON "transactions" ("organizationId", "recurringExpenseId");

COMMIT;
