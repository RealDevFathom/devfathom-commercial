-- Commit the enum addition before PostgreSQL uses it in a guard. The one-open index
-- remains on the original payment states. A late review cannot dispatch or settle.
BEGIN;
SET LOCAL lock_timeout = '10s';
ALTER TYPE "PharmacyCardTerminalAttemptStatus" ADD VALUE IF NOT EXISTS 'LATE_APPROVAL_REVIEW';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '10s';
CREATE OR REPLACE FUNCTION pharmacy_terminal_approved_amount_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."approvedAmountMinor" IS DISTINCT FROM OLD."approvedAmountMinor" AND
    (OLD."approvedAmountMinor" IS NOT NULL OR OLD.status NOT IN ('SENT','UNKNOWN','DECLINED','MANUAL_REVIEW') OR
     NEW.status NOT IN ('MANUAL_REVIEW','APPROVED','LATE_APPROVAL_REVIEW') OR NEW."providerRef" IS NULL) THEN
    RAISE EXCEPTION 'terminal approval amount is immutable evidence';
  END IF;
  RETURN NEW;
END $$;

-- The attempt guard (20261118124100), with the P29 transition marked below.
CREATE OR REPLACE FUNCTION pharmacy_card_terminal_attempt_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pharmacy card-terminal attempts are never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'CREATED' OR NEW."sentAt" IS NOT NULL OR NEW."providerRef" IS NOT NULL
      OR NEW."tenderId" IS NOT NULL OR NEW."statusChecks" <> 0
      -- DEV-743 review: an attempt starts unresolved.
      OR NEW."resolvedById" IS NOT NULL OR NEW."resolutionReason" IS NOT NULL
      OR NEW."resolutionRef" IS NOT NULL THEN
      RAISE EXCEPTION 'a pharmacy card-terminal attempt starts CREATED and unsent'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."id", NEW."organizationId", NEW."branchId", NEW."saleId", NEW."deviceId",
      NEW."terminalId", NEW."provider", NEW."attemptKey", NEW."amountMinor", NEW."currency",
      NEW."businessDate", NEW."actorId", NEW."createdAt")
      IS DISTINCT FROM
     (OLD."id", OLD."organizationId", OLD."branchId", OLD."saleId", OLD."deviceId",
      OLD."terminalId", OLD."provider", OLD."attemptKey", OLD."amountMinor", OLD."currency",
      OLD."businessDate", OLD."actorId", OLD."createdAt") THEN
    RAISE EXCEPTION 'a pharmacy card-terminal attempt identity never changes'
      USING ERRCODE = '55000';
  END IF;
  IF (OLD."providerRef" IS NOT NULL AND NEW."providerRef" IS DISTINCT FROM OLD."providerRef")
    OR (OLD."approvalCode" IS NOT NULL AND NEW."approvalCode" IS DISTINCT FROM OLD."approvalCode")
    OR (OLD."cardBrand" IS NOT NULL AND NEW."cardBrand" IS DISTINCT FROM OLD."cardBrand")
    OR (OLD."cardLast4" IS NOT NULL AND NEW."cardLast4" IS DISTINCT FROM OLD."cardLast4")
    OR (OLD."sentAt" IS NOT NULL AND NEW."sentAt" IS DISTINCT FROM OLD."sentAt") THEN
    RAISE EXCEPTION 'pharmacy card-terminal evidence is written once' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD."status" = 'CREATED' AND NEW."status" IN ('SENT', 'ABANDONED')) OR
    (OLD."status" = 'SENT' AND NEW."status" IN ('APPROVED', 'DECLINED', 'UNKNOWN', 'MANUAL_REVIEW')) OR
    (OLD."status" = 'UNKNOWN' AND NEW."status" IN ('UNKNOWN', 'APPROVED', 'DECLINED', 'MANUAL_REVIEW')) OR
    (OLD."status" = 'APPROVED' AND NEW."status" IN ('SETTLED', 'MANUAL_REVIEW')) OR
    (OLD."status" = 'MANUAL_REVIEW' AND NEW."status" IN ('DECLINED', 'REVERSED')) OR
    (OLD.status = 'LATE_APPROVAL_REVIEW' AND NEW.status = 'REVERSED') OR
    (OLD.status IN ('DECLINED','MANUAL_REVIEW') AND NEW.status = 'LATE_APPROVAL_REVIEW'
      AND OLD."providerRef" IS NULL AND OLD."resolvedById" IS NULL AND NEW."providerRef" IS NOT NULL
      AND NEW."reviewReason" = 'Late approval: customer may have been charged twice') OR
    -- P29: a terminal approval that arrives after a status check recorded "not charged" sends
    -- the attempt to a person. Only a system decision with no charge evidence and no resolver
    -- reopens, and only with the approval's reference.
    (OLD."status" = 'DECLINED' AND NEW."status" = 'MANUAL_REVIEW' AND OLD."providerRef" IS NULL
      AND NEW."providerRef" IS NOT NULL AND OLD."resolvedById" IS NULL)
  ) THEN
    RAISE EXCEPTION 'pharmacy card-terminal attempt cannot move from % to %',
      OLD."status", NEW."status" USING ERRCODE = '55000';
  END IF;
  -- "Never charged" can never be recorded for an attempt that carries charge evidence.
  IF NEW."status" = 'DECLINED' AND NEW."providerRef" IS NOT NULL THEN
    RAISE EXCEPTION 'an approved pharmacy card-terminal charge cannot be marked declined'
      USING ERRCODE = '55000';
  END IF;
  -- DEV-743 review: the resolver, reason and slip reference are written once, and only by the
  -- resolution of a manual review.
  IF (OLD."resolvedById" IS NOT NULL OR OLD."resolutionReason" IS NOT NULL
      OR OLD."resolutionRef" IS NOT NULL OR NOT (
        OLD."status" IN ('MANUAL_REVIEW','LATE_APPROVAL_REVIEW') AND NEW."status" IN ('DECLINED', 'REVERSED')
      ))
    AND (NEW."resolvedById", NEW."resolutionReason", NEW."resolutionRef")
      IS DISTINCT FROM (OLD."resolvedById", OLD."resolutionReason", OLD."resolutionRef") THEN
    RAISE EXCEPTION 'a pharmacy card-terminal review is resolved once' USING ERRCODE = '55000';
  END IF;
  -- DEV-743 review: a person resolves a manual review, and always says who, why and which slip.
  -- A bare REVERSED with no resolver at all is left to the older CHECK constraint
  -- "pharmacy_card_terminal_attempts_review_check" (20261118120100), which refuses it.
  -- The resolution check this migration adds does not cover that case.
  IF OLD."status" IN ('MANUAL_REVIEW','LATE_APPROVAL_REVIEW') AND NEW.status <> 'LATE_APPROVAL_REVIEW' AND NOT (NEW."status" = 'REVERSED' AND NEW."resolvedById" IS NULL)
    AND (
      NEW."resolvedById" IS NULL OR NEW."resolvedAt" IS NULL OR
      length(btrim(coalesce(NEW."resolutionReason", ''))) NOT BETWEEN 3 AND 200 OR
      coalesce(NEW."resolutionRef", '') !~ '^[A-Za-z0-9._:/-]{1,64}$'
    ) THEN
    RAISE EXCEPTION 'a pharmacy card-terminal review needs its resolver, reason and slip reference'
      USING ERRCODE = '55000';
  END IF;
  -- DEV-743 review: a reversal records the charge it reverses: the slip shows that reference.
  IF OLD."status" IN ('MANUAL_REVIEW','LATE_APPROVAL_REVIEW') AND NEW."status" = 'REVERSED' AND NEW."resolvedById" IS NOT NULL
    AND NEW."providerRef" IS DISTINCT FROM NEW."resolutionRef" THEN
    RAISE EXCEPTION 'a reversed pharmacy card-terminal charge must match its slip reference'
      USING ERRCODE = '55000';
  END IF;
  -- A settled attempt points at the one CARD tender that records this exact approval.
  IF NEW."status" = 'SETTLED' AND NOT EXISTS (
    SELECT 1 FROM "pharmacy_tenders" t
    WHERE t."organizationId" = NEW."organizationId" AND t."id" = NEW."tenderId"
      AND t."saleId" = NEW."saleId" AND t."branchId" = NEW."branchId" AND t."type" = 'CARD'
      AND t."provider" = NEW."provider" AND t."providerRef" = NEW."providerRef"
      AND t."amountMinor" = NEW."amountMinor"
  ) THEN
    RAISE EXCEPTION 'a settled pharmacy card-terminal attempt must match its tender'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION pharmacy_daily_close_card_terminal_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "pharmacy_card_terminal_attempts" a
    WHERE a."organizationId" = NEW."organizationId" AND a."branchId" = NEW."branchId"
      AND a."businessDate" = NEW."businessDate"
      AND a."status" IN ('CREATED', 'SENT', 'UNKNOWN', 'APPROVED', 'MANUAL_REVIEW', 'LATE_APPROVAL_REVIEW')
  ) THEN
    RAISE EXCEPTION 'a card-terminal payment is still open on this business day'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
