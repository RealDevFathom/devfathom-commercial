BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT set_config('app.is_platform_admin', 'true', true);
-- Hold writers while importing pre-existing references and switching enforcement.
LOCK TABLE pharmacy_card_terminal_attempts IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE pharmacy_terminal_slip_claims IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE tenant text; collision record;
BEGIN
  FOR tenant IN SELECT DISTINCT "organizationId" FROM pharmacy_card_terminal_attempts LOOP
    PERFORM set_config('app.current_organization_id', tenant, true);
    -- Apply previously recorded corrections too. Only the most recent OWED for
    -- this attempt and slip can release the original claim. Its direct successor
    -- and matching reviewer audit must exist, as for a new release.
    INSERT INTO pharmacy_terminal_slip_claims ("organizationId","branchId",provider,"slipRef","attemptId",position,"correctionId","createdAt")
    SELECT c."organizationId",c."branchId",c.provider,c."slipRef",c."attemptId",1,undo.id,undo."createdAt"
    FROM pharmacy_terminal_slip_claims c
    JOIN LATERAL (
      SELECT e.id,e."terminalConfirmed",e."refundId" FROM pharmacy_terminal_refund_events e
      WHERE e."organizationId"=tenant AND e."branchId"=c."branchId" AND e."attemptId"=c."attemptId"
        AND e."slipRef"=c."slipRef" AND e.kind='OWED' ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1
    ) owed ON NOT owed."terminalConfirmed" AND owed."refundId" IS NULL
    JOIN pharmacy_terminal_refund_events undo ON undo."previousId"=owed.id AND undo.kind='DECLINED'
    WHERE c."organizationId"=tenant AND c.position=0 AND EXISTS (
      SELECT 1 FROM audit_logs audit WHERE audit."organizationId"=tenant AND audit."targetId"=undo.id
      AND audit."targetType"='PharmacyTerminalRefundEvent' AND audit.action='pharmacyCardTerminal.refund.DECLINED'
      AND audit."actorId"=undo."actorId")
    ON CONFLICT DO NOTHING;

    -- A corrected manual reference is history. Keep the original claim and
    -- release; do not reacquire it when importing terminal-reported references.
    INSERT INTO pharmacy_terminal_slip_claims ("organizationId","branchId",provider,"slipRef","attemptId",position,"createdAt")
    SELECT tenant,a."branchId",a.provider,a."providerRef",a.id,COALESCE(head.position+1,0),a."createdAt"
    FROM pharmacy_card_terminal_attempts a
    LEFT JOIN LATERAL (
      SELECT c.position,c."correctionId" FROM pharmacy_terminal_slip_claims c
      WHERE c."organizationId"=tenant AND c.provider=a.provider AND c."slipRef"=a."providerRef"
      ORDER BY c.position DESC LIMIT 1
    ) head ON true
    WHERE a."organizationId"=tenant AND a."providerRef" IS NOT NULL
      AND (head.position IS NULL OR head."correctionId" IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM pharmacy_terminal_slip_claims c
        WHERE c."organizationId"=tenant AND c.provider=a.provider AND c."slipRef"=a."providerRef"
          AND c."attemptId"=a.id AND c."correctionId" IS NOT NULL)
    ON CONFLICT DO NOTHING;

    FOR collision IN SELECT a.id FROM pharmacy_card_terminal_attempts a
      JOIN LATERAL (SELECT c."attemptId",c."correctionId" FROM pharmacy_terminal_slip_claims c
        WHERE c."organizationId"=tenant AND c.provider=a.provider AND c."slipRef"=a."providerRef"
        ORDER BY c.position DESC LIMIT 1) head ON head."correctionId" IS NULL AND head."attemptId"<>a.id
      WHERE a."organizationId"=tenant AND a."providerRef" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pharmacy_terminal_slip_claims c
        WHERE c."organizationId"=tenant AND c.provider=a.provider AND c."slipRef"=a."providerRef"
          AND c."attemptId"=a.id AND c."correctionId" IS NOT NULL)
    LOOP
      RAISE WARNING 'Existing conflicting terminal reference in organization %, attempt %',tenant,collision.id;
    END LOOP;
  END LOOP;
END $$;

-- The claim ledger owns exclusivity. Two terminal answers can report the same
-- reference: the second remains visible as evidence, but cannot pay a bill or
-- book a refund. The unique terminal-tender index independently prevents posting twice.
CREATE OR REPLACE FUNCTION pharmacy_terminal_bind_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."providerRef" IS NULL OR
    (NEW."providerRef" IS NOT DISTINCT FROM OLD."providerRef" AND NEW.status NOT IN ('SETTLED','REVERSED'))
  THEN RETURN NEW; END IF;
  IF pharmacy_claim_terminal_slip(NEW."organizationId",NEW."branchId",NEW.provider,NEW."providerRef",NEW.id)
  THEN RETURN NEW; END IF;

  IF NEW.status IN ('APPROVED','MANUAL_REVIEW') THEN
    NEW.status := 'MANUAL_REVIEW';
    NEW."reviewReason" := 'Terminal approval reference is already claimed by another payment';
  ELSIF NEW.status <> 'LATE_APPROVAL_REVIEW' THEN
    RAISE EXCEPTION 'another terminal payment holds the provider reference' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
-- Runs before the existing lifecycle guard, which validates the final state.
CREATE OR REPLACE TRIGGER bind_terminal_reference BEFORE UPDATE OF status, "providerRef"
  ON pharmacy_card_terminal_attempts FOR EACH ROW EXECUTE FUNCTION pharmacy_terminal_bind_reference();
DROP INDEX IF EXISTS pharmacy_card_terminal_attempts_provider_ref_key;
CREATE INDEX IF NOT EXISTS pharmacy_card_terminal_attempts_provider_lookup
  ON pharmacy_card_terminal_attempts ("organizationId",provider,"providerRef") WHERE "providerRef" IS NOT NULL;
CREATE OR REPLACE FUNCTION pharmacy_tender_card_terminal_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "pharmacy_card_terminal_attempts" a
    WHERE a."organizationId" = NEW."organizationId" AND a."saleId" = NEW."saleId"
      AND (a."status" IN ('CREATED', 'SENT', 'UNKNOWN', 'APPROVED', 'MANUAL_REVIEW')
        OR (a."status" = 'LATE_APPROVAL_REVIEW' AND NOT EXISTS (
          SELECT 1 FROM pharmacy_card_terminal_attempts replacement
          WHERE replacement."organizationId"=a."organizationId" AND replacement."saleId"=a."saleId"
            AND replacement.status='APPROVED' AND NEW.type='CARD' AND NEW.provider=replacement.provider
            AND NEW."providerRef"=replacement."providerRef" AND NEW."amountMinor"=replacement."amountMinor")))
      -- Null-safe: a tender with no provider or reference is never the matching settlement.
      AND NOT COALESCE(
        a."status" = 'APPROVED' AND NEW."type" = 'CARD' AND NEW."provider" = a."provider"
        AND NEW."providerRef" = a."providerRef" AND NEW."amountMinor" = a."amountMinor",
        false
      )
  ) THEN
    RAISE EXCEPTION 'a card-terminal payment is still open on this sale' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
