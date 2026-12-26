// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from '@/server/audit';
import { universityTestDatabase } from '../../../tests/helpers/university-database';
import type { StaffContext } from './access';
import { readStaffCourse, readLearnerCourse, submitCourseWork, writeStaffCourse } from './learning';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

const pg = universityTestDatabase();
const sectionId = 'CS101';
const draft = () => ({
  action: 'draft',
  kind: 'ASSIGNMENT',
  sectionId,
  clientRequestKey: randomUUID(),
  title: 'Assignment',
  body: 'Private instructions',
  dueAt: '2099-01-01T09:00',
});
async function tenant(run: (teacher: StaffContext) => Promise<void>) {
  vi.mocked(recordAudit).mockClear();
  return pg.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE learning_runtime; SET LOCAL app.current_organization_id='uni'");
    const db = {
      $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.reduce((s, p, i) => s + (i ? '$' + i : '') + p, '');
        return (await tx.query(sql, values)).rows;
      },
    } as unknown as ScopedDb;
    await run({
      db,
      organizationId: 'uni',
      userId: 'teacher',
      admin: false,
      roleKey: 'university-instructor',
      coverage: 'INSTITUTION',
      rules: [{ capability: 'university:academics', effect: 'ALLOW' }],
      entitlements: {
        organizationId: 'uni',
        vertical: 'UNIVERSITY',
        seatLimit: 2,
        activeSeats: 1,
        limits: {},
        modules: [],
        enabledModules: ['university-core', 'university-academics'],
      },
    });
  });
}
beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE users("organizationId" text,id text,PRIMARY KEY("organizationId",id));
    CREATE TABLE university_sections(organization_id text,id text,course_id text,intake_id text,term text,label text,instructor_id text,PRIMARY KEY(organization_id,id));
    CREATE TABLE university_enrollments(organization_id text,person_id text,section_id text,status text,UNIQUE(organization_id,person_id,section_id));
    CREATE TABLE university_people(organization_id text,id text,full_name text);
    CREATE TABLE university_courses(organization_id text,id text,code text,name text);
    CREATE TABLE university_terms(organization_id text,term text,closed_at timestamptz,starts_on date);
    CREATE TABLE university_student_programs(organization_id text,person_id text,intake_id text,status text);
    INSERT INTO users VALUES ('uni','teacher');
    INSERT INTO university_sections VALUES ('uni','CS101','cs','a','Spring','A','teacher'),('uni','CS102','cs','a','Spring','B','teacher');
    INSERT INTO university_enrollments VALUES ('uni','student','CS101','ENROLLED'),('uni','other','CS101','ENROLLED');
    INSERT INTO university_people VALUES ('uni','student','Student');
    INSERT INTO university_courses VALUES ('uni','cs','CS','Computer science');
    INSERT INTO university_terms VALUES ('uni','Spring',NULL,current_date);
    INSERT INTO university_student_programs VALUES ('uni','student','a','ACTIVE'),('uni','other','a','ACTIVE');
    CREATE ROLE learning_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
    ALTER TABLE university_sections ENABLE ROW LEVEL SECURITY;
    CREATE POLICY visible_sections ON university_sections USING (
      current_setting('app.university_staff_scope',true) IS DISTINCT FROM 'bounded' OR id='CS102');
  `);
  const migration = readFileSync(
    'prisma/migrations/20270112000200_university_learning/migration.sql',
    'utf8'
  );
  await pg.exec(migration);
  await pg.exec(migration);
  await pg.exec('GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO learning_runtime');
}, 30000);
afterAll(() => pg.close());

describe('University course materials', () => {
  it('rejects invalid dates, unsupported fields, unavailable roles and inconsistent item kinds', () =>
    tenant(async (teacher) => {
      const item = draft();
      for (const patch of [
        { dueAt: null },
        { dueAt: '2020-01-01T00:00' },
        { dueAt: '2099-02-29T00:00' },
        { dueAt: item.dueAt + 'Z' },
        { kind: 'LESSON' },
        { title: '  ' },
        { body: 'x'.repeat(12001) },
        { publishedAt: new Date() },
        { clientRequestKey: 'not-a-uuid' },
      ])
        await expect(writeStaffCourse(teacher, { ...item, ...patch })).rejects.toMatchObject({
          code: 'INVALID',
        });
      for (const patch of [
        { admin: true },
        { roleKey: 'university-registrar' },
        { userId: 'stranger' },
        { rules: [] },
      ])
        await expect(readStaffCourse({ ...teacher, ...patch }, sectionId)).rejects.toMatchObject({
          code: 'UNAVAILABLE',
        });
    }));

  it('deduplicates drafts and rejects stale publication, edits to published items and stale feedback', () =>
    tenant(async (teacher) => {
      const student = { ...teacher, roleKey: 'university-learner', userId: 'student' };
      const item = draft();
      const { id: itemId } = await writeStaffCourse(teacher, item);
      expect(await writeStaffCourse(teacher, item)).toEqual({ id: itemId });
      await expect(writeStaffCourse(teacher, { ...item, title: 'Change' })).rejects.toMatchObject({
        code: 'STALE',
      });
      const edit = {
        action: 'edit',
        sectionId,
        itemId,
        revision: 1,
        title: 'Edited',
        body: item.body,
        dueAt: item.dueAt,
      };
      await writeStaffCourse(teacher, edit);
      const publish = { action: 'publish', sectionId, itemId, revision: 1 };
      await expect(writeStaffCourse(teacher, publish)).rejects.toMatchObject({ code: 'STALE' });
      expect((await readLearnerCourse(student, sectionId)).items.map((i) => i.id)).not.toContain(
        itemId
      );
      await writeStaffCourse(teacher, { ...publish, revision: 2 });
      await expect(writeStaffCourse(teacher, { ...edit, revision: 3 })).rejects.toMatchObject({
        code: 'STALE',
      });
      const published = (await readLearnerCourse(student, sectionId)).items.find(
        (i) => i.id === itemId
      )!;
      expect(published.dueAt?.toISOString()).toBe('2099-01-01T04:00:00.000Z');
      const work = { sectionId, itemId, body: 'Private answer', revision: 0 };
      const { id: submissionId } = await submitCourseWork(student, work);
      expect(await submitCourseWork(student, work)).toEqual({ id: submissionId });
      expect(await submitCourseWork(student, { ...work, revision: 1 })).toEqual({
        id: submissionId,
      });
      await expect(submitCourseWork(student, { ...work, body: 'Change' })).rejects.toMatchObject({
        code: 'STALE',
      });
      await submitCourseWork(student, { ...work, body: 'Private revision', revision: 1 });
      expect(
        (await readLearnerCourse({ ...student, userId: 'other' }, sectionId)).items.find(
          (i) => i.id === itemId
        )?.submission
      ).toBeNull();
      const feedback = {
        action: 'feedback',
        sectionId,
        submissionId,
        revision: 1,
        feedback: 'Private feedback',
      };
      await expect(writeStaffCourse(teacher, feedback)).rejects.toMatchObject({ code: 'STALE' });
      await writeStaffCourse(teacher, { ...feedback, revision: 2 });
      await expect(writeStaffCourse(teacher, { ...feedback, revision: 3 })).rejects.toMatchObject({
        code: 'STALE',
      });
      await expect(submitCourseWork(student, { ...work, revision: 3 })).rejects.toMatchObject({
        code: 'CLOSED',
      });
      expect((await readStaffCourse(teacher, sectionId, itemId)).reviews[0]).toMatchObject({
        learner: 'Student',
        feedback: feedback.feedback,
        revision: 3,
      });
      const audit = vi.mocked(recordAudit).mock.calls.map(([row]) => row);
      expect(audit).toHaveLength(6);
      expect(JSON.stringify(audit)).not.toContain('Private');

      const { db } = teacher;
      const visible = () => db.$queryRaw`
        SELECT id FROM university_learning_items WHERE id=${itemId}
        UNION ALL SELECT id FROM university_learning_submissions WHERE id=${submissionId}`;
      expect(await visible()).toHaveLength(2);
      await db.$queryRaw`SELECT set_config('app.university_staff_scope','bounded',true)`;
      expect(await visible()).toEqual([]);
      await db.$queryRaw`SELECT set_config('app.university_staff_scope','institution',true),
        set_config('app.current_organization_id','other',true)`;
      expect(await visible()).toEqual([]);
    }));

  it('keeps the next review page stable when an earlier answer changes', () =>
    tenant(async (teacher) => {
      const { id: itemId } = await writeStaffCourse(teacher, draft());
      await writeStaffCourse(teacher, { action: 'publish', sectionId, itemId, revision: 1 });
      const student = { ...teacher, roleKey: 'university-learner', userId: 'student' };
      const work = { sectionId, itemId, body: 'First', revision: 0 };
      await submitCourseWork(student, work);
      await teacher.db.$queryRaw`
        WITH learners AS (
          INSERT INTO university_people(organization_id,id,full_name)
            SELECT 'uni','peer-'||n,'Peer '||n FROM generate_series(1,25) n RETURNING id
        ), programs AS (
          INSERT INTO university_student_programs(organization_id,person_id,intake_id,status)
            SELECT 'uni',id,'a','ACTIVE' FROM learners RETURNING person_id
        ) INSERT INTO university_enrollments(organization_id,person_id,section_id,status)
          SELECT 'uni',person_id,'CS101','ENROLLED' FROM programs RETURNING person_id`;
      await teacher.db.$queryRaw`
        INSERT INTO university_learning_submissions(organization_id,section_id,item_id,person_id,body)
        SELECT 'uni','CS101',${itemId},id,'Answer' FROM university_people WHERE id LIKE 'peer-%' RETURNING id`;
      const first = await readStaffCourse(teacher, sectionId, itemId);
      expect(first.more).toBe(true);
      expect(first.reviews[0].learner).toBe('Student');
      await submitCourseWork(student, { ...work, body: 'Revised', revision: 1 });
      const second = await readStaffCourse(teacher, sectionId, itemId, 2);
      expect(second.more).toBe(false);
      expect(new Set([...first.reviews, ...second.reviews].map((r) => r.id)).size).toBe(26);
    }));

  it('keeps expired assignments readable and refuses late submissions', () =>
    tenant(async (teacher) => {
      const student = { ...teacher, roleKey: 'university-learner', userId: 'student' };
      const [{ id: itemId }] = await teacher.db.$queryRaw<{ id: string }[]>`
      INSERT INTO university_learning_items (organization_id,section_id,created_by,request_key,kind,title,body,published_at,due_at)
      VALUES ('uni','CS101','teacher',gen_random_uuid(),'ASSIGNMENT','Reading','Notes',
        now()-interval '2 days',now()-interval '1 day') RETURNING id`;
      await expect(
        submitCourseWork(student, { sectionId, itemId, body: 'Late', revision: 0 })
      ).rejects.toMatchObject({ code: 'CLOSED' });
      expect(
        (await readLearnerCourse(student, sectionId)).items.find((item) => item.id === itemId)
          ?.submission
      ).toBeNull();
    }));

  it('honors retries at the section limit and refuses new drafts', () =>
    tenant(async (teacher) => {
      const lesson = { ...draft(), sectionId: 'CS102', kind: 'LESSON', dueAt: null };
      const created = await writeStaffCourse(teacher, lesson);
      await teacher.db.$queryRaw`
      INSERT INTO university_learning_items (organization_id,section_id,created_by,request_key,kind,title,body)
      SELECT 'uni','CS102','teacher',gen_random_uuid(),'LESSON','Reading','Notes' FROM generate_series(1,99) RETURNING id`;
      expect(await writeStaffCourse(teacher, lesson)).toEqual(created);
      await expect(
        writeStaffCourse(teacher, { ...lesson, clientRequestKey: randomUUID() })
      ).rejects.toMatchObject({ code: 'LIMIT' });
    }));
});
