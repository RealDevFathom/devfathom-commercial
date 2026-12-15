-- Lead's read-only check. Run in an authorized tenant-scoped session on a
-- read replica with normal RLS and all relevant branches visible. Keep the
-- counts and batch IDs in the owner's environment. A zero covers only the visible scope.
-- No stock correction is part of this report. Obtain the owner's approval
-- separately for any proposed intervention.
BEGIN READ ONLY;

WITH confirmed AS (
  SELECT i.id, i."organizationId", i."createdAt", i."matchDetails",
         CASE
           WHEN i."matchDetails" ? 'batchesNamed' THEN
             CASE i."matchDetails"->'batchesNamed' WHEN 'false'::jsonb THEN true WHEN 'true'::jsonb THEN false END
           WHEN i."recallPayload"->>'kind' = 'RECALL'
             AND COALESCE(i."recallPayload"->'batchNumbersUnresolved', 'false'::jsonb) = 'false'::jsonb THEN
             CASE WHEN NOT (i."recallPayload" ? 'batchNumbers') THEN true
                  WHEN jsonb_typeof(i."recallPayload"->'batchNumbers') = 'array' THEN
                    i."recallPayload"->'batchNumbers' = '[]'::jsonb END
         END AS all_batches
  FROM pharmacy_drap_ingests i
  JOIN pharmacy_recall_notices n
    ON n."organizationId" = i."organizationId" AND n.id = i."recallNoticeId"
  WHERE i."organizationId" = current_setting('app.current_organization_id')
    AND i.kind = 'RECALL' AND i."reviewStatus" = 'CONFIRMED'
    AND i."matchStatus" = 'MATCHED' AND n.status = 'OPEN'
), gap_batches AS (
  SELECT c.id AS ingest_id, b.id AS batch_id, b."organizationId"
  FROM confirmed c
  JOIN pharmacy_manufacturing_batches b
    ON b."organizationId" = c."organizationId"
   AND b."medicineId" = c."matchDetails"->>'medicineId'
  JOIN pharmacy_medicines med
    ON med."organizationId" = b."organizationId" AND med.id = b."medicineId" AND med.saleable
  CROSS JOIN LATERAL (
    -- The immutable posting time is distinct from the supplier's arrival
    -- date, which can be backdated. Ignore lots that were only booked.
    SELECT min(m."createdAt") AS first_posted
    FROM pharmacy_inventory_lots l
    JOIN pharmacy_stock_movements m
      ON m."organizationId" = l."organizationId" AND m."inventoryLotId" = l.id
    WHERE l."organizationId" = b."organizationId" AND l."manufacturingBatchId" = b.id
      AND m.kind IN ('RECEIPT','OPENING') AND m."quantityUnits" > 0
  ) receipt
  WHERE c.all_batches
    AND NOT ((c."matchDetails"->'batchIds') ? b.id)
    AND receipt.first_posted >= c."createdAt"
    AND b.state = 'ACTIVE' AND (b."expiresAt" IS NULL OR b."expiresAt" > timezone('UTC', now()))
), sellable AS (
  SELECT DISTINCT g.ingest_id, g.batch_id
  FROM gap_batches g
  JOIN pharmacy_inventory_lots l
    ON l."organizationId" = g."organizationId" AND l."manufacturingBatchId" = g.batch_id
  JOIN pharmacy_stock_balances b
    ON b."organizationId" = l."organizationId" AND b."branchId" = l."branchId"
   AND b."inventoryLotId" = l.id
  WHERE l."receivedAt" <= timezone('UTC', now()) AND b.disposition = 'AVAILABLE'
    -- Same online availability deductions as the sale allocator on develop.
    -- Offline cash selling is disabled in this release.
    AND b."onHandUnits" > COALESCE((
      SELECT sum(c."reservedUnits") FROM pharmacy_supplier_claims c
      WHERE c."organizationId" = b."organizationId" AND c."branchId" = b."branchId"
        AND c."inventoryLotId" = b."inventoryLotId" AND c.status = 'RESERVED'
    ), 0) + COALESCE((
      SELECT sum(r."reservedUnits") FROM pharmacy_restock_reservations r
      WHERE r."organizationId" = b."organizationId" AND r."branchId" = b."branchId"
        AND r."inventoryLotId" = b."inventoryLotId" AND r."stockLocationId" = b."stockLocationId"
        AND r.status = 'RESERVED'
    ), 0)
)
SELECT count(DISTINCT ingest_id)::int AS affected_open_recalls,
       count(DISTINCT batch_id)::int AS sellable_gap_batches,
       COALESCE(array_agg(DISTINCT batch_id ORDER BY batch_id), ARRAY[]::text[]) AS sellable_gap_batch_ids,
       (SELECT count(*)::int FROM confirmed
        WHERE all_batches IS NULL) AS open_recalls_with_unknown_scope
FROM sellable;

ROLLBACK;
