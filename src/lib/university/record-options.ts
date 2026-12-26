import 'server-only';
import { Prisma } from '@/generated/prisma/client';
import type { UniversityContext } from './office-types';
import { searchPrivateCases } from './community';
import { receiptKey } from './register';

export type RecordOption = { value: string; label: string };
export async function findRecordOptions(
  ctx: UniversityContext,
  source: string,
  query: string
): Promise<RecordOption[]> {
  const needle = query.trim().slice(0, 120);
  if (needle.length < 2) return [];
  if (source === 'privateCase') return searchPrivateCases(ctx, needle);
  if (source === 'receipt') {
    const receipts = await ctx.db.$queryRaw<
      { provider: string; transaction_id: string; label: string }[]
    >`SELECT provider,transaction_id,concat_ws(' · ',provider,transaction_id,value_date) AS label
      FROM university_bank_receipts WHERE organization_id=${ctx.organizationId}
      AND strpos(lower(concat_ws(' · ',provider,transaction_id,value_date)),lower(${needle}))>0
      ORDER BY provider,transaction_id LIMIT 30`;
    return receipts.map(({ provider, transaction_id, label }) => ({
      value: receiptKey(provider, transaction_id),
      label,
    }));
  }
  const instructor = ctx.roleKey === 'university-instructor';
  const sources: Record<string, Prisma.Sql> = {
    borrowedBook: Prisma.sql`SELECT t.organization_id,t.barcode AS value,concat_ws(' · ',t.title,t.barcode) AS label FROM university_library_loans t WHERE t.returned_at IS NULL`,
    campus: Prisma.sql`SELECT t.organization_id, t.id AS value, t.name AS label
      FROM university_campuses t`,
    program: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.code,t.name) AS label
      FROM university_programs t`,
    unit: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.name,t.level) AS label
      FROM university_units t`,
    intake: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.label,t.curriculum_version) AS label
      FROM university_intakes t`,
    course: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.code,t.name) AS label
      FROM university_courses t`,
    seatCategory: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',i.label,t.label) AS label
      FROM university_seat_categories t
      JOIN university_intakes i ON (i.organization_id,i.id)=(t.organization_id,t.intake_id)`,
    merit: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',i.label,'Version ' || t.version,t.published_at::date) AS label
      FROM university_merit_lists t
      JOIN university_intakes i ON (i.organization_id,i.id)=(t.organization_id,t.intake_id)`,
    facilities: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.location,t.description) AS label
      FROM university_facilities_cases t`,
    procurement: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.reference,t.description) AS label
      FROM university_procurement_requests t`,
    resource: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.code,t.label) AS label
      FROM university_service_resources t`,
    appointment: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.reference,t.position) AS label
      FROM university_staff_appointments t`,
    grant: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.code,t.title) AS label
      FROM university_research_grants t`,
    plan: Prisma.sql`SELECT t.organization_id, t.id AS value, t.name AS label
      FROM university_dining_plans t`,
    thesis: Prisma.sql`SELECT t.organization_id, t.id AS value, t.title AS label
      FROM university_research_cases t`,
    verification: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.request_reference,t.outcome) AS label
      FROM university_award_verifications t`,
    deliverable: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.title,t.due_on) AS label
      FROM university_grant_deliverables t`,
    snapshot: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.template_reference,t.census_date,'Revision ' || t.revision) AS label
      FROM university_census_snapshots t`,
    batch: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.source_system,t.source_batch,'Revision ' || t.revision) AS label
      FROM university_import_batches t`,
    event: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.kind,t.occurred_at,t.status) AS label
      FROM university_events t`,
    legalHold: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.scope,t.authority_reference) AS label
      FROM university_retention_holds t`,
    policy: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.kind,t.effective_on,t.authority_reference) AS label
      FROM university_retention_policies t`,
    review: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.kind,t.created_at,t.status) AS label
      FROM university_retention_reviews t
      JOIN university_retention_policies p ON (p.organization_id,p.id)=(t.organization_id,t.policy_id)`,
    candidate: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.kind,t.reference_time,t.status) AS label
      FROM university_retention_candidates t
      JOIN university_retention_reviews r ON (r.organization_id,r.id)=(t.organization_id,t.review_id)
      JOIN university_retention_policies p ON (p.organization_id,p.id)=(t.organization_id,r.policy_id)`,
    academicHold: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,sp.roll_number,t.scope,t.placed_at) AS label
      FROM university_academic_holds t
      JOIN university_student_programs sp ON (sp.organization_id,sp.id)=(t.organization_id,t.student_program_id)
      JOIN university_people p ON (p.organization_id,p.id)=(sp.organization_id,sp.person_id)
      WHERE t.released_at IS NULL`,
    leave: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',sp.roll_number,t.leave_reference,t.starts_on) AS label
      FROM university_study_interruptions t
      JOIN university_student_programs sp ON (sp.organization_id,sp.id)=(t.organization_id,t.student_program_id)`,
    accommodation: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',sp.roll_number,t.reviewed_at) AS label
      FROM university_accommodation_cases t
      JOIN university_student_programs sp ON (sp.organization_id,sp.id)=(t.organization_id,t.student_program_id)`,
    faculty: Prisma.sql`SELECT t.organization_id, t.id AS value, t.name AS label
      FROM university_units t
      WHERE t.level='FACULTY'`,
    staff: Prisma.sql`SELECT u."organizationId" AS organization_id,u.id AS value,u.name AS label
      FROM users u
      WHERE u.status='ACTIVE'`,
    instructor: Prisma.sql`SELECT u."organizationId" AS organization_id,u.id AS value,u.name AS label
      FROM users u JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
      WHERE u.status='ACTIVE' AND r.key='university-instructor' AND r."isSystem"`,
    advisor: Prisma.sql`SELECT u."organizationId" AS organization_id,u.id AS value,u.name AS label
      FROM users u JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
      WHERE u.status='ACTIVE' AND r.key='university-advisor' AND r."isSystem"`,
    token: Prisma.sql`SELECT "organizationId" AS organization_id,id AS value,name AS label
      FROM api_tokens`,
    staffScope: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',u.name,t.level,c.name,d.name) AS label
      FROM university_staff_scopes t JOIN users u ON (u."organizationId",u.id)=(t.organization_id,t.user_id)
      LEFT JOIN university_campuses c ON (c.organization_id,c.id)=(t.organization_id,t.campus_id)
      LEFT JOIN university_units d ON (d.organization_id,d.id)=(t.organization_id,t.unit_id)`,
    person: Prisma.sql`SELECT t.organization_id, t.id AS value, coalesce(nullif(t.full_name,''),t.email) AS label
      FROM university_people t
      WHERE ${!instructor} OR EXISTS (SELECT
      FROM university_enrollments e
      JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
      WHERE (e.organization_id,e.person_id)=(t.organization_id,t.id) AND s.instructor_id=${ctx.userId})`,
    academicTerm: Prisma.sql`SELECT t.organization_id,t.term AS value,concat_ws(' · ',t.term,t.starts_on,t.ends_on) AS label FROM university_terms t WHERE t.closed_at IS NULL`,
    assessment: Prisma.sql`SELECT a.organization_id,a.id AS value,concat_ws(' · ',s.term,c.code,s.label,a.label,a.maximum||' points') AS label
      FROM university_assessments a JOIN university_sections s ON (s.organization_id,s.id)=(a.organization_id,a.section_id)
      JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
      WHERE ${!instructor} OR s.instructor_id=${ctx.userId}`,
    section: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.term,t.label,t.room) AS label
      FROM university_sections t
      WHERE ${!instructor} OR t.instructor_id=${ctx.userId}`,
    exam: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.assessment,t.starts_at,t.room) AS label
      FROM university_exam_sittings t
      JOIN university_sections s ON (s.organization_id,s.id)=(t.organization_id,t.section_id)
      WHERE (${!instructor} OR s.instructor_id=${ctx.userId})`,
    enrollment: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,s.label,s.term) AS label
      FROM university_enrollments t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)
      JOIN university_sections s ON (s.organization_id,s.id)=(t.organization_id,t.section_id)
      WHERE (${!instructor} OR s.instructor_id=${ctx.userId})`,
    studentProgram: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,t.roll_number) AS label
      FROM university_student_programs t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)`,
    application: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,i.label,t.status) AS label
      FROM university_applications t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)
      JOIN university_intakes i ON (i.organization_id,i.id)=(t.organization_id,t.intake_id)`,
    allocation: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,r.label,t.starts_on) AS label
      FROM university_service_allocations t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)
      JOIN university_service_resources r ON (r.organization_id,r.id)=(t.organization_id,t.resource_id)`,
    membership: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,
      (SELECT string_agg(sp.roll_number, ', ' ORDER BY sp.roll_number) FROM university_student_programs sp
        WHERE (sp.organization_id,sp.person_id)=(t.organization_id,t.person_id)),r.name,t.starts_on) AS label
      FROM university_dining_memberships t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)
      JOIN university_dining_plans r ON (r.organization_id,r.id)=(t.organization_id,t.plan_id)`,
    document: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,t.label,t.filename) AS label
      FROM university_documents t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)`,
    verificationRequest: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,t.recipient,t.status) AS label
      FROM university_verification_requests t
      JOIN university_people p ON (p.organization_id,p.id)=(t.organization_id,t.person_id)`,
    admissionAppeal: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,t.submitted_at,t.status) AS label
      FROM university_admission_appeals t
      JOIN university_applications a ON (a.organization_id,a.id)=(t.organization_id,t.application_id)
      JOIN university_people p ON (p.organization_id,p.id)=(a.organization_id,a.person_id)`,
    grade: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,s.label,t.status) AS label
      FROM university_grades t
      JOIN university_enrollments e ON (e.organization_id,e.id)=(t.organization_id,t.enrollment_id)
      JOIN university_people p ON (p.organization_id,p.id)=(e.organization_id,e.person_id)
      JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
      WHERE t.status='DRAFT' AND (${!instructor} OR s.instructor_id=${ctx.userId})`,
    gradeAppeal: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',p.full_name,s.label,t.status) AS label
      FROM university_grade_appeals t
      JOIN university_grades g ON (g.organization_id,g.id)=(t.organization_id,t.grade_id)
      JOIN university_enrollments e ON (e.organization_id,e.id)=(g.organization_id,g.enrollment_id)
      JOIN university_people p ON (p.organization_id,p.id)=(e.organization_id,e.person_id)
      JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
      WHERE (${!instructor} OR s.instructor_id=${ctx.userId})`,
    credential: Prisma.sql`SELECT t.organization_id, t.credential_number AS value, t.credential_number AS label
      FROM university_awards t`,
    entry: Prisma.sql`SELECT t.organization_id, t.entry_key AS value, concat_ws(' · ',t.reference,t.kind,t.posting_date) AS label
      FROM university_finance_entries t`,
    challan: Prisma.sql`SELECT t.organization_id, t.reference AS value, concat_ws(' · ',t.reference,t.fee_head) AS label
      FROM university_challans t`,
    refund: Prisma.sql`SELECT t.organization_id, t.id AS value, concat_ws(' · ',t.reference,t.request_date,t.status) AS label
      FROM university_fee_refunds t`,
  };
  const records = sources[source];
  if (!records) return [];
  return ctx.db.$queryRaw<RecordOption[]>(Prisma.sql`
    SELECT value,label FROM (${records}) options WHERE organization_id=${ctx.organizationId}
    AND strpos(lower(label), lower(${needle}))>0 ORDER BY label,value LIMIT 30`);
}
