-- DEV-1069. Bind one authorized branch ($1) and a UTC start/end ($2, $3).
-- The caller supplies the tenant through its existing scoped, read-only transaction.
WITH windowed AS (
  SELECT r.id, r."createdAt", l."saleId", r."saleLineId",
         (v."prescriptionLineId" IS DISTINCT FROM r."prescriptionLineId"
          OR COALESCE(l."prescriptionLineId", fill."prescriptionLineId") IS DISTINCT FROM r."prescriptionLineId"
          OR rx."presentationId" IS DISTINCT FROM r."prescribedPresentationId") AS "lineMismatch",
         lag(r."createdAt") OVER (
           PARTITION BY r."actorUserId", r."suppliedPresentationId", r."equivalenceBasis",
                        r."jurisdictionRuleRef", r."patientCommunication"
           ORDER BY r."createdAt", r.id
         ) AS "previousMatchAt"
  FROM pharmacy_substitution_records r
  JOIN pharmacy_sale_lines l
    ON (l."organizationId", l.id) = (r."organizationId", r."saleLineId")
  LEFT JOIN pharmacy_prescription_fills fill
    ON l."prescriptionLineId" IS NULL AND fill."organizationId" = l."organizationId"
   AND fill."idempotencyKey" = 'controlled:' || l.id
  LEFT JOIN pharmacy_pharmacist_review_items v
    ON (v."organizationId", v."saleLineId") = (r."organizationId", r."saleLineId")
  LEFT JOIN pharmacy_prescription_lines rx
    ON (rx."organizationId", rx.id) = (r."organizationId", r."prescriptionLineId")
  WHERE r."organizationId" = current_setting('app.current_organization_id', true)
    AND l."branchId" = $1
    AND r."createdAt" >= $2::timestamp - interval '15 minutes'
    AND r."createdAt" < $3::timestamp
), candidates AS (
  SELECT id, "saleId", "saleLineId", "createdAt", "lineMismatch",
         COALESCE("createdAt" - "previousMatchAt" <= interval '15 minutes', false) AS "repeatedEvidence"
  FROM windowed
  WHERE "createdAt" >= $2::timestamp
)
SELECT id, "saleId", "saleLineId", "lineMismatch", "repeatedEvidence"
FROM candidates
WHERE "lineMismatch" OR "repeatedEvidence"
ORDER BY "createdAt", id;
