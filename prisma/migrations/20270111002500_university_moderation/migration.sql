BEGIN;
SET LOCAL lock_timeout = '5s';

-- Publication remains immutable. Each pre-publication return retains the
-- submitted mark, original components, reviewer, reason and timestamp.
ALTER TABLE university_grades
  ADD COLUMN IF NOT EXISTS moderation_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  DROP CONSTRAINT IF EXISTS university_grades_status_check;
ALTER TABLE university_grades ADD CONSTRAINT university_grades_status_check
  CHECK (status IN ('DRAFT','PUBLISHED','RETURNED') AND
    (status <> 'RETURNED' OR (revision=1 AND jsonb_array_length(moderation_history)>0)));

CREATE OR REPLACE FUNCTION university_preserve_moderation_history()
RETURNS trigger LANGUAGE plpgsql AS $guard$
DECLARE entry jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    IF jsonb_array_length(OLD.moderation_history)>0 THEN
      RAISE EXCEPTION 'A moderated grade cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status='DRAFT' AND NEW.status='RETURNED' THEN
    entry:=NEW.moderation_history->-1;
    IF NEW.moderation_history - (-1) IS DISTINCT FROM OLD.moderation_history
      OR entry->>'submittedBy' IS DISTINCT FROM OLD.submitted_by
      OR entry->>'mark' IS DISTINCT FROM OLD.mark::text
      OR coalesce(length(trim(entry->>'reason')),0)=0
      OR entry->>'reviewedBy' IS NULL OR entry->>'reviewedBy'=OLD.submitted_by THEN
      RAISE EXCEPTION 'An independent review is required.';
    END IF;
  ELSIF NEW.moderation_history IS DISTINCT FROM OLD.moderation_history THEN
    RAISE EXCEPTION 'A moderation record cannot be edited.';
  END IF;
  IF OLD.status='RETURNED' AND NEW.status<>'DRAFT' THEN
    RAISE EXCEPTION 'Resubmit the grade for independent review before publication.';
  END IF;
  RETURN NEW;
END $guard$;
CREATE OR REPLACE TRIGGER university_moderation_history BEFORE UPDATE OR DELETE ON university_grades
  FOR EACH ROW EXECUTE FUNCTION university_preserve_moderation_history();
COMMIT;
