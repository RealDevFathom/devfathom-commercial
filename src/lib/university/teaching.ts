import 'server-only';
import { z } from 'zod';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  officeRoleAllowed,
  type UniversityAction,
  type UniversityContext,
  type UniversityField,
} from './office-types';

type Input = Record<string, string>;
type Row = Record<string, unknown>;
const registrar = ['university-registrar'];
const examiners = [...registrar, 'university-examinations-officer'];
const faculty = ['university-instructor', ...examiners];
const word = z.string().trim().min(1).max(100);
const number = (max: number, min = 1) =>
  z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().min(min).max(max));
const day = z.iso.date();
const field = (name: string, label: string, type: UniversityField['type'] = 'text') => ({
  name,
  label,
  required: true,
  type,
});
const enrollment = field('enrollmentId', 'Enrollment ID');
const section = field('sectionId', 'Section ID');

function first<T>(rows: T[], message: string) {
  if (!rows.length) throw new Error(message);
  return rows[0];
}

async function lock(ctx: UniversityContext, roles: string[]) {
  if (!officeRoleAllowed(ctx, roles)) throw new Error('This operation requires a teaching role.');
  await ctx.db
    .$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('university-academics:'||${ctx.organizationId},0))`;
}

async function createTerm(ctx: UniversityContext, input: Input) {
  const t = z
    .object({
      term: word,
      starts: day,
      ends: day,
      registerFrom: day,
      registerUntil: day,
      dropUntil: day,
      credits: number(200),
    })
    .safeParse(input);
  if (!t.success)
    throw new Error('Enter calendar dates, a term name and a credit limit from 1 to 200.');
  const data = t.data;
  if (
    data.starts > data.ends ||
    data.registerFrom > data.registerUntil ||
    data.registerUntil > data.dropUntil ||
    data.dropUntil > data.ends
  )
    throw new Error(
      'Registration must end by the drop deadline, and the drop deadline must fall on or before the term ends.'
    );
  await lock(ctx, registrar);
  return first(
    await ctx.db.$queryRaw<Row[]>`
    INSERT INTO university_terms(organization_id,term,starts_on,ends_on,register_from,register_until,drop_until,max_credits)
    VALUES(${ctx.organizationId},${data.term},${data.starts}::date,${data.ends}::date,${data.registerFrom}::date,${data.registerUntil}::date,${data.dropUntil}::date,${data.credits})
    ON CONFLICT DO NOTHING RETURNING term,max_credits`,
    'That term is already on the calendar.'
  );
}

async function closeTerm(ctx: UniversityContext, input: Input) {
  await lock(ctx, registrar);
  const org = ctx.organizationId;
  const row = first(
    await ctx.db.$queryRaw<Row[]>`
    UPDATE university_terms t SET closed_at=now(),closed_by=${ctx.userId}
    WHERE t.organization_id=${org} AND t.term=${input.term} AND t.closed_at IS NULL
      AND t.ends_on < (now() AT TIME ZONE 'Asia/Karachi')::date
      AND NOT EXISTS (
        SELECT FROM university_sections s
        JOIN university_enrollments e ON (e.organization_id,e.section_id)=(s.organization_id,s.id)
        LEFT JOIN university_grades g ON (g.organization_id,g.enrollment_id)=(e.organization_id,e.id)
        LEFT JOIN university_grade_appeals a ON (a.organization_id,a.grade_id)=(g.organization_id,g.id)
        WHERE s.organization_id=t.organization_id AND s.term=t.term AND e.status='ENROLLED'
          AND (g.id IS NULL OR g.status<>'PUBLISHED' OR a.status IN ('OPEN','PENDING_AMENDMENT')))
    RETURNING term,closed_at`,
    'Choose an ended term and complete all outstanding grades and appeals before closing it.'
  );
  // Expire rather than promote remaining waiters. Use the same event key as a manual cancellation.
  await ctx.db.$queryRaw`
    WITH cancelled AS (
      UPDATE university_enrollments e SET status='WITHDRAWN',revision=e.revision+1 FROM university_sections s
      WHERE e.organization_id=${org} AND (e.organization_id,e.section_id)=(s.organization_id,s.id)
        AND s.term=${input.term} AND e.status='WAITLISTED'
      RETURNING e.*
    )
    SELECT count(*)::int FROM cancelled c CROSS JOIN LATERAL university_emit_event(
      c.organization_id,'student.waitlist.cancelled',c.id||':'||c.revision,
      jsonb_build_object('personId',c.person_id,'sectionId',c.section_id,'enrollmentId',c.id,'status',c.status))`;
  return row;
}

type Meeting = { room: string; weekday: number; start: number; end: number };
export function meetingInput(input: Input): Meeting {
  const result = z
    .object({
      room: word,
      weekday: number(7),
      startMinute: number(1439, 0),
      endMinute: number(1440),
    })
    .safeParse(input);
  if (!result.success || result.data.startMinute >= result.data.endMinute)
    throw new Error(
      'Supply a room, weekday from 1 to 7 and a valid time interval in minutes after midnight.'
    );
  const { room, weekday, startMinute: start, endMinute: end } = result.data;
  return { room, weekday, start, end };
}

// Called under the exclusive academic write lock. Both the first and later weekly
// meetings use the same overlap test, including concurrent terms at one campus.
export async function checkMeeting(
  ctx: UniversityContext,
  slot: Meeting,
  term: string,
  course: string,
  instructor: string
) {
  const { db, organizationId: org } = ctx;
  first(
    await db.$queryRaw<Row[]>`
    SELECT t.term FROM university_terms t
    JOIN university_courses c ON c.organization_id=t.organization_id AND c.id=${course}
    JOIN university_intakes i ON (i.organization_id,i.id)=(c.organization_id,c.intake_id)
    JOIN university_programs p ON (p.organization_id,p.id)=(i.organization_id,i.program_id)
    WHERE t.organization_id=${org} AND t.term=${term} AND t.closed_at IS NULL AND t.starts_on>=i.starts_on
      AND NOT EXISTS(
        SELECT FROM university_sections s
        JOIN university_terms existing ON (existing.organization_id,existing.term)=(s.organization_id,s.term)
        JOIN university_intakes other ON (other.organization_id,other.id)=(s.organization_id,s.intake_id)
        JOIN university_programs op ON (op.organization_id,op.id)=(other.organization_id,other.program_id)
        JOIN university_meetings m ON (m.organization_id,m.section_id)=(s.organization_id,s.id)
        WHERE s.organization_id=t.organization_id AND existing.starts_on<=t.ends_on AND existing.ends_on>=t.starts_on
          AND m.weekday=${slot.weekday} AND m.start_minute<${slot.end} AND m.end_minute>${slot.start}
          AND (s.instructor_id=${instructor} OR (op.campus_id=p.campus_id AND lower(m.room)=lower(${slot.room}))))`,
    'Check the academic term, cohort start date, instructor and room for timetable conflicts.'
  );
}

async function addMeeting(ctx: UniversityContext, input: Input) {
  const slot = meetingInput(input);
  await lock(ctx, registrar);
  const { db, organizationId: org } = ctx;
  const s = first(
    await db.$queryRaw<{ term: string; course_id: string; instructor_id: string }[]>`
    SELECT term,course_id,instructor_id FROM university_sections s
    WHERE s.organization_id=${org} AND s.id=${input.sectionId}
      AND NOT EXISTS (SELECT FROM university_enrollments e WHERE (e.organization_id,e.section_id)=(s.organization_id,s.id))
      AND NOT EXISTS (SELECT FROM university_teaching_loads l WHERE (l.organization_id,l.section_id)=(s.organization_id,s.id))`,
    'Choose a section before it has registrations or a contracted teaching load.'
  );
  await checkMeeting(ctx, slot, s.term, s.course_id, s.instructor_id);
  await db.$executeRaw`
    INSERT INTO university_section_meetings(organization_id,section_id,room,weekday,start_minute,end_minute)
    VALUES(${org},${input.sectionId},${slot.room},${slot.weekday},${slot.start},${slot.end})`;
  return slot;
}

async function takeAttendance(ctx: UniversityContext, input: Input) {
  const data = z
    .object({
      enrollmentId: word,
      classDate: day,
      startMinute: number(1439, 0),
      status: z.enum(['PRESENT', 'ABSENT', 'LATE', 'EXCUSED']),
    })
    .safeParse(input);
  if (!data.success)
    throw new Error('Choose the enrollment, meeting date and time, and attendance status.');
  const d = data.data;
  await lock(ctx, faculty);
  return first(
    await ctx.db.$queryRaw<Row[]>`
    INSERT INTO university_class_attendance(organization_id,enrollment_id,class_date,start_minute,status,marked_by)
      SELECT e.organization_id,e.id,${d.classDate}::date,m.start_minute,${d.status},${ctx.userId}
      FROM university_enrollments e
      JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
      JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
      JOIN university_meetings m ON (m.organization_id,m.section_id)=(s.organization_id,s.id)
      WHERE e.organization_id=${ctx.organizationId} AND e.id=${d.enrollmentId} AND e.status='ENROLLED'
        AND (${officeRoleAllowed(ctx, examiners)} OR s.instructor_id=${ctx.userId})
        AND m.start_minute=${d.startMinute} AND m.weekday=extract(isodow FROM ${d.classDate}::date)
        AND t.closed_at IS NULL AND ${d.classDate}::date BETWEEN t.starts_on AND t.ends_on
        AND ${d.classDate}::date + m.start_minute * interval '1 minute' <= (now() AT TIME ZONE 'Asia/Karachi')
    ON CONFLICT (organization_id,enrollment_id,class_date,start_minute)
    DO UPDATE SET status=excluded.status,marked_at=now(),marked_by=excluded.marked_by
    RETURNING class_date::text,status`,
    'Choose a current enrollment in your section and a scheduled class that has started in an open term.'
  );
}

async function defineAssessment(ctx: UniversityContext, input: Input) {
  const data = z
    .object({ sectionId: word, label: word, weight: number(100), maximum: number(10000) })
    .safeParse(input);
  if (!data.success)
    throw new Error(
      'Enter the assessment name, a weight from 1 to 100 and the maximum whole score.'
    );
  const d = data.data;
  await lock(ctx, faculty);
  return first(
    await ctx.db.$queryRaw<Row[]>`
    INSERT INTO university_assessments(organization_id,section_id,label,weight,maximum)
    SELECT s.organization_id,s.id,${d.label},${d.weight},${d.maximum}
    FROM university_sections s JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    WHERE s.organization_id=${ctx.organizationId} AND s.id=${d.sectionId} AND t.closed_at IS NULL
      AND (${officeRoleAllowed(ctx, examiners)} OR s.instructor_id=${ctx.userId})
      AND (SELECT coalesce(sum(a.weight),0) FROM university_assessments a WHERE (a.organization_id,a.section_id)=(s.organization_id,s.id))+${d.weight}<=100
      AND NOT EXISTS(SELECT FROM university_enrollments e JOIN university_grades g ON (g.organization_id,g.enrollment_id)=(e.organization_id,e.id)
        WHERE (e.organization_id,e.section_id)=(s.organization_id,s.id))
    ON CONFLICT DO NOTHING RETURNING id,label,weight,maximum`,
    'Use a unique assessment name in your ungraded section and keep total weight at or below 100%.'
  );
}

async function recordScore(ctx: UniversityContext, input: Input) {
  const score = number(10000, 0).safeParse(input.score);
  if (!score.success)
    throw new Error('Enter a whole score from zero up to the assessment maximum.');
  await lock(ctx, faculty);
  return first(
    await ctx.db.$queryRaw<Row[]>`
    INSERT INTO university_scores(organization_id,enrollment_id,assessment_id,score,marked_by)
    SELECT e.organization_id,e.id,a.id,${score.data},${ctx.userId}
    FROM university_enrollments e
    JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    JOIN university_assessments a ON (a.organization_id,a.section_id)=(s.organization_id,s.id)
    WHERE e.organization_id=${ctx.organizationId} AND e.id=${input.enrollmentId} AND e.status='ENROLLED' AND t.closed_at IS NULL
      AND a.id=${input.assessmentId} AND a.maximum>=${score.data}
      AND (${officeRoleAllowed(ctx, examiners)} OR s.instructor_id=${ctx.userId})
      AND NOT EXISTS(SELECT FROM university_grades g WHERE (g.organization_id,g.enrollment_id)=(e.organization_id,e.id) AND g.status<>'RETURNED')
    ON CONFLICT (organization_id,enrollment_id,assessment_id)
    DO UPDATE SET score=excluded.score,marked_at=now(),marked_by=excluded.marked_by
    RETURNING score`,
    'Check the enrollment, assigned section, maximum score and whether this grade has already been submitted.'
  );
}

async function submitGradebook(ctx: UniversityContext, input: Input) {
  await lock(ctx, faculty);
  return first(
    await ctx.db.$queryRaw<Row[]>`
    INSERT INTO university_grades(organization_id,enrollment_id,revision,mark,submitted_by)
    SELECT e.organization_id,e.id,1,b.mark,${ctx.userId}
    FROM university_enrollments e JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    JOIN university_gradebook b ON (b.organization_id,b.enrollment_id)=(e.organization_id,e.id)
    WHERE e.organization_id=${ctx.organizationId} AND e.id=${input.enrollmentId} AND t.closed_at IS NULL
      AND b.mark IS NOT NULL AND (${officeRoleAllowed(ctx, examiners)} OR s.instructor_id=${ctx.userId})
    ON CONFLICT (organization_id,enrollment_id,revision)
      DO UPDATE SET id=EXCLUDED.id,mark=EXCLUDED.mark,submitted_by=EXCLUDED.submitted_by,status='DRAFT'
      WHERE university_grades.status='RETURNED' RETURNING id,mark,status`,
    'Submit a complete gradebook for your section with exactly 100% weight before moderation or after a reviewer returns it.'
  );
}

async function returnGrade(ctx: UniversityContext, input: Input) {
  const reason = z.string().trim().min(1).max(1200).safeParse(input.reason);
  if (!reason.success) throw new Error('Give the instructor a reason for returning this grade.');
  await lock(ctx, examiners);
  return first(
    await ctx.db.$queryRaw<Row[]>`
   UPDATE university_grades g SET status='RETURNED',
     moderation_history=g.moderation_history||jsonb_build_object('draftId',g.id,'mark',g.mark,'submittedBy',g.submitted_by,
       'reviewedBy',${ctx.userId}::text,'reason',${reason.data}::text,'returnedAt',now(),
       'components',(SELECT b.breakdown FROM university_gradebook b WHERE (b.organization_id,b.enrollment_id)=(g.organization_id,g.enrollment_id)))
   WHERE g.organization_id=${ctx.organizationId} AND g.id=${input.gradeId} AND g.status='DRAFT' AND g.revision=1
     AND g.submitted_by<>${ctx.userId} AND NOT EXISTS(SELECT FROM university_scores sc
       WHERE (sc.organization_id,sc.enrollment_id)=(g.organization_id,g.enrollment_id) AND sc.marked_by=${ctx.userId})
   RETURNING id,status`,
    'Only an independent reviewer may return an initial draft for correction.'
  );
}

export const teachingActions: UniversityAction[] = [
  {
    key: 'return-grade',
    label: 'Return a draft grade for correction',
    roles: examiners,
    fields: [
      field('gradeId', 'Draft grade ID'),
      field('reason', 'Correction requested', 'textarea'),
    ],
    run: returnGrade,
  },
  {
    key: 'create-term',
    label: 'Set up an academic term',
    roles: registrar,
    institutionWide: true,
    run: createTerm,
    fields: [
      field('term', 'Term name'),
      field('starts', 'First teaching day', 'date'),
      field('ends', 'Last day including exams', 'date'),
      field('registerFrom', 'First registration day', 'date'),
      field('registerUntil', 'Last registration day', 'date'),
      field('dropUntil', 'Last day to drop a course', 'date'),
      field('credits', 'Maximum credits per student', 'number'),
    ],
  },
  {
    key: 'add-meeting',
    label: 'Add a weekly meeting before registration',
    roles: registrar,
    institutionWide: true,
    run: addMeeting,
    fields: [
      section,
      field('room', 'Room'),
      field('weekday', 'Weekday (Monday = 1)', 'number'),
      field('startMinute', 'Start minute after midnight', 'number'),
      field('endMinute', 'End minute after midnight', 'number'),
    ],
  },
  {
    key: 'class-attendance',
    label: 'Mark classroom attendance',
    roles: faculty,
    run: takeAttendance,
    fields: [
      enrollment,
      field('classDate', 'Meeting date', 'date'),
      field('startMinute', 'Start minute after midnight', 'number'),
      {
        ...field('status', 'Attendance', 'select'),
        options: ['PRESENT', 'ABSENT', 'LATE', 'EXCUSED'],
      },
    ],
  },
  {
    key: 'add-assessment',
    label: 'Add a weighted assessment',
    roles: faculty,
    run: defineAssessment,
    fields: [
      section,
      field('label', 'Assessment name'),
      field('weight', 'Weight in percent', 'number'),
      field('maximum', 'Maximum points', 'number'),
    ],
  },
  {
    key: 'score-assessment',
    label: 'Record assessment points',
    roles: faculty,
    run: recordScore,
    fields: [
      enrollment,
      field('assessmentId', 'Assessment ID'),
      field('score', 'Points earned', 'number'),
    ],
  },
  {
    key: 'submit-gradebook',
    label: 'Submit weighted grade for moderation',
    roles: faculty,
    run: submitGradebook,
    fields: [enrollment],
  },
  {
    key: 'close-term',
    label: 'Close an academic term',
    roles: registrar,
    institutionWide: true,
    run: closeTerm,
    confirmation:
      'Close this term and cancel all remaining waitlist requests? Published grades remain subject to formal appeals.',
    fields: [field('term', 'Academic term')],
  },
];

export async function readTeachingRegisters(ctx: UniversityContext) {
  const { db, organizationId: org } = ctx;
  const broad = officeRoleAllowed(ctx, examiners);
  const terms = await db.$queryRaw<Row[]>`
    SELECT 'Academic calendar' AS record,term,starts_on::text,ends_on::text,register_from::text,
      register_until::text,drop_until::text,max_credits,CASE
        WHEN closed_at IS NOT NULL THEN 'Closed'
        WHEN (now() AT TIME ZONE 'Asia/Karachi')::date BETWEEN register_from AND register_until THEN 'Registration open'
        WHEN register_from>(now() AT TIME ZONE 'Asia/Karachi')::date THEN 'Upcoming'
        ELSE 'Registration closed' END AS status
    FROM university_terms WHERE organization_id=${org} ORDER BY starts_on DESC LIMIT 50`;
  const meetings = await db.$queryRaw<Row[]>`
    SELECT 'Weekly timetable' AS record,s.term,c.code AS course,s.label AS section,
      (ARRAY['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'])[m.weekday] AS day,
      m.room,to_char(m.start_minute*interval '1 minute','HH24:MI') AS starts,
      to_char(m.end_minute*interval '1 minute','HH24:MI') AS ends,
      u.name AS instructor
    FROM university_sections s JOIN university_meetings m ON (m.organization_id,m.section_id)=(s.organization_id,s.id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN users u ON (u."organizationId",u.id)=(s.organization_id,s.instructor_id)
    WHERE s.organization_id=${org} AND (${broad} OR s.instructor_id=${ctx.userId})
    ORDER BY s.term DESC,m.weekday,m.start_minute,c.code LIMIT 200`;
  const attendance = await db.$queryRaw<Row[]>`
    SELECT 'Class attendance' AS record,s.term,c.code AS course,s.label AS section,
      a.class_date::text,to_char(a.start_minute*interval '1 minute','HH24:MI') AS starts,p.full_name,a.status
    FROM university_class_attendance a JOIN university_enrollments e ON (e.organization_id,e.id)=(a.organization_id,a.enrollment_id)
    JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN university_people p ON (p.organization_id,p.id)=(e.organization_id,e.person_id)
    WHERE e.organization_id=${org} AND (${broad} OR s.instructor_id=${ctx.userId})
    ORDER BY a.class_date DESC,a.start_minute DESC,s.label,p.full_name LIMIT 200`;
  const assessments = await db.$queryRaw<Row[]>`
    SELECT 'Assessment plan' AS record,s.term,c.code AS course,s.label AS section,
      a.label AS assessment,a.maximum,a.weight AS weight_percent
    FROM university_assessments a JOIN university_sections s ON (s.organization_id,s.id)=(a.organization_id,a.section_id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    WHERE s.organization_id=${org} AND (${broad} OR s.instructor_id=${ctx.userId})
    ORDER BY s.term DESC,c.code,s.label,a.label LIMIT 200`;
  const gradebook = await db.$queryRaw<Row[]>`
    SELECT 'Gradebook' AS record,s.term,c.code AS course,s.label AS section,p.full_name,
      b.total_weight,b.marked,b.components,b.mark AS computed_mark,b.breakdown,
      coalesce(g.status,'IN_PROGRESS') AS status,g.mark AS submitted_mark
    FROM university_gradebook b JOIN university_enrollments e ON (e.organization_id,e.id)=(b.organization_id,b.enrollment_id)
    JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN university_people p ON (p.organization_id,p.id)=(e.organization_id,e.person_id)
    LEFT JOIN LATERAL (SELECT status,mark FROM university_grades WHERE organization_id=e.organization_id AND enrollment_id=e.id ORDER BY revision DESC LIMIT 1) g ON true
    WHERE e.organization_id=${org} AND (${broad} OR s.instructor_id=${ctx.userId})
    ORDER BY s.term DESC,c.code,s.label,p.full_name LIMIT 200`;
  return [...terms, ...meetings, ...assessments, ...gradebook, ...attendance];
}

export async function readLearnerTeaching(db: ScopedDb, org: string, personId: string) {
  return db.$queryRaw<
    {
      id: string;
      term: string;
      course: string;
      section: string;
      meetings: { day: string; starts: string; status: string }[] | null;
      breakdown: { assessment: string; maximum: number; weight: number; score: number }[] | null;
      computed_mark: number | null;
    }[]
  >`
    SELECT e.id,s.term,c.name AS course,s.label AS section,
      (SELECT jsonb_agg(jsonb_build_object('day',a.class_date::text,'starts',to_char(a.start_minute*interval '1 minute','HH24:MI'),'status',a.status)
        ORDER BY a.class_date DESC, a.start_minute DESC)
        FROM university_class_attendance a WHERE (a.organization_id,a.enrollment_id)=(e.organization_id,e.id)) AS meetings,
      b.breakdown,b.mark AS computed_mark
    FROM university_enrollments e JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    LEFT JOIN LATERAL (
      SELECT mark,breakdown FROM university_gradebook b
      WHERE (b.organization_id,b.enrollment_id)=(e.organization_id,e.id)
        AND EXISTS (SELECT FROM university_grades g WHERE (g.organization_id,g.enrollment_id)=(e.organization_id,e.id) AND g.status='PUBLISHED')
    ) b ON true
    WHERE e.organization_id=${org} AND e.person_id=${personId} AND e.status='ENROLLED'
    ORDER BY s.term DESC,c.code,s.label`;
}

export type LearnerTeachingRows = Awaited<ReturnType<typeof readLearnerTeaching>>;

export const classSize = 30;
const sheetSchema = z.object({
  sectionId: word,
  entries: z
    .array(z.object({ id: word, value: word, previous: z.string().max(32) }))
    .min(1)
    .max(classSize),
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('attendance'), classDate: day, startMinute: number(1439, 0) }),
    z.object({ kind: z.literal('scores'), assessmentId: word }),
  ]),
});

// A sheet is one transaction. Refuse stale edits before writing any row, then
// apply the same per-enrollment guards as the individual office operations.
export const sheetAction: UniversityAction = {
  key: 'save-sheet',
  label: 'Save teaching register',
  roles: faculty,
  fields: [field('sheet', 'Teaching register', 'textarea')],
  async run(ctx, input) {
    let raw: unknown;
    try {
      raw = JSON.parse(input.sheet);
    } catch {
      throw new Error('Check the register entries and try again.');
    }
    const parsed = sheetSchema.safeParse(raw);
    if (!parsed.success)
      throw new Error('Choose a class or assessment and update at least one student.');
    await lock(ctx, faculty);
    const { entries, target, sectionId } = parsed.data;
    const ids = entries.map((e) => e.id);
    const records = await ctx.db.$queryRaw<{ id: string; previous: string }[]>`
    SELECT e.id, coalesce(att.status,sc.score::text,'') AS previous
    FROM university_enrollments e JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
    LEFT JOIN university_class_attendance att ON (att.organization_id,att.enrollment_id)=(e.organization_id,e.id)
     AND att.class_date=${target.kind === 'attendance' ? target.classDate : null}::date
     AND att.start_minute=${target.kind === 'attendance' ? target.startMinute : null}::int
    LEFT JOIN university_scores sc ON (sc.organization_id,sc.enrollment_id)=(e.organization_id,e.id)
     AND sc.assessment_id=${target.kind === 'scores' ? target.assessmentId : null}::text
    WHERE e.organization_id=${ctx.organizationId} AND s.id=${sectionId} AND e.status='ENROLLED'
      AND (${officeRoleAllowed(ctx, examiners)} OR s.instructor_id=${ctx.userId})
      AND e.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
    if (
      records.length !== entries.length ||
      !entries.every((e) => records.some((r) => r.id === e.id && r.previous === e.previous))
    )
      throw new Error(
        'This register has changed. Reload and review the current entries before saving.'
      );
    for (const e of entries) {
      if (target.kind === 'attendance')
        await takeAttendance(ctx, {
          enrollmentId: e.id,
          classDate: target.classDate,
          startMinute: String(target.startMinute),
          status: e.value,
        });
      else
        await recordScore(ctx, {
          enrollmentId: e.id,
          assessmentId: target.assessmentId,
          score: e.value,
        });
    }
    return { updated: entries.length };
  },
};

type ClassRow = {
  id: string;
  full_name: string;
  roll_number: string;
  attendance: string | null;
  mark: number | null;
  grade_id: string | null;
  grade_status: 'DRAFT' | 'RETURNED' | 'PUBLISHED' | null;
  grade_revision: number | null;
  last_return: { reason: string; mark: number } | null;
  grade_mark: number | null;
  can_publish: boolean;
  breakdown: { assessment: string; weight: number; maximum: number; score: number | null }[] | null;
};
export type ClassQuery = {
  q?: string;
  section?: string;
  page?: string;
  meeting?: string;
  sheet?: string;
};
export async function readClass(ctx: UniversityContext, query: ClassQuery) {
  const { db, organizationId: org } = ctx;
  const broad = officeRoleAllowed(ctx, examiners);
  const filter = (query.q ?? '').trim().slice(0, 100);
  const page = Math.max(1, Math.min(100000, Number.parseInt(query.page ?? '', 10) || 1));
  const sections = await db.$queryRaw<
    { id: string; label: string; term: string; closed: boolean }[]
  >`
    SELECT s.id,concat_ws(' · ',c.code,c.name,s.label,i.label) AS label,s.term,t.closed_at IS NOT NULL AS closed
    FROM university_sections s JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
    JOIN university_courses c ON (c.organization_id,c.id)=(s.organization_id,s.course_id)
    JOIN university_intakes i ON (i.organization_id,i.id)=(s.organization_id,s.intake_id)
    WHERE s.organization_id=${org} AND (${broad} OR s.instructor_id=${ctx.userId})
      AND strpos(lower(concat_ws(' ',c.code,c.name,s.label,s.term,i.label)),lower(${filter}))>0
    ORDER BY t.closed_at IS NOT NULL,t.starts_on DESC,c.code,s.label,s.id LIMIT 101`;
  const current = query.section ? sections.find((s) => s.id === query.section) : sections[0];
  const choices = sections.slice(0, 100);
  if (!current) return { choices, filter, current };
  const meetings = await db.$queryRaw<{ day: string; start: number; label: string }[]>`
   SELECT d::date::text AS day,m.start_minute AS start,
     to_char(d,'Dy DD Mon YYYY')||' · '||to_char(m.start_minute*interval '1 minute','HH24:MI')||' · '||m.room AS label
   FROM university_sections s JOIN university_terms t ON (t.organization_id,t.term)=(s.organization_id,s.term)
   JOIN university_meetings m ON (m.organization_id,m.section_id)=(s.organization_id,s.id)
   CROSS JOIN LATERAL generate_series(t.starts_on::timestamp,least(t.ends_on,(now() AT TIME ZONE 'Asia/Karachi')::date)::timestamp,interval '1 day') d
   WHERE s.organization_id=${org} AND s.id=${current.id} AND (${broad} OR s.instructor_id=${ctx.userId})
     AND m.weekday=extract(isodow FROM d) AND d+m.start_minute*interval '1 minute'<=now() AT TIME ZONE 'Asia/Karachi'
   ORDER BY d DESC,m.start_minute DESC LIMIT 1000`;
  const assessments = await db.$queryRaw<
    { id: string; label: string; weight: number; maximum: number }[]
  >`
   SELECT a.id,a.label,a.weight,a.maximum FROM university_assessments a
   JOIN university_sections s ON (s.organization_id,s.id)=(a.organization_id,a.section_id)
   WHERE a.organization_id=${org} AND s.id=${current.id} AND (${broad} OR s.instructor_id=${ctx.userId})
   ORDER BY a.label`;
  const meeting = meetings.find((m) => m.day + '_' + m.start === query.meeting) ?? meetings[0];
  const roster = await db.$queryRaw<ClassRow[]>`
   SELECT e.id,p.full_name,sp.roll_number,att.status AS attendance,
     b.mark,b.breakdown,g.id AS grade_id,g.status AS grade_status,g.mark AS grade_mark,g.revision AS grade_revision,
     g.moderation_history->-1 AS last_return,
     (${broad} AND g.status='DRAFT' AND g.submitted_by<>${ctx.userId}
       AND (g.revision>1 OR NOT EXISTS(SELECT FROM university_scores sc
          WHERE (sc.organization_id,sc.enrollment_id)=(e.organization_id,e.id) AND sc.marked_by=${ctx.userId}))) IS TRUE AS can_publish
   FROM university_enrollments e JOIN university_sections s ON (s.organization_id,s.id)=(e.organization_id,e.section_id)
   JOIN university_people p ON (p.organization_id,p.id)=(e.organization_id,e.person_id)
   JOIN university_student_programs sp ON (sp.organization_id,sp.person_id,sp.intake_id)=(e.organization_id,e.person_id,s.intake_id)
   LEFT JOIN university_gradebook b ON (b.organization_id,b.enrollment_id)=(e.organization_id,e.id)
   LEFT JOIN university_class_attendance att ON (att.organization_id,att.enrollment_id)=(e.organization_id,e.id)
     AND att.class_date=${meeting?.day ?? null}::date AND att.start_minute=${meeting?.start ?? null}::int
   LEFT JOIN LATERAL (SELECT id,status,mark,submitted_by,revision,moderation_history FROM university_grades
     WHERE (organization_id,enrollment_id)=(e.organization_id,e.id) ORDER BY revision DESC LIMIT 1) g ON true
   WHERE e.organization_id=${org} AND e.section_id=${current.id} AND e.status='ENROLLED'
    AND (${broad} OR s.instructor_id=${ctx.userId})
   ORDER BY sp.roll_number,e.id LIMIT ${classSize + 1} OFFSET ${(page - 1) * classSize}`;
  return {
    choices,
    filter,
    current,
    meetings,
    meeting,
    assessments,
    page,
    rows: roster.slice(0, classSize),
    more: roster.length > classSize,
  };
}

export type TeachingClass = Extract<Awaited<ReturnType<typeof readClass>>, { rows: ClassRow[] }>;
