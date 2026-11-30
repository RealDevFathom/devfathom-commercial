BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS pharmacy_late_sale_acknowledgements (
  "organizationId" text NOT NULL DEFAULT current_setting('app.current_organization_id', true),
  "branchId" text NOT NULL,
  "saleLineId" text NOT NULL,
  "acknowledgedByUserId" text NOT NULL,
  "auditLogId" text NOT NULL UNIQUE,
  "acknowledgedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","saleLineId"),
  FOREIGN KEY ("organizationId","branchId","saleLineId") REFERENCES pharmacy_sale_lines ("organizationId","branchId",id) ON DELETE RESTRICT
);
ALTER TABLE pharmacy_late_sale_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_late_sale_acknowledgements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch ON pharmacy_late_sale_acknowledgements;
CREATE POLICY tenant_branch ON pharmacy_late_sale_acknowledgements
USING ("organizationId"=NULLIF(current_setting('app.current_organization_id',true),'') AND
  (NULLIF(current_setting('app.current_branch_id',true),'') IS NULL OR "branchId"=current_setting('app.current_branch_id',true)))
WITH CHECK ("organizationId"=NULLIF(current_setting('app.current_organization_id',true),'') AND
  (NULLIF(current_setting('app.current_branch_id',true),'') IS NULL OR "branchId"=current_setting('app.current_branch_id',true)));

CREATE OR REPLACE FUNCTION pharmacy_check_late_sale_acknowledgement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pharmacy_controlled_register_entries r JOIN audit_logs a
      ON a."organizationId"=r."organizationId" AND a.id=NEW."auditLogId"
    WHERE r."lateSaleLineId"=NEW."saleLineId" AND r."organizationId"=NEW."organizationId" AND r."branchId"=NEW."branchId"
      AND a.action='pharmacySafety.acknowledgeLateSale' AND a.outcome='SUCCESS' AND a.xmin=pg_current_xact_id()::xid
      AND a."actorId"=NEW."acknowledgedByUserId" AND a."targetType"='PharmacySaleLine' AND a."targetId"=NEW."saleLineId"
      AND a.metadata->>'branchId'=NEW."branchId"
  ) THEN RAISE EXCEPTION 'Late sale acknowledgement requires its register entry and matching audit' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pharmacy_ack_late_sale ON pharmacy_late_sale_acknowledgements;
CREATE TRIGGER pharmacy_ack_late_sale BEFORE INSERT ON pharmacy_late_sale_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION pharmacy_check_late_sale_acknowledgement();
DROP TRIGGER IF EXISTS pharmacy_ack_late_sale_immutable ON pharmacy_late_sale_acknowledgements;
CREATE TRIGGER pharmacy_ack_late_sale_immutable BEFORE UPDATE OR DELETE ON pharmacy_late_sale_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION pharmacy_reject_append_only_change();
COMMIT;
