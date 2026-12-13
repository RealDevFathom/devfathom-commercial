BEGIN;
SET LOCAL lock_timeout = '5s';

-- DEV-1073: the durable record of one provider refund. A row is committed as PENDING before any
-- provider call, so a crash, timeout or rolled-back booking always leaves something to recover
-- from. The provider is only ever called after that commit and outside any database transaction.
-- Cash and other non-provider refunds never use this table. Additive only: no existing row is
-- changed. No card number or secret is ever stored here.

DO $$ BEGIN
  CREATE TYPE "PharmacyProviderRefundAttemptStatus" AS ENUM (
    'PENDING', 'APPROVED', 'DECLINED', 'UNKNOWN', 'NEEDS_REVIEW'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "pharmacy_provider_refund_attempts" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL DEFAULT current_setting('app.current_organization_id', true),
  "branchId" TEXT NOT NULL,
  "saleId" TEXT NOT NULL,
  "originalTenderId" TEXT NOT NULL,
  -- The idempotent operation reference. It is also the reference sent to the provider.
  "operationRef" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "businessDate" DATE NOT NULL,
  "amountMinor" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "priorProviderRef" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  -- The instant the posting periods were checked open; the booked refund keeps it.
  "postingAt" TIMESTAMP(3) NOT NULL,
  "status" "PharmacyProviderRefundAttemptStatus" NOT NULL DEFAULT 'PENDING',
  "providerRef" TEXT,
  "refundId" TEXT,
  "sentAt" TIMESTAMP(3),
  "statusChecks" INTEGER NOT NULL DEFAULT 0,
  "reviewReason" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "pharmacy_provider_refund_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pharmacy_provider_refund_attempts_amount_check" CHECK ("amountMinor" > 0),
  CONSTRAINT "pharmacy_provider_refund_attempts_checks_check" CHECK ("statusChecks" >= 0),
  CONSTRAINT "pharmacy_provider_refund_attempts_ref_check"
    CHECK (length("operationRef") BETWEEN 1 AND 160),
  -- An approved refund always carries the provider's reference and the booked refund.
  CONSTRAINT "pharmacy_provider_refund_attempts_approved_check" CHECK (
    ("status" = 'APPROVED') = ("refundId" IS NOT NULL) AND
    ("status" <> 'APPROVED' OR "providerRef" IS NOT NULL)
  ),
  -- Every state after PENDING was sent, except a never-sent attempt closed as declined.
  CONSTRAINT "pharmacy_provider_refund_attempts_sent_check"
    CHECK ("status" IN ('PENDING', 'DECLINED') OR "sentAt" IS NOT NULL),
  CONSTRAINT "pharmacy_provider_refund_attempts_review_check" CHECK (
    "status" <> 'NEEDS_REVIEW' OR length(btrim(coalesce("reviewReason", ''))) BETWEEN 3 AND 200
  ),
  CONSTRAINT "pharmacy_provider_refund_attempts_resolved_check"
    CHECK (("status" IN ('APPROVED', 'DECLINED')) = ("resolvedAt" IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_provider_refund_attempts_organizationId_id_key"
  ON "pharmacy_provider_refund_attempts" ("organizationId", "id");
-- One operation reference is one attempt: a retry finds it and never sends a second refund.
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_provider_refund_attempts_operation_key"
  ON "pharmacy_provider_refund_attempts" ("organizationId", "operationRef");
-- One attempt is at most one booked refund.
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_provider_refund_attempts_refund_key"
  ON "pharmacy_provider_refund_attempts" ("organizationId", "refundId")
  WHERE "refundId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "pharmacy_provider_refund_attempts_branch_status_idx"
  ON "pharmacy_provider_refund_attempts" ("organizationId", "branchId", "status", "updatedAt");
CREATE INDEX IF NOT EXISTS "pharmacy_provider_refund_attempts_tender_idx"
  ON "pharmacy_provider_refund_attempts" ("organizationId", "originalTenderId");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_provider_refund_attempts_sale_fkey'
  ) THEN
    ALTER TABLE "pharmacy_provider_refund_attempts"
      ADD CONSTRAINT "pharmacy_provider_refund_attempts_sale_fkey"
      FOREIGN KEY ("organizationId", "branchId", "saleId")
      REFERENCES "pharmacy_sales" ("organizationId", "branchId", "id") ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_provider_refund_attempts_tender_fkey'
  ) THEN
    ALTER TABLE "pharmacy_provider_refund_attempts"
      ADD CONSTRAINT "pharmacy_provider_refund_attempts_tender_fkey"
      FOREIGN KEY ("organizationId", "originalTenderId")
      REFERENCES "pharmacy_tenders" ("organizationId", "id") ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_provider_refund_attempts_refund_fkey'
  ) THEN
    ALTER TABLE "pharmacy_provider_refund_attempts"
      ADD CONSTRAINT "pharmacy_provider_refund_attempts_refund_fkey"
      FOREIGN KEY ("organizationId", "refundId")
      REFERENCES "pharmacy_refunds" ("organizationId", "id") ON DELETE RESTRICT;
  END IF;
END $$;

-- An attempt is never deleted. Its identity never changes, the provider's reference is written
-- once, and its status only moves forward along the allowed lifecycle.
CREATE OR REPLACE FUNCTION pharmacy_provider_refund_attempt_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pharmacy provider refund attempts are never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' OR NEW."sentAt" IS NOT NULL OR NEW."providerRef" IS NOT NULL
      OR NEW."refundId" IS NOT NULL OR NEW."statusChecks" <> 0 THEN
      RAISE EXCEPTION 'a pharmacy provider refund attempt starts PENDING and unsent'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."id", NEW."organizationId", NEW."branchId", NEW."saleId", NEW."originalTenderId",
      NEW."operationRef", NEW."deviceId", NEW."businessDate", NEW."amountMinor", NEW."reason",
      NEW."provider", NEW."priorProviderRef", NEW."actorId", NEW."postingAt", NEW."createdAt")
      IS DISTINCT FROM
     (OLD."id", OLD."organizationId", OLD."branchId", OLD."saleId", OLD."originalTenderId",
      OLD."operationRef", OLD."deviceId", OLD."businessDate", OLD."amountMinor", OLD."reason",
      OLD."provider", OLD."priorProviderRef", OLD."actorId", OLD."postingAt", OLD."createdAt") THEN
    RAISE EXCEPTION 'a pharmacy provider refund attempt identity never changes'
      USING ERRCODE = '55000';
  END IF;
  IF (OLD."providerRef" IS NOT NULL AND NEW."providerRef" IS DISTINCT FROM OLD."providerRef")
    OR (OLD."sentAt" IS NOT NULL AND NEW."sentAt" IS DISTINCT FROM OLD."sentAt") THEN
    RAISE EXCEPTION 'pharmacy provider refund evidence is written once' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD."status" = 'PENDING' AND NEW."status" IN
      ('PENDING', 'APPROVED', 'DECLINED', 'UNKNOWN', 'NEEDS_REVIEW')) OR
    (OLD."status" = 'UNKNOWN' AND NEW."status" IN
      ('UNKNOWN', 'APPROVED', 'DECLINED', 'NEEDS_REVIEW')) OR
    (OLD."status" = 'NEEDS_REVIEW' AND NEW."status" IN ('NEEDS_REVIEW', 'APPROVED', 'DECLINED'))
  ) THEN
    RAISE EXCEPTION 'pharmacy provider refund attempt cannot move from % to %',
      OLD."status", NEW."status" USING ERRCODE = '55000';
  END IF;
  -- "Never refunded" can never be recorded once the provider's reference is known.
  IF NEW."status" = 'DECLINED' AND NEW."providerRef" IS NOT NULL THEN
    RAISE EXCEPTION 'an approved pharmacy provider refund cannot be marked declined'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'pharmacy_provider_refund_attempts_guard'
  ) THEN
    CREATE TRIGGER pharmacy_provider_refund_attempts_guard
    BEFORE INSERT OR UPDATE OR DELETE ON "pharmacy_provider_refund_attempts"
    FOR EACH ROW EXECUTE FUNCTION pharmacy_provider_refund_attempt_guard();
  END IF;
END $$;

ALTER TABLE "pharmacy_provider_refund_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pharmacy_provider_refund_attempts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "pharmacy_provider_refund_attempts_tenant_branch"
  ON "pharmacy_provider_refund_attempts";
CREATE POLICY "pharmacy_provider_refund_attempts_tenant_branch"
  ON "pharmacy_provider_refund_attempts"
  USING (
    current_setting('app.is_platform_admin', true) = 'true' OR (
      "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '') AND (
        NULLIF(current_setting('app.current_branch_id', true), '') IS NULL OR
        "branchId" = current_setting('app.current_branch_id', true)
      )
    )
  )
  WITH CHECK (
    current_setting('app.is_platform_admin', true) = 'true' OR (
      "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '') AND (
        NULLIF(current_setting('app.current_branch_id', true), '') IS NULL OR
        "branchId" = current_setting('app.current_branch_id', true)
      )
    )
  );

COMMIT;
