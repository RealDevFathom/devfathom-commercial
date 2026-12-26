BEGIN;
SET LOCAL lock_timeout = '5s';

-- Snapshot the applicant's own values on first assessment. Earlier assessments
-- overwrote the original evidence, so they cannot be backfilled reliably.
ALTER TABLE university_applications
  ADD COLUMN IF NOT EXISTS submitted_qualification text,
  ADD COLUMN IF NOT EXISTS submitted_equivalence_reference text;

COMMIT;
