// @vitest-environment node
import { randomUUID } from 'node:crypto';
import type { inferRouterInputs } from '@trpc/server';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { pharmacyPrescriptionsRouter } from '@/server/routers/pharmacy-prescriptions';
import type { TRPCContext } from '@/server/trpc';

const storage = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  stop: false,
  replayWrites: undefined as number | undefined,
}));
vi.mock('@/lib/storage', () => ({
  async putUpload(scope: string, name: string, data: Buffer) {
    if (storage.stop) throw new Error('D21 stopped storage access');
    if (storage.replayWrites !== undefined) {
      storage.replayWrites++;
      return;
    }
    storage.files.set(scope + '/' + name, data);
  },
  async getUpload(scope: string, name: string) {
    if (storage.stop) throw new Error('D21 stopped storage access');
    const bytes = storage.files.get(scope + '/' + name);
    if (!bytes) throw Object.assign(new Error('Missing fixture file'), { code: 'ENOENT' });
    return bytes;
  },
}));
// Audits normally use another connection, which cannot see rollback-only actors.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
  recordAudit: vi.fn(),
}));

type Inputs = inferRouterInputs<typeof pharmacyPrescriptionsRouter>;
export type Name = keyof Inputs;
export const mutations = [
  'createPatient',
  'createPrescriber',
  'recordConsent',
  'uploadSource',
  'capture',
  'captureRefillReminder',
  'extractSource',
  'draftCartFromSource',
] as const satisfies readonly Name[];
export const names = [
  ...mutations,
  'workspace',
  'readPatient',
  'exportPatient',
  'readSource',
  'counterPatients',
  'counterPatientPanel',
] as const satisfies readonly Name[];
const databaseUrl = process.env.TEST_DATABASE_URL;

async function loadRuntime() {
  const [{ router }, { pharmacyPrescriptionsRouter }, scoped, { db }] = await Promise.all([
    import('@/server/trpc'),
    import('@/server/routers/pharmacy-prescriptions'),
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/db'),
  ]);
  return {
    router: router({ pharmacyPrescriptions: pharmacyPrescriptionsRouter }),
    procedures: pharmacyPrescriptionsRouter._def.procedures,
    scoped,
    db,
  };
}
export let runtime: Awaited<ReturnType<typeof loadRuntime>>;
let png: string;

export function ids(org: string) {
  return {
    org,
    staff: org + '-staff',
    denied: org + '-denied',
    unassigned: org + '-unassigned',
    branch: org + '-branch',
    patient: org + '-patient',
    prescriber: org + '-prescriber',
    medicine: org + '-medicine',
    presentation: org + '-presentation',
    fill: org + '-fill',
    file: '/api/pharmacy/prescription-files?id=' + randomUUID(),
  };
}
type Tenant = ReturnType<typeof ids>;

export function inputs(t: Tenant) {
  const source = { sourceFileRef: t.file };
  const patient = { patientId: t.patient };
  return {
    workspace: { branchId: t.branch },
    createPatient: { displayName: t.patient },
    createPrescriber: { name: t.prescriber, registrationNumber: t.prescriber },
    recordConsent: { ...patient, purpose: 'REMINDERS', channel: 'SMS', granted: true },
    uploadSource: { ...patient, contentType: 'image/png', dataBase64: png },
    readSource: source,
    extractSource: source,
    draftCartFromSource: { ...source, minConfidence: 0.8 },
    capture: {
      ...source,
      ...patient,
      prescriberId: t.prescriber,
      sourceKind: 'PAPER_IMAGE',
      validFrom: new Date('2026-01-01'),
      validUntil: new Date('2027-01-01'),
      authorizedRepeats: 0,
      lines: [
        {
          lineNumber: 1,
          medicineId: t.medicine,
          presentationId: t.presentation,
          authorizedCanonicalUnits: 20,
          directions: 'Fixture daily',
        },
      ],
    },
    readPatient: patient,
    exportPatient: patient,
    counterPatientPanel: patient,
    counterPatients: { query: t.patient },
    captureRefillReminder: {
      branchId: t.branch,
      fillId: t.fill,
      channel: 'SMS',
      directionsUrdu: 'D21 fixture',
      idempotencyKey: t.fill,
    },
  } satisfies Inputs;
}

// The guard under test can consult real staff grants and branch assignments. Any
// later clinical access stops at this boundary, including nested consent writes.
function guardedDb(db: ScopedDb) {
  return new Proxy(db, {
    get(target, key, receiver) {
      if (['user', 'pharmacyBranch', 'pharmacyBranchAssignment'].includes(String(key)))
        return Reflect.get(target, key, receiver);
      throw new Error('D21 stopped clinical access');
    },
  });
}

export function caller(db: ScopedDb, t: Tenant, userId: string, support = false) {
  const context = {
    db,
    session: {
      expires: '2099-01-01',
      user: {
        id: userId,
        organizationId: t.org,
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        isSupportSession: support,
      },
    },
    support: support ? { supportSessionId: 'd21-support', platformUserId: 'd21-operator' } : null,
    organization: { id: t.org, vertical: 'PHARMACY' },
    entitlements: {
      organizationId: t.org,
      enabledModules: ['pharmacy-dispensing'],
      modules: [],
      limits: {},
      seatLimit: 5,
      activeSeats: 3,
    },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return runtime.router.createCaller(context).pharmacyPrescriptions;
}
type Api = ReturnType<typeof caller>;

export function invoke<N extends Name>(api: Api, name: N, t: Tenant) {
  // Each caller and its input are selected by the same key; Inputs checks the whole table.
  const proc: (input: never) => Promise<unknown> = api[name];
  return proc(inputs(t)[name] as never);
}

async function seed(db: ScopedDb, t: Tenant) {
  await seedDepartments(db, [t.org], ['LEADERSHIP']);
  for (const id of [t.staff, t.denied, t.unassigned]) {
    const role = await db.organizationRole.create({
      data: {
        id,
        key: id,
        name: id,
        permissions: {
          create: ['pharmacy:prescriptions', 'pharmacy:dispense', 'pharmacy:counter'].map(
            (capability) => ({
              capability,
              effect: id === t.denied ? 'DENY' : 'ALLOW',
            })
          ),
        },
      },
    });
    await db.user.create({
      data: {
        id,
        name: id,
        email: id + '@example.test',
        department: 'LEADERSHIP',
        title: 'D21 fixture',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        organizationRoleId: role.id,
      },
    });
  }
  await db.pharmacyBranch.create({
    data: {
      id: t.branch,
      code: 'D21',
      name: 'Fixture branch',
      addressLine: 'Fixture',
      city: 'Fixture',
      provinceCode: 'PB',
    },
  });
  await db.pharmacyBranchAssignment.createMany({
    data: [t.staff, t.denied].map((userId) => ({ userId, branchId: t.branch })),
  });
  await db.pharmacyPatient.create({ data: { id: t.patient, displayName: t.patient } });
  await db.pharmacyPrescriber.create({
    data: { id: t.prescriber, name: t.prescriber, registrationNumber: t.prescriber },
  });
  await db.medicine.create({
    data: {
      id: t.medicine,
      productName: 'Fixture product',
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      rx: false,
      controlled: false,
      presentations: { create: { id: t.presentation, presentation: 'Fixture unit' } },
    },
  });
  t.file = (await caller(db, t, t.staff).uploadSource(inputs(t).uploadSource)).sourceFileRef;
}

export function snapshot(db: ScopedDb) {
  return Promise.all([
    db.pharmacyPatient.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyPrescriber.findMany({ orderBy: { id: 'asc' } }),
    db.prescription.findMany({ orderBy: { id: 'asc' } }),
    db.prescriptionLine.findMany({ orderBy: { id: 'asc' } }),
    db.patientConsent.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyRefillReminderCapture.findMany({ orderBy: { id: 'asc' } }),
    db.prescriptionFill.findMany({ orderBy: { id: 'asc' } }),
    [...storage.files],
  ]);
}

type Fixture = {
  home: Tenant;
  other: Tenant;
  run: <T>(
    t: Tenant,
    id: string,
    work: (api: Api, db: ScopedDb) => Promise<T>,
    options?: { guard?: boolean; support?: boolean }
  ) => Promise<T>;
};
export const test = it.extend<{ fixture: Fixture }>({
  fixture: async ({}, runTest) => {
    const end = new Error('D21 rollback');
    storage.files.clear();
    try {
      await runtime.scoped.withPlatformDb(
        async (tx) => {
          const home = ids('d21-' + randomUUID().slice(0, 12));
          const other = ids('d21-' + randomUUID().slice(0, 12));
          const run: Fixture['run'] = (t, id, work, options = {}) =>
            runtime.scoped.withOrganizationDefaults(tx, t.org, async (db) => {
              await db.$queryRaw`SELECT set_config('app.current_user_id', ${id}, true)`;
              storage.stop = options.guard ?? false;
              try {
                return await work(
                  caller(options.guard ? guardedDb(db) : db, t, id, options.support),
                  db
                );
              } finally {
                storage.stop = false;
              }
            });
          for (const t of [home, other]) {
            await tx.$executeRaw`INSERT INTO organizations
            (id,slug,"legalName","displayName",vertical,status,"deploymentMode","createdAt","updatedAt")
            VALUES (${t.org},${t.org},${t.org},${t.org},'PHARMACY','ACTIVE','SHARED',now(),now())`;
            await run(t, t.staff, (_, db) => seed(db, t));
          }
          await runTest({ home, other, run });
          throw end;
        },
        { timeout: 60000 }
      );
    } catch (error) {
      if (error !== end) throw error;
    } finally {
      storage.files.clear();
    }
  },
});

export async function openDatabase() {
  vi.stubEnv('DATABASE_URL', databaseUrl!);
  vi.stubEnv('PHARMACY_RX_OCR_ADAPTER', 'FIXTURE');
  runtime = await loadRuntime();
  await assertRlsEnforcingRole(runtime.scoped.withPlatformDb);
  const roles = await runtime.db.$queryRaw`
      SELECT current_setting('server_version_num')::int / 10000 AS major,
        owner.rolsuper, owner.rolbypassrls, owner.rolname <> current_user AS separate
      FROM pg_database d JOIN pg_roles owner ON owner.oid=d.datdba WHERE d.datname=current_database()`;
  expect(roles).toEqual([{ major: 16, rolsuper: false, rolbypassrls: false, separate: true }]);
  png = (
    await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
  ).toString('base64');
}
export async function closeDatabase() {
  await runtime?.db.$disconnect();
  vi.unstubAllEnvs();
}

export { storage };
