-- UR1 — receive stock below box level without batch or expiry.
--
-- Owner decision: stock bought below box level (a loose strip, a loose unit) may be received
-- with no batch and no expiry. Only the shelf is assigned. This is an explicit, acknowledged
-- choice on the receipt line, never inferred from a blank batch. A tracked line keeps every
-- existing rule exactly.
--
-- Each untracked lot gets its own manufacturing batch row with a NULL number and a NULL
-- expiry (the DEV-853 pattern), so one lot's later correction can never relabel another's.
-- `pharmacy_inventory_lots.untracked` separates "untracked by design" from DEV-853 stock whose
-- batch and expiry are simply not yet recorded.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "pharmacy_goods_receipt_lines"
  ADD COLUMN IF NOT EXISTS "untracked" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "untrackedAcknowledgedById" TEXT,
  ADD COLUMN IF NOT EXISTS "untrackedAcknowledgedAt" TIMESTAMP(3);

ALTER TABLE "pharmacy_goods_receipt_lines" ALTER COLUMN "batchNumber" DROP NOT NULL;
ALTER TABLE "pharmacy_goods_receipt_lines" ALTER COLUMN "printedExpiry" DROP NOT NULL;
ALTER TABLE "pharmacy_goods_receipt_lines" ALTER COLUMN "expiryPrecision" DROP NOT NULL;

ALTER TABLE "pharmacy_goods_receipt_lines" DROP CONSTRAINT IF EXISTS "pharmacy_grl_batch_check";
ALTER TABLE "pharmacy_goods_receipt_lines"
  ADD CONSTRAINT "pharmacy_grl_batch_check" CHECK (
    ("untracked"
      AND "batchNumber" IS NULL
      AND "printedExpiry" IS NULL
      AND "expiryPrecision" IS NULL)
    OR (NOT "untracked"
      AND "batchNumber" IS NOT NULL
      AND length(btrim("batchNumber")) > 0
      AND "printedExpiry" IS NOT NULL
      AND "expiryPrecision" IS NOT NULL));

-- An untracked line says who acknowledged the disclaimer and when.
ALTER TABLE "pharmacy_goods_receipt_lines"
  DROP CONSTRAINT IF EXISTS "pharmacy_grl_untracked_ack_check";
ALTER TABLE "pharmacy_goods_receipt_lines"
  ADD CONSTRAINT "pharmacy_grl_untracked_ack_check" CHECK (
    NOT "untracked"
    OR ("untrackedAcknowledgedById" IS NOT NULL AND "untrackedAcknowledgedAt" IS NOT NULL));

ALTER TABLE "pharmacy_inventory_lots"
  ADD COLUMN IF NOT EXISTS "untracked" BOOLEAN NOT NULL DEFAULT false;

-- An untracked lot never carries a received expiry.
ALTER TABLE "pharmacy_inventory_lots"
  DROP CONSTRAINT IF EXISTS "pharmacy_inventory_lots_untracked_undated_check";
ALTER TABLE "pharmacy_inventory_lots"
  ADD CONSTRAINT "pharmacy_inventory_lots_untracked_undated_check" CHECK (
    NOT "untracked"
    OR ("receivedExpiresAt" IS NULL AND "receivedExpiryPrecision" IS NULL));

COMMIT;
