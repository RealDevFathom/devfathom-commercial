BEGIN;
SET LOCAL lock_timeout = '5s';

-- The term name already on a section remains its public academic identifier.
-- Imported history may predate this calendar. Such sections cannot accept new signups.
CREATE TABLE IF NOT EXISTS university_terms (
  organization_id text NOT NULL REFERENCES organizations(id),
  term text NOT NULL CHECK (length(btrim(term)) BETWEEN 1 AND 100),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  register_from date NOT NULL,
  register_until date NOT NULL,
  drop_until date NOT NULL,
  max_credits integer NOT NULL CHECK(max_credits BETWEEN 1 AND 200),
  closed_at timestamptz,
  closed_by text,
  PRIMARY KEY(organization_id,term),
  CHECK(starts_on<=ends_on AND register_from<=register_until AND register_until<=drop_until AND drop_until<=ends_on),
  CHECK ((closed_at IS NULL)=(closed_by IS NULL)),
  FOREIGN KEY(organization_id,closed_by) REFERENCES users("organizationId",id)
);

CREATE TABLE IF NOT EXISTS university_section_meetings (
  organization_id text NOT NULL, section_id text NOT NULL,
  room text NOT NULL CHECK (btrim(room)<>''),
  weekday integer NOT NULL CHECK(weekday BETWEEN 1 AND 7),
  start_minute integer NOT NULL CHECK(start_minute BETWEEN 0 AND 1439),
  end_minute integer NOT NULL CHECK(end_minute>start_minute AND end_minute<=1440),
  PRIMARY KEY(organization_id,section_id,weekday,start_minute),
  FOREIGN KEY(organization_id,section_id) REFERENCES university_sections(organization_id,id)
);
CREATE OR REPLACE VIEW university_meetings WITH (security_invoker=true) AS
  SELECT organization_id,id AS section_id,room,weekday,start_minute,end_minute FROM university_sections
  UNION ALL
  SELECT organization_id,section_id,room,weekday,start_minute,end_minute FROM university_section_meetings;

CREATE TABLE IF NOT EXISTS university_class_attendance (
  organization_id text NOT NULL, enrollment_id text NOT NULL,
  class_date date NOT NULL, start_minute integer NOT NULL CHECK(start_minute BETWEEN 0 AND 1439),
  status text NOT NULL CHECK(status IN ('PRESENT','ABSENT','EXCUSED','LATE')),
  marked_by text NOT NULL, marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,enrollment_id,class_date,start_minute),
  FOREIGN KEY(organization_id,enrollment_id) REFERENCES university_enrollments(organization_id,id),
  FOREIGN KEY(organization_id,marked_by) REFERENCES users("organizationId",id)
);
CREATE TABLE IF NOT EXISTS university_assessments (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text,
  section_id text NOT NULL, label text NOT NULL CHECK(btrim(label)<>''),
  weight integer NOT NULL CHECK(weight BETWEEN 1 AND 100),
  maximum integer NOT NULL CHECK(maximum BETWEEN 1 AND 10000),
  PRIMARY KEY(organization_id,id), UNIQUE(organization_id,section_id,label),
  FOREIGN KEY(organization_id,section_id) REFERENCES university_sections(organization_id,id)
);
CREATE TABLE IF NOT EXISTS university_scores (
  organization_id text NOT NULL, enrollment_id text NOT NULL, assessment_id text NOT NULL,
  score integer NOT NULL CHECK(score>=0), marked_by text NOT NULL, marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,enrollment_id,assessment_id),
  FOREIGN KEY(organization_id,assessment_id) REFERENCES university_assessments(organization_id,id),
  FOREIGN KEY(organization_id,enrollment_id) REFERENCES university_enrollments(organization_id,id),
  FOREIGN KEY(organization_id,marked_by) REFERENCES users("organizationId",id)
);
CREATE TABLE IF NOT EXISTS university_exam_seats (
  organization_id text NOT NULL, exam_id text NOT NULL, person_id text NOT NULL,
  seat_number integer NOT NULL CHECK(seat_number>0), assigned_by text NOT NULL,
  PRIMARY KEY(organization_id,exam_id,person_id), UNIQUE(organization_id,exam_id,seat_number),
  FOREIGN KEY(organization_id,person_id) REFERENCES university_people(organization_id,id),
  FOREIGN KEY(organization_id,exam_id) REFERENCES university_exam_sittings(organization_id,id),
  FOREIGN KEY(organization_id,assigned_by) REFERENCES users("organizationId",id)
);
DO $scope$
DECLARE link record;
BEGIN
  FOR link IN SELECT * FROM (VALUES
    ('university_terms',NULL,NULL),
    ('university_section_meetings','section_id','university_sections'),
    ('university_class_attendance','enrollment_id','university_enrollments'),
    ('university_assessments','section_id','university_sections'),
    ('university_scores','enrollment_id','university_enrollments'),
    ('university_exam_seats','exam_id','university_exam_sittings')
  ) AS edges(child,source_column,parent) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',link.child);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',link.child);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', link.child);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (organization_id=NULLIF(current_setting(''app.current_organization_id'',true),'''')) WITH CHECK (organization_id=NULLIF(current_setting(''app.current_organization_id'',true),''''))',link.child);
    IF link.parent IS NOT NULL THEN
      EXECUTE format('DROP POLICY IF EXISTS staff_records ON %I',link.child);
      EXECUTE format('CREATE POLICY staff_records ON %I AS RESTRICTIVE USING (
        current_setting(''app.university_staff_scope'',true) IS DISTINCT FROM ''bounded'' OR
        EXISTS (SELECT FROM %I parent WHERE parent.organization_id=%I.organization_id AND parent.id=%I.%I))',
        link.child,link.parent,link.child,link.child,link.source_column);
    END IF;
  END LOOP;
END $scope$;

-- Registration and promotion call this after locking the person. Only enrolled
-- places count toward the cap. Check every pair of slots even across overlapping terms.
CREATE OR REPLACE FUNCTION university_conflict_free_program(tenant text, learner text, target university_sections)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT sp.id FROM university_student_programs sp
  JOIN university_terms t ON t.organization_id=sp.organization_id AND t.term=target.term
  JOIN university_courses c ON c.organization_id=sp.organization_id AND c.id=target.course_id
  WHERE sp.organization_id=tenant AND sp.person_id=learner AND sp.intake_id=target.intake_id AND sp.status='ACTIVE'
    AND t.closed_at IS NULL AND (now() AT TIME ZONE 'Asia/Karachi')::date BETWEEN t.register_from AND t.register_until
    AND c.credits + (
      SELECT coalesce(sum(other_course.credits),0) FROM university_enrollments e
      JOIN university_sections other ON (other.organization_id,other.id)=(e.organization_id,e.section_id)
      JOIN university_courses other_course ON (other_course.organization_id,other_course.id)=(other.organization_id,other.course_id)
      WHERE e.organization_id=tenant AND e.person_id=learner AND e.status='ENROLLED' AND other.id<>target.id AND other.term=target.term
    ) <= t.max_credits
    AND NOT EXISTS (
      SELECT 1 FROM university_enrollments e
      JOIN university_sections other ON (other.organization_id,other.id)=(e.organization_id,e.section_id)
      JOIN university_terms ot ON (ot.organization_id,ot.term)=(other.organization_id,other.term)
      WHERE e.organization_id=tenant AND e.person_id=learner AND e.status='ENROLLED' AND other.id<>target.id
        AND ot.starts_on<=t.ends_on AND ot.ends_on>=t.starts_on
        AND (other.course_id=target.course_id OR EXISTS (
          SELECT FROM university_meetings a JOIN university_meetings b ON b.organization_id=a.organization_id AND b.weekday=a.weekday
          WHERE a.organization_id=tenant AND a.section_id=target.id AND b.section_id=other.id
            AND a.start_minute<b.end_minute AND b.start_minute<a.end_minute
        ))
    )
$$;

-- A draft result is a single rounded weighted sum. Published grades remain
-- immutable. A later appeal produces a separate, independently approved revision.
CREATE OR REPLACE VIEW university_gradebook WITH (security_invoker=true) AS
  SELECT e.organization_id, e.id AS enrollment_id, count(*)::int AS components,
    count(sc.score)::int AS marked, sum(a.weight)::int AS total_weight,
    CASE WHEN count(sc.score)=count(*) AND sum(a.weight)=100
      THEN round(sum(a.weight::numeric * sc.score / a.maximum))::int END AS mark,
    jsonb_agg(jsonb_build_object('assessment',a.label,'score',sc.score,'maximum',a.maximum,'weight',a.weight) ORDER BY a.label) AS breakdown
  FROM university_enrollments e
  JOIN university_assessments a ON (a.organization_id,a.section_id)=(e.organization_id,e.section_id)
  LEFT JOIN university_scores sc ON (sc.organization_id,sc.enrollment_id,sc.assessment_id)=(e.organization_id,e.id,a.id)
  WHERE e.status='ENROLLED' GROUP BY e.organization_id,e.id;

COMMIT;
