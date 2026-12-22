BEGIN;
SET LOCAL lock_timeout = '5s';

-- DEV-1071: one definition of "awaiting pharmacist review" for the dashboard approvals tile and
-- the owner command centre. A review no pharmacist has decided yet is waiting. A refusal in
-- force (on this item, or on its prescription line from any bill) is waiting for an override
-- only while its sale line is still on a live bill: not removed (moved to a void record), not
-- completed or voided. A signature or a signed override is not waiting.
CREATE OR REPLACE FUNCTION pharmacy_rx_review_pending(org_id text, item_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT NOT EXISTS (SELECT 1 FROM pharmacy_rx_latest_gate(org_id, item_id))
      OR (
        (
          EXISTS (SELECT 1 FROM pharmacy_rx_latest_gate(org_id, item_id) own WHERE own.kind = 'REFUSE')
          OR EXISTS (
            SELECT 1 FROM pharmacy_pharmacist_review_items item
            CROSS JOIN LATERAL pharmacy_rx_line_latest_gate(org_id, item."prescriptionLineId") line_latest
             WHERE item."organizationId" = org_id AND item.id = item_id AND line_latest.kind = 'REFUSE'
          )
        )
        AND EXISTS (
          SELECT 1 FROM pharmacy_pharmacist_review_items item
            JOIN pharmacy_sale_lines line
              ON line."organizationId" = item."organizationId" AND line.id = item."saleLineId"
            JOIN pharmacy_sales sale
              ON sale."organizationId" = line."organizationId" AND sale.id = line."saleId"
           WHERE item."organizationId" = org_id AND item.id = item_id
             AND sale.status IN ('OPEN', 'HELD')
        )
      )
$$;

COMMIT;
