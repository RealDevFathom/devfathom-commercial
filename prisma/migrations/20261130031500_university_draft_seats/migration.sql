BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE university_application_drafts ADD COLUMN IF NOT EXISTS category_id text;

COMMIT;
