-- Aggregate only, within the caller's existing row-level security scope.
-- Use the decision in force at completion, even if a later review changed it.
BEGIN TRANSACTION READ ONLY;
SELECT count(DISTINCT (sale."organizationId", sale.id)) AS affected_sales,
       count(*) AS refused_lines
  FROM pharmacy_sales sale
  JOIN pharmacy_sale_lines line ON line."organizationId" = sale."organizationId" AND line."saleId" = sale.id
  JOIN pharmacy_pharmacist_review_items item ON item."organizationId" = line."organizationId" AND item."saleLineId" = line.id
 CROSS JOIN LATERAL (
       SELECT decision.kind FROM pharmacy_pharmacist_review_decisions decision
        WHERE decision."organizationId" = item."organizationId" AND decision."reviewItemId" = item.id
          AND decision."createdAt" <= sale."completedAt"
          AND (decision.kind IN ('SIGN', 'REFUSE') OR decision."overrideSignedAt" IS NOT NULL)
        ORDER BY decision."createdAt" DESC, decision.id DESC
        LIMIT 1
 ) latest
 WHERE sale."completedAt" IS NOT NULL AND latest.kind = 'REFUSE';
COMMIT;
