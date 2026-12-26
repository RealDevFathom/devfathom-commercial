// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { UniversityContext } from './office-types';

const doubles = vi.hoisted(() => ({
  deliver: vi.fn(),
  transaction: vi.fn(),
  staff: vi.fn(),
  session: '',
  register: vi.fn(),
  licensed: true,
  status: 'ACTIVE',
}));
vi.mock('@/lib/email', () => ({ sendEmail: doubles.deliver }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: doubles.transaction,
  withPlatformDb: async () => [{ id: 'university', name: 'Trial' }],
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: doubles.session }) }),
}));
vi.mock('@/lib/university/academics', () => ({
  admissionsOffice: {},
  registerStudent: doubles.register,
}));
vi.mock('@/lib/university/access', () => ({
  withUniversityStaff: doubles.staff,
  canAccessOffice: () => true,
  UniversityAccessError: class extends Error {},
}));
import { reviewIdentity } from '@/app/(app)/university/admissions/documents/identity/[person]/actions';
import { encryptSecret } from '@/lib/secret-crypto';
vi.mock('@/lib/university/finance', () => ({}));
vi.mock('@/lib/university/community', () => ({}));
vi.mock('@/lib/university/academic-support', () => ({}));
vi.mock('@/lib/entitlements', () => ({
  hasModule: () => doubles.licensed,
  resolveCurrentOrganizationEntitlements: () => ({ vertical: 'UNIVERSITY' }),
  resolveOrganizationEntitlements: () => ({ vertical: 'UNIVERSITY' }),
}));
vi.mock('@/lib/tenancy/host', () => ({
  requestHost: (r: Request) => new URL(r.url).hostname,
  resolveExplicitOrganizationByHost: async (host: string) =>
    host === 'university.example'
      ? { id: 'university', vertical: 'UNIVERSITY', status: doubles.status }
      : null,
  isTenantLifecycleAccessible: () => true,
}));
import { recoveryActions } from './account-recovery';
import { scopesOffice } from './scopes';
import { requireMatriculationEvidence } from './evidence';
import { claimNotices, queueFeeReminders, deliverUniversityNotices } from './notices-worker';
import {
  registerLearner,
  portalTenant,
  portalHash,
  readPerson,
  saveProfile,
  sendPortalCode,
  verifyPortalCode,
} from './portal';
import {
  beginDocument,
  downloadDocument,
  finishDocument,
  storeDocumentPart,
} from './portal-documents';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const schema = 'university_portal_' + randomUUID().replaceAll('-', '');
let pool: Pool;
let setup: Pool;
function database(c: PoolClient): ScopedDb {
  async function query(parts: TemplateStringsArray, values: unknown[]) {
    const query = parts.reduce((sql, chunk, index) => sql + (index ? '$' + index : '') + chunk, '');
    return c.query(query, values);
  }
  return {
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
      (await query(parts, values)).rows,
    $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
      (await query(parts, values)).rowCount,
  } as ScopedDb;
}
async function transaction<T>(org: string, f: (db: ScopedDb) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL search_path TO ' + schema);
    await c.query("SELECT set_config('app.current_organization_id',$1,true)", [org]);
    const result = await f(database(c));
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}
function context(db: ScopedDb, userId: string): UniversityContext {
  return { db, userId, organizationId: 'university', roleKey: 'university-learner', admin: false };
}
run('learner account and private documents on PostgreSQL', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    setup = new Pool({
      connectionString:
        process.env.TEST_MIGRATION_DATABASE_URL ??
        process.env.OWNER_URL ??
        process.env.TEST_DATABASE_URL,
    });
    const {
      rows: [runtime],
    } = await pool.query(
      'SELECT quote_ident(current_user) AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user'
    );
    expect(runtime.rolsuper || runtime.rolbypassrls).toBe(false);
    const c = await setup.connect();
    try {
      await c.query('CREATE SCHEMA ' + schema);
      await c.query('SET search_path TO ' + schema);
      await c.query(
        'CREATE TABLE organizations(id text PRIMARY KEY); CREATE TABLE users("organizationId" text,id text,status text,"organizationRoleId" text,PRIMARY KEY("organizationId",id)); CREATE TABLE organization_roles("organizationId" text,id text,key text,"isSystem" boolean);'
      );
      await c.query(
        await readFile('prisma/migrations/20270111000400_university_people/migration.sql', 'utf8')
      );
      await c.query(
        await readFile(
          'prisma/migrations/20270111001600_university_identity_review/migration.sql',
          'utf8'
        )
      );
      for (const name of [
        '20270111000500_university_academics',
        '20270111000600_university_finance',
        '20270111002100_university_identity_controls',
      ]) {
        await c.query(await readFile('prisma/migrations/' + name + '/migration.sql', 'utf8'));
      }
      await c.query("INSERT INTO organizations VALUES('university'),('other')");
      await c.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + runtime.role);
      await c.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ' +
          schema +
          ' TO ' +
          runtime.role
      );
    } finally {
      c.release();
    }
    vi.stubEnv('AUTH_SECRET', 'disposable-learner-account-secret');
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', 'disposable-document-secret');
    doubles.transaction.mockImplementation(transaction);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    if (setup) {
      await setup.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await setup.end();
    }
  });
  it('limits learner access to active institutions and grace periods', async () => {
    const request = new Request('https://university.example/apply');
    try {
      for (const state of ['ONBOARDING', 'SUSPENDED', 'CANCELLED']) {
        doubles.status = state;
        await expect(portalTenant(request)).rejects.toMatchObject({ status: 404 });
      }
      doubles.status = 'GRACE';
      await expect(portalTenant(request)).resolves.toMatchObject({ status: 'GRACE' });
    } finally {
      doubles.status = 'ACTIVE';
    }
  });
  it('verifies a single-use code, bounds wrong attempts and derives the person from the tenant session', async () => {
    const request = new Request('https://university.example/apply');
    const data = await sendPortalCode(request, ' APPLICANT@example.org ');
    const text = String(doubles.deliver.mock.calls.at(-1)?.[0]?.text),
      code = text.match(/\b\d{8}\b/)![0];
    const wrong = code === '00000000' ? '99999999' : '00000000';
    expect(await verifyPortalCode(request, { challenge: data.challenge, code: wrong })).toBeNull();
    const token = await verifyPortalCode(request, { challenge: data.challenge, code });
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(await verifyPortalCode(request, { challenge: data.challenge, code })).toBeNull();
    const person = await transaction('university', (db) => readPerson(db, 'university', token!));
    expect(person?.email).toBe('applicant@example.org');
    expect(await transaction('other', (db) => readPerson(db, 'other', token!))).toBeNull();
    expect(
      await transaction('university', (db) =>
        saveProfile(context(db, person!.id), person!, {
          name: 'طالب علم',
          nationality: 'Pakistan',
          kind: 'CRC',
          number: '12345-1234567-1',
        })
      )
    ).toBeUndefined();
    await expect(
      transaction('university', (db) =>
        saveProfile(
          context(db, person!.id),
          { ...person!, identity_kind: 'CNIC' },
          {
            name: 'طالب علم',
            nationality: 'Pakistan',
            kind: 'CNIC',
            number: '',
          }
        )
      )
    ).rejects.toThrow('Enter the identification number');
    const locked = await sendPortalCode(request, 'other@example.org');
    const real = String(doubles.deliver.mock.calls.at(-1)?.[0]?.text).match(/\b\d{8}\b/)![0];
    for (let i = 0; i < 5; i++)
      expect(
        await verifyPortalCode(request, {
          ...locked,
          code: real === '00000000' ? '99999999' : '00000000',
        })
      ).toBeNull();
    expect(await verifyPortalCode(request, { ...locked, code: real })).toBeNull();
    await expect(
      sendPortalCode(new Request('https://unrecognized.example'), 'another@example.org')
    ).rejects.toThrow('unavailable');
    doubles.licensed = false;
    try {
      await expect(sendPortalCode(request, 'another@example.org')).rejects.toThrow('unavailable');
    } finally {
      doubles.licensed = true;
    }
  });
  it('audits sensitive staff reads and binds a verification decision to the evidence revision and reviewer', async () => {
    const person = randomUUID(),
      staff = randomUUID();
    await transaction('university', async (db) => {
      await db.$executeRaw`INSERT INTO users("organizationId",id) VALUES('university',${staff}),('university','admin')`;
      await db.$executeRaw`INSERT INTO organization_roles VALUES ('university','review','university-admissions-officer',true)`;
      await db.$executeRaw`UPDATE users SET "organizationRoleId"='review',status='ACTIVE' WHERE id=${staff}`;
      await db.$executeRaw`INSERT INTO university_people(organization_id,id,email,full_name,nationality,identity_kind,identity_ciphertext) VALUES('university',${person},'evidence@example.org','Test Applicant','Pakistan','CNIC',${encryptSecret('1234512345671')})`;
    });
    doubles.staff.mockImplementation((fn: (ctx: UniversityContext) => Promise<unknown>) =>
      transaction('university', async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_user_id',${staff},true)`;
        return fn({ ...context(db, staff), roleKey: 'university-admissions-officer' });
      })
    );
    const form = (action: string, id?: string) => {
      const f = new FormData();
      f.set('reason', 'Document reviewed');
      f.set('action', action);
      if (id) f.set('reviewId', id);
      return f;
    };
    const designate = (actor: string, access: string) =>
      transaction('university', (db) =>
        scopesOffice.actions
          .find((a) => a.key === 'designate-reviewer')!
          .run(
            { ...context(db, actor), admin: true },
            { userId: staff, access, reason: 'Admissions desk' }
          )
      );
    await expect(designate(staff, 'Designate')).rejects.toThrow('another administrator');
    expect((await reviewIdentity(person, { message: '' }, form('open'))).review).toBeUndefined();
    await expect(designate('admin', 'Designate')).resolves.toMatchObject({ active: true });
    const blank = form('open');
    blank.set('reason', ' ');
    expect((await reviewIdentity(person, { message: '' }, blank)).review).toBeUndefined();
    const first = await reviewIdentity(person, { message: '' }, form('open'));
    expect(first.review?.number).toBe('1234512345671');
    await transaction(
      'university',
      (db) =>
        db.$executeRaw`UPDATE university_people SET identity_revision=2 WHERE id=${person} AND organization_id='university'`
    );
    expect(
      (await reviewIdentity(person, { message: '' }, form('verify', first.review!.id))).message
    ).toContain('current evidence');
    const reopened = await reviewIdentity(person, { message: '' }, form('open'));
    expect(
      (await reviewIdentity(person, { message: '' }, form('verify', reopened.review!.id))).message
    ).toBe('Decision recorded.');
    expect(
      (await reviewIdentity(person, { message: '' }, form('correct', reopened.review!.id))).message
    ).toContain('current evidence');
    const rows = await transaction(
      'university',
      (db) =>
        db.$queryRaw<
          { kind: string }[]
        >`SELECT kind FROM university_identity_reviews WHERE person_id=${person} ORDER BY occurred_at`
    );
    expect(rows.map((r) => r.kind)).toEqual(['OPENED', 'OPENED', 'VERIFIED']);
    const duplicate = randomUUID();
    await transaction('university', async (db) => {
      await db.$executeRaw`INSERT INTO university_people(organization_id,id,email,full_name,nationality,identity_kind,identity_ciphertext) VALUES('university',${duplicate},'again@example.org','Another Applicant','Pakistan','NICOP',${encryptSecret('1234512345671')})`;
      await db.$executeRaw`INSERT INTO university_campuses(organization_id,id,name,recognition_ref) VALUES('university','campus','Main','HEC')`;
      await db.$executeRaw`INSERT INTO university_programs(organization_id,id,campus_id,name,code,pqr_reference,accreditation_reference,valid_from,valid_to)
        VALUES('university','program','campus','Computer science','CS','Q1','A1',current_date,current_date+365)`;
      await db.$executeRaw`INSERT INTO university_intakes(organization_id,id,program_id,label,curriculum_version,required_credits,pass_mark,capacity,opens_on,closes_on,starts_on)
        VALUES('university','intake','program','Autumn','C1',3,50,10,current_date,current_date+3,current_date+5)`;
    });
    const secondRecord = await reviewIdentity(duplicate, { message: '' }, form('open'));
    expect(secondRecord.review?.duplicate).toBe(person);
    expect(
      (await reviewIdentity(duplicate, { message: '' }, form('verify', secondRecord.review!.id)))
        .message
    ).toContain('verified record already exists');
    const correction = form('correct', secondRecord.review!.id);
    correction.set('feedback', 'DUPLICATE');
    await expect(reviewIdentity(duplicate, { message: '' }, correction)).resolves.toMatchObject({
      message: 'Decision recorded.',
    });
    const check = () =>
      transaction('university', (db) =>
        requireMatriculationEvidence(context(db, staff), person, 'intake')
      );
    await expect(check()).rejects.toThrow('Identity, Qualification');
    async function file(
      label: string,
      hash: string,
      decision: 'correct-document' | 'verify-document'
    ) {
      const document = await transaction('university', async (db) => {
        const [row] = await db.$queryRaw<
          { id: string }[]
        >`INSERT INTO university_documents(organization_id,person_id,label,filename,mime,file_hash,byte_size,complete)
          VALUES('university',${person},${label},${hash + '.pdf'},'application/pdf',${portalHash(hash)},20,true) RETURNING id`;
        return row.id;
      });
      const inspected = await reviewIdentity(person, { message: '' }, form('open'));
      const entry = form(decision, inspected.review!.id);
      entry.set('document', document);
      entry.set('feedback', 'ILLEGIBLE');
      expect((await reviewIdentity(person, { message: '' }, entry)).message).toContain('Download');
      await transaction(
        'university',
        (
          db
        ) => db.$executeRaw`INSERT INTO university_document_reads(organization_id,document_id,actor_id,actor_realm)
        VALUES('university',${document},${staff},'staff')`
      );
      expect((await reviewIdentity(person, { message: '' }, entry)).message).toContain(
        'Document decision recorded'
      );
    }
    await file('Identity', 'photo', 'verify-document');
    await file('Qualification', 'result', 'correct-document');
    await expect(check()).rejects.toThrow('Qualification');
    await file('Qualification', 'better', 'verify-document');
    const qualificationHistory = () =>
      transaction(
        'university',
        (db) => db.$queryRaw`
      SELECT d.filename, v.decision FROM university_documents d JOIN university_document_reviews v
      ON d.organization_id=v.organization_id AND d.id=v.document_id
      WHERE d.person_id=${person} AND d.label='Qualification'
      ORDER BY d.created_at, d.id`
      );
    const history = [
      { filename: 'result.pdf', decision: 'CORRECTION' },
      { filename: 'better.pdf', decision: 'VERIFIED' },
    ];
    expect(await qualificationHistory()).toEqual(history);
    // Replaying A after verified B cannot silently succeed, change the current file,
    // or discard either review decision, even when A is renamed.
    await expect(
      transaction('university', (db) =>
        beginDocument(context(db, person), {
          label: 'Qualification',
          filename: 'renamed.pdf',
          mime: 'application/pdf',
          size: 20,
          hash: portalHash('result'),
        })
      )
    ).rejects.toMatchObject({
      status: 409,
      details: { field: 'file', currentFilename: 'better.pdf' },
    });
    const afterReplay = await reviewIdentity(person, { message: '' }, form('open'));
    expect(afterReplay.review?.documents.filter((d) => d.label === 'Qualification')).toMatchObject([
      history[1],
    ]);
    expect(await qualificationHistory()).toEqual(history);
    await expect(check()).resolves.toBeUndefined();
    const requireEquivalence = () =>
      transaction('university', (db) =>
        scopesOffice.actions
          .find((a) => a.key === 'required-evidence')!
          .run(
            { ...context(db, 'admin'), admin: true },
            { intakeId: 'intake', additional: 'Equivalence' }
          )
      );
    await requireEquivalence();
    await expect(check()).rejects.toThrow('Equivalence');
    await file('Equivalence', 'certificate', 'verify-document');
    await expect(check()).resolves.toBeUndefined();
    await transaction('university', async (db) => {
      const alerts = await db.$queryRaw<
        { message_en: string }[]
      >`SELECT message_en FROM university_learner_notices WHERE person_id=${person}`;
      expect(alerts).toHaveLength(1);
      expect(alerts[0].message_en).toContain('clearer copy');
      expect(alerts[0].message_en).not.toContain('Document reviewed');
    });
    const session = 'z'.repeat(43);
    const currentPerson = () =>
      transaction('university', (db) => readPerson(db, 'university', session));
    await transaction('university', async (db) => {
      await db.$executeRaw`INSERT INTO university_portal_sessions(organization_id,person_id,token_hash,expires_at)
        VALUES('university',${person},${portalHash(session)},now()+interval '1 hour')`;
      await db.$executeRaw`INSERT INTO university_applications(organization_id,person_id,intake_id,status)
        VALUES('university',${person},'intake','MATRICULATED')`;
      await db.$executeRaw`INSERT INTO university_student_programs(organization_id,person_id,intake_id)
        VALUES('university',${person},'intake')`;
    });
    const register = () =>
      registerLearner(new Request('https://university.example/apply/portal/register'), 'section');
    doubles.session = session;
    await register();
    expect(doubles.register).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'university' }),
      person,
      'section'
    );
    doubles.session = 'x'.repeat(43);
    await expect(register()).rejects.toMatchObject({ status: 401 });
    doubles.session = session;
    doubles.licensed = false;
    try {
      await expect(register()).rejects.toMatchObject({ status: 404 });
    } finally {
      doubles.licensed = true;
      doubles.session = '';
    }
    expect(doubles.register).toHaveBeenCalledTimes(1);
    const record = await currentPerson();
    expect(record).toMatchObject({ matriculated: true, identity_status: 'VERIFIED' });
    const edit = async () =>
      transaction('university', (db) =>
        saveProfile(context(db, person), record!, {
          name: 'Corrected Name',
          nationality: 'Pakistan',
          kind: 'CNIC',
          number: '',
        })
      );
    await expect(edit()).rejects.toThrow('Contact admissions');
    expect((await currentPerson())?.full_name).toBe('Test Applicant');
    const reopen = await reviewIdentity(person, { message: '' }, form('open'));
    const request = form('correct', reopen.review!.id);
    request.set('feedback', 'MISMATCH');
    expect((await reviewIdentity(person, { message: '' }, request)).message).toBe(
      'Decision recorded.'
    );
    expect((await currentPerson())?.feedback).toBe('MISMATCH');
    await edit();
    expect(await currentPerson()).toMatchObject({
      full_name: 'Corrected Name',
      identity_status: null,
      feedback: null,
    });
    await expect(check()).rejects.toThrow('current identity');
    await expect(designate('admin', 'Revoke')).resolves.toMatchObject({ active: false });
    expect((await reviewIdentity(person, { message: '' }, form('open'))).review).toBeUndefined();
    expect(
      await transaction('other', (db) => db.$queryRaw`SELECT * FROM university_identity_reviewers`)
    ).toEqual([]);
  });
  it('bounds new upload bytes and count per applicant over 24 hours, including concurrent reservations', async () => {
    const createPerson = (name: string) =>
      transaction(
        'university',
        async (db) =>
          (
            await db.$queryRaw<
              { id: string }[]
            >`INSERT INTO university_people(organization_id,email) VALUES('university',${name + '@example.test'}) RETURNING id`
          )[0].id
      );
    const one = await createPerson('byte-allowance');
    const two = await createPerson('count-allowance');
    const reserve = (person: string, index: number, size: number) =>
      transaction('university', (db) =>
        beginDocument(context(db, person), {
          label: 'Qualification',
          filename: 'proof.pdf',
          mime: 'application/pdf',
          size,
          hash: portalHash(String(index)),
        })
      );
    const large = 5 * 1024 * 1024;
    const first = await reserve(one, 1, large);
    const concurrent = await Promise.allSettled([reserve(one, 2, large), reserve(one, 3, large)]);
    expect(concurrent.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(reserve(one, 4, 1)).rejects.toMatchObject({ status: 429 });
    expect((await reserve(one, 1, large)).id).toBe(first.id);
    for (let i = 0; i < 4; i++) await reserve(two, i, 1);
    await expect(reserve(two, 4, 1)).rejects.toMatchObject({ status: 429 });
    await transaction(
      'university',
      (db) =>
        db.$executeRaw`UPDATE university_documents SET created_at=now()-interval '25 hours' WHERE person_id=${two}`
    );
    await expect(reserve(two, 4, 1)).resolves.toHaveProperty('id');
  });
  it('resumes an interrupted encrypted upload and refuses access by another learner', async () => {
    const [p] = await transaction(
      'university',
      (db) =>
        db.$queryRaw<
          { id: string }[]
        >`INSERT INTO university_people(organization_id,email) VALUES('university','file-owner@example.org') RETURNING id`
    );
    const file = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(300000, 48)]);
    const meta = {
      label: 'Qualification',
      filename: 'result.pdf',
      mime: 'application/pdf',
      size: file.length,
      hash: portalHash(file),
    };
    const own = <T>(f: (ctx: UniversityContext) => Promise<T>) =>
      transaction('university', (db) => f(context(db, p.id)));
    const start = await own((ctx) => beginDocument(ctx, meta));
    const part0 = file.subarray(0, 256 * 1024).toString('base64');
    await own((ctx) => storeDocumentPart(ctx, { id: start.id, part: 0, base64: part0 }));
    expect((await own((ctx) => beginDocument(ctx, meta))).received).toEqual([0]);
    await expect(own((ctx) => finishDocument(ctx, start.id))).rejects.toThrow('verification');
    await own((ctx) =>
      storeDocumentPart(ctx, {
        id: start.id,
        part: 1,
        base64: file.subarray(256 * 1024).toString('base64'),
      })
    );
    await own((ctx) => finishDocument(ctx, start.id));
    const [part] = await own(
      (ctx) =>
        ctx.db.$queryRaw<
          { ciphertext: string }[]
        >`SELECT ciphertext FROM university_document_parts WHERE document_id=${start.id} AND part=0`
    );
    expect(part.ciphertext).toMatch(/^v1\./);
    expect(part.ciphertext).not.toContain(part0);
    const response = await own((ctx) => downloadDocument(ctx, start.id, p.id, 'learner'));
    expect(Buffer.from(await response.arrayBuffer()).equals(file)).toBe(true);
    await expect(
      own((ctx) => downloadDocument(ctx, start.id, 'different-person', 'learner'))
    ).rejects.toThrow('unavailable');
    expect((await own((ctx) => beginDocument(ctx, meta))).complete).toBe(true);
  }, 30_000);

  it('rejects a late finish or retry of an upload replaced while interrupted', async () => {
    const [p] = await transaction(
      'university',
      (db) =>
        db.$queryRaw<
          { id: string }[]
        >`INSERT INTO university_people(organization_id,email) VALUES('university','interrupted@example.org') RETURNING id`
    );
    const own = <T>(f: (ctx: UniversityContext) => Promise<T>) =>
      transaction('university', (db) => f(context(db, p.id)));
    const upload = async (filename: string) => {
      const bytes = Buffer.from('%PDF-1.7 ' + filename);
      const metadata = {
        label: 'Identity',
        filename,
        mime: 'application/pdf',
        size: bytes.length,
        hash: portalHash(bytes),
      };
      const { id } = await own((ctx) => beginDocument(ctx, metadata));
      await own((ctx) => storeDocumentPart(ctx, { id, part: 0, base64: bytes.toString('base64') }));
      return { id, metadata };
    };
    const stale = await upload('interrupted.pdf');
    const current = await upload('latest.pdf');
    await own((ctx) => finishDocument(ctx, current.id));
    const conflict = { status: 409, details: { field: 'file', currentFilename: 'latest.pdf' } };
    await expect(own((ctx) => finishDocument(ctx, stale.id))).rejects.toMatchObject(conflict);
    await expect(own((ctx) => beginDocument(ctx, stale.metadata))).rejects.toMatchObject(conflict);
    expect(await own((ctx) => beginDocument(ctx, current.metadata))).toMatchObject({
      id: current.id,
      complete: true,
    });
    await expect(own((ctx) => downloadDocument(ctx, stale.id, p.id, 'learner'))).rejects.toThrow(
      'unavailable'
    );
  });

  it('requires separate approvals and a new one-time code for recovery, preserving the original person', async () => {
    const request = new Request('https://university.example/student');
    const old = 'lost@example.test',
      email = 'restored@example.test';
    async function challenge(address: string) {
      const data = await sendPortalCode(request, address);
      return {
        ...data,
        code: String(doubles.deliver.mock.calls.at(-1)?.[0]?.text).match(/\b\d{8}\b/)![0],
      };
    }
    const oldToken = await verifyPortalCode(request, await challenge(old));
    const person = await transaction('university', async (db) => {
      const user = await readPerson(db, 'university', oldToken!);
      await db.$executeRaw`UPDATE university_people SET full_name='Learner' WHERE id=${user!.id}`;
      await db.$executeRaw`INSERT INTO users("organizationId",id) VALUES ('university','maker'),('university','checker')`;
      return user!;
    });
    const run = (key: string, by: string) =>
      transaction('university', (db) =>
        recoveryActions
          .find((a) => a.key === key)!
          .run(
            { ...context(db, by), admin: true },
            { personId: person.id, email, reason: 'Verified in person', decision: 'Approve' }
          )
      );
    await expect(run('request-recovery', 'maker')).resolves.toMatchObject({ status: 'PENDING' });
    await expect(run('review-recovery', 'maker')).rejects.toThrow('different administrator');
    const earlier = await challenge(email);
    await expect(run('review-recovery', 'checker')).resolves.toMatchObject({ status: 'APPROVED' });
    expect(
      await transaction('university', (db) => readPerson(db, 'university', oldToken!))
    ).toBeNull();
    expect(await verifyPortalCode(request, earlier)).toBeNull();
    expect(await verifyPortalCode(request, await challenge(old))).toBeNull();
    const current = await verifyPortalCode(request, await challenge(email));
    expect(
      await transaction('university', (db) => readPerson(db, 'university', current!))
    ).toMatchObject({ id: person.id, email });
  });

  it('queues one reminder per due date, isolates recipients, and retries failed email without repeating delivered messages', async () => {
    await transaction('university', async (db) => {
      await db.$executeRaw`INSERT INTO university_people(organization_id,id,email) VALUES('university','payer','payer@example.test'),('university','settled','settled@example.test')`;
      for (const learner of ['payer', 'settled']) {
        await db.$executeRaw`INSERT INTO university_challans(organization_id,reference,person_id,fee_head,amount_paisa,commencement_date,due_date)
          VALUES('university',${learner},${learner},'TUITION',55000,current_date,current_date+2)`;
        await db.$executeRaw`INSERT INTO university_finance_entries(organization_id,entry_key,reference,kind,debit_account,credit_account,amount_paisa,actor_id,reason)
          VALUES('university',${learner},${learner},'CHARGE','STUDENT_RECEIVABLE','REVENUE',55000,'cashier','Test')`;
      }
      await db.$executeRaw`INSERT INTO university_finance_entries(organization_id,entry_key,reference,kind,debit_account,credit_account,amount_paisa,actor_id,reason)
        VALUES('university','payment','settled','PAYMENT','CASH','STUDENT_RECEIVABLE',55000,'cashier','Test')`;
      expect(await queueFeeReminders(db, 'university')).toBe(1);
      expect(await queueFeeReminders(db, 'university')).toBe(0);
      await db.$executeRaw`UPDATE university_learner_notices SET sent_at=now() WHERE kind<>'FEES'`;
    });
    doubles.deliver.mockClear();
    doubles.deliver.mockRejectedValueOnce(new Error('mail unavailable'));
    expect(await deliverUniversityNotices()).toMatchObject({ sent: 0, failed: 1 });
    await transaction('university', async (db) => {
      expect(await claimNotices(db, 'university', ['FEES'])).toEqual([]);
      await db.$executeRaw`UPDATE university_learner_notices SET next_attempt_at=now() WHERE kind='FEES'`;
    });
    expect(await deliverUniversityNotices()).toMatchObject({ sent: 1, failed: 0 });
    expect(await deliverUniversityNotices()).toMatchObject({ sent: 0, failed: 0 });
    expect(doubles.deliver).toHaveBeenCalledTimes(2);
    expect(doubles.deliver.mock.calls[0][0]).toMatchObject({ to: { email: 'payer@example.test' } });
    expect(doubles.deliver.mock.calls[0][0].text).not.toContain('55000');
    expect(await transaction('other', (db) => claimNotices(db, 'university', ['FEES']))).toEqual(
      []
    );
    await expect(
      transaction('university', (db) =>
        scopesOffice.actions
          .find((a) => a.key === 'announcement')!
          .run(
            { ...context(db, 'admin'), admin: true },
            { english: 'Hello', urdu: '', audience: 'All learners' }
          )
      )
    ).rejects.toThrow('translations');
  });
});
