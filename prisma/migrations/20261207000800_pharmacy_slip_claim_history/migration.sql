BEGIN;
SET LOCAL lock_timeout = '10s';

-- Even positions acquire the slip; the following odd position releases it.
-- The unique key and predecessor FK span branches without exposing the other
-- branch's rows to the caller. All existing claims are the first acquisition.
ALTER TABLE pharmacy_terminal_slip_claims
  ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS predecessor integer GENERATED ALWAYS AS (NULLIF(position, 0) - 1) STORED,
  ADD COLUMN IF NOT EXISTS "correctionId" text UNIQUE REFERENCES pharmacy_terminal_refund_events(id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='pharmacy_terminal_slip_claims'::regclass AND conname='terminal_slip_predecessor') THEN
  ALTER TABLE pharmacy_terminal_slip_claims
  ADD CONSTRAINT terminal_slip_claim_position CHECK (
    position >= 0 AND (position % 2 = 1) = ("correctionId" IS NOT NULL)
  ),
  DROP CONSTRAINT pharmacy_terminal_slip_claims_pkey,
  ADD PRIMARY KEY ("organizationId", provider, "slipRef", position),
  ADD CONSTRAINT terminal_slip_predecessor FOREIGN KEY ("organizationId", provider, "slipRef", predecessor)
    REFERENCES pharmacy_terminal_slip_claims ("organizationId", provider, "slipRef", position);
  END IF;
END $$;

DROP POLICY IF EXISTS terminal_slip_claim_scope ON pharmacy_terminal_slip_claims;
DROP POLICY IF EXISTS terminal_slip_claim_read ON pharmacy_terminal_slip_claims;
CREATE POLICY terminal_slip_claim_read ON pharmacy_terminal_slip_claims FOR SELECT
  USING (current_setting('app.is_platform_admin', true) = 'true' OR (
    "organizationId" = NULLIF(current_setting('app.current_organization_id', true), '') AND
    (NULLIF(current_setting('app.current_branch_id', true), '') IS NULL OR "branchId" = current_setting('app.current_branch_id', true))
  ));
DROP POLICY IF EXISTS terminal_slip_claim_append ON pharmacy_terminal_slip_claims;
CREATE POLICY terminal_slip_claim_append ON pharmacy_terminal_slip_claims FOR INSERT
  WITH CHECK ("organizationId" = NULLIF(current_setting('app.current_organization_id', true), '') AND
    (NULLIF(current_setting('app.current_branch_id', true), '') IS NULL OR "branchId" = current_setting('app.current_branch_id', true)));
DROP POLICY IF EXISTS terminal_slip_claim_purge ON pharmacy_terminal_slip_claims;
CREATE POLICY terminal_slip_claim_purge ON pharmacy_terminal_slip_claims FOR DELETE
  USING (current_setting('app.is_platform_admin', true) = 'true' AND
    "organizationId" = NULLIF(current_setting('app.purging_organization_id', true), ''));
CREATE OR REPLACE TRIGGER terminal_slip_claim_immutable BEFORE UPDATE OR DELETE ON pharmacy_terminal_slip_claims
  FOR EACH ROW EXECUTE FUNCTION pharmacy_terminal_refund_immutable();

CREATE OR REPLACE FUNCTION pharmacy_terminal_slip_append_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pharmacy_card_terminal_attempts a WHERE
      (a."organizationId",a."branchId",a.id,a.provider) =
      (NEW."organizationId",NEW."branchId",NEW."attemptId",NEW.provider)) THEN
    RAISE EXCEPTION 'slip claim does not match terminal attempt';
  END IF;
  IF NEW."correctionId" IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pharmacy_terminal_slip_claims held
    JOIN pharmacy_terminal_refund_events undo ON undo.id = NEW."correctionId"
    JOIN pharmacy_terminal_refund_events owed ON owed.id = undo."previousId"
    JOIN audit_logs audit ON audit."organizationId" = undo."organizationId"
      AND audit."targetType" = 'PharmacyTerminalRefundEvent' AND audit."targetId" = undo.id
      AND audit.action = 'pharmacyCardTerminal.refund.DECLINED' AND audit."actorId" = undo."actorId"
    WHERE (held."organizationId",held."branchId",held.provider,held."slipRef",held."attemptId",held.position) =
      (NEW."organizationId",NEW."branchId",NEW.provider,NEW."slipRef",NEW."attemptId",NEW.position-1)
      AND (undo."organizationId",undo."branchId",undo."attemptId") =
          (held."organizationId",held."branchId",held."attemptId")
      AND undo.kind = 'DECLINED' AND owed.kind = 'OWED' AND owed."slipRef" = held."slipRef"
      AND owed."refundId" IS NULL AND NOT owed."terminalConfirmed"
  ) THEN RAISE EXCEPTION 'releasing a slip requires its audited reviewer correction';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER terminal_slip_claim_append_guard BEFORE INSERT ON pharmacy_terminal_slip_claims
  FOR EACH ROW EXECUTE FUNCTION pharmacy_terminal_slip_append_guard();

-- No privilege elevation. A branch can learn only whether it acquired its slip.
-- A hidden claim still conflicts on its even position. Trying the next even
-- position succeeds only if the intervening release exists, enforced by the FK.
CREATE OR REPLACE FUNCTION pharmacy_claim_terminal_slip(org text, branch text, source_provider text, slip text, attempt text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE last_claim pharmacy_terminal_slip_claims%ROWTYPE;
        candidate integer; inserted integer; violated text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(org || ':terminal-slip:' || slip,0));
  SELECT * INTO last_claim FROM pharmacy_terminal_slip_claims c
    WHERE c."organizationId"=org AND c.provider=source_provider AND c."slipRef"=slip
    ORDER BY c.position DESC LIMIT 1;
  IF FOUND AND last_claim."correctionId" IS NULL THEN
    RETURN last_claim."branchId"=branch AND last_claim."attemptId"=attempt;
  END IF;
  candidate := COALESCE(last_claim.position+1, 0);
  LOOP
    BEGIN
      INSERT INTO pharmacy_terminal_slip_claims ("organizationId","branchId",provider,"slipRef","attemptId",position)
        VALUES (org,branch,source_provider,slip,attempt,candidate) ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS inserted = ROW_COUNT;
      IF inserted = 1 THEN RETURN true; END IF;
    EXCEPTION WHEN foreign_key_violation THEN
      GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
      IF violated = 'terminal_slip_predecessor' THEN RETURN false; END IF;
      RAISE;
    END;
    candidate := candidate + 2;
  END LOOP;
END $$;

COMMIT;
