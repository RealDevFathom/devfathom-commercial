BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION revoke_closed_pharmacy_branch_portal_access()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  revoked_at timestamp := statement_timestamp() AT TIME ZONE 'UTC';
  prior_branch text := current_setting('app.current_branch_id', true);
BEGIN
  -- The branch update has already passed RLS. Scope the writes to that branch.
  PERFORM set_config('app.current_branch_id', NEW.id, true);
  UPDATE pharmacy_customer_portal_links
  SET "revokedAt" = revoked_at, "otpHash" = NULL, "otpExpiresAt" = NULL
  WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW.id
    AND "revokedAt" IS NULL;

  UPDATE pharmacy_customer_portal_sessions
  SET "revokedAt" = revoked_at
  WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW.id
    AND "revokedAt" IS NULL;

  PERFORM set_config('app.current_branch_id', COALESCE(prior_branch, ''), true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS revoke_closed_pharmacy_branch_portal_access ON pharmacy_branches;
CREATE TRIGGER revoke_closed_pharmacy_branch_portal_access
AFTER UPDATE OF active ON pharmacy_branches
FOR EACH ROW WHEN (OLD.active AND NOT NEW.active)
EXECUTE FUNCTION revoke_closed_pharmacy_branch_portal_access();

CREATE OR REPLACE FUNCTION guard_pharmacy_portal_link_issuance()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  branch_active boolean;
BEGIN
  -- Serialize issuance with a change to the branch's active flag.
  SELECT active INTO branch_active FROM pharmacy_branches
  WHERE "organizationId" = NEW."organizationId" AND id = NEW."branchId"
  FOR SHARE;

  IF branch_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Portal links require an active branch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_pharmacy_portal_link_issuance ON pharmacy_customer_portal_links;
CREATE TRIGGER guard_pharmacy_portal_link_issuance
BEFORE INSERT ON pharmacy_customer_portal_links
FOR EACH ROW EXECUTE FUNCTION guard_pharmacy_portal_link_issuance();

-- Existing credentials of branches that are already inactive must not return
-- on reactivation. The migration owner is still subject to forced RLS.
SELECT set_config('app.is_platform_admin', 'true', true);

UPDATE pharmacy_customer_portal_links AS link
SET "revokedAt" = transaction_timestamp() AT TIME ZONE 'UTC',
    "otpHash" = NULL, "otpExpiresAt" = NULL
FROM pharmacy_branches AS branch
WHERE branch."organizationId" = link."organizationId" AND branch.id = link."branchId"
  AND NOT branch.active AND link."revokedAt" IS NULL;

UPDATE pharmacy_customer_portal_sessions AS session
SET "revokedAt" = transaction_timestamp() AT TIME ZONE 'UTC'
FROM pharmacy_branches AS branch
WHERE branch."organizationId" = session."organizationId" AND branch.id = session."branchId"
  AND NOT branch.active AND session."revokedAt" IS NULL;

COMMIT;
