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
