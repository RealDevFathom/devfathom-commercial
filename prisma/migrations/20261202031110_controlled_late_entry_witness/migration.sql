BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_controlled_register_entries DROP CONSTRAINT IF EXISTS pharmacy_late_sale_fields;
ALTER TABLE pharmacy_controlled_register_entries ADD CONSTRAINT pharmacy_late_sale_fields CHECK (
  ("lateSaleLineId" IS NULL AND "originalSaleAt" IS NULL AND "lateEntryReason" IS NULL)
  OR ("lateSaleLineId" IS NOT NULL AND "originalSaleAt" IS NOT NULL AND "createdAt" >= "originalSaleAt"
    AND "lateEntryReason" IS NOT NULL AND length(btrim("lateEntryReason")) BETWEEN 1 AND 500
    AND "entryKind"='SALE' AND NOT emergency AND (
      ("witnessedByUserId" IS NULL AND "witnessStatement" IS NOT DISTINCT FROM 'No witness: recorded late by one pharmacist')
      OR ("witnessedByUserId" IS NOT NULL AND "witnessedByUserId"<>"recordedByUserId" AND "witnessStatement" IS NULL)))
);

CREATE OR REPLACE FUNCTION pharmacy_check_late_controlled_sale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."entryKind" <> 'SALE' OR NEW.emergency
    OR NULLIF(btrim(NEW."patientAddress"),'') IS NULL OR NOT EXISTS (
      SELECT 1 FROM pharmacy_pharmacist_review_decisions d
      JOIN pharmacy_pharmacist_review_items i ON i.id=d."reviewItemId" AND i."organizationId"=d."organizationId"
      JOIN pharmacy_sale_lines l ON l.id=i."saleLineId" AND l."organizationId"=i."organizationId"
      JOIN pharmacy_branches b ON b.id=l."branchId" AND b."organizationId"=l."organizationId" AND b.active
      JOIN pharmacy_sales s ON s.id=l."saleId" AND s."organizationId"=l."organizationId" AND s."branchId"=l."branchId"
      JOIN pharmacy_sale_line_allocations al ON al."organizationId"=l."organizationId" AND al."saleLineId"=l.id
      JOIN audit_logs a ON a.id=d."selfApprovalAuditId" AND a."organizationId"=d."organizationId"
      JOIN pharmacy_prescription_lines rx ON rx.id=i."prescriptionLineId" AND rx."organizationId"=i."organizationId"
      JOIN pharmacy_prescriptions p ON p.id=rx."prescriptionId" AND p."organizationId"=rx."organizationId"
      WHERE d.id=NEW."signatureRef" AND d."organizationId"=NEW."organizationId"
        AND d.kind='SIGN' AND d."actorUserId"=NEW."recordedByUserId" AND d.reason=NEW."lateEntryReason"
        AND l.id=NEW."lateSaleLineId" AND COALESCE(s."completedAt",l."createdAt")=NEW."originalSaleAt" AND d."signedAt"=NEW."createdAt"
        AND l."prescriptionLineId"=rx.id AND l."prescriptionPatientId"=p."patientId"
        AND al."inventoryLotId"=NEW."inventoryLotId" AND al."canonicalUnits"=NEW."quantityCanonicalUnits"
        AND a.action='pharmacyDispensing.lateControlledReview' AND a.xmin=pg_current_xact_id()::xid
        AND al."stockMovementId"=NEW."stockMovementId" AND l."branchId"=NEW."branchId"
        AND l."medicineId"=NEW."medicineId" AND rx."medicineId"=l."medicineId"
        AND ((NOT b."requireSecondPharmacist" AND NEW."witnessedByUserId" IS NULL AND NOT (a.metadata ? 'witnessId'))
          OR (b."requireSecondPharmacist" AND NEW."witnessedByUserId"<>d."actorUserId"
            AND a.metadata->>'witnessId'=NEW."witnessedByUserId" AND a.metadata->>'witnessApprovalMethod' IN ('PIN','AUTHENTICATOR')))
        AND rx.id=NEW."prescriptionLineId" AND p.id=NEW."prescriptionId"
        AND p."patientId"=NEW."patientId" AND p."prescriberId"=NEW."prescriberId"
      FOR SHARE OF b
    ) THEN
    RAISE EXCEPTION 'controlled register requires its verified self-approval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION pharmacy_require_solo_dispense_register() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line_id text;
BEGIN
  IF NEW."selfApprovalAuditId" IS NULL OR NOT EXISTS (
    SELECT 1 FROM audit_logs WHERE id=NEW."selfApprovalAuditId" AND "organizationId"=NEW."organizationId"
      AND action IN ('pharmacySales.controlledSelfApproval','pharmacyDispensing.lateControlledReview')
  ) THEN RETURN NULL; END IF;
  SELECT "saleLineId" INTO STRICT line_id FROM pharmacy_pharmacist_review_items
    WHERE id=NEW."reviewItemId" AND "organizationId"=NEW."organizationId";
  IF NOT EXISTS (SELECT 1 FROM pharmacy_sale_line_allocations WHERE "organizationId"=NEW."organizationId" AND "saleLineId"=line_id)
    OR EXISTS (
      SELECT 1 FROM pharmacy_sale_line_allocations al WHERE al."organizationId"=NEW."organizationId" AND al."saleLineId"=line_id
        AND NOT EXISTS (SELECT 1 FROM pharmacy_controlled_register_entries r WHERE r."organizationId"=al."organizationId"
          AND r."stockMovementId"=al."stockMovementId" AND r."signatureRef"=NEW.id
          AND (r."witnessStatement"='No witness: dispensed by one pharmacist'
            OR (r."lateSaleLineId"=line_id AND (r."witnessedByUserId" IS NOT NULL OR r."witnessStatement"='No witness: recorded late by one pharmacist'))))
    ) THEN RAISE EXCEPTION 'controlled dispensation requires its full register' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
COMMIT;
