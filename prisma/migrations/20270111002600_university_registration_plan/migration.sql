BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep the same eligibility query under the caller's RLS context. A static
-- PL/pgSQL statement reuses the expanded meeting and scope plan per connection.
-- Scope generic planning to this function so other statements keep their defaults.
CREATE OR REPLACE FUNCTION university_conflict_free_program(tenant text, learner text, target university_sections)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER
SET plan_cache_mode = force_generic_plan AS $$
DECLARE program_id text;
BEGIN
  SELECT sp.id INTO program_id FROM university_student_programs sp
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
    );
  RETURN program_id;
END;
$$;

COMMIT;
