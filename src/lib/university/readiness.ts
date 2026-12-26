import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/** The console and tenant checklist share one live query. Return no learner data. */
export async function universityReadiness(db: ScopedDb, org: string) {
  const [facts] = await db.$queryRaw<
    {
      campus: boolean;
      registrar: boolean;
      program: boolean;
      intake: boolean;
      finance: boolean;
    }[]
  >`SELECT
    EXISTS (SELECT 1 FROM university_campuses WHERE organization_id=${org} AND trim(recognition_ref)<>'') campus,
    EXISTS (SELECT 1 FROM university_staff_scopes s JOIN users u ON (u."organizationId",u.id)=(s.organization_id,s.user_id)
      JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
      WHERE s.organization_id=${org} AND s.level='INSTITUTION' AND u.status='ACTIVE' AND r.key='university-registrar' AND r."isSystem") registrar,
    EXISTS (SELECT 1 FROM university_programs WHERE organization_id=${org} AND valid_to >= (now() at time zone 'Asia/Karachi')::date) program,
    EXISTS (SELECT 1 FROM university_intakes WHERE organization_id=${org} AND status IN ('APPROVED','CLOSED')) intake,
    EXISTS (SELECT 1 FROM university_fee_collection_accounts WHERE organization_id=${org}) finance`;
  const steps = [
    {
      label: 'Assign an institution-wide registrar',
      office: 'scopes',
      ready: facts.registrar,
      required: true,
    },
    {
      label: 'Register a recognized campus',
      office: 'admissions',
      ready: facts.campus,
      required: true,
    },
    {
      label: 'Register a program and its accreditation',
      office: 'admissions',
      ready: facts.program,
    },
    { label: 'Approve an intake and curriculum', office: 'admissions', ready: facts.intake },
    { label: 'Set a fee collection account', office: 'finance', ready: facts.finance },
  ];
  return { steps, blocking: steps.filter((s) => s.required && !s.ready).map((s) => s.label) };
}

/** Optional setup signals for administrators. These describe records in this institution.
 * They never authorize an action or block the platform's activation checklist. */
export async function universityModuleSetup(db: ScopedDb, org: string) {
  const [facts] = await db.$queryRaw<
    { enrolled: boolean; teaching: boolean; published: boolean; financeTeam: boolean }[]
  >`WITH staff AS (
      SELECT u.id, r.key, s.level, s.campus_id, s.unit_id
      FROM university_staff_scopes s
      JOIN users u ON (u."organizationId",u.id)=(s.organization_id,s.user_id)
      JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
      WHERE s.organization_id=${org} AND u.status='ACTIVE' AND r."isSystem"
        AND r.key IN ('university-instructor','university-bursar','university-finance-approver')
    ), teaching AS (
      SELECT s.organization_id,s.id,s.intake_id FROM university_sections s
      JOIN university_terms t USING (organization_id,term)
      JOIN university_intakes i ON (i.organization_id,i.id)=(s.organization_id,s.intake_id)
      JOIN university_programs p ON (p.organization_id,p.id)=(i.organization_id,i.program_id)
      JOIN staff a ON a.id=s.instructor_id AND a.key='university-instructor'
      WHERE s.organization_id=${org} AND t.closed_at IS NULL
        AND t.ends_on >= (now() AT TIME ZONE 'Asia/Karachi')::date
        AND (a.level='INSTITUTION' OR (a.campus_id=p.campus_id AND
          (a.level='CAMPUS' OR a.unit_id=p.unit_id OR EXISTS (
             SELECT FROM university_units u WHERE u.organization_id=${org}
              AND u.id=p.unit_id AND u.parent_id=a.unit_id))))
    )
    SELECT EXISTS (SELECT FROM university_enrollments e JOIN teaching s
      ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
      JOIN university_student_programs p ON (p.organization_id,p.intake_id,p.person_id)=(s.organization_id,s.intake_id,e.person_id)
      WHERE e.organization_id=${org} AND p.status='ACTIVE' AND e.status='ENROLLED') enrolled,
    EXISTS (SELECT FROM teaching) teaching,
    EXISTS (SELECT FROM university_learning_items i JOIN teaching t ON t.id=i.section_id
      WHERE i.organization_id=${org} AND i.published_at IS NOT NULL) published,
    (SELECT count(DISTINCT key)=2 FROM staff WHERE level='INSTITUTION'
      AND key IN ('university-bursar','university-finance-approver')) AS "financeTeam"`;
  return [
    {
      label: 'Assign a current or upcoming section to an instructor with matching staff coverage',
      office: 'academics',
      ready: facts.teaching,
    },
    {
      label: 'Enroll a student in a current or upcoming section with an assigned instructor',
      office: 'academics',
      ready: facts.enrolled,
    },
    {
      label: 'Have the assigned instructor publish a lesson or assignment',
      office: 'academics',
      ready: facts.published,
    },
    {
      label: 'Assign an institution-wide bursar and finance approver',
      office: 'scopes',
      requiresOffice: 'finance',
      ready: facts.financeTeam,
    },
  ];
}

/** An operational handover. Identity evidence, credentials and confidential cases
 * are excluded. Restorations require the database backup and its encryption keys. */
export async function universityExport(db: ScopedDb, org: string) {
  const campuses = await db.universityCampus.findMany({ where: { organizationId: org } });
  const programs = await db.universityProgram.findMany({ where: { organizationId: org } });
  const intakes = await db.universityIntake.findMany({ where: { organizationId: org } });
  const registrations = await db.universityStudentProgram.findMany({
    where: { organizationId: org },
  });
  const sections = await db.universitySection.findMany({ where: { organizationId: org } });
  const enrollments = await db.universityEnrollment.findMany({ where: { organizationId: org } });
  const grades = await db.universityGrade.findMany({
    where: { organizationId: org, status: 'PUBLISHED' },
  });
  const awards = await db.universityAward.findMany({ where: { organizationId: org } });
  const balances =
    await db.$queryRaw`SELECT person_id, debit_account, credit_account, sum(university_finance_entries.amount_paisa)::text AS amount_paisa
    FROM university_finance_entries JOIN university_challans USING (organization_id,reference) WHERE organization_id=${org} GROUP BY person_id,debit_account,credit_account`;
  return {
    campuses,
    programs,
    intakes,
    registrations,
    sections,
    enrollments,
    grades,
    awards,
    balances,
  };
}
