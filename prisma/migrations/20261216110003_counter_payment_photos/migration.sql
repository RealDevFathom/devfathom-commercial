BEGIN;
SET LOCAL lock_timeout = '5s';

-- Binding stays immutable on replacement or removal. Only the active pointer clears.
ALTER TABLE "uploaded_files"
  DROP CONSTRAINT IF EXISTS "uploaded_files_owner_type_ck",
  DROP CONSTRAINT IF EXISTS "uploaded_files_payment_owner_ck",
  DROP CONSTRAINT IF EXISTS "uploaded_files_payment_tender_fkey",
  ADD COLUMN IF NOT EXISTS "activePaymentTenderId" text,
  ADD CONSTRAINT "uploaded_files_owner_type_ck"
    CHECK ("ownerType" IS NULL OR "ownerType" IN ('PROJECT_FILE', 'TASK_ATTACHMENT', 'CONTRACT', 'CLIENT_LOGO', 'CHAT_ATTACHMENT', 'PHARMACY_LICENCE_EVIDENCE', 'PHARMACY_COVERAGE_ROSTER', 'WALLET_LOGO', 'PHARMACY_PAYMENT_PHOTO')),
  ADD CONSTRAINT "uploaded_files_payment_owner_ck"
    CHECK ("activePaymentTenderId" IS NULL OR
      ("ownerType" IS NOT DISTINCT FROM 'PHARMACY_PAYMENT_PHOTO' AND "ownerId" IS NOT DISTINCT FROM "activePaymentTenderId")),
  ADD CONSTRAINT "uploaded_files_payment_tender_fkey"
    FOREIGN KEY ("organizationId", "activePaymentTenderId")
    REFERENCES pharmacy_tenders ("organizationId", id) ON UPDATE RESTRICT ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS "uploaded_files_active_payment_key" ON "uploaded_files" ("organizationId", "activePaymentTenderId");
COMMIT;
