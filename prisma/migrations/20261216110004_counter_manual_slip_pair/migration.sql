BEGIN;
SET LOCAL lock_timeout = '5s';

-- An optional slip can be omitted in full. Keep historical tenders untouched
-- and leave the separate branch requirement and provider checks in place.
ALTER TABLE pharmacy_tenders
  DROP CONSTRAINT IF EXISTS pharmacy_manual_card_slip_pair_check,
  ADD CONSTRAINT pharmacy_manual_card_slip_pair_check CHECK (
    provider IS DISTINCT FROM 'MANUAL_TERMINAL'
    OR (("providerRef" IS NULL) = ("approvalCode" IS NULL))
  ) NOT VALID;
COMMIT;
