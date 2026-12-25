/**
 * Set TEST_DATABASE_URL (restricted role) and TEST_MIGRATION_DATABASE_URL
 * (owner with CREATEDB) on the same local _test database, then run
 * node --conditions=react-server --import tsx scripts/rehearse-university-import.ts --run [--students=50]
 * Creates and removes an isolated database. No source organization is copied.
 */
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { ScopedDb } from '../src/lib/tenancy/scoped-db';
import type { UniversityOffice } from '../src/lib/university/office-types';
import { splitCohort, type Student } from '../src/lib/university/manifest';

const args = process.argv.slice(2);
const count = Number(args.find((arg) => arg.startsWith('--students='))?.split('=')[1] ?? 25000);
const url = process.env.TEST_DATABASE_URL;
if (!args.includes('--run') || !url || !Number.isInteger(count) || count < 1 || count > 25000)
  throw new Error('Provide --run and TEST_DATABASE_URL. Student count must be 1–25000.');
const endpoint = new URL(url);
const owner = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? '');
const role = decodeURIComponent(endpoint.username);
if (
  !['postgresql:', 'postgres:'].includes(endpoint.protocol) ||
  !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
  endpoint.search ||
  owner.search ||
  owner.host !== endpoint.host ||
  owner.pathname !== endpoint.pathname ||
  owner.protocol !== endpoint.protocol ||
  owner.username === endpoint.username ||
  !/^[a-zA-Z0-9_]+$/.test(role) ||
  !/^\/[a-zA-Z0-9_]+_test$/.test(endpoint.pathname)
)
  throw new Error('Use a local PostgreSQL database ending in _test without query parameters.');
const database = 'import_' + randomUUID().replaceAll('-', '') + '_test';
endpoint.pathname = owner.pathname = '/' + database;
process.env.DATABASE_URL = endpoint.toString();
const org = 'import-' + randomUUID();
const ids = {
  preparer: org + '-a',
  validator: org + '-b',
  signer: org + '-c',
  instructor: org + '-d',
};
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

const started = Date.now();
const seconds = () => Math.round((Date.now() - started) / 10) / 100;
async function seed(db: ScopedDb) {
  const [
    { defaultDepartmentRowsForVertical, roleTemplatesForVertical },
    { resolveOrganizationEntitlements },
    access,
    { admissionsOffice, academicsOffice },
  ] = await Promise.all([
    import('../src/lib/vertical-catalog'),
    import('../src/lib/entitlements'),
    import('../src/lib/university/access'),
    import('../src/lib/university/academics'),
  ]);
  await db.organizationDepartment.createMany({
    data: defaultDepartmentRowsForVertical('UNIVERSITY').map((row) => ({
      ...row,
      organizationId: org,
    })),
  });
  for (const [key, actors] of [
    ['university-registrar', [ids.preparer, ids.validator]],
    ['university-finance-approver', [ids.signer]],
    ['university-instructor', [ids.instructor]],
  ] as const) {
    const definition = roleTemplatesForVertical('UNIVERSITY').find((role) => role.key === key)!;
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
    for (const id of actors) {
      await db.user.create({
        data: {
          id,
          organizationId: org,
          organizationRoleId: role.id,
          name: key,
          email: id + '@example.invalid',
          role: 'EMPLOYEE',
          department: 'REGISTRY',
          title: key,
          status: 'ACTIVE',
        },
      });
      await db.$executeRaw`INSERT INTO university_staff_scopes(organization_id,user_id,level) VALUES(${org},${id},'INSTITUTION')`;
    }
  }
  const entitlements = await resolveOrganizationEntitlements(org, db);
  async function invoke(
    db: ScopedDb,
    office: UniversityOffice,
    key: string,
    input: Record<string, string>,
    userId = ids.preparer
  ) {
    await db.$queryRaw`SELECT set_config('app.current_user_id',${userId},true)`;
    const staff = await access.universityStaffContext(db, org, userId, entitlements);
    const action = office.actions.find((a) => a.key === key)!;
    assert(access.canPerformOfficeAction(staff, office, action), 'Office access denied for ' + key);
    await access.bindOfficeScope(staff, office);
    return (await action.run(staff, input)) as Record<string, string>;
  }
  const office = (target: UniversityOffice, key: string, input: Record<string, string>) =>
    invoke(db, target, key, input);
  const campus = await office(admissionsOffice, 'create-campus', {
    name: 'Rehearsal campus',
    recognition: 'Synthetic',
  });
  const program = await office(admissionsOffice, 'create-program', {
    campusId: campus.id,
    name: 'Computing',
    code: 'CS',
    pqr: 'Synthetic PQR',
    accreditation: 'Synthetic accreditation',
    validFrom: '2021-01-01',
    validTo: '2030-01-01',
  });
  const intake = await office(admissionsOffice, 'create-intake', {
    programId: program.id,
    label: 'Rehearsal intake',
    version: 'CUR-1',
    credits: '3',
    passMark: '50',
    capacity: String(count),
    opens: '2022-01-01',
    closes: '2022-08-01',
    starts: '2022-09-01',
  });
  const course = await office(admissionsOffice, 'add-course', {
    intakeId: intake.id,
    code: 'CS101',
    name: 'Foundations',
    credits: '3',
    requirement: 'Required',
  });
  const approval = await office(admissionsOffice, 'approve-intake', { intakeId: intake.id });
  assert.equal(approval.status, 'APPROVED');
  const term = 'Autumn 2022';
  await office(academicsOffice, 'create-term', {
    term,
    starts: '2022-09-01',
    ends: '2022-12-31',
    registerFrom: '2022-08-01',
    registerUntil: '2022-09-07',
    dropUntil: '2022-09-15',
    credits: '12',
  });
  const sections: string[] = [];
  for (let i = 0; i < Math.ceil(count / 5000); i++) {
    const section = await office(academicsOffice, 'create-section', {
      courseId: course.id,
      instructorId: ids.instructor,
      term,
      label: 'Section ' + i,
      room: 'Hall ' + i,
      weekday: String(i + 1),
      startMinute: '540',
      endMinute: '600',
      capacity: '5000',
    });
    sections.push(section.id);
  }
  return { invoke, sections, intake };
}
async function rehearse() {
  const [{ withPlatformDb, withTenantDb }, { importsOffice }, { syncPlatformCatalog }] =
    await Promise.all([
      import('../src/lib/tenancy/scoped-db'),
      import('../src/lib/university/imports'),
      import('../prisma/catalog-sync'),
    ]);
  await withPlatformDb(
    async (tx) => {
      const [runtime] = await tx.$queryRaw<
        { bypass: boolean }[]
      >`SELECT (rolsuper OR rolbypassrls OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='university_people'::regclass),'member')) AS bypass FROM pg_roles WHERE rolname=current_user`;
      assert.equal(runtime.bypass, false, 'Use the restricted runtime role.');
      await syncPlatformCatalog(tx);
      const suite = await tx.platformPackage.findFirstOrThrow({
        where: { key: 'university-integrated', active: true },
      });
      await tx.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: org,
          displayName: 'Rehearsal University',
          vertical: 'UNIVERSITY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
          currency: 'PKR',
          timezone: 'Asia/Karachi',
          packageId: suite.id,
          seatLimit: 250,
        },
      });
    },
    { timeout: 120000 }
  );
  const options = { timeout: 120000, skipDrain: true };
  const { invoke, sections, intake } = await withTenantDb(org, seed, options);
  // Four in five accounts are clear. The others exercise both opening signs.
  const students: Student[] = Array.from({ length: count }, (_, i) => {
    const legacyId = 'CS-' + (i + 1),
      fullName = 'Synthetic student ' + (i + 1);
    const snapshot = {
      cohort: { student: fullName, program: 'Computing' },
      courses: [{ course: 'Foundations', code: 'CS101', mark: 80, credits: 3 }],
    };
    return {
      legacyId,
      fullName,
      email: 'student-' + i + '@example.invalid',
      intakeId: intake.id,
      status: 'ACTIVE',
      matriculatedOn: '2022-09-01',
      participation: [
        { sectionId: sections[Math.floor(i / 5000)], recordedOn: '2022-12-15', mark: 80 },
      ],
      transcript: {
        sourceReference: 'TR-' + legacyId,
        issuedOn: '2023-01-01',
        version: '1',
        documentSha256: hash(JSON.stringify(snapshot)),
        snapshot,
      },
      ...(i % 5 === 0
        ? {
            openingBalance: {
              reference: 'AR-' + legacyId,
              signedPaisa: i % 10 === 0 ? 12345 : -6789,
              asOf: '2023-01-01',
            },
          }
        : {}),
    };
  });
  const controls = {
    students: count,
    activeStudents: count,
    enrollments: count,
    transcripts: count,
    openingDebitPaisa: Math.ceil(count / 10) * 12345,
    openingCreditPaisa: Math.floor((count + 4) / 10) * 6789,
  };
  const { chunks } = splitCohort({ format: 1, students, controls });
  const durations: number[] = [];
  for (const [i, chunk] of chunks.entries()) {
    const begin = Date.now();
    const manifest = JSON.stringify(chunk),
      digest = hash(manifest);
    const source = {
      sourceSystem: 'Synthetic SIS',
      sourceBatch: 'batch-' + i,
      revision: '1',
      manifest,
      evidence: 'Rehearsal ' + i,
      digest,
    };
    await withTenantDb(
      org,
      async (db) => {
        const office = (
          office: UniversityOffice,
          key: string,
          input: Record<string, string>,
          userId?: string
        ) => invoke(db, office, key, input, userId);
        const stage = await office(importsOffice, 'stage', source);
        assert.equal(stage.state, 'STAGED');
        const input = { batchId: stage.id, digest };
        assert.equal(
          (await office(importsOffice, 'validate', input, ids.validator)).state,
          'VALIDATED'
        );
        assert.equal((await office(importsOffice, 'finance', input, ids.signer)).signed, true);
        assert.equal((await office(importsOffice, 'finalize', input)).state, 'FINALIZED');
        assert.equal((await office(importsOffice, 'stage', source)).id, stage.id);
        assert.equal((await office(importsOffice, 'finalize', input)).state, 'FINALIZED');
      },
      options
    );
    durations.push(Date.now() - begin);
    if ((i + 1) % 20 === 0 || i === 0)
      console.log(
        JSON.stringify({
          completed: i + 1,
          batches: chunks.length,
          elapsedSeconds: seconds(),
          lastBatchMs: durations[i],
        })
      );
  }
  const [actual] = await withTenantDb(
    org,
    async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_user_id',${ids.preparer},true),set_config('app.university_staff_scope','institution',true),set_config('app.university_office',${importsOffice.moduleKey},true)`;
      return db.$queryRaw<Record<string, number>[]>`SELECT
    (SELECT count(*)::int FROM university_import_batches WHERE organization_id=${org} AND state='FINALIZED' AND finance_signed_by=${ids.signer}) batches,
    (SELECT count(*)::int FROM university_people WHERE organization_id=${org}) students,
    (SELECT count(*)::int FROM university_import_person_links WHERE organization_id=${org}) links,
    (SELECT count(*)::int FROM university_student_programs WHERE organization_id=${org} AND status='ACTIVE') "activeStudents",
    (SELECT count(*)::int FROM university_enrollments WHERE organization_id=${org} AND status='ENROLLED') enrollments,
    (SELECT count(*)::int FROM university_grades WHERE organization_id=${org} AND status='PUBLISHED' AND mark=80) grades,
    (SELECT count(*)::int FROM university_transcripts WHERE organization_id=${org} AND snapshot->>'type'='historic-issued-transcript') transcripts,
    (SELECT count(*)::int FROM university_challans WHERE organization_id=${org} AND fee_head='OPENING') challans,
    count(*)::int AS postings,
    coalesce(sum(amount_paisa) FILTER(WHERE kind='OPENING_DEBIT'),0)::int AS "openingDebitPaisa",
    coalesce(sum(amount_paisa) FILTER(WHERE kind='OPENING_CREDIT'),0)::int AS "openingCreditPaisa"
    FROM university_finance_entries WHERE organization_id=${org}`;
    },
    options
  );
  assert.deepEqual(actual, {
    ...controls,
    batches: chunks.length,
    links: count,
    grades: count,
    challans: Math.ceil(count / 5),
    postings: Math.ceil(count / 5),
  });
  durations.sort((a, b) => a - b);
  return {
    ...actual,
    p95BatchMs: durations[Math.ceil(0.95 * durations.length) - 1],
    maxBatchMs: durations.at(-1),
  };
}

async function main() {
  const admin = new Client({ connectionString: process.env.TEST_MIGRATION_DATABASE_URL });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + database);
    try {
      const extensions = new Client({ connectionString: owner.toString() });
      await extensions.connect();
      try {
        await extensions.query(await readFile('prisma/prepare-extensions.sql', 'utf8'));
      } finally {
        await extensions.end();
      }
      execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
        env: { ...process.env, MIGRATION_DATABASE_URL: owner.toString() },
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      const setup = new Client({ connectionString: owner.toString() });
      await setup.connect();
      try {
        await setup.query(`GRANT USAGE ON SCHEMA public TO "${role}";
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}";
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
      } finally {
        await setup.end();
      }
      const { db } = await import('../src/lib/db');
      try {
        const results = await rehearse();
        console.log(JSON.stringify({ ...results, elapsedSeconds: seconds() }));
      } finally {
        await db.$disconnect();
      }
    } finally {
      // The application supplies its own pg.Pool. Prisma disconnects its
      // adapter before that pool retires idle sessions (10 seconds by default).
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const clients = await admin.query(
          'SELECT 1 FROM pg_stat_activity WHERE datname=$1 LIMIT 1',
          [database]
        );
        if (!clients.rowCount) break;
        await delay(500);
      }
      await admin.query('DROP DATABASE ' + database);
      console.log('Removed the disposable rehearsal database.');
    }
  } finally {
    await admin.end();
  }
}
void main();
