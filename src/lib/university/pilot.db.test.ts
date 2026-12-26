// @vitest-environment node
import { verifiedUniversityEvidence } from '../../../tests/helpers/university-evidence';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { defaultDepartmentRowsForVertical, roleTemplatesForVertical } from '@/lib/vertical-catalog';
import type { UniversityOffice } from './office-types';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

const url = process.env.TEST_DATABASE_URL;
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const rolledBack = new Error('Successful pilot fixture rollback');

/** Set TEST_DATABASE_URL to a migrated disposable database using its non-owner application role.
 * The real integrated commercial package must have been published by the normal catalog sync.
 * One outer transaction discards all tenant and provider fixtures, even on failure. */
describe.skipIf(!url)('University pilot from application to degree on PostgreSQL', () => {
  it('reconciles a learner, two financial postings, LMS delivery, grades and the issued award', async () => {
    assertDisposableRlsDatabase(url!);
    process.env.DATABASE_URL = url;
    const [
      { withPlatformDb, withOrganizationDefaults },
      { resolveOrganizationEntitlements },
      academic,
      finance,
      integrations,
      access,
      inbound,
    ] = await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('@/lib/entitlements'),
      import('./academics'),
      import('./finance'),
      import('./events'),
      import('./access'),
      import('./inbound'),
    ]);
    // Restore the failed statement before the tenant helper restores its GUCs;
    // otherwise PostgreSQL's aborted-transaction error masks the failing business operation.
    async function inTenant<T>(tx: ScopedDb, tenant: string, work: (db: ScopedDb) => Promise<T>) {
      await tx.$executeRawUnsafe('SAVEPOINT pilot_tenant');
      return withOrganizationDefaults(tx, tenant, async (db) => {
        try {
          return await work(db);
        } catch (error) {
          await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pilot_tenant');
          throw error;
        }
      });
    }
    const prefix = 'unipilot-' + randomUUID();
    const org = prefix + '-a',
      other = prefix + '-b',
      person = prefix + '-learner';
    const actors = {
      admin: prefix + '-admin',
      registrar: prefix + '-registrar',
      faculty: prefix + '-faculty',
      examiner: prefix + '-examiner',
      bursar: prefix + '-bursar',
      approver: prefix + '-approver',
    };
    const bindings = [
      [actors.admin, 'university-admin'],
      [actors.registrar, 'university-registrar'],
      [actors.faculty, 'university-instructor'],
      [actors.examiner, 'university-examinations-officer'],
      [actors.bursar, 'university-bursar'],
      [actors.approver, 'university-finance-approver'],
    ] as const;
    try {
      await withPlatformDb(
        async (tx) => {
          const [runtime] = await tx.$queryRaw<
            { bypass: boolean }[]
          >`SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname=current_user`;
          expect(runtime.bypass).toBe(false);
          const suite = await tx.platformPackage.findFirstOrThrow({
            where: { key: 'university-integrated', active: true },
          });
          for (const id of [org, other])
            await tx.organization.create({
              data: {
                id,
                slug: id,
                legalName: id,
                displayName: 'Pilot University',
                vertical: 'UNIVERSITY',
                status: 'ACTIVE',
                deploymentMode: 'SHARED',
                currency: 'PKR',
                timezone: 'Asia/Karachi',
                packageId: suite.id,
                seatLimit: 250,
              },
            });
          await inTenant(tx, org, async (db) => {
            await db.organizationDepartment.createMany({
              data: defaultDepartmentRowsForVertical('UNIVERSITY').map((row) => ({
                ...row,
                organizationId: org,
              })),
            });
            for (const [id, key] of bindings) {
              const definition = roleTemplatesForVertical('UNIVERSITY').find(
                (role) => role.key === key
              )!;
              const role = await db.organizationRole.create({
                data: {
                  organizationId: org,
                  key,
                  name: definition.name,
                  isSystem: true,
                  permissions: {
                    create: definition.capabilities.map((capability) => ({
                      organizationId: org,
                      capability,
                      effect: 'ALLOW',
                    })),
                  },
                },
              });
              await db.user.create({
                data: {
                  id,
                  organizationId: org,
                  organizationRoleId: role.id,
                  name: key,
                  email: id + '@example.edu.pk',
                  role: id === actors.admin ? 'ADMIN' : 'EMPLOYEE',
                  department: 'REGISTRY',
                  title: key,
                  status: 'ACTIVE',
                },
              });
              await db.$executeRaw`INSERT INTO university_staff_scopes(organization_id,user_id,level) VALUES(${org},${id},'INSTITUTION')`;
            }
            await db.$executeRaw`INSERT INTO university_people(organization_id,id,email,full_name) VALUES(${org},${person},${person + '@example.edu.pk'},'Pilot Learner')`;
            const entitlements = await resolveOrganizationEntitlements(org, db);
            expect(entitlements.enabledModules).toEqual(
              expect.arrayContaining([
                'university-finance',
                'university-admissions',
                'university-academics',
                'university-services',
              ])
            );
            async function office(
              office: UniversityOffice,
              key: string,
              input: Record<string, string>,
              userId = actors.registrar
            ) {
              await db.$queryRaw`SELECT set_config('app.current_user_id',${userId},true)`;
              const staff = await access.universityStaffContext(db, org, userId, entitlements);
              const action = office.actions.find((a) => a.key === key)!;
              if (!access.canPerformOfficeAction(staff, office, action))
                throw new Error('Staff office refuses this action');
              await access.bindOfficeScope(staff, office);
              return (await action.run(staff, input)) as Record<string, string>;
            }
            async function connector(kind: string, actor: string) {
              const token = await db.apiToken.create({
                data: {
                  organizationId: org,
                  userId: actor,
                  tokenHash: randomUUID(),
                  prefix: 'pilot-' + randomUUID().slice(0, 6),
                  name: 'Pilot ' + kind,
                  scopes: ['university:integrations:read', 'university:integrations:write'],
                },
              });
              await office(
                integrations.integrationOffice,
                'assign-connector',
                { kind, tokenId: token.id },
                actors.admin
              );
              return {
                organizationId: org,
                userId: actor,
                userRole: 'EMPLOYEE' as const,
                scopes: token.scopes,
                tokenId: token.id,
                db,
                entitlements,
              };
            }
            async function asLearner<T>(
              operation: (ctx: {
                db: ScopedDb;
                organizationId: string;
                userId: string;
              }) => Promise<T>
            ) {
              await db.$queryRaw`SELECT set_config('app.current_user_id','',true),set_config('app.university_staff_scope','',true),set_config('app.university_office','',true)`;
              return operation({ db, organizationId: org, userId: person });
            }
            const { universityReadiness, universityExport } = await import('./readiness');
            expect((await universityReadiness(db, org)).blocking).toEqual([
              'Register a recognized campus',
            ]);
            const campus = await office(academic.admissionsOffice, 'create-campus', {
              name: 'Pilot campus',
              recognition: 'HEC pilot',
            });
            const program = await office(academic.admissionsOffice, 'create-program', {
              campusId: campus.id,
              name: 'Computing',
              code: 'CS',
              pqr: 'PQR fixture',
              accreditation: 'Accreditation fixture',
              validFrom: day(-100),
              validTo: day(900),
            });
            const intake = await office(academic.admissionsOffice, 'create-intake', {
              programId: program.id,
              label: 'Pilot intake',
              version: 'CUR-1',
              credits: '3',
              passMark: '50',
              capacity: '10',
              schoolWeight: '60',
              meritVersion: 'MERIT-1',
              tuitionPkr: '12345',
              opens: day(-7),
              closes: day(1),
              starts: day(2),
            });
            const course = await office(academic.admissionsOffice, 'add-course', {
              intakeId: intake.id,
              code: 'CS101',
              name: 'Foundations',
              credits: '3',
              requirement: 'Required',
            });
            await office(academic.admissionsOffice, 'approve-intake', { intakeId: intake.id });
            const application = await asLearner((ctx) =>
              academic.submitApplication(ctx, person, intake.id, 'HSSC')
            );
            await office(academic.admissionsOffice, 'assess', {
              applicationId: application.id,
              score: '80',
              entryScore: '90',
              qualification: 'HSSC',
            });
            await office(academic.admissionsOffice, 'publish-merit', { intakeId: intake.id });
            const offer = await office(academic.admissionsOffice, 'offer', { intakeId: intake.id });
            expect(offer.id).toBe(application.id);
            const [rank] = await db.$queryRaw<
              { version: number; formula: string; score: number; rank: number }[]
            >`SELECT m.version,m.formula_version AS formula,a.merit_score::float8 AS score,a.offered_rank AS rank
          FROM university_applications a JOIN university_merit_lists m ON (a.organization_id,a.offered_list_id)=(m.organization_id,m.id) WHERE a.organization_id=${org} AND a.id=${offer.id}`;
            expect(rank).toEqual({ version: 1, formula: 'MERIT-1', score: 84, rank: 1 });
            await asLearner((ctx) => academic.acceptStudentOffer(ctx, person, offer.id));
            await verifiedUniversityEvidence(db, org, person, actors.registrar);
            const record = await office(academic.admissionsOffice, 'matriculate', {
              applicationId: offer.id,
            });
            const challan = 'MATR-' + record.id;
            const collection = await connector('bank.collection', actors.bursar);
            const settle = await connector('bank.settlement', actors.bursar);
            const gl = await connector('finance.gl-acknowledgment', actors.approver);
            const payment = {
              provider: 'Pilot Bank',
              transactionId: 'Bank-001',
              amountPaisa: 1234500,
            };
            const parsed = inbound.universityCommandSchema.parse({
              version: 1,
              kind: 'bank.collection',
              externalId: 'line-1',
              payload: { ...payment, reference: challan, valueDate: day(0) },
            });
            expect((await inbound.runUniversityCommand(collection, parsed)).replayed).toBe(false);
            expect((await inbound.runUniversityCommand(collection, parsed)).replayed).toBe(true);
            await inbound.runUniversityCommand(
              settle,
              inbound.universityCommandSchema.parse({
                version: 1,
                kind: 'bank.settlement',
                externalId: 'settlement-1',
                payload: { ...payment, date: day(0), settlement: 'Settlement-1' },
              })
            );
            const postings = await db.$queryRaw<
              { entry_key: string; kind: string; amount: number }[]
            >`SELECT entry_key,kind,amount_paisa::int AS amount FROM university_finance_entries WHERE organization_id=${org} AND reference=${challan} ORDER BY kind`;
            expect(postings.map(({ kind, amount }) => ({ kind, amount }))).toEqual([
              { kind: 'CHARGE', amount: 1234500 },
              { kind: 'PAYMENT', amount: 1234500 },
            ]);
            for (const posting of postings)
              await inbound.runUniversityCommand(
                gl,
                inbound.universityCommandSchema.parse({
                  version: 1,
                  kind: 'finance.gl-acknowledgment',
                  externalId: 'ack-' + posting.kind,
                  payload: {
                    entry: posting.entry_key,
                    journal: 'J-' + posting.kind,
                    amountPaisa: posting.amount,
                  },
                })
              );
            expect((await finance.readStudentFinance(db, org, person))[0].balancePaisa).toBe(0);
            await office(academic.academicsOffice, 'create-term', {
              term: 'Pilot term',
              starts: day(2),
              ends: day(110),
              registerFrom: day(-7),
              registerUntil: day(5),
              dropUntil: day(10),
              credits: '20',
            });
            const section = await office(academic.academicsOffice, 'create-section', {
              courseId: course.id,
              instructorId: actors.faculty,
              term: 'Pilot term',
              label: 'A',
              room: 'Hall A',
              weekday: '2',
              startMinute: '600',
              endMinute: '660',
              capacity: '5',
            });
            const enrollment = await asLearner((ctx) =>
              academic.registerStudent(ctx, person, section.id)
            );
            // Native course activity and an external roster/grade connector share a section.
            const [session] = await db.$queryRaw<
              { zone: string }[]
            >`SELECT current_setting('TimeZone') AS zone`;
            await db.$executeRaw`SET LOCAL TIME ZONE 'Asia/Karachi'`;
            const learning = await import('./learning');
            const asInstructor = async () => {
              await db.$queryRaw`SELECT set_config('app.current_user_id',${actors.faculty},true)`;
              const ctx = await access.universityStaffContext(
                db,
                org,
                actors.faculty,
                entitlements
              );
              await access.bindOfficeScope(ctx, academic.academicsOffice);
              return ctx;
            };
            const asStudent = async () =>
              asLearner(async (ctx) => ({
                ...ctx,
                admin: false,
                roleKey: 'university-learner',
                entitlements,
              }));
            const studentView = async () =>
              learning.readLearnerCourse(await asStudent(), section.id);
            const { universityModuleSetup } = await import('./readiness');
            const setup = async () =>
              (await universityModuleSetup(db, org)).map((step) => step.ready);
            expect(await setup()).toEqual([true, true, false, true]);
            const request = {
              action: 'draft',
              kind: 'ASSIGNMENT',
              title: 'A short response',
              body: 'Describe your approach.',
              dueAt: day(5) + 'T17:00',
              sectionId: section.id,
              clientRequestKey: randomUUID(),
            };
            const activity = await learning.writeStaffCourse(await asInstructor(), request);
            expect((await studentView()).items).toEqual([]);
            const answer = {
              sectionId: section.id,
              itemId: activity.id,
              revision: 0,
              body: 'My initial approach',
            };
            await expect(
              learning.submitCourseWork(await asStudent(), answer)
            ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            await learning.writeStaffCourse(await asInstructor(), {
              action: 'publish',
              sectionId: section.id,
              itemId: activity.id,
              revision: 1,
            });
            expect(await setup()).toEqual([true, true, true, true]);
            expect((await studentView()).items[0].dueAt?.toISOString()).toBe(
              day(5) + 'T12:00:00.000Z'
            );
            await expect(
              learning.submitCourseWork(await asStudent(), { ...answer, sectionId: 'unassigned' })
            ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            const work = await learning.submitCourseWork(await asStudent(), answer);
            const revision = { ...answer, revision: 1, body: 'Revised approach' };
            expect(await learning.submitCourseWork(await asStudent(), revision)).toEqual(work);
            const submissions = await learning.readStaffCourse(
              await asInstructor(),
              section.id,
              activity.id
            );
            expect(submissions.reviews).toMatchObject([
              { id: work.id, body: revision.body, revision: 2, feedback: null },
            ]);
            const feedback = {
              action: 'feedback',
              sectionId: section.id,
              submissionId: work.id,
              revision: 2,
              feedback: 'Good reasoning.',
            };
            await expect(
              learning.writeStaffCourse(await asInstructor(), { ...feedback, revision: 1 })
            ).rejects.toMatchObject({ code: 'STALE' });
            await learning.writeStaffCourse(await asInstructor(), feedback);
            expect((await studentView()).items[0].submission?.feedback).toEqual(feedback.feedback);
            await expect(
              learning.submitCourseWork(await asStudent(), { ...answer, revision: 3 })
            ).rejects.toMatchObject({ code: 'CLOSED' });
            // A learner cannot access the section under another person's identity.
            await expect(
              learning.readLearnerCourse(
                { ...(await asStudent()), userId: actors.registrar },
                section.id
              )
            ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            await expect(
              learning.readStaffCourse(
                { ...(await asInstructor()), userId: actors.examiner },
                section.id
              )
            ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            await db.$queryRaw`SELECT set_config('TimeZone',${session.zone},true)`;
            const lms = await connector('student.registered', actors.registrar);
            const { permitsUniversityDelivery } = await import('./delivery-access');
            expect(await permitsUniversityDelivery(lms, 'student.registered')).toBe(true);
            const [roster] = await db.$queryRaw<
              {
                id: string;
                payload: { enrollmentId: string; personId: string; sectionId: string };
              }[]
            >`SELECT e.id,e.payload FROM university_events e JOIN university_connector_topics t USING(organization_id,kind)
          WHERE e.organization_id=${org} AND e.kind='student.registered' AND t.token_id=${lms.tokenId} AND e.status='PENDING'`;
            expect(roster.payload).toMatchObject({
              enrollmentId: enrollment.id,
              personId: person,
              sectionId: section.id,
            });
            await integrations.recordEventReceipt(
              lms,
              roster.id,
              'FAILED',
              'LMS fixture unavailable'
            );
            const failed = await db.$queryRaw<
              { status: string }[]
            >`SELECT status FROM university_events WHERE organization_id=${org} AND id=${roster.id}`;
            expect(failed[0].status).toBe('FAILED');
            await office(
              integrations.integrationOffice,
              'replay',
              { eventId: roster.id },
              actors.admin
            );
            await integrations.recordEventReceipt(lms, roster.id, 'ACKNOWLEDGED', 'LMS roster v1');
            const gradeConnector = await connector('grade.draft', actors.faculty);
            const grade = await inbound.runUniversityCommand(
              gradeConnector,
              inbound.universityCommandSchema.parse({
                kind: 'grade.draft',
                version: 1,
                externalId: 'grade-1',
                payload: { enrollmentId: enrollment.id, mark: 82 },
              })
            );
            const draft = grade.result as { id: string; status: string };
            expect(draft.status).toBe('DRAFT');
            await expect(
              office(
                academic.academicsOffice,
                'publish-grade',
                { gradeId: draft.id },
                actors.faculty
              )
            ).rejects.toThrow('Staff office refuses');
            await office(
              academic.academicsOffice,
              'publish-grade',
              { gradeId: draft.id },
              actors.examiner
            );
            const transcript = await office(academic.academicsOffice, 'issue-transcript', {
              studentProgramId: record.id,
            });
            const award = await office(academic.academicsOffice, 'confer', {
              studentProgramId: record.id,
              credential: 'PILOT-001',
            });
            const verified = await asLearner(() => academic.readStudentAcademics(db, org, person));
            expect(verified.transcripts.some((t) => t.id === transcript.id)).toBe(true);
            expect(verified.awards).toEqual([
              expect.objectContaining({ id: award.id, credential_number: 'PILOT-001' }),
            ]);
            expect(verified.programs[0].status).toBe('GRADUATED');
            await expect(studentView()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
            expect((await universityReadiness(db, org)).blocking).toEqual([]);
            const { liveOperations } = await import('./reporting');
            const operations = await liveOperations(
              await access.universityStaffContext(db, org, actors.registrar, entitlements)
            );
            expect(operations).toContainEqual(
              expect.objectContaining({ graduated: 1, admitted: 1 })
            );
            expect(operations).toContainEqual(expect.objectContaining({ graded: 1, passed: 1 }));
            const handover = await universityExport(db, org);
            expect(handover.awards).toHaveLength(1);
            expect(handover.grades).toHaveLength(1);
            expect(handover.balances).toHaveLength(2);
            const { universityOffices } = await import('./offices');
            const services = universityOffices.get('services')!;
            await db.$executeRaw`INSERT INTO university_staff_appointments(organization_id,user_id,campus_id,reference,position,starts_on,ends_on,monthly_paisa,load_minutes)
              VALUES(${org},${actors.faculty},${campus.id},'p1','Instructor','2025-01-01','2025-01-31',100000,45)`;
            const pending = await office(
              services,
              'payroll-export',
              { month: '2025-01' },
              actors.bursar
            );
            expect(pending).not.toHaveProperty('csv');
            expect(
              await db.$queryRaw`SELECT digest FROM university_payroll_handoffs WHERE organization_id=${org}`
            ).toEqual([]);
            const sign = () =>
              office(
                services,
                'sign-payroll-export',
                { reference: pending.reference },
                actors.approver
              );
            await expect(sign()).rejects.toThrow(/appointed/);
            await office(
              universityOffices.get('scopes')!,
              'appoint-signer',
              { userId: actors.approver, kind: 'payroll-export', authority: 'Board mandate' },
              actors.admin
            );
            expect((await sign()).csv).toContain('100000');
            await expect(sign()).rejects.toThrow(/pending/);
            const [reconciliation] = await db.$queryRaw<
              { bank: string; gl: number; lms: string; distinct_approval: boolean }[]
            >`SELECT
          (SELECT status FROM university_bank_receipts WHERE organization_id=${org} AND transaction_id='Bank-001') AS bank,
          (SELECT count(*)::int FROM university_finance_gl_acknowledgments WHERE organization_id=${org}) AS gl,
          (SELECT status FROM university_events WHERE organization_id=${org} AND id=${roster.id}) AS lms,
          (SELECT submitted_by=${actors.faculty} AND approved_by=${actors.examiner} FROM university_grades WHERE organization_id=${org} AND id=${draft.id}) AS distinct_approval`;
            expect(reconciliation).toEqual({
              bank: 'SETTLED',
              gl: 2,
              lms: 'ACKNOWLEDGED',
              distinct_approval: true,
            });
          });
          await inTenant(tx, other, async (db) => {
            expect(
              await db.$queryRaw`SELECT id FROM university_learning_items WHERE organization_id=${org}`
            ).toEqual([]);
            expect(
              await db.$queryRaw`SELECT id FROM university_learning_submissions WHERE organization_id=${org}`
            ).toEqual([]);
            expect((await academic.readStudentAcademics(db, org, person)).awards).toEqual([]);
            expect(
              await db.$queryRaw`SELECT entry_key FROM university_finance_entries WHERE organization_id=${org}`
            ).toEqual([]);
          });
          throw rolledBack;
        },
        { timeout: 75000 }
      );
      throw new Error('Pilot fixture committed unexpectedly.');
    } catch (error) {
      if (error !== rolledBack) throw error;
    }
  }, 90000);
});
