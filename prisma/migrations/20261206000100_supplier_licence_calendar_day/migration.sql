BEGIN;
SET LOCAL lock_timeout = '5s';

-- PUR-01 backstop: a supplier licence is a pair of calendar dates (stored as UTC
-- midnight), valid from the whole of its issue day through the whole of its expiry day on
-- the organisation's wall clock. The previous body compared the expiry instant with the
-- current instant, so a licence was refused from the shop's morning on its last valid day
-- and the issue date was never read. This matches the application gate.
CREATE OR REPLACE FUNCTION pharmacy_supplier_has_current_licence(p_organization_id text, p_supplier_id text)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE zone text; today date;
BEGIN
  SELECT COALESCE(NULLIF("timezone", ''), 'UTC') INTO zone
    FROM "organizations" WHERE "id" = p_organization_id;
  zone := COALESCE(zone, 'UTC');
  BEGIN
    today := (CURRENT_TIMESTAMP AT TIME ZONE zone)::date;
  EXCEPTION WHEN invalid_parameter_value THEN
    today := (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date;
  END;
  RETURN EXISTS (
    SELECT 1 FROM "pharmacy_supplier_licences" l
     WHERE l."organizationId" = p_organization_id AND l."supplierId" = p_supplier_id
       AND l."verifiedAt" IS NOT NULL
       AND l."issuedAt"::date <= today
       AND l."expiresAt"::date >= today
       AND NOT EXISTS (
         SELECT 1 FROM "pharmacy_supplier_licences" s
          WHERE s."organizationId" = l."organizationId" AND s."supersedesId" = l."id"
       )
  );
END $$;

COMMIT;
