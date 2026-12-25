BEGIN;
SET LOCAL lock_timeout = '5s';

-- The existing shop row is tenant-scoped and force-RLS protected. An empty
-- branch selection never publishes any inventory, including after upgrade.
ALTER TABLE "pharmacy_shops"
  ADD COLUMN IF NOT EXISTS "branchIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "hiddenMedicineIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "hiddenFamilies" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "shopName" TEXT,
  ADD COLUMN IF NOT EXISTS "revision" INTEGER NOT NULL DEFAULT 0;

COMMIT;
