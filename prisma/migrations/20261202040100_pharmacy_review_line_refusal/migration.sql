BEGIN;
SET LOCAL lock_timeout = '5s';

-- DEV-1071: an OVERRIDE names the refusal the server approved overturning (NULL when it saw
-- none in force). The trigger below refuses an OVERRIDE whose named refusal is not the one in
-- force when it commits, so a refusal that lands while the override waits is never overturned
-- without the safety check and its audit.
ALTER TABLE pharmacy_pharmacist_review_decisions
  ADD COLUMN IF NOT EXISTS "overturnedRefusalId" text;

-- DEV-1071: a pharmacist's refusal binds the prescription line, not only the bill that carried
-- it. The decision in force on a prescription line is its newest gating decision across every
-- review item of that line: every bill, branch, retry and re-added line. Same ordering as
-- pharmacy_rx_latest_gate.
CREATE OR REPLACE FUNCTION pharmacy_rx_line_latest_gate(org_id text, prescription_line_id text, as_of timestamp DEFAULT NULL)
RETURNS SETOF pharmacy_pharmacist_review_decisions
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT d.* FROM pharmacy_pharmacist_review_decisions d
    JOIN pharmacy_pharmacist_review_items item
      ON item."organizationId" = d."organizationId" AND item.id = d."reviewItemId"
   WHERE d."organizationId" = org_id AND item."prescriptionLineId" = prescription_line_id
     AND (as_of IS NULL OR d."createdAt" <= as_of)
     AND (d.kind IN ('SIGN', 'REFUSE') OR d."overrideSignedAt" IS NOT NULL)
   ORDER BY d."createdAt" DESC, d.kind ASC, d.id DESC LIMIT 1
$$;

-- Who may not overturn the refusal that holds this review item: everyone who rang up this bill or
-- any bill of the prescription line refused since its last signed override (opened the bill,
-- added the line, or completed the bill), the refuser of the item itself, and everyone who
-- refused the prescription line since that override.
CREATE OR REPLACE FUNCTION pharmacy_rx_override_barred(org_id text, item_id text)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  WITH target AS (
    SELECT item.* FROM pharmacy_pharmacist_review_items item
     WHERE item."organizationId" = org_id AND item.id = item_id
  ), since AS (
    SELECT COALESCE(max(o."createdAt"), '-infinity'::timestamp) AS at
      FROM target
      JOIN pharmacy_pharmacist_review_items oi
        ON oi."organizationId" = target."organizationId"
       AND oi."prescriptionLineId" = target."prescriptionLineId"
      JOIN pharmacy_pharmacist_review_decisions o
        ON o."organizationId" = oi."organizationId" AND o."reviewItemId" = oi.id
     WHERE o."overrideSignedAt" IS NOT NULL
  ), refusals AS (
    SELECT d."actorUserId", sibling.id AS item_id
      FROM target
      CROSS JOIN since
      JOIN pharmacy_pharmacist_review_items sibling
        ON sibling."organizationId" = target."organizationId"
       AND sibling."prescriptionLineId" = target."prescriptionLineId"
      JOIN pharmacy_pharmacist_review_decisions d
        ON d."organizationId" = sibling."organizationId" AND d."reviewItemId" = sibling.id
     WHERE d.kind = 'REFUSE' AND d."createdAt" > since.at
  ), bills AS (
    SELECT item."requestedByUserId", line.id AS sale_line_id, sale.id AS sale_id,
           sale."branchId" AS branch_id, sale."createdByUserId"
      FROM pharmacy_pharmacist_review_items item
      JOIN pharmacy_sale_lines line
        ON line."organizationId" = item."organizationId" AND line.id = item."saleLineId"
      JOIN pharmacy_sales sale
        ON sale."organizationId" = line."organizationId" AND sale.id = line."saleId"
     WHERE item."organizationId" = org_id
       AND (item.id = item_id OR item.id IN (SELECT refusals.item_id FROM refusals))
  )
  SELECT target."requestedByUserId" FROM target
  UNION
  SELECT own."actorUserId" FROM pharmacy_rx_latest_gate(org_id, item_id) own
   WHERE own.kind = 'REFUSE'
  UNION
  SELECT refusals."actorUserId" FROM refusals
  UNION
  SELECT bills."requestedByUserId" FROM bills
  UNION
  SELECT bills."createdByUserId" FROM bills
  UNION
  -- A sale event carries its sale's branch (foreign key), so the branch narrows the lookup to
  -- the bill's own events without changing the result.
  SELECT event."actorId"
    FROM bills
    JOIN pharmacy_sale_events event
      ON event."organizationId" = org_id AND event."branchId" = bills.branch_id
     AND event."saleId" = bills.sale_id
   WHERE event.kind IN ('CREATED', 'COMPLETED')
      OR (event.kind = 'LINE_ADDED' AND event.payload->>'saleLineId' = bills.sale_line_id)
$$;

CREATE OR REPLACE FUNCTION pharmacy_rx_guard_gating_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  line_id text;
  sale_id text;
  prior pharmacy_pharmacist_review_decisions%ROWTYPE;
  line_prior pharmacy_pharmacist_review_decisions%ROWTYPE;
  refused boolean;
  in_force text;
BEGIN
  -- One lock order on every path: the bill, then the review item, then the prescription line
  -- (controlled dispensing, tender and completion, and the server's decision paths take them in
  -- this order too), so a decision never deadlocks against any of them.
  SELECT item."prescriptionLineId", line."saleId" INTO STRICT line_id, sale_id
    FROM pharmacy_pharmacist_review_items item
    LEFT JOIN pharmacy_sale_lines line
      ON line."organizationId" = item."organizationId" AND line.id = item."saleLineId"
   WHERE item."organizationId" = NEW."organizationId" AND item.id = NEW."reviewItemId";

  IF NEW.kind IN ('SIGN', 'REFUSE', 'OVERRIDE') THEN
    -- Tender and completion hold the sale row FOR UPDATE. Keep a decision from
    -- committing between their review check and the financial write.
    PERFORM sale.id FROM pharmacy_sales sale
     WHERE sale."organizationId" = NEW."organizationId" AND sale.id = sale_id
       FOR SHARE;
  END IF;

  PERFORM item.id FROM pharmacy_pharmacist_review_items item
   WHERE item."organizationId" = NEW."organizationId" AND item.id = NEW."reviewItemId"
     FOR UPDATE;

  IF NEW.kind IN ('SIGN', 'REFUSE', 'OVERRIDE') THEN
    -- Decisions on every bill of one prescription line take turns, and tender and completion
    -- read the line's refusal under the same row lock.
    PERFORM rx.id FROM pharmacy_prescription_lines rx
     WHERE rx."organizationId" = NEW."organizationId" AND rx.id = line_id
       FOR UPDATE;
  END IF;

  SELECT * INTO prior FROM pharmacy_rx_latest_gate(NEW."organizationId", NEW."reviewItemId");
  SELECT * INTO line_prior FROM pharmacy_rx_line_latest_gate(NEW."organizationId", line_id);
  refused := prior.kind IS NOT DISTINCT FROM 'REFUSE' OR line_prior.kind IS NOT DISTINCT FROM 'REFUSE';
  -- The refusal in force: the prescription line's newest refusal, else this item's own.
  in_force := CASE WHEN line_prior.kind = 'REFUSE' THEN line_prior.id
                   WHEN prior.kind = 'REFUSE' THEN prior.id END;

  IF NEW.kind = 'SIGN' AND refused THEN
    RAISE EXCEPTION 'a refused review requires an independent override' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'OVERRIDE' AND refused THEN
    IF NEW."actorUserId" IN (SELECT pharmacy_rx_override_barred(NEW."organizationId", NEW."reviewItemId")) OR
       COALESCE(NEW.reason, '') !~ '[^[:space:]]' THEN
      RAISE EXCEPTION 'a refusal override requires a different pharmacist and a reason' USING ERRCODE = '23514';
    END IF;
    IF NEW."overturnedRefusalId" IS DISTINCT FROM in_force THEN
      RAISE EXCEPTION 'a refusal override must name the refusal in force on the prescription line' USING ERRCODE = '23514';
    END IF;
    NEW."overrideSignedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  ELSIF NEW."overrideSignedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'only an override of a refusal can carry an override signature' USING ERRCODE = '23514';
  ELSIF NEW."overturnedRefusalId" IS NOT NULL THEN
    RAISE EXCEPTION 'no refusal is in force for this override to overturn' USING ERRCODE = '23514';
  END IF;

  -- CURRENT_TIMESTAMP is the transaction start, which can precede a decision
  -- committed while waiting for the locks. Keep the append order at ms precision
  -- across every review item of the prescription line.
  IF NEW.kind IN ('SIGN', 'REFUSE') OR NEW."overrideSignedAt" IS NOT NULL THEN
    NEW."createdAt" := greatest(
      clock_timestamp() AT TIME ZONE 'UTC',
      prior."createdAt" + interval '1 millisecond',
      line_prior."createdAt" + interval '1 millisecond'
    );
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER pharmacy_rx_latest_gating_decision
BEFORE INSERT ON pharmacy_pharmacist_review_decisions
FOR EACH ROW EXECUTE FUNCTION pharmacy_rx_guard_gating_decision();

COMMIT;
