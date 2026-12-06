BEGIN;
SET LOCAL lock_timeout = '5s';

-- Existing batches have no recorded pharmacist release. Do not invent attribution.
ALTER TABLE "pharmacy_manufacturing_batches"
  ADD COLUMN IF NOT EXISTS "releasedById" TEXT,
  ADD COLUMN IF NOT EXISTS "releasedByName" TEXT,
  ADD COLUMN IF NOT EXISTS "releasedAt" TIMESTAMP(3);

COMMIT;
