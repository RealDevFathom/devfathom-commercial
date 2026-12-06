-- Existing batches have no recorded pharmacist release. Do not invent attribution.
ALTER TABLE "pharmacy_manufacturing_batches"
  ADD COLUMN "releasedById" TEXT,
  ADD COLUMN "releasedByName" TEXT,
  ADD COLUMN "releasedAt" TIMESTAMP(3);
