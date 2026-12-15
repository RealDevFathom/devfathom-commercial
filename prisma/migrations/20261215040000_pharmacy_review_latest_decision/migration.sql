BEGIN;
SET LOCAL lock_timeout = '5s';

-- Existing OVERRIDE entries are unsigned clinical notes. Preserve them and the
-- original SIGN/signedAt constraint. Only an independent overturn is a signature.
ALTER TABLE pharmacy_pharmacist_review_decisions
  ADD COLUMN IF NOT EXISTS "overrideSignedAt" timestamp(3);

-- The trigger, the pending queue and the as-of-completion report use the same ordering.
CREATE OR REPLACE FUNCTION pharmacy_rx_latest_gate(org_id text, item_id text, as_of timestamp DEFAULT NULL)
RETURNS SETOF pharmacy_pharmacist_review_decisions
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT d.* FROM pharmacy_pharmacist_review_decisions d
   WHERE d."organizationId" = org_id AND d."reviewItemId" = item_id
     AND (as_of IS NULL OR d."createdAt" <= as_of)
     AND (d.kind IN ('SIGN', 'REFUSE') OR d."overrideSignedAt" IS NOT NULL)
   ORDER BY d."createdAt" DESC, d.kind ASC, d.id DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION pharmacy_rx_guard_gating_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  requester text;
  prior pharmacy_pharmacist_review_decisions%ROWTYPE;
BEGIN
  SELECT "requestedByUserId" INTO STRICT requester
    FROM pharmacy_pharmacist_review_items
   WHERE "organizationId" = NEW."organizationId" AND id = NEW."reviewItemId"
     FOR UPDATE;

  -- Tender and completion hold the sale row FOR UPDATE. Keep a decision from
  -- committing between their review check and the financial write.
  IF NEW.kind IN ('SIGN', 'REFUSE', 'OVERRIDE') THEN
    PERFORM sale.id FROM pharmacy_sales sale
      JOIN pharmacy_sale_lines line ON line."organizationId" = sale."organizationId" AND line."saleId" = sale.id
      JOIN pharmacy_pharmacist_review_items item ON item."organizationId" = line."organizationId" AND item."saleLineId" = line.id
     WHERE item."organizationId" = NEW."organizationId" AND item.id = NEW."reviewItemId"
       FOR SHARE OF sale;
  END IF;

  SELECT * INTO prior FROM pharmacy_rx_latest_gate(NEW."organizationId", NEW."reviewItemId");

  IF NEW.kind = 'SIGN' AND prior.kind = 'REFUSE' THEN
    RAISE EXCEPTION 'a refused review requires an independent override' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'OVERRIDE' AND prior.kind = 'REFUSE' THEN
    IF NEW."actorUserId" IN (requester, prior."actorUserId") OR
       COALESCE(NEW.reason, '') !~ '[^[:space:]]' THEN
      RAISE EXCEPTION 'a refusal override requires a different pharmacist and a reason' USING ERRCODE = '23514';
    END IF;
    NEW."overrideSignedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  ELSIF NEW."overrideSignedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'only an override of a refusal can carry an override signature' USING ERRCODE = '23514';
  END IF;

  -- CURRENT_TIMESTAMP is the transaction start, which can precede a decision
  -- committed while waiting for the item lock. Keep the append order at ms precision.
  IF NEW.kind IN ('SIGN', 'REFUSE') OR NEW."overrideSignedAt" IS NOT NULL THEN
    NEW."createdAt" := greatest(clock_timestamp() AT TIME ZONE 'UTC', prior."createdAt" + interval '1 millisecond');
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER pharmacy_rx_latest_gating_decision
BEFORE INSERT ON pharmacy_pharmacist_review_decisions
FOR EACH ROW EXECUTE FUNCTION pharmacy_rx_guard_gating_decision();

COMMIT;
