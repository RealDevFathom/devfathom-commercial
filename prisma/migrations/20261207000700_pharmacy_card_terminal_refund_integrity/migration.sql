-- P29: card-terminal refund liabilities are booked once, and approvals are never lost.
--
-- 1. One slip reference backs one terminal charge (DEV-1072). pharmacy_terminal_slip_claims
--    holds one row per business, provider and slip reference, naming the attempt it belongs to.
--    A review resolved as charged and a "refund owed" correction both claim their slip in the
--    same transaction as the liability they book, so a slip already claimed by another attempt
--    is refused whichever writer comes first, also when both run at once. Existing claims are
--    backfilled; a slip that already backs more than one attempt is reported (WARNING) and left
--    as it is: no record is changed or deleted.
-- 2. A provider settlement reference settles one liability once. A unique index on settlement
--    events (business, attempt, refund, reference) backs the application check. If existing
--    rows already repeat a reference the index is not built, the rows are reported (WARNING),
--    and nothing is changed or deleted; the application check still applies to new rows.
-- 3. The attempt guard from 20261118124100, unchanged except for one transition: a DECLINED
--    attempt that a status check closed (no resolver, no charge evidence) moves to MANUAL_REVIEW
--    when the terminal later reports the approval. The approved-amount guard from
--    20261122010000 admits the same move.
--
-- Re-runnable: IF NOT EXISTS, ON CONFLICT DO NOTHING, DROP POLICY IF EXISTS, CREATE OR REPLACE.

BEGIN;
SET LOCAL lock_timeout = '10s';
-- The backfill and the duplicate reports read every business's rows through forced row level
-- security; transaction-local.
SELECT set_config('app.is_platform_admin', 'true', true);

CREATE TABLE IF NOT EXISTS pharmacy_terminal_slip_claims (
  "organizationId" text NOT NULL,
  "branchId" text NOT NULL,
  provider text NOT NULL,
  "slipRef" text NOT NULL CHECK ("slipRef" ~ '^[A-Za-z0-9._:/-]{1,64}$'),
  "attemptId" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId", provider, "slipRef"),
  FOREIGN KEY ("organizationId", "branchId", "attemptId")
    REFERENCES pharmacy_card_terminal_attempts ("organizationId", "branchId", id)
);
CREATE INDEX IF NOT EXISTS terminal_slip_claims_attempt
  ON pharmacy_terminal_slip_claims ("organizationId", "branchId", "attemptId");

-- The backfill writes every business's claims; row level security is restored below.
ALTER TABLE pharmacy_terminal_slip_claims NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_terminal_slip_claims DISABLE ROW LEVEL SECURITY;

-- Earliest first, so a repeated slip stays with the attempt that recorded it first.
INSERT INTO pharmacy_terminal_slip_claims ("organizationId","branchId",provider,"slipRef","attemptId","createdAt")
SELECT c."organizationId", c."branchId", c.provider, c."slipRef", c."attemptId", c."createdAt"
FROM (
  SELECT a."organizationId", a."branchId", a.provider, a."resolutionRef" AS "slipRef",
         a.id AS "attemptId", COALESCE(a."resolvedAt", a."createdAt") AS "createdAt"
  FROM pharmacy_card_terminal_attempts a
  WHERE a.status = 'REVERSED' AND a."resolutionRef" IS NOT NULL
  UNION ALL
  SELECT e."organizationId", e."branchId", a.provider, e."slipRef", e."attemptId", e."createdAt"
  FROM pharmacy_terminal_refund_events e
  JOIN pharmacy_card_terminal_attempts a
    ON a."organizationId" = e."organizationId" AND a."branchId" = e."branchId" AND a.id = e."attemptId"
  WHERE e.kind = 'OWED'
) c
ORDER BY c."createdAt", c."attemptId"
ON CONFLICT DO NOTHING;

DO $$
DECLARE repeated record;
BEGIN
  FOR repeated IN
    SELECT s."organizationId", s.provider, s."slipRef", array_agg(DISTINCT s."attemptId") AS attempts
    FROM (
      SELECT a."organizationId", a.provider, a."resolutionRef" AS "slipRef", a.id AS "attemptId"
      FROM pharmacy_card_terminal_attempts a
      WHERE a.status = 'REVERSED' AND a."resolutionRef" IS NOT NULL
      UNION ALL
      SELECT e."organizationId", a.provider, e."slipRef", e."attemptId"
      FROM pharmacy_terminal_refund_events e
      JOIN pharmacy_card_terminal_attempts a
        ON a."organizationId" = e."organizationId" AND a."branchId" = e."branchId" AND a.id = e."attemptId"
      WHERE e.kind = 'OWED'
    ) s
    GROUP BY s."organizationId", s.provider, s."slipRef"
    HAVING count(DISTINCT s."attemptId") > 1
  LOOP
    RAISE WARNING 'P29 report: slip % (provider %) backs more than one terminal attempt in organization %: %',
      repeated."slipRef", repeated.provider, repeated."organizationId", repeated.attempts;
  END LOOP;
END $$;

ALTER TABLE pharmacy_terminal_slip_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_terminal_slip_claims FORCE ROW LEVEL SECURITY;
-- The same scope as pharmacy_terminal_refund_events (20261126010130): the platform-admin
-- exception in USING lets the purge of a closed business see and delete its claims; WITH CHECK
-- stays the tenant and branch scope.
DROP POLICY IF EXISTS terminal_slip_claim_scope ON pharmacy_terminal_slip_claims;
CREATE POLICY terminal_slip_claim_scope ON pharmacy_terminal_slip_claims
  USING (
    current_setting('app.is_platform_admin', true) = 'true'
    OR (
      "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')
      AND (
        NULLIF(current_setting('app.current_branch_id', true), '') IS NULL
        OR "branchId" = current_setting('app.current_branch_id', true)
      )
    )
  )
  WITH CHECK (
    "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')
    AND (
      NULLIF(current_setting('app.current_branch_id', true), '') IS NULL
      OR "branchId" = current_setting('app.current_branch_id', true)
    )
  );

DO $$
DECLARE repeated record; found boolean := false;
BEGIN
  FOR repeated IN
    SELECT "organizationId", "attemptId", "refundId", "slipRef", array_agg(id ORDER BY id) AS events
    FROM pharmacy_terminal_refund_events
    WHERE kind = 'SETTLED'
    GROUP BY "organizationId", "attemptId", "refundId", "slipRef"
    HAVING count(*) > 1
  LOOP
    found := true;
    RAISE WARNING 'P29 report: settlement reference % is recorded more than once for attempt % (refund %) in organization %: %',
      repeated."slipRef", repeated."attemptId", repeated."refundId", repeated."organizationId", repeated.events;
  END LOOP;
  IF found THEN
    RAISE WARNING 'P29 report: terminal_refund_settlement_reference not built; existing rows repeat a settlement reference.';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS terminal_refund_settlement_reference
      ON pharmacy_terminal_refund_events ("organizationId", "attemptId", COALESCE("refundId", ''), "slipRef")
      WHERE kind = 'SETTLED';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION pharmacy_terminal_approved_amount_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."approvedAmountMinor" IS DISTINCT FROM OLD."approvedAmountMinor" AND
    (OLD."approvedAmountMinor" IS NOT NULL OR OLD.status NOT IN ('SENT','UNKNOWN','DECLINED') OR
     NEW.status NOT IN ('MANUAL_REVIEW','APPROVED') OR NEW."providerRef" IS NULL) THEN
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
        OLD."status" = 'MANUAL_REVIEW' AND NEW."status" IN ('DECLINED', 'REVERSED')
      ))
    AND (NEW."resolvedById", NEW."resolutionReason", NEW."resolutionRef")
      IS DISTINCT FROM (OLD."resolvedById", OLD."resolutionReason", OLD."resolutionRef") THEN
    RAISE EXCEPTION 'a pharmacy card-terminal review is resolved once' USING ERRCODE = '55000';
  END IF;
  -- DEV-743 review: a person resolves a manual review, and always says who, why and which slip.
  -- A bare REVERSED with no resolver at all is left to the older CHECK constraint
  -- "pharmacy_card_terminal_attempts_review_check" (20261118120100), which refuses it.
  -- The resolution check this migration adds does not cover that case.
  IF OLD."status" = 'MANUAL_REVIEW' AND NOT (NEW."status" = 'REVERSED' AND NEW."resolvedById" IS NULL)
    AND (
      NEW."resolvedById" IS NULL OR NEW."resolvedAt" IS NULL OR
      length(btrim(coalesce(NEW."resolutionReason", ''))) NOT BETWEEN 3 AND 200 OR
      coalesce(NEW."resolutionRef", '') !~ '^[A-Za-z0-9._:/-]{1,64}$'
    ) THEN
    RAISE EXCEPTION 'a pharmacy card-terminal review needs its resolver, reason and slip reference'
      USING ERRCODE = '55000';
  END IF;
  -- DEV-743 review: a reversal records the charge it reverses: the slip shows that reference.
  IF OLD."status" = 'MANUAL_REVIEW' AND NEW."status" = 'REVERSED' AND NEW."resolvedById" IS NOT NULL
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

COMMIT;
