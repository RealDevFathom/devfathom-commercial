BEGIN;
SET LOCAL lock_timeout = '5s';

-- Discovery contains no session name, phone, routing key or credentials. The send still
-- checks the live session under its tenant's existing forced row-security policy.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS "pharmacyWahaConnected" boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION pharmacy_sync_waha_connected() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE organizations SET "pharmacyWahaConnected" = false
      WHERE id = OLD."organizationId" AND "pharmacyWahaConnected";
  ELSE
    UPDATE organizations SET "pharmacyWahaConnected" = (NEW.status = 'WORKING')
      WHERE id = NEW."organizationId" AND "pharmacyWahaConnected" IS DISTINCT FROM (NEW.status = 'WORKING');
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS pharmacy_sync_waha_connected ON pharmacy_waha_sessions;
CREATE TRIGGER pharmacy_sync_waha_connected AFTER INSERT OR UPDATE OF status OR DELETE
ON pharmacy_waha_sessions FOR EACH ROW EXECUTE FUNCTION pharmacy_sync_waha_connected();

DO $$
DECLARE
  tenant text;
BEGIN
  PERFORM set_config('app.is_platform_admin', 'true', true);
  FOR tenant IN SELECT id FROM organizations WHERE vertical='PHARMACY' LOOP
    PERFORM set_config('app.current_organization_id', tenant, true);
    UPDATE organizations SET "pharmacyWahaConnected" = EXISTS (
      SELECT 1 FROM pharmacy_waha_sessions WHERE "organizationId"=tenant AND status='WORKING'
    ) WHERE id=tenant;
  END LOOP;
END;
$$;

CREATE INDEX IF NOT EXISTS organizations_waha_connected_idx ON organizations (id)
  WHERE "pharmacyWahaConnected" AND vertical='PHARMACY' AND NOT "isDemo";
COMMIT;
