BEGIN;
SET LOCAL lock_timeout = '5s';

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'university_procurement_requests'::regclass AND conname = 'university_procurement_grant_fk'
  ) THEN
    ALTER TABLE university_procurement_requests ADD CONSTRAINT university_procurement_grant_fk
      FOREIGN KEY(organization_id,grant_id) REFERENCES university_research_grants(organization_id,id);
  END IF;
END $constraint$;

COMMIT;
