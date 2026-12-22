// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  universityTestDatabase,
  type Transaction,
} from '../../../tests/helpers/university-database';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  academicsOffice,
  appealGrade,
  refreshAcademicWaitlists,
  registerStudent,
  withdrawStudent,
} from './academics';
import { academicSupportOffice, checkRegistrationEligibility } from './academic-support';
import { readClass, readLearnerTeaching, sheetAction } from './teaching';
import type { UniversityContext } from './office-types';

vi.mock('@/lib/entitlements', () => ({
  hasModule: () => false,
  resolveOrganizationEntitlements: async () => ({}),
}));

const engine = universityTestDatabase();
const role = 'teacher_test_' + randomUUID().replaceAll('-', '');
const org = 'uni';
const day = (offset: number) =>
  new Date(Date.now() + 5 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
const weekday = String(new Date(day(-2)).getUTCDay() || 7);
const instructor = 'university-instructor';
const roles = {
  teacher: instructor,
  other: instructor,
  exam: 'university-examinations-officer',
  registrar: 'university-registrar',
};
type Actor = keyof typeof roles;
function scoped(tx: Transaction): ScopedDb {
  const sql = (parts: TemplateStringsArray) =>
    parts.reduce((out, part, i) => out + (i ? '$' + i : '') + part, '');
  return {
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
      (await tx.query(sql(parts), values)).rows,
    $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
      (await tx.query(sql(parts), values)).affectedRows,
  } as unknown as ScopedDb;
}
function run<T>(fn: (ctx: UniversityContext) => Promise<T>, userId: Actor = 'registrar') {
  return engine.transaction(async (tx) => {
    await tx.query("SELECT set_config('app.current_organization_id',$1,true)", [org]);
    return fn({
      db: scoped(tx),
      organizationId: org,
      userId,
      admin: false,
      roleKey: roles[userId],
    });
  });
}
function act(key: string, input: Record<string, string>, user: Actor = 'registrar') {
  const action = [...academicsOffice.actions, ...academicSupportOffice.actions, sheetAction].find(
    (a) => a.key === key
  );
  if (!action?.roles?.includes(roles[user])) throw new Error('Unknown operation or role.');
  return run(
    async (ctx) => (await action.run(ctx, input)) as { id: string; status: string; mark: number },
    user
  );
}
const slot = {
  courseId: 'math',
  instructorId: 'teacher',
  term: 'Spring',
  label: 'A',
  room: 'Lab 1',
  weekday,
  startMinute: '480',
  endMinute: '540',
  capacity: '1',
};
const term = {
  term: 'Spring',
  starts: day(-35),
  ends: day(35),
  registerFrom: day(-40),
  registerUntil: day(2),
  dropUntil: day(4),
  credits: '3',
};
const create = (input: Record<string, string>) => act('create-section', { ...slot, ...input });
const register = (person: string, section: string) =>
  run((ctx) => registerStudent(ctx, person, section));
const drop = (person: string, section: string) =>
  run((ctx) => withdrawStudent(ctx, person, section));

beforeAll(async () => {
  await engine.exec(`
    CREATE TABLE organizations(id text PRIMARY KEY);
    CREATE TABLE users("organizationId" text,id text,name text,status text,"organizationRoleId" text, PRIMARY KEY ("organizationId",id));
    CREATE TABLE organization_roles("organizationId" text,id text,key text);
    CREATE TABLE university_people(organization_id text,id text,full_name text,PRIMARY KEY(organization_id,id));
    INSERT INTO organizations VALUES('uni'),('another');
    INSERT INTO organization_roles VALUES('uni','faculty','university-instructor');
    INSERT INTO users VALUES ('uni','teacher','Teacher','ACTIVE','faculty'),('uni','other','Other','ACTIVE','faculty'),
      ('uni','registrar','Registrar','ACTIVE',null),('uni','exam','Exams','ACTIVE',null);
    INSERT INTO university_people VALUES ('uni','a','Ada'),('uni','b','Bea'),('uni','c','Cleo'),('uni','d','Dee');
 `);
  for (const migration of [
    '00100_university_events',
    '00500_university_academics',
    '00700_university_services',
    '01000_university_academic_support',
    '02200_university_teaching',
    '02500_university_moderation',
    '02600_university_registration_plan',
  ]) {
    await engine.exec(
      readFileSync('prisma/migrations/202701110' + migration + '/migration.sql', 'utf8')
    );
  }
  await engine.exec(`
    INSERT INTO university_campuses (organization_id,id,name,recognition_ref) VALUES ('uni','campus','Main','HEC-1');
    INSERT INTO university_programs (organization_id,id,campus_id,name,code,pqr_reference,accreditation_reference,valid_from,valid_to)
      VALUES ('uni','degree','campus','Computing','CS','PQR-1','AC-1',CURRENT_DATE-300,CURRENT_DATE+500);
    INSERT INTO university_intakes (organization_id,id,program_id,label,curriculum_version,required_credits,pass_mark,capacity,opens_on,closes_on,starts_on,status)
      VALUES ('uni','cohort','degree','Spring','2027',3,50,20,CURRENT_DATE-250,CURRENT_DATE-220,CURRENT_DATE-200,'APPROVED');
    INSERT INTO university_applications (organization_id,person_id,intake_id) SELECT organization_id,id,'cohort' FROM university_people;
    INSERT INTO university_student_programs (organization_id,id,person_id,intake_id) SELECT organization_id,id,id,'cohort' FROM university_people;
    INSERT INTO university_courses (organization_id,id,intake_id,code,name,credits,required) VALUES
      ('uni','math','cohort','M1','Mathematics',3,true),('uni','art','cohort','A1','Art',3,false),('uni','law','cohort','L1','Law',2,false);
    INSERT INTO university_terms(organization_id,term,starts_on,ends_on,register_from,register_until,drop_until,max_credits)
      VALUES ('uni','Ended',CURRENT_DATE-120,CURRENT_DATE-50,CURRENT_DATE-130,CURRENT_DATE-100,CURRENT_DATE-90,12),
      ('uni','Exams',CURRENT_DATE-45,CURRENT_DATE+45,CURRENT_DATE-50,CURRENT_DATE-42,CURRENT_DATE-40,12);
    INSERT INTO university_sections(organization_id,id,intake_id,course_id,instructor_id,term,label,room,weekday,start_minute,end_minute,capacity)
      VALUES ('uni','old','cohort','math','teacher','Ended','Old','Room A',1,720,780,1),
      ('uni','exam-section','cohort','law','other','Exams','Exam','Room B',3,840,900,2);
    INSERT INTO university_enrollments(organization_id,id,person_id,section_id,status) VALUES
      ('uni','old-row','d','old','ENROLLED'),('uni','wait','a','old','WAITLISTED'),
      ('uni','exam1','b','exam-section','ENROLLED'),('uni','exam2','c','exam-section','ENROLLED');
    CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS;
    GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO ${role};
    SET ROLE ${role};
 `);
}, 120000);
afterAll(() => engine.close());

describe('Academic teaching term', () => {
  it('defers promotion when a bounded office cannot see all timetable conflicts', async () => {
    const query = vi.fn();
    const staff = {
      db: { $queryRaw: query } as unknown as ScopedDb,
      organizationId: org,
      coverage: 'CAMPUS',
    };
    await refreshAcademicWaitlists(staff, 'a');
    expect(query).not.toHaveBeenCalled();
  });
  it('rechecks timetable and credit policies for staff, students and the waitlist as seats open', async () => {
    await expect(act('create-term', { ...term, dropUntil: day(-1) })).rejects.toThrow(
      'drop deadline'
    );
    await act('create-term', term);
    await act('create-term', { ...term, term: 'Concurrent', credits: '6' });
    const { id: main } = await create({});
    const lab = { sectionId: main, room: 'Lab 2', weekday, startMinute: '550', endMinute: '610' };
    await act('add-meeting', lab);
    await expect(
      create({ ...lab, term: 'Concurrent', room: 'lab 2', instructorId: 'other', courseId: 'art' })
    ).rejects.toThrow('conflict');
    await expect(create({ ...lab, room: 'Lab 3', courseId: 'art' })).rejects.toThrow('conflict');
    const { id: clash } = await create({
      ...lab,
      term: 'Concurrent',
      room: 'Lab 3',
      instructorId: 'other',
      courseId: 'art',
    });
    const { id: extra } = await create({
      courseId: 'art',
      room: 'Lab 4',
      startMinute: '610',
      endMinute: '670',
    });
    await register('a', main);
    await expect(
      act('add-meeting', { ...lab, startMinute: '710', endMinute: '770' })
    ).rejects.toThrow('registrations');
    await expect(register('a', clash)).rejects.toThrow('timetable');
    await expect(act('register', { personId: 'a', sectionId: extra })).rejects.toThrow('credit');
    expect(await run((ctx) => checkRegistrationEligibility(ctx.db, org, 'a', extra))).toBe(false);
    await expect(register('b', main)).resolves.toMatchObject({ status: 'WAITLISTED' });
    await register('b', extra);
    await drop('a', main);
    await expect(register('b', main)).resolves.toMatchObject({ status: 'WAITLISTED' });
    await drop('b', extra);
    await expect(register('b', main)).resolves.toMatchObject({ status: 'ENROLLED' });
    await expect(register('c', 'old')).rejects.toThrow('open registration');
    await expect(drop('d', 'old')).rejects.toThrow('drop deadline');
  });
  it('limits attendance and grading to assigned instructors, protects incomplete grades and enforces independent review', async () => {
    await act('create-term', { ...term, term: 'Teaching', credits: '6' });
    const { id: sectionId } = await create({
      term: 'Teaching',
      courseId: 'art',
      room: 'Studio',
      startMinute: '70',
      endMinute: '130',
      capacity: '2',
    });
    const { id: enrollmentId } = await register('a', sectionId);
    const { id: another } = await register('c', sectionId);
    const meeting = { classDate: day(-2), startMinute: '70' };
    const mark = { ...meeting, enrollmentId, status: 'PRESENT' };
    await expect(act('class-attendance', mark, 'other')).rejects.toThrow('your section');
    await expect(
      act('class-attendance', { ...mark, startMinute: '90' }, 'teacher')
    ).rejects.toThrow('scheduled class');
    const entry = { id: enrollmentId, previous: '', value: 'PRESENT' };
    const save = (entries: unknown[], target: unknown = { kind: 'attendance', ...meeting }) =>
      act('save-sheet', { sheet: JSON.stringify({ sectionId, entries, target }) }, 'teacher');
    await expect(save([entry, { ...entry, id: another, value: 'INVALID' }])).rejects.toThrow(
      'attendance status'
    );
    await save([entry, { ...entry, id: another, value: 'ABSENT' }]);
    await expect(save([entry])).rejects.toThrow('register has changed');
    const view = (user: Actor) =>
      run(
        (ctx) => readClass(ctx, { section: sectionId, meeting: meeting.classDate + '_70' }),
        user
      );
    expect((await view('other')).current).toBeUndefined();
    expect((await view('teacher')).rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ attendance: 'PRESENT' })])
    );
    const add = (label: string, weight: string, maximum: string) =>
      act('add-assessment', { sectionId, label, weight, maximum }, 'teacher');
    const part = await add('Lab', '30', '40');
    await expect(add('Paper', '80', '60')).rejects.toThrow('100%');
    const paper = await add('Paper', '70', '60');
    await expect(act('submit-grade', { enrollmentId, mark: '80' }, 'teacher')).rejects.toThrow(
      'gradebook'
    );
    await expect(
      act('score-assessment', { enrollmentId, assessmentId: part.id, score: '41' }, 'teacher')
    ).rejects.toThrow('maximum score');
    await act('score-assessment', { enrollmentId, assessmentId: part.id, score: '31' }, 'exam');
    await expect(drop('a', sectionId)).rejects.toThrow('scores');
    await expect(act('submit-gradebook', { enrollmentId }, 'teacher')).rejects.toThrow(
      'complete gradebook'
    );
    await save([{ ...entry, value: '52' }], { kind: 'scores', assessmentId: paper.id });
    const grade = await act('submit-gradebook', { enrollmentId }, 'teacher');
    expect(grade.mark).toBe(84);
    const read = () => run((ctx) => readLearnerTeaching(ctx.db, org, 'a'));
    expect((await read()).find((e) => e.id === enrollmentId)?.breakdown).toBeNull();
    await expect(act('publish-grade', { gradeId: grade.id }, 'exam')).rejects.toThrow('distinct');
    const correction = { gradeId: grade.id, reason: 'Check the paper score' };
    await expect(act('return-grade', correction, 'exam')).rejects.toThrow('independent');
    await act('return-grade', correction);
    await expect(act('publish-grade', { gradeId: grade.id })).rejects.toThrow('distinct');
    await expect(
      run(
        (ctx) =>
          ctx.db
            .$executeRaw`UPDATE university_grades SET moderation_history='[]' WHERE id=${grade.id}`
      )
    ).rejects.toThrow('moderation record');
    await save([{ ...entry, value: '53', previous: '52' }], {
      kind: 'scores',
      assessmentId: paper.id,
    });
    const updated = await act('submit-gradebook', { enrollmentId }, 'teacher');
    expect(updated.id).not.toBe(grade.id);
    const submitted = (await view('registrar')).rows?.find((r) => r.id === enrollmentId);
    expect(submitted).toMatchObject({
      can_publish: true,
      last_return: { reason: correction.reason, mark: 84 },
      grade_status: 'DRAFT',
    });
    await expect(act('publish-grade', { gradeId: grade.id })).rejects.toThrow('distinct');
    await act('publish-grade', { gradeId: updated.id });
    expect((await read()).find((e) => e.id === enrollmentId)).toMatchObject({
      computed_mark: 85,
      meetings: [{ status: 'PRESENT' }],
    });
    await expect(
      act('score-assessment', { enrollmentId, assessmentId: part.id, score: '34' }, 'teacher')
    ).rejects.toThrow('submitted');
    const audit = await act('degree-audit', { studentProgramId: 'a' });
    expect(audit).toMatchObject({
      courses: expect.arrayContaining([
        expect.objectContaining({
          weighted_components: expect.arrayContaining([
            { assessment: 'Lab', weight: 30, score: 31, maximum: 40 },
          ]),
        }),
      ]),
    });
  });
  it('assigns exam seats only after drops close and only with room for every student', async () => {
    const { id: exam } = await act(
      'schedule-exam',
      {
        section: 'exam-section',
        assessment: 'Final',
        day: day(10),
        room: 'Hall',
        start: '12:00',
        end: '14:00',
      },
      'exam'
    );
    await expect(act('seat-exam', { exam, capacity: '1' }, 'exam')).rejects.toThrow(
      'room must fit'
    );
    await expect(act('seat-exam', { exam, capacity: '2' }, 'exam')).resolves.toMatchObject({
      seatsAssigned: 2,
    });
    await expect(act('seat-exam', { exam, capacity: '2' }, 'exam')).rejects.toThrow('unseated');
  });
  it('closes an ended term only after moderation and appeals, releases waiters and permits conferral', async () => {
    const enrollmentId = 'old-row';
    const close = () => act('close-term', { term: 'Ended' });
    await expect(close()).rejects.toThrow('outstanding');
    const grade = await act('submit-grade', { enrollmentId, mark: '76' }, 'teacher');
    await expect(close()).rejects.toThrow('outstanding');
    await act('publish-grade', { gradeId: grade.id }, 'exam');
    const appeal = await run((ctx) => appealGrade(ctx, 'd', enrollmentId, 'Check total'));
    await expect(close()).rejects.toThrow('appeals');
    await act(
      'resolve-appeal',
      { appealId: appeal.id, outcome: 'Uphold', reason: 'Correct total' },
      'exam'
    );
    await close();
    const results = await run(
      (ctx) => ctx.db.$queryRaw`SELECT status FROM university_enrollments WHERE id='wait'`
    );
    expect(results).toEqual([{ status: 'WITHDRAWN' }]);
    await expect(close()).rejects.toThrow('ended term');
    await expect(
      act('confer', { studentProgramId: 'd', credential: 'D1' })
    ).resolves.toHaveProperty('id');
  });
});
