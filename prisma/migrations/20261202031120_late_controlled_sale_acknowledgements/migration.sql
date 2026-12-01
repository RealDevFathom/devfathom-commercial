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

-- Both the register and its write triggers consult the same live branch and permission rows.
CREATE OR REPLACE FUNCTION pharmacy_can_review_controlled_sale(org text, branch text, actor text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT EXISTS (
    SELECT 1 FROM users u
    JOIN pharmacy_branch_assignments ba ON ba."organizationId"=u."organizationId" AND ba."userId"=u.id
    JOIN pharmacy_branches b ON b."organizationId"=ba."organizationId" AND b.id=ba."branchId"
    LEFT JOIN organization_roles r ON r."organizationId"=u."organizationId" AND r.id=u."organizationRoleId"
    CROSS JOIN LATERAL (
      SELECT
        bool_or(effect='ALLOW' AND capability='pharmacy:safety') AS safety,
        bool_or(effect='ALLOW' AND capability='pharmacy:dispense') AS dispense,
        bool_or(effect='DENY' AND capability IN ('*','pharmacy:*','pharmacy:safety')) AS deny_safety,
        bool_or(effect='DENY' AND capability IN ('*','pharmacy:*','pharmacy:dispense')) AS deny_dispense
      FROM (
        SELECT capability,effect FROM organization_role_permissions WHERE "organizationRoleId"=r.id
        UNION ALL
        SELECT capability,effect FROM user_permission_overrides WHERE "userId"=u.id AND "organizationId"=org
          AND ("expiresAt" IS NULL OR "expiresAt">CURRENT_TIMESTAMP)
      ) permissions
    ) grants
    WHERE u.id=actor AND u."organizationId"=org AND u.status='ACTIVE' AND b.id=branch AND ba.active AND b.active
      AND grants.safety AND NOT grants.deny_safety
      AND ((r."isSystem" AND r.key IN ('admin','owner','owner-operator')) OR (grants.dispense AND NOT grants.deny_dispense))
  )
$$;

CREATE OR REPLACE FUNCTION pharmacy_check_late_sale_acknowledgement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."acknowledgedByUserId" IS DISTINCT FROM NULLIF(current_setting('app.current_user_id',true),'')
    OR NOT pharmacy_can_review_controlled_sale(NEW."organizationId",NEW."branchId",NEW."acknowledgedByUserId")
    OR EXISTS (SELECT 1 FROM pharmacy_controlled_register_entries r
      WHERE (r."organizationId",r."branchId",r."lateSaleLineId") =
        (NEW."organizationId",NEW."branchId",NEW."saleLineId")
        AND NEW."acknowledgedByUserId" IN (r."recordedByUserId",r."witnessedByUserId"))
  THEN RAISE EXCEPTION 'Independent controlled sale reviewer required' USING ERRCODE='42501'; END IF;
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
