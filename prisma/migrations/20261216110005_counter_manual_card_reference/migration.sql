BEGIN;
SET LOCAL lock_timeout = '5s';

-- A slip reference can contain letters around a card number. Reject long
-- digit runs on new or updated manual card tenders without scanning history.
ALTER TABLE pharmacy_tenders
  DROP CONSTRAINT IF EXISTS pharmacy_manual_card_reference_check,
  ADD CONSTRAINT pharmacy_manual_card_reference_check CHECK (
    type::text IS DISTINCT FROM 'CARD'
    OR provider IS DISTINCT FROM 'MANUAL_TERMINAL'
    OR "providerRef" IS NULL
    OR "providerRef" !~ '[0-9]{13,}'
  ) NOT VALID;
COMMIT;
