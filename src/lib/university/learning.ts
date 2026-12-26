import 'server-only';
import { z } from 'zod';
import { decideFromRules } from '@/lib/abac/capabilities';
import { recordAudit } from '@/server/audit';
import type { StaffContext } from './access';
import type { UniversityContext } from './office-types';

export type Course = {
  id: string;
  code: string;
  name: string;
  label: string;
  term: string;
  closed: boolean;
};
export type LearningItem = {
  id: string;
  kind: 'LESSON' | 'ASSIGNMENT';
  title: string;
  body: string;
  dueAt: Date | null;
  publishedAt: Date | null;
  revision: number;
};
export type LearningSubmission = {
  id: string;
  body: string;
  revision: number;
  submittedAt: Date;
  feedback: string | null;
  reviewedAt: Date | null;
};
export type CourseWork = LearningItem & { submission: LearningSubmission | null };
export type Review = LearningSubmission & { learner: string };

export class LearningError extends Error {
  constructor(readonly code: 'UNAVAILABLE' | 'INVALID' | 'CLOSED' | 'STALE' | 'LIMIT') {
    super(code);
  }
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes('\0'));
const sectionId = text(128);
const itemId = z.uuid();
const revision = z.int().positive().max(2147483647);
const body = text(12000);
const content = {
  title: text(160),
  body,
  dueAt: z.iso
    .datetime({ local: true, precision: -1 })
    .refine((value) => value.length === 16 && !value.startsWith('0000'))
    .nullable(),
};
const operation = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('draft'),
    sectionId,
    clientRequestKey: z.uuid(),
    kind: z.enum(['LESSON', 'ASSIGNMENT']),
    ...content,
  }),
  z.strictObject({ action: z.literal('edit'), sectionId, itemId, revision, ...content }),
  z.strictObject({ action: z.literal('publish'), sectionId, itemId, revision }),
  z.strictObject({
    action: z.literal('feedback'),
    sectionId,
    submissionId: z.uuid(),
    revision,
    feedback: text(4000),
  }),
]);
const submission = z.strictObject({
  sectionId,
  itemId,
  revision: z.int().min(0).max(2147483647),
  body,
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new LearningError('INVALID');
  return parsed.data;
}

function checkRole(ctx: UniversityContext, role: string) {
  const ent = ctx.entitlements;
  if (
    ctx.admin ||
    ctx.roleKey !== role ||
    ent?.vertical !== 'UNIVERSITY' ||
    ent.organizationId !== ctx.organizationId ||
    !ent.enabledModules.includes('university-core') ||
    !ent.enabledModules.includes('university-academics')
  )
    throw new LearningError('UNAVAILABLE');
}

type Result = { id: string };
async function audited(
  ctx: UniversityContext,
  action: z.infer<typeof operation>['action'] | 'submit',
  result: Result | undefined
): Promise<Result> {
  if (!result) throw new LearningError('STALE');
  // Portal identities are people, not staff users. Never put a person ID into the user FK.
  const learner = action === 'submit';
  await recordAudit(
    {
      organizationId: ctx.organizationId,
      actorType: learner ? 'SYSTEM' : 'USER',
      actorId: learner ? null : ctx.userId,
      actorRole: ctx.roleKey,
      source: 'SYSTEM',
      category: 'university',
      action: 'university.learning.' + action,
      operation: 'EXECUTE',
      outcome: 'SUCCESS',
      targetType: learner || action === 'feedback' ? 'LearningSubmission' : 'LearningItem',
      targetId: result.id,
      metadata: learner ? { personId: ctx.userId } : undefined,
    },
    ctx.db
  );
  return { id: result.id };
}

// Hold the assignment and term stable until the caller's tenant transaction completes.
async function staffCourse(ctx: StaffContext, section: string): Promise<Course> {
  checkRole(ctx, 'university-instructor');
  if (ctx.coverage === 'NONE' || decideFromRules(ctx.rules, 'university:academics') !== true)
    throw new LearningError('UNAVAILABLE');
  const [course] = await ctx.db.$queryRaw<Course[]>`
    SELECT s.id,c.code,c.name,s.label,s.term,t.closed_at IS NOT NULL AS closed
    FROM university_sections s
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    WHERE s.organization_id=${ctx.organizationId} AND s.id=${parse(sectionId, section)}
      AND s.instructor_id=${ctx.userId} FOR SHARE OF s,t`;
  if (!course) throw new LearningError('UNAVAILABLE');
  return course;
}

// Epoch milliseconds retain the same instant with Prisma, pg and PGlite, even
// when the database session and application run in different time zones.
type ItemRow = Omit<LearningItem, 'dueAt' | 'publishedAt'> & {
  dueAt: number | null;
  publishedAt: number | null;
};
type SubmissionRow = Omit<LearningSubmission, 'submittedAt' | 'reviewedAt'> & {
  submittedAt: number;
  reviewedAt: number | null;
};

function material(row: ItemRow): LearningItem {
  return {
    ...row,
    dueAt: row.dueAt === null ? null : new Date(row.dueAt),
    publishedAt: row.publishedAt === null ? null : new Date(row.publishedAt),
  };
}

function submittedWork(row: SubmissionRow): LearningSubmission {
  return {
    ...row,
    submittedAt: new Date(row.submittedAt),
    reviewedAt: row.reviewedAt === null ? null : new Date(row.reviewedAt),
  };
}

export async function readStaffCourse(
  ctx: StaffContext,
  section: string,
  assignmentId?: string,
  page = 1
) {
  const course = await staffCourse(ctx, section);
  const { db, organizationId: org } = ctx;
  const items = await db.$queryRaw<ItemRow[]>`
    SELECT id,kind,title,body,(extract(epoch FROM due_at) * 1000)::float8 AS "dueAt",(extract(epoch FROM published_at) * 1000)::float8 AS "publishedAt",revision
    FROM university_learning_items WHERE organization_id=${org} AND section_id=${course.id}
    ORDER BY created_at DESC,id`;
  let reviews: (SubmissionRow & { learner: string })[] = [];
  if (assignmentId !== undefined) {
    if (
      !items.some((i) => i.id === assignmentId && i.kind === 'ASSIGNMENT' && i.publishedAt !== null)
    )
      throw new LearningError('UNAVAILABLE');
    // Resubmissions update submitted_at, but must not move a learner between pages.
    const offset = (parse(z.int().min(1).max(100000), page) - 1) * 25;
    reviews = await db.$queryRaw<typeof reviews>`
      SELECT w.id,w.body,w.revision,(extract(epoch FROM w.submitted_at) * 1000)::float8 AS "submittedAt",w.feedback,(extract(epoch FROM w.reviewed_at) * 1000)::float8 AS "reviewedAt",p.full_name AS learner
      FROM university_learning_submissions w
      JOIN university_people p ON (p.organization_id,p.id)=(w.organization_id,w.person_id)
      JOIN university_enrollments e ON (e.organization_id,e.person_id,e.section_id)=(w.organization_id,w.person_id,w.section_id)
      JOIN university_sections s ON (s.organization_id,s.id)=(w.organization_id,w.section_id)
      JOIN university_student_programs sp ON (sp.organization_id,sp.person_id,sp.intake_id)=(s.organization_id,w.person_id,s.intake_id)
      WHERE w.organization_id=${org} AND w.section_id=${course.id} AND w.item_id=${assignmentId}
        AND e.status='ENROLLED' AND sp.status='ACTIVE'
      ORDER BY w.first_submitted_at,w.id LIMIT 26 OFFSET ${offset}`;
  }
  return {
    course,
    items: items.map(material),
    reviews: reviews
      .slice(0, 25)
      .map(({ learner, ...row }): Review => ({ learner, ...submittedWork(row) })),
    more: reviews.length > 25,
  };
}

export async function writeStaffCourse(ctx: StaffContext, input: unknown): Promise<Result> {
  const d = parse(operation, input);
  const { db, organizationId: org, userId } = ctx;
  const course = await staffCourse(ctx, d.sectionId);
  if (course.closed) throw new LearningError('CLOSED');
  if ((d.action === 'draft' || d.action === 'edit') && d.dueAt !== null) {
    const [deadline] = await db.$queryRaw<{ future: boolean }[]>`
      SELECT (${d.dueAt}::timestamp AT TIME ZONE 'Asia/Karachi') > statement_timestamp() AS future`;
    if (!deadline.future) throw new LearningError('INVALID');
  }
  if (d.action === 'feedback') {
    const [row] = await db.$queryRaw<Result[]>`
      UPDATE university_learning_submissions w
      SET feedback=${d.feedback},reviewed_by=${userId},reviewed_at=clock_timestamp(),revision=w.revision+1
      FROM university_learning_items a
      WHERE w.organization_id=${org} AND w.section_id=${course.id} AND w.id=${d.submissionId}
        AND (a.organization_id,a.section_id,a.id)=(w.organization_id,w.section_id,w.item_id)
        AND a.published_at IS NOT NULL AND w.revision=${d.revision} AND w.feedback IS NULL
        AND EXISTS (
          SELECT FROM university_enrollments e
          JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
          JOIN university_student_programs sp ON (sp.organization_id,sp.person_id,sp.intake_id)=(s.organization_id,e.person_id,s.intake_id)
          WHERE (e.organization_id,e.person_id,e.section_id)=(w.organization_id,w.person_id,w.section_id)
            AND e.status='ENROLLED' AND sp.status='ACTIVE' FOR SHARE OF e,sp)
      RETURNING w.id`;
    return audited(ctx, d.action, row);
  }
  if (d.action === 'draft') {
    if ((d.kind === 'ASSIGNMENT') !== (d.dueAt !== null)) throw new LearningError('INVALID');
    // Serialize the capacity check and retries for this section only.
    await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['learning', org, course.id])},0))`;
    const [prior] = await db.$queryRaw<{ id: string; same: boolean }[]>`
      SELECT id,kind=${d.kind} AND title=${d.title} AND body=${d.body}
        AND due_at IS NOT DISTINCT FROM (${d.dueAt}::timestamp AT TIME ZONE 'Asia/Karachi') AS same
      FROM university_learning_items WHERE organization_id=${org} AND section_id=${course.id}
        AND created_by=${userId} AND request_key=${d.clientRequestKey}::uuid`;
    if (prior) {
      if (!prior.same) throw new LearningError('STALE');
      return { id: prior.id };
    }
    const [row] = await db.$queryRaw<Result[]>`
      INSERT INTO university_learning_items (organization_id,section_id,created_by,request_key,kind,title,body,due_at)
      SELECT ${org},${course.id},${userId},${d.clientRequestKey}::uuid,${d.kind},${d.title},${d.body},
        ${d.dueAt}::timestamp AT TIME ZONE 'Asia/Karachi'
      WHERE (SELECT count(*) FROM university_learning_items WHERE organization_id=${org} AND section_id=${course.id})<100
      RETURNING id`;
    if (!row) throw new LearningError('LIMIT');
    return audited(ctx, d.action, row);
  }
  const [item] = await db.$queryRaw<{ kind: string; published: boolean; revision: number }[]>`
    SELECT kind,published_at IS NOT NULL AS published,revision FROM university_learning_items
    WHERE organization_id=${org} AND section_id=${course.id} AND id=${d.itemId} FOR UPDATE`;
  if (!item) throw new LearningError('UNAVAILABLE');
  if (item.published || item.revision !== d.revision) throw new LearningError('STALE');
  if (d.action === 'edit') {
    if ((item.kind === 'ASSIGNMENT') !== (d.dueAt !== null)) throw new LearningError('INVALID');
    const [row] = await db.$queryRaw<Result[]>`
      UPDATE university_learning_items SET title=${d.title},body=${d.body},
        due_at=${d.dueAt}::timestamp AT TIME ZONE 'Asia/Karachi', revision=revision+1
      WHERE organization_id=${org} AND section_id=${course.id} AND id=${d.itemId}
        AND published_at IS NULL AND revision=${d.revision} RETURNING id`;
    return audited(ctx, d.action, row);
  }
  const [row] = await db.$queryRaw<Result[]>`
    UPDATE university_learning_items SET published_at=statement_timestamp(),revision=revision+1
    WHERE organization_id=${org} AND section_id=${course.id} AND id=${d.itemId}
      AND published_at IS NULL AND revision=${d.revision} AND (due_at IS NULL OR due_at>statement_timestamp())
    RETURNING id`;
  if (!row) throw new LearningError('INVALID');
  return audited(ctx, d.action, row);
}

async function registrations(ctx: UniversityContext, section: string | null): Promise<Course[]> {
  checkRole(ctx, 'university-learner');
  return ctx.db.$queryRaw<Course[]>`
    SELECT s.id,c.code,c.name,s.label,s.term,t.closed_at IS NOT NULL AS closed
    FROM university_enrollments e
    JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    JOIN university_student_programs sp ON (sp.organization_id,sp.person_id,sp.intake_id)=(s.organization_id,e.person_id,s.intake_id)
    WHERE e.organization_id=${ctx.organizationId} AND e.person_id=${ctx.userId}
      AND e.status='ENROLLED' AND sp.status='ACTIVE' AND (${section}::text IS NULL OR s.id=${section})
    ORDER BY t.closed_at IS NOT NULL,t.starts_on DESC,c.code,s.label,s.id FOR SHARE OF s,t,e,sp`;
}

export function readLearnerCourses(ctx: UniversityContext) {
  return registrations(ctx, null);
}

async function enrolledCourse(ctx: UniversityContext, section: string) {
  const [course] = await registrations(ctx, parse(sectionId, section));
  if (!course) throw new LearningError('UNAVAILABLE');
  return course;
}

export async function readLearnerCourse(ctx: UniversityContext, section: string) {
  const course = await enrolledCourse(ctx, section);
  const { db, organizationId: org, userId } = ctx;
  const items = await db.$queryRaw<ItemRow[]>`
    SELECT id,kind,title,body,(extract(epoch FROM due_at) * 1000)::float8 AS "dueAt",(extract(epoch FROM published_at) * 1000)::float8 AS "publishedAt",revision
    FROM university_learning_items
    WHERE organization_id=${org} AND section_id=${course.id} AND published_at IS NOT NULL
    ORDER BY published_at DESC,id`;
  const work = await db.$queryRaw<(SubmissionRow & { item_id: string })[]>`
    SELECT w.item_id,w.id,w.body,w.revision,(extract(epoch FROM w.submitted_at) * 1000)::float8 AS "submittedAt",w.feedback,(extract(epoch FROM w.reviewed_at) * 1000)::float8 AS "reviewedAt"
    FROM university_learning_submissions w
    JOIN university_learning_items a ON (a.organization_id,a.section_id,a.id)=(w.organization_id,w.section_id,w.item_id)
    WHERE w.organization_id=${org} AND w.section_id=${course.id} AND w.person_id=${userId}
      AND a.published_at IS NOT NULL`;
  const byItem = new Map(
    work.map(({ item_id, ...submission }) => [item_id, submittedWork(submission)])
  );
  return {
    course,
    items: items.map((item): CourseWork => ({
      ...material(item),
      submission: byItem.get(item.id) ?? null,
    })),
  };
}

export async function submitCourseWork(ctx: UniversityContext, input: unknown): Promise<Result> {
  const d = parse(submission, input);
  const { db, organizationId: org, userId } = ctx;
  const course = await enrolledCourse(ctx, d.sectionId);
  if (course.closed) throw new LearningError('CLOSED');
  // Serialize first attempts even when there is no submission row to lock yet.
  await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['submission', org, d.itemId, userId])},0))`;
  const [work] = await db.$queryRaw<
    { id: string; revision: number; same: boolean; reviewed: boolean }[]
  >`
    SELECT id,revision,body=${d.body} AS same,reviewed_at IS NOT NULL AS reviewed
    FROM university_learning_submissions
    WHERE organization_id=${org} AND section_id=${course.id} AND item_id=${d.itemId} AND person_id=${userId}
    FOR UPDATE`;
  const [assignment] = await db.$queryRaw<{ open: boolean }[]>`
    SELECT due_at>statement_timestamp() AS open FROM university_learning_items
    WHERE organization_id=${org} AND section_id=${course.id} AND id=${d.itemId}
      AND published_at IS NOT NULL AND kind='ASSIGNMENT'`;
  if (!assignment) throw new LearningError('UNAVAILABLE');
  if (work && work.revision === d.revision + 1 && work.same && !work.reviewed)
    return { id: work.id };
  if (!assignment.open || work?.reviewed) throw new LearningError('CLOSED');
  if ((work?.revision ?? 0) !== d.revision) throw new LearningError('STALE');
  if (work?.same) return { id: work.id };
  // The database clock after lock acquisition governs both the deadline and the recorded instant.
  const [row] = await db.$queryRaw<Result[]>`
    INSERT INTO university_learning_submissions (organization_id,section_id,item_id,person_id,body,submitted_at)
    SELECT a.organization_id,a.section_id,a.id,${userId},${d.body},statement_timestamp()
    FROM university_learning_items a
    WHERE a.organization_id=${org} AND a.section_id=${course.id} AND a.id=${d.itemId}
      AND a.kind='ASSIGNMENT' AND a.published_at IS NOT NULL AND a.due_at>statement_timestamp()
    ON CONFLICT (organization_id,item_id,person_id) DO UPDATE
      SET body=excluded.body, submitted_at=excluded.submitted_at,revision=university_learning_submissions.revision+1
      WHERE university_learning_submissions.feedback IS NULL AND university_learning_submissions.revision=${d.revision}
    RETURNING id`;
  if (!row) throw new LearningError('CLOSED');
  return audited(ctx, 'submit', row);
}
