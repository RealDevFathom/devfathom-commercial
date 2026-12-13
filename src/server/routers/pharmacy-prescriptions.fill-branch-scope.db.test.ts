/**
 * X12 — the prescriptions workspace returns a fill only to a caller who can see the fill's
 * branch (none visible, none returned), without changing the remaining balance; and
 * `recordConsent` answers NOT_FOUND, not a 500, for a missing or other-organisation patient.
 *
 * Real routers, real ABAC and persisted roles, migrated PostgreSQL with FORCE row level
 * security as the NOSUPERUSER NOBYPASSRLS runtime role. Skipped unless TEST_DATABASE_URL is set.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
if (databaseUrl) {
  const databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
  if (!/(?:^|[_-])(test|e2e|tmp|disposable)(?:[_-]|$)/i.test(databaseName)) {
    throw new Error(
      'TEST_DATABASE_URL must name a dedicated disposable database (test, e2e, tmp, or disposable).'
    );
  }
  process.env.DATABASE_URL = databaseUrl;
}
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;

const suffix = randomBytes(5).toString('hex');
const X = { org: `org_x12_${suffix}`, north: `brx12_n_${suffix}`, south: `brx12_s_${suffix}` };
const Y = { org: `org_x12_other_${suffix}`, branch: `brx12_o_${suffix}` };
const GRANTS = ['pharmacy:dispense', 'pharmacy:prescriptions'];

type Person = {
  id: string;
  org: string;
  role: 'ADMIN' | 'EMPLOYEE';
  branchId: string | null;
  /** OW3: 'owner' holds the system owner role; 'holder' has the personal all-branches grant. */
  reach?: 'owner' | 'holder';
};
const P = {
  north: { id: `ux12_north_${suffix}`, org: X.org, role: 'EMPLOYEE', branchId: X.north },
  unassigned: { id: `ux12_none_${suffix}`, org: X.org, role: 'EMPLOYEE', branchId: null },
  admin: { id: `ux12_admin_${suffix}`, org: X.org, role: 'ADMIN', branchId: null },
  owner: {
    id: `ux12_owner_${suffix}`,
    org: X.org,
    role: 'ADMIN',
    branchId: null,
    reach: 'owner',
  },
  holder: {
    id: `ux12_holder_${suffix}`,
    org: X.org,
    role: 'EMPLOYEE',
    branchId: null,
    reach: 'holder',
  },
  foreign: { id: `ux12_foreign_${suffix}`, org: Y.org, role: 'EMPLOYEE', branchId: Y.branch },
} satisfies Record<string, Person>;
const PEOPLE: Person[] = Object.values(P);

type Workspace = {
  branches: { id: string }[];
  prescriptions: {
    lines: {
      remainingAuthorizedUnits: number;
      fills: { id: string; branchId: string | null; quantityCanonicalUnits: number }[];
    }[];
  }[];
};
type Api = {
  pharmacyPrescriptions: {
    workspace: () => Promise<Workspace>;
    recordConsent: (input: Record<string, unknown>) => Promise<{ id: string }>;
    exportPatient: (input: { patientId: string }) => Promise<{
      prescriptions: { lines: { fills: { id: string }[] }[] }[];
    }>;
  };
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let appRouter: { createCaller: (ctx: never) => Api };
let disconnect: (() => Promise<void>) | null = null;
let patientId = '';
const fillIds: string[] = [];

function context(db: ScopedDb, entry: Person) {
  return {
    db,
    entitlements: {
      organizationId: entry.org,
      enabledModules: ['pharmacy-counter', 'pharmacy-dispensing'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 4,
    },
    session: {
      expires: 'later',
      user: {
        id: entry.id,
        role: entry.role,
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: entry.org,
      },
    },
    organization: { id: entry.org, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} as Record<string, unknown> },
  };
}

const as = <T>(entry: Person, run: (api: Api) => Promise<T>) =>
  withTenantDb(entry.org, (db) => run(appRouter.createCaller(context(db, entry) as never)), {
    userId: entry.id,
    timeout: 60_000,
  });

const settle = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: { code?: string }) => error.code
  );

const shownFills = (workspace: Workspace) =>
  workspace.prescriptions.flatMap((p) => p.lines.flatMap((line) => line.fills));

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { router } = await import('../trpc');
  const { pharmacyPrescriptionsRouter } = await import('./pharmacy-prescriptions');
  const { seedDepartments, ensurePlatformModule } = await import('@/lib/test-support/departments');
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  const { db } = await import('@/lib/db');
  withTenantDb = scoped.withTenantDb;
  appRouter = router({ pharmacyPrescriptions: pharmacyPrescriptionsRouter }) as never;
  disconnect = () => db.$disconnect();
  await assertRlsEnforcingRole(scoped.withPlatformDb);

  await scoped.withPlatformDb(async (tx) => {
    await tx.organization.createMany({
      data: [X.org, Y.org].map((id) => ({
        id,
        slug: id,
        legalName: id,
        displayName: id,
        status: 'ACTIVE' as const,
        vertical: 'PHARMACY' as const,
        timezone: 'Asia/Karachi',
      })),
    });
    const counter = await ensurePlatformModule(tx as never, 'pharmacy-counter', {
      name: 'Pharmacy counter',
      category: 'Pharmacy',
    });
    await tx.organizationModule.createMany({
      data: [X.org, Y.org].map((organizationId) => ({ organizationId, moduleId: counter.id })),
      skipDuplicates: true,
    });
  });
  const address = { addressLine: '1 Mall Road', city: 'Lahore', provinceCode: 'PB' };
  const branches: Array<[string, string, string]> = [
    [X.org, X.north, 'NOR'],
    [X.org, X.south, 'SOU'],
    [Y.org, Y.branch, 'OTH'],
  ];
  for (const org of [X.org, Y.org])
    await withTenantDb(
      org,
      async (tx) => {
        await seedDepartments(tx, [org], ['LEADERSHIP']);
        for (const [branchOrg, id, code] of branches)
          if (branchOrg === org)
            await tx.pharmacyBranch.create({
              data: { id, code: `${code}-${suffix}`, name: `X12 ${code}`, ...address },
            });
        for (const entry of PEOPLE.filter((candidate) => candidate.org === org)) {
          await tx.organizationRole.create({
            data: {
              id: `role_${entry.id}`,
              key: entry.reach === 'owner' ? 'owner' : `role_${entry.id}`,
              name: entry.id,
              isSystem: entry.reach === 'owner',
              permissions: {
                create: GRANTS.map((capability) => ({ capability, effect: 'ALLOW' as const })),
              },
            },
          });
          await tx.user.create({
            data: {
              id: entry.id,
              name: entry.id,
              email: `${entry.id}@example.test`,
              department: 'LEADERSHIP',
              title: 'Pharmacy staff',
              role: entry.role,
              status: 'ACTIVE',
              organizationRoleId: `role_${entry.id}`,
            },
          });
          if (entry.reach === 'holder')
            await tx.userPermissionOverride.create({
              data: {
                userId: entry.id,
                capability: 'pharmacy:all-branches',
                effect: 'ALLOW',
                reason: 'OW3 personal all-branches grant',
              },
            });
          if (entry.branchId)
            await tx.pharmacyBranchAssignment.create({
              data: { userId: entry.id, branchId: entry.branchId, active: true },
            });
        }
      },
      { userId: PEOPLE.find((entry) => entry.org === org)!.id, timeout: 60_000 }
    );

  await withTenantDb(
    X.org,
    async (tx) => {
      const patient = await tx.pharmacyPatient.create({ data: { displayName: 'Synthetic X12' } });
      patientId = patient.id;
      const prescriber = await tx.pharmacyPrescriber.create({
        data: { name: 'Dr Synthetic', registrationNumber: `PMDC-X12-${suffix}` },
      });
      const medicine = await tx.medicine.create({
        data: {
          productName: `Paracetamol X12 ${suffix}`,
          productFamily: 'PHARMACEUTICAL',
          saleable: true,
          presentations: { create: { presentation: 'Tablet, 10 per strip' } },
        },
        include: { presentations: true },
      });
      const prescription = await tx.prescription.create({
        data: {
          patientId: patient.id,
          prescriberId: prescriber.id,
          sourceKind: 'PAPER_IMAGE',
          sourceFileRef: `paper:x12-${suffix}`,
          validFrom: new Date('2026-01-01T00:00:00.000Z'),
          validUntil: new Date('2099-01-01T00:00:00.000Z'),
          authorizedRepeats: 1,
          capturedByUserId: P.admin.id,
          lines: {
            create: {
              lineNumber: 1,
              medicineId: medicine.id,
              presentationId: medicine.presentations[0]!.id,
              authorizedCanonicalUnits: 100,
              directions: 'Take one tablet twice a day',
            },
          },
        },
        include: { lines: true },
      });
      for (const [index, branchId] of [X.north, X.south].entries()) {
        const fill = await tx.prescriptionFill.create({
          data: {
            branchId,
            prescriptionLineId: prescription.lines[0]!.id,
            fillSequence: index + 1,
            quantityCanonicalUnits: 20,
            dispensedByUserId: P.admin.id,
            idempotencyKey: `fill-x12-${index}-${suffix}`,
          },
        });
        fillIds.push(fill.id);
      }
    },
    { userId: P.admin.id, timeout: 60_000 }
  );
}, 120_000);

afterAll(async () => {
  await disconnect?.();
});

describeIfDatabase('X12 prescription fills are branch-scoped', () => {
  it('shows a branch pharmacist only the fills of their own branch', async () => {
    const workspace = await as(P.north, (api) => api.pharmacyPrescriptions.workspace());
    expect(shownFills(workspace).map((fill) => fill.id)).toEqual([fillIds[0]]);
    // The balance still counts the hidden fill: 100 * 2 - 20 - 20.
    expect(workspace.prescriptions[0]!.lines[0]!.remainingAuthorizedUnits).toBe(160);
  });

  it('returns no fills to a caller with no visible branch', async () => {
    const workspace = await as(P.unassigned, (api) => api.pharmacyPrescriptions.workspace());
    expect(workspace.branches).toEqual([]);
    expect(shownFills(workspace)).toEqual([]);
    expect(JSON.stringify(workspace)).not.toContain(fillIds[0]!);
    expect(JSON.stringify(workspace)).not.toContain(fillIds[1]!);
  });

  it('shows a mere ADMIN with no assignment no branch and no fill', async () => {
    const workspace = await as(P.admin, (api) => api.pharmacyPrescriptions.workspace());
    expect(workspace.branches).toEqual([]);
    expect(shownFills(workspace)).toEqual([]);
  });

  it.each([
    ['the owner', P.owner],
    ['a holder of the all-branches grant', P.holder],
  ])('shows %s the fills of every branch', async (_label, entry) => {
    const workspace = await as(entry, (api) => api.pharmacyPrescriptions.workspace());
    expect(
      shownFills(workspace)
        .map((fill) => fill.id)
        .sort()
    ).toEqual([...fillIds].sort());
  });
});

describeIfDatabase('X12 exportPatient is branch-scoped like the workspace', () => {
  const exported = async (entry: Person) => {
    const record = await as(entry, (api) => api.pharmacyPrescriptions.exportPatient({ patientId }));
    return record.prescriptions.flatMap((p) =>
      p.lines.flatMap((line) => line.fills.map((f) => f.id))
    );
  };

  it('exports only the fills of the caller’s own branch', async () => {
    expect(await exported(P.north)).toEqual([fillIds[0]]);
  });

  it('exports no fills to a caller with no visible branch', async () => {
    expect(await exported(P.unassigned)).toEqual([]);
  });

  it('exports no fills to a mere ADMIN with no assignment', async () => {
    expect(await exported(P.admin)).toEqual([]);
  });

  it.each([
    ['the owner', P.owner],
    ['a holder of the all-branches grant', P.holder],
  ])('exports every branch’s fills to %s', async (_label, entry) => {
    expect((await exported(entry)).sort()).toEqual([...fillIds].sort());
  });
});

describeIfDatabase('X12 recordConsent maps a missing patient to NOT_FOUND', () => {
  const consent = (id: string) => ({
    patientId: id,
    purpose: 'REMINDERS',
    channel: 'SMS',
    granted: true,
  });

  it('answers NOT_FOUND for an unknown patient', async () => {
    const code = await settle(
      as(P.north, (api) => api.pharmacyPrescriptions.recordConsent(consent('nope_x12')))
    );
    expect(code).toBe('NOT_FOUND');
  });

  it('answers NOT_FOUND for another organisation’s patient', async () => {
    const code = await settle(
      as(P.foreign, (api) => api.pharmacyPrescriptions.recordConsent(consent(patientId)))
    );
    expect(code).toBe('NOT_FOUND');
  });

  it('still records consent for the caller’s own patient', async () => {
    const row = await as(P.north, (api) =>
      api.pharmacyPrescriptions.recordConsent(consent(patientId))
    );
    expect(row.id).toBeTruthy();
  });
});
