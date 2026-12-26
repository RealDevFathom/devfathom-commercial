import type { UniversityContext } from './office-types';
export const officePageSize = 25;
export const queues: Record<string, string[]> = {
  admissions: [
    'SUBMITTED',
    'ASSESSED',
    'OFFERED',
    'ACCEPTED',
    'MATRICULATED',
    'DECLINED',
    'REJECTED',
  ],
  academics: ['ENROLLED', 'WAITLISTED', 'WITHDRAWN'],
  finance: ['UNMATCHED', 'REQUESTED'],
};
/** Use the same evidence in the recent register, search and review queues.
 * Reopening an appeal resets assessed_at, but leaves the last school mark. */
export function readApplications(
  ctx: UniversityContext,
  search?: { needle: string; queue: string; offset: number }
) {
  const { needle = '', queue = '', offset = 0 } = search ?? {};
  return ctx.db.$queryRaw<Record<string, unknown>[]>`
    SELECT 'Application' AS record,a.id,a.person_id,p.full_name,a.intake_id,i.label AS intake,
      a.category_id,a.status,a.offered_list_id,a.offered_rank,a.merit_score::float8,
      CASE WHEN a.school_percent IS NULL AND a.assessed_at IS NULL THEN a.qualification
           ELSE a.submitted_qualification END AS submitted_qualification,
      CASE WHEN a.school_percent IS NULL AND a.assessed_at IS NULL THEN a.equivalence_reference
           ELSE a.submitted_equivalence_reference END AS submitted_equivalence_reference,
      CASE WHEN a.school_percent IS NOT NULL OR a.assessed_at IS NOT NULL THEN a.qualification END AS reviewed_qualification,
      CASE WHEN a.school_percent IS NOT NULL OR a.assessed_at IS NOT NULL THEN a.equivalence_reference END AS reviewed_equivalence_reference,
      a.submitted_at,a.assessed_at,a.decision_reason
    FROM university_applications a
    JOIN university_people p ON (p.organization_id,p.id)=(a.organization_id,a.person_id)
    JOIN university_intakes i ON (i.organization_id,i.id)=(a.organization_id,a.intake_id)
    WHERE a.organization_id=${ctx.organizationId} AND (${queue}='' OR a.status=${queue})
      AND (${needle}='' OR p.id=${needle} OR a.id=${needle} OR starts_with(lower(p.email),${needle})
        OR NOT EXISTS (SELECT FROM regexp_split_to_table(${needle}, '[[:space:]]+') word
          WHERE strpos(lower(coalesce(p.full_name,'')),word)=0))
    ORDER BY CASE WHEN ${!search} THEN a.submitted_at END DESC,a.submitted_at,a.id
    LIMIT ${search ? officePageSize + 1 : 50} OFFSET ${offset}`;
}
/** Scope and authorize in the caller's office transaction. One extra result
 * determines whether another page exists, without counting the whole register. */
export async function lookupUniversityRecords(
  ctx: UniversityContext,
  office: string,
  query: string,
  queue = '',
  page = 1
) {
  const needle = query.trim().slice(0, 120).toLowerCase();
  if (!queue && needle.length < 2) return [];
  const limit = officePageSize + 1,
    offset = (page - 1) * officePageSize;
  if (office === 'admissions') return readApplications(ctx, { needle, queue, offset });
  if (office === 'academics')
    return ctx.db.$queryRaw<Record<string, unknown>[]>`
    SELECT 'Enrollment' AS record,e.id, p.id AS person_id, p.full_name, s.id AS section_id, s.label AS section,s.term,e.status,e.queued_at,
       (SELECT jsonb_agg(jsonb_build_object('revision',revision,'mark',mark,'status',status) ORDER BY revision) FROM university_grades g
         WHERE g.organization_id=e.organization_id AND g.enrollment_id=e.id) grade_history
      FROM university_enrollments e JOIN university_people p ON(p.organization_id,p.id)=(e.organization_id,e.person_id)
      JOIN university_sections s ON(s.organization_id,s.id)=(e.organization_id,e.section_id)
     WHERE e.organization_id=${ctx.organizationId} AND (${ctx.roleKey !== 'university-instructor'} OR s.instructor_id=${ctx.userId})
       AND (${queue}='' OR e.status=${queue})
       AND (${needle}='' OR starts_with(lower(s.label),${needle}) OR p.id=${needle} OR e.id=${needle} OR s.id=${needle}
         OR NOT EXISTS (SELECT FROM regexp_split_to_table(${needle}, '[[:space:]]+') word
           WHERE strpos(lower(coalesce(p.full_name,'')),word)=0))
     ORDER BY e.queued_at,e.id LIMIT ${limit} OFFSET ${offset}`;
  if (office === 'finance') {
    if (queue === 'UNMATCHED')
      return ctx.db.$queryRaw<Record<string, unknown>[]>`
       SELECT 'Bank receipt' AS category,transaction_id,provider,supplied_reference,paid_paisa,value_date,status,exception FROM university_bank_receipts
       WHERE organization_id=${ctx.organizationId} AND status='UNMATCHED' AND (strpos(lower(supplied_reference),${needle}) > 0 OR strpos(lower(transaction_id),${needle}) > 0 OR strpos(lower(provider),${needle}) > 0)
       ORDER BY value_date,provider,transaction_id LIMIT ${limit} OFFSET ${offset}`;
    if (queue === 'REQUESTED')
      return ctx.db.$queryRaw<Record<string, unknown>[]>`
       SELECT 'Refund' AS category,id,reference,request_date,amount_paisa,status FROM university_fee_refunds
       WHERE organization_id=${ctx.organizationId} AND status='REQUESTED' AND strpos(lower(reference),${needle}) > 0
       ORDER BY request_date,id LIMIT ${limit} OFFSET ${offset}`;
    return ctx.db.$queryRaw<Record<string, unknown>[]>`
    SELECT 'Challan' AS category,c.reference, c.person_id, p.full_name, c.fee_head, c.amount_paisa, c.due_date,
       (SELECT jsonb_agg(jsonb_build_object('kind',kind,'date',posting_date,'amount_paisa',amount_paisa) ORDER BY posting_date,entry_key)
        FROM university_finance_entries e WHERE (e.organization_id,e.reference)=(c.organization_id,c.reference)) AS posting_history
      FROM university_challans c JOIN university_people p ON(p.organization_id,p.id)=(c.organization_id,c.person_id)
     WHERE c.organization_id=${ctx.organizationId} AND (strpos(lower(p.full_name),${needle}) > 0 OR strpos(lower(c.reference),${needle}) > 0 OR p.id=${needle})
     ORDER BY p.full_name,c.reference LIMIT ${limit} OFFSET ${offset}`;
  }
  return [];
}
