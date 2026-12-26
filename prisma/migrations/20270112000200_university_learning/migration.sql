BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS university_learning_items (
  organization_id text NOT NULL,
  id text NOT NULL DEFAULT gen_random_uuid()::text,
  section_id text NOT NULL,
  created_by text NOT NULL,
  request_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('LESSON','ASSIGNMENT')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 12000),
  due_at timestamptz,
  published_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (organization_id,id),
  UNIQUE (organization_id,section_id,created_by,request_key),
  UNIQUE (organization_id,section_id,id,kind),
  CHECK ((kind='ASSIGNMENT')=(due_at IS NOT NULL)),
  CHECK (published_at IS NULL OR due_at IS NULL OR due_at>published_at),
  FOREIGN KEY (organization_id,section_id) REFERENCES university_sections(organization_id,id),
  FOREIGN KEY (organization_id,created_by) REFERENCES users("organizationId",id)
);

-- A submission belongs to an assignment and a registration in the same section.
CREATE TABLE IF NOT EXISTS university_learning_submissions (
  organization_id text NOT NULL,
  id text NOT NULL DEFAULT gen_random_uuid()::text,
  section_id text NOT NULL,
  item_id text NOT NULL,
  kind text NOT NULL DEFAULT 'ASSIGNMENT' CHECK (kind='ASSIGNMENT'),
  person_id text NOT NULL,
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 12000),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  first_submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  feedback text CHECK (length(btrim(feedback)) BETWEEN 1 AND 4000),
  reviewed_at timestamptz,
  reviewed_by text,
  PRIMARY KEY (organization_id,id),
  UNIQUE (organization_id,item_id,person_id),
  CHECK ((feedback IS NULL)=(reviewed_at IS NULL) AND (feedback IS NULL)=(reviewed_by IS NULL)),
  FOREIGN KEY (organization_id,section_id,item_id,kind)
    REFERENCES university_learning_items(organization_id,section_id,id,kind),
  FOREIGN KEY (organization_id,person_id,section_id)
    REFERENCES university_enrollments(organization_id,person_id,section_id),
  FOREIGN KEY (organization_id,reviewed_by) REFERENCES users("organizationId",id)
);
CREATE INDEX IF NOT EXISTS university_learning_review_queue
  ON university_learning_submissions (organization_id,item_id,first_submitted_at,id);

DO $scope$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['university_learning_items','university_learning_submissions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I',tab);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I
      USING (organization_id=NULLIF(current_setting(''app.current_organization_id'',true),''''))
      WITH CHECK (organization_id=NULLIF(current_setting(''app.current_organization_id'',true),''''))',tab);
    EXECUTE format('DROP POLICY IF EXISTS staff_records ON %I',tab);
    EXECUTE format('CREATE POLICY staff_records ON %I AS RESTRICTIVE USING (
      current_setting(''app.university_staff_scope'',true) IS DISTINCT FROM ''bounded'' OR
      EXISTS (SELECT FROM university_sections s WHERE (s.organization_id,s.id)=(%I.organization_id,%I.section_id)))',
      tab,tab,tab);
  END LOOP;
END $scope$;

COMMIT;
