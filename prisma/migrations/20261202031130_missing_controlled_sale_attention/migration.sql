BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS pharmacy_missing_controlled_sale_reviews (
  "organizationId" text NOT NULL DEFAULT current_setting('app.current_organization_id',true),
  "branchId" text NOT NULL,
  "saleLineId" text NOT NULL,
  "reviewedByUserId" text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  "auditLogId" text NOT NULL UNIQUE,
  "reviewedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","saleLineId"),
  FOREIGN KEY ("organizationId","branchId","saleLineId") REFERENCES pharmacy_sale_lines ("organizationId","branchId",id) ON DELETE RESTRICT
);
ALTER TABLE pharmacy_missing_controlled_sale_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_missing_controlled_sale_reviews FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch ON pharmacy_missing_controlled_sale_reviews;
CREATE POLICY tenant_branch ON pharmacy_missing_controlled_sale_reviews
USING ("organizationId"=NULLIF(current_setting('app.current_organization_id',true),'') AND
  (NULLIF(current_setting('app.current_branch_id',true),'') IS NULL OR "branchId"=current_setting('app.current_branch_id',true)));

-- Use the reader's tenant and branch RLS, including when aggregating the whole organization.
-- A sale-time register row can link by its original allocated movement without a saved Rx line.
CREATE OR REPLACE VIEW pharmacy_missing_controlled_sales
WITH (security_invoker = true, security_barrier = true) AS
SELECT l."organizationId", l."branchId", l.id AS "saleLineId", s."receiptNumber", s."completedAt", m."productName"
  FROM pharmacy_sale_lines l
  JOIN pharmacy_sales s ON (s."organizationId", s."branchId", s.id) = (l."organizationId", l."branchId", l."saleId")
  JOIN pharmacy_medicines m ON (m."organizationId", m.id) = (l."organizationId", l."medicineId")
 WHERE l."organizationId" = current_setting('app.current_organization_id', true)
   AND NOT EXISTS (
     SELECT 1 FROM pharmacy_missing_controlled_sale_reviews review
      WHERE (review."organizationId",review."branchId",review."saleLineId")=(l."organizationId",l."branchId",l.id)
   )
   AND m.controlled AND s.status = 'COMPLETED' AND s."completedAt" IS NOT NULL
   AND l."prescriptionLineId" IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM pharmacy_sale_line_allocations a
       JOIN pharmacy_controlled_register_entries r
         ON (r."organizationId", r."branchId", r."stockMovementId") = (a."organizationId", a."branchId", a."stockMovementId")
      WHERE (a."organizationId", a."branchId", a."saleLineId") = (l."organizationId", l."branchId", l.id)
        AND r."entryKind" = 'SALE'
   )
   AND NOT EXISTS (
     SELECT 1 FROM pharmacy_controlled_register_entries r
      WHERE (r."organizationId", r."branchId", r."lateSaleLineId") = (l."organizationId", l."branchId", l.id)
   );

-- A sale may be opened by one member, its line added by another and completed by a third:
-- each of them is a seller of that line.
CREATE OR REPLACE FUNCTION pharmacy_is_controlled_sale_seller(org text, branch text, line text, actor text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT EXISTS (
    SELECT 1 FROM pharmacy_sale_lines l
    JOIN pharmacy_sales s ON (s."organizationId",s."branchId",s.id)=(l."organizationId",l."branchId",l."saleId")
    WHERE (l."organizationId",l."branchId",l.id)=(org,branch,line)
      AND (s."createdByUserId"=actor OR EXISTS (
        SELECT 1 FROM pharmacy_sale_events e
         WHERE (e."organizationId",e."branchId",e."saleId")=(org,branch,s.id)
           AND e."actorId"=actor
           AND (e.kind='COMPLETED' OR (e.kind='LINE_ADDED' AND e.payload->>'saleLineId'=l.id))))
  )
$$;

CREATE OR REPLACE FUNCTION pharmacy_check_missing_controlled_sale_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."reviewedByUserId" IS DISTINCT FROM NULLIF(current_setting('app.current_user_id',true),'')
    OR NOT pharmacy_can_review_controlled_sale(NEW."organizationId",NEW."branchId",NEW."reviewedByUserId")
    OR pharmacy_is_controlled_sale_seller(NEW."organizationId",NEW."branchId",NEW."saleLineId",NEW."reviewedByUserId")
    OR NOT EXISTS (SELECT 1 FROM pharmacy_missing_controlled_sales m
      JOIN audit_logs a ON a."organizationId"=m."organizationId" AND a.id=NEW."auditLogId"
      WHERE (m."organizationId",m."branchId",m."saleLineId")=(NEW."organizationId",NEW."branchId",NEW."saleLineId")
        AND a.xmin=pg_current_xact_id()::xid AND a.action='pharmacySafety.reviewMissingControlledSale'
        AND a.outcome='SUCCESS' AND a."actorId"=NEW."reviewedByUserId" AND a."targetType"='PharmacySaleLine'
        AND a."targetId"=NEW."saleLineId" AND a.metadata->>'branchId'=NEW."branchId" AND a.metadata->>'reason'=NEW.reason)
  THEN RAISE EXCEPTION 'Missing sale review requires an eligible reviewer, outstanding sale and matching audit' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS check_review ON pharmacy_missing_controlled_sale_reviews;
CREATE TRIGGER check_review BEFORE INSERT ON pharmacy_missing_controlled_sale_reviews
  FOR EACH ROW EXECUTE FUNCTION pharmacy_check_missing_controlled_sale_review();
DROP TRIGGER IF EXISTS immutable_review ON pharmacy_missing_controlled_sale_reviews;
CREATE TRIGGER immutable_review BEFORE UPDATE OR DELETE ON pharmacy_missing_controlled_sale_reviews
  FOR EACH ROW EXECUTE FUNCTION pharmacy_reject_append_only_change();

COMMIT;
