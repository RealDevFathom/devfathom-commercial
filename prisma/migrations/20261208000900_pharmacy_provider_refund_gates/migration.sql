BEGIN;
SET LOCAL lock_timeout = '5s';

-- DEV-1073 follow-up: closing a shift, a day or an accounting period waits for provider refunds
-- that are not settled, and a refund that needs a person has a recorded, audited way out.
-- Additive: new columns, new checks and triggers, and the guard function is replaced. No existing
-- row is changed. No card number or secret is stored.

ALTER TABLE "pharmacy_provider_refund_attempts"
  ADD COLUMN IF NOT EXISTS "payloadHash" TEXT,
  ADD COLUMN IF NOT EXISTS "bookAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "resolution" TEXT,
  ADD COLUMN IF NOT EXISTS "resolvedById" TEXT,
  ADD COLUMN IF NOT EXISTS "resolutionNote" TEXT,
  ADD COLUMN IF NOT EXISTS "resolutionProviderRef" TEXT,
  ADD COLUMN IF NOT EXISTS "recheckedById" TEXT,
  ADD COLUMN IF NOT EXISTS "recheckedAt" TIMESTAMP(3);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_provider_refund_attempts_book_check'
  ) THEN
    ALTER TABLE "pharmacy_provider_refund_attempts"
      ADD CONSTRAINT "pharmacy_provider_refund_attempts_book_check" CHECK ("bookAttempts" >= 0);
  END IF;
  -- A manager's resolution is recorded whole: who, why, and the provider reference they saw.
  -- "Booked" is always an approved refund; "released" is always a declined one with no reference.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pharmacy_provider_refund_attempts_resolution_check'
  ) THEN
    ALTER TABLE "pharmacy_provider_refund_attempts"
      ADD CONSTRAINT "pharmacy_provider_refund_attempts_resolution_check" CHECK (
        ("resolution" IS NULL) = ("resolvedById" IS NULL) AND
        ("resolution" IS NULL) = ("resolutionNote" IS NULL) AND
        ("resolution" IS NULL OR (
          "resolution" IN ('BOOKED', 'RELEASED') AND
          length(btrim("resolutionNote")) BETWEEN 3 AND 200
        )) AND
        ("resolution" IS DISTINCT FROM 'BOOKED' OR (
          "status" = 'APPROVED' AND length(btrim(coalesce("resolutionProviderRef", ''))) > 0
        )) AND
        ("resolution" IS DISTINCT FROM 'RELEASED' OR (
          "status" = 'DECLINED' AND "providerRef" IS NULL
        ))
      );
  END IF;
END $$;

-- The lifecycle guard, replaced. New rules: the payload hash and the resolution are written once,
-- a refund leaves NEEDS_REVIEW only through a recorded resolution, and the purge of a closed
-- business may delete a row (the DEV-1056 pattern: the platform control plane, naming the purge of
-- the row's own organization). A tenant transaction deletes nothing, even naming its own purge.
CREATE OR REPLACE FUNCTION pharmacy_provider_refund_attempt_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('app.is_platform_admin', true) = 'true'
       AND NULLIF(current_setting('app.purging_organization_id', true), '') = OLD."organizationId" THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'pharmacy provider refund attempts are never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' OR NEW."sentAt" IS NOT NULL OR NEW."providerRef" IS NOT NULL
      OR NEW."refundId" IS NOT NULL OR NEW."statusChecks" <> 0 OR NEW."bookAttempts" <> 0
      OR NEW."resolution" IS NOT NULL THEN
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
    OR (OLD."sentAt" IS NOT NULL AND NEW."sentAt" IS DISTINCT FROM OLD."sentAt")
    OR (OLD."payloadHash" IS NOT NULL AND NEW."payloadHash" IS DISTINCT FROM OLD."payloadHash")
    OR (OLD."resolution" IS NOT NULL AND (
      NEW."resolution" IS DISTINCT FROM OLD."resolution"
      OR NEW."resolvedById" IS DISTINCT FROM OLD."resolvedById"
      OR NEW."resolutionNote" IS DISTINCT FROM OLD."resolutionNote"
      OR NEW."resolutionProviderRef" IS DISTINCT FROM OLD."resolutionProviderRef")) THEN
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
  -- A refund that needs a person is settled only by that person's recorded decision.
  IF OLD."status" = 'NEEDS_REVIEW' AND NEW."status" <> 'NEEDS_REVIEW'
     AND NEW."resolution" IS NULL THEN
    RAISE EXCEPTION 'a pharmacy provider refund under review is settled only by a recorded decision'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

-- The row level security policy keeps the platform-admin exception on what may be READ and
-- deleted (USING) and drops it from what may be WRITTEN (WITH CHECK): the control plane can purge a
-- closed business's attempts but can never insert one.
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
    "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '') AND (
      NULLIF(current_setting('app.current_branch_id', true), '') IS NULL OR
      "branchId" = current_setting('app.current_branch_id', true)
    )
  );

-- A business day is never closed while a provider refund on it is unsettled (reserved, sent with
-- no answer, or waiting for a person): the day's report would miss money that may have left. The
-- application refuses first, under the same day lock the attempt is recorded under.
CREATE OR REPLACE FUNCTION pharmacy_daily_close_provider_refund_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "pharmacy_provider_refund_attempts" a
    WHERE a."organizationId" = NEW."organizationId" AND a."branchId" = NEW."branchId"
      AND a."businessDate" = NEW."businessDate"
      AND a."status" IN ('PENDING', 'UNKNOWN', 'NEEDS_REVIEW')
  ) THEN
    RAISE EXCEPTION 'PHARMACY_PROVIDER_REFUND_OPEN: a refund to the payment company on this business day is not settled'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS pharmacy_daily_closes_provider_refund_guard ON "pharmacy_daily_closes";
CREATE TRIGGER pharmacy_daily_closes_provider_refund_guard
  BEFORE INSERT ON "pharmacy_daily_closes"
  FOR EACH ROW EXECUTE FUNCTION pharmacy_daily_close_provider_refund_guard();

-- A shift is never closed while a provider refund of its counter and day is unsettled: the booked
-- refund is attributed to the counter's open shift, so the shift report would miss it.
CREATE OR REPLACE FUNCTION pharmacy_cash_shift_provider_refund_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD."status" = 'OPEN' AND NEW."status" = 'CLOSED' AND EXISTS (
    SELECT 1 FROM "pharmacy_provider_refund_attempts" a
      JOIN "pharmacy_drawer_sessions" d
        ON d."organizationId" = a."organizationId" AND d."branchId" = a."branchId"
       AND d."deviceId" = a."deviceId"
    WHERE d."organizationId" = NEW."organizationId" AND d."id" = NEW."drawerSessionId"
      AND a."businessDate" = NEW."businessDate"
      AND a."status" IN ('PENDING', 'UNKNOWN', 'NEEDS_REVIEW')
  ) THEN
    RAISE EXCEPTION 'PHARMACY_PROVIDER_REFUND_OPEN: a refund to the payment company on this counter is not settled'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS pharmacy_cash_shift_provider_refund_guard ON "pharmacy_cash_shifts";
CREATE TRIGGER pharmacy_cash_shift_provider_refund_guard
  BEFORE UPDATE ON "pharmacy_cash_shifts"
  FOR EACH ROW EXECUTE FUNCTION pharmacy_cash_shift_provider_refund_guard();

-- An accounting period is never closed over a provider refund that is unsettled: the booked refund
-- keeps the instant the provider was asked, and that instant would fall in a closed period.
CREATE OR REPLACE FUNCTION pharmacy_accounting_period_provider_refund_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW."status" = 'CLOSED' AND EXISTS (
    SELECT 1 FROM "pharmacy_provider_refund_attempts" a
    WHERE a."organizationId" = NEW."organizationId" AND a."branchId" = NEW."branchId"
      AND a."postingAt" >= NEW."startsAt" AND a."postingAt" < NEW."endsAt"
      AND a."status" IN ('PENDING', 'UNKNOWN', 'NEEDS_REVIEW')
  ) THEN
    RAISE EXCEPTION 'PHARMACY_PROVIDER_REFUND_OPEN: a refund to the payment company in this period is not settled'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS pharmacy_accounting_periods_provider_refund_guard ON "pharmacy_accounting_periods";
CREATE TRIGGER pharmacy_accounting_periods_provider_refund_guard
  BEFORE INSERT OR UPDATE ON "pharmacy_accounting_periods"
  FOR EACH ROW EXECUTE FUNCTION pharmacy_accounting_period_provider_refund_guard();

COMMIT;
