-- Aggregate only, within the caller's existing row-level security scope.
-- Use the decision in force at completion, even if a later review changed it: the line's own
-- review, or (DEV-1071) a refusal of the same prescription line on any other bill or branch.
BEGIN TRANSACTION READ ONLY;
SELECT count(DISTINCT (sale."organizationId", sale.id)) AS affected_sales,
       count(*) AS refused_lines
  FROM pharmacy_sales sale
  JOIN pharmacy_sale_lines line ON line."organizationId" = sale."organizationId" AND line."saleId" = sale.id
  JOIN pharmacy_pharmacist_review_items item ON item."organizationId" = line."organizationId" AND item."saleLineId" = line.id
  LEFT JOIN LATERAL pharmacy_rx_latest_gate(item."organizationId", item.id, sale."completedAt") latest ON true
  LEFT JOIN LATERAL pharmacy_rx_line_latest_gate(item."organizationId", item."prescriptionLineId", sale."completedAt") line_latest ON true
 WHERE sale."completedAt" IS NOT NULL
   AND (latest.kind = 'REFUSE' OR line_latest.kind = 'REFUSE');
COMMIT;
