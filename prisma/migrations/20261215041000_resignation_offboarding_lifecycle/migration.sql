BEGIN;

-- Only a new HR approval arms a schedule. A legacy approval is not evidence
-- that a person still works under the original employment agreement.
ALTER TABLE "resignations"
  ADD COLUMN IF NOT EXISTS "offboardingDueAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "offboardedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "resignations_due_offboarding_idx"
  ON "resignations" ("offboardingDueAt", "id")
  WHERE "offboardingDueAt" IS NOT NULL AND "offboardedAt" IS NULL AND status = 'APPROVED';

-- A manual exit supersedes future approvals, including when a member is
-- subsequently reactivated. This applies to every writer, including SCIM.
CREATE OR REPLACE FUNCTION cancel_resignation_schedule_on_exit()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "resignations"
  SET "offboardingDueAt" = NULL, "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "organizationId" = NEW."organizationId" AND "userId" = NEW.id
    AND "offboardingDueAt" IS NOT NULL AND "offboardedAt" IS NULL;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS cancel_resignation_schedule_on_exit ON "users";
CREATE TRIGGER cancel_resignation_schedule_on_exit AFTER UPDATE OF status ON "users"
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('INACTIVE', 'INVITED'))
  EXECUTE FUNCTION cancel_resignation_schedule_on_exit();

COMMIT;
