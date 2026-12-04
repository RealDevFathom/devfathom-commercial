// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { RX_ON_DUTY_DECLARATION, RX_SOLO_SHIFT_DISCLAIMER } from '@/lib/pharmacy/rx-solo-shift';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

vi.mock('server-only', () => ({}));
// Approval verification opens an independent transaction. Stub only that boundary so the
// synthetic credential, principals, sign-offs, and append-only policy can all roll back together.
vi.mock('@/lib/pharmacy/owner-data-export-pin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/owner-data-export-pin')>()),
  verifyOwnerExportPin: vi.fn(async () => 'OK'),
}));

const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const pin = '2468';
const disclaimer = { accepted: true, version: RX_SOLO_SHIFT_DISCLAIMER.version };
const notFound = { code: 'NOT_FOUND', message: 'This branch was not found.' };
const ownerOnly = {
  code: 'FORBIDDEN',
  message: 'Only the pharmacy owner can see and change “One pharmacist per shift”.',
};

type Actor = { organizationId: string; id: string };
type Caller = ReturnType<typeof makeCaller>;
type Procedure = keyof Caller;
let scoped: typeof import('@/lib/tenancy/scoped-db');
let router: Awaited<ReturnType<typeof makeRouter>>;
let seedDepartments: typeof import('@/lib/test-support/departments').seedDepartments;
let verifyOwnerExportPin: typeof import('@/lib/pharmacy/owner-data-export-pin').verifyOwnerExportPin;
let writeRxSoloShiftPolicy: typeof import('@/lib/pharmacy/rx-solo-shift-policy').writeRxSoloShiftPolicy;
let selfSignRxReview: typeof import('@/lib/pharmacy/rx-review-self-sign').selfSignRxReview;
let disconnect: (() => Promise<void>) | undefined;

async function makeRouter() {
  const { router: createRouter } = await import('@/server/trpc');
  const { pharmacyRxSoloShiftRouter } = await import('@/server/routers/pharmacy-rx-solo-shift');
  return createRouter({ pharmacyRxSoloShift: pharmacyRxSoloShiftRouter });
}

function makeCaller(db: ScopedDb, actor: Actor, support = false, requestDb = db) {
  return router.createCaller({
    db: requestDb,
    entitlements: {
      organizationId: actor.organizationId,
      enabledModules: ['pharmacy-core'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 3,
    },
    session: {
      expires: 'later',
      user: {
        id: actor.id,
        role: 'ADMIN',
        status: 'ACTIVE',
        organizationId: actor.organizationId,
        organizationSlug: actor.organizationId,
        organizationStatus: 'ACTIVE',
        name: actor.id,
        email: `${actor.id}@example.test`,
        department: 'LEADERSHIP',
        title: 'Synthetic role',
        ...(support ? { isSupportSession: true, supportSessionId: 'd25-synthetic-support' } : {}),
      },
    },
    organization: {
      id: actor.organizationId,
      slug: actor.organizationId,
      displayName: actor.organizationId,
      legalName: actor.organizationId,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 10,
      isDemo: false,
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } satisfies TRPCContext).pharmacyRxSoloShift;
}

async function inTenant<T>(db: ScopedDb, actor: Actor, run: () => Promise<T>) {
  return scoped.withOrganizationDefaults(db, actor.organizationId, async () => {
    await db.$queryRaw`SELECT set_config('app.current_user_id', ${actor.id}, true)`;
    return run();
  });
}

async function seedSignOff(db: ScopedDb, owner: Actor, branchId: string) {
  const medicine = await db.medicine.create({
    data: {
      productName: 'D25 synthetic product',
      productFamily: 'PHARMACEUTICAL',
      rx: true,
      presentations: { create: { presentation: 'Synthetic tablet' } },
    },
    include: { presentations: true },
  });
  const presentation = medicine.presentations[0]!;
  const pack = await db.packLevel.create({
    data: {
      presentationId: presentation.id,
      versionGroupId: medicine.id,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: new Date('2026-01-01'),
    },
  });
  const patient = await db.pharmacyPatient.create({ data: { displayName: 'D25 fixture patient' } });
  const prescriber = await db.pharmacyPrescriber.create({
    data: { name: 'D25 fixture prescriber', registrationNumber: owner.id },
  });
  const prescription = await db.prescription.create({
    data: {
      patientId: patient.id,
      prescriberId: prescriber.id,
      sourceKind: 'PAPER_IMAGE',
      sourceFileRef: 'd25-synthetic-paper',
      validFrom: new Date('2026-01-01'),
      validUntil: new Date('2027-01-01'),
      capturedByUserId: owner.id,
    },
  });
  const rxLine = await db.prescriptionLine.create({
    data: {
      prescriptionId: prescription.id,
      lineNumber: 1,
      medicineId: medicine.id,
      presentationId: presentation.id,
      authorizedCanonicalUnits: 10,
      directions: 'D25 fixture directions',
    },
  });
  const sale = await db.pharmacySale.create({ data: { branchId, createdByUserId: owner.id } });
  const line = await db.pharmacySaleLine.create({
    data: {
      branchId,
      saleId: sale.id,
      medicineId: medicine.id,
      presentationId: presentation.id,
      packLevelId: pack.id,
      saleUnit: 'STRIP',
      quantity: 1,
      canonicalUnitsPerSaleUnit: 10,
      canonicalUnits: 10,
      unitPriceMinor: 100,
      grossMinor: 100,
      proRataCeilingMinor: 100,
      unitCostMinor: 50,
      prescriptionLineId: rxLine.id,
      prescriptionPatientId: patient.id,
      idempotencyKey: sale.id,
    },
  });
  const review = await db.pharmacyPharmacistReviewItem.create({
    data: { prescriptionLineId: rxLine.id, saleLineId: line.id, requestedByUserId: owner.id },
  });
  // Use the normal signing writer and its live eligibility/clinical checks to create evidence.
  const signed = await selfSignRxReview(db, {
    organizationId: owner.organizationId,
    actor: { id: owner.id },
    reviewItemId: review.id,
    declaration: { onlyPharmacistOnDuty: true, version: RX_ON_DUTY_DECLARATION.version },
  });
  if (!signed.declared) throw new Error('D25 fixture requires an actual declared solo sign-off.');
  return signed.auditId;
}

async function fixture(db: ScopedDb) {
  const run = `d25_${randomUUID()}`;
  const id = (tag: string) => `${run}_${tag}`;
  const actor = (user: string, business = 'business'): Actor => ({
    id: id(user),
    organizationId: id(business),
  });
  const home = id('home');
  const restricted = id('restricted');
  const foreign = id('foreign');
  const missing = id('missing');
  const owner = actor('owner');
  const restrictedOwner = actor('restricted_owner');
  const noRight = actor('no_owner_right');
  const other = actor('other_owner', 'other_business');

  async function seedBusiness(actors: { actor: Actor; owner: boolean; branch: string }[]) {
    const organizationId = actors[0]!.actor.organizationId;
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: organizationId,
        displayName: organizationId,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    });
    await inTenant(db, actors[0]!.actor, async () => {
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      for (const branch of new Set(actors.map((entry) => entry.branch))) {
        await db.pharmacyBranch.create({
          data: {
            id: branch,
            code: branch,
            name: branch,
            addressLine: 'D25 synthetic road',
            city: 'Fixture City',
            provinceCode: 'PB',
          },
        });
      }
      for (const isOwner of new Set(actors.map((entry) => entry.owner))) {
        await db.organizationRole.create({
          data: {
            id: `${organizationId}_${isOwner}`,
            key: isOwner ? 'owner' : 'synthetic-admin',
            name: isOwner ? 'Owner' : 'Synthetic admin',
            isSystem: isOwner,
            permissions: {
              create: [
                { capability: 'pharmacy:dispense', effect: 'ALLOW' },
                { capability: 'pharmacy:manage', effect: 'ALLOW' },
              ],
            },
          },
        });
      }
      for (const entry of actors) {
        const userId = entry.actor.id;
        await db.user.create({
          data: {
            id: userId,
            name: userId,
            email: `${userId}@example.test`,
            status: 'ACTIVE',
            department: 'LEADERSHIP',
            title: 'Synthetic role',
            role: 'ADMIN',
            organizationRoleId: `${organizationId}_${entry.owner}`,
          },
        });
        await db.pharmacyBranchAssignment.create({ data: { userId, branchId: entry.branch } });
      }
    });
  }
  await seedBusiness([
    { actor: owner, owner: true, branch: home },
    { actor: restrictedOwner, owner: true, branch: restricted },
    { actor: noRight, owner: false, branch: restricted },
  ]);
  await seedBusiness([{ actor: other, owner: true, branch: foreign }]);
  const auditId = await inTenant(db, restrictedOwner, async () => {
    await writeRxSoloShiftPolicy(
      db,
      {
        organizationId: restrictedOwner.organizationId,
        actorId: restrictedOwner.id,
      },
      { branchId: restricted, enabled: true, expectedVersion: 0, disclaimer }
    );
    return seedSignOff(db, restrictedOwner, restricted);
  });
  return { home, restricted, foreign, missing, owner, restrictedOwner, noRight, other, auditId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const rollback = new Error('Rollback disposable D25 fixture');

async function withFixture(run: (db: ScopedDb, f: Fixture) => Promise<void>) {
  try {
    await scoped.withPlatformDb(async (db) => {
      const f = await fixture(db);
      vi.mocked(verifyOwnerExportPin).mockClear();
      await run(db, f);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

function call<T>(
  db: ScopedDb,
  actor: Actor,
  run: (caller: Caller) => Promise<T>,
  options: { support?: boolean; requestDb?: ScopedDb } = {}
) {
  return inTenant(db, actor, () => run(makeCaller(db, actor, options.support, options.requestDb)));
}

const disable = (branchId: string) => ({ branchId, enabled: false, expectedVersion: 1, pin });
const enable = (branchId: string) => ({
  branchId,
  enabled: true,
  expectedVersion: 0,
  pin,
  disclaimer,
});

const invoke = {
  overview: (c: Caller) => c.overview(),
  history: (c: Caller, branchId: string) => c.history({ branchId }),
  declaredSignOffs: (c: Caller, branchId: string) => c.declaredSignOffs({ branchId }),
  setPolicy: (c: Caller, branchId: string) => c.setPolicy(disable(branchId)),
} satisfies Record<Procedure, (c: Caller, branchId: string) => Promise<unknown>>;
const procedures = Object.keys(invoke) as Procedure[];
const execute = (c: Caller, procedure: Procedure, branchId: string): Promise<unknown> =>
  procedure === 'overview' ? invoke.overview(c) : invoke[procedure](c, branchId);

async function unchanged(db: ScopedDb, f: Fixture, run: () => Promise<void>) {
  const state = (actor: Actor) =>
    inTenant(db, actor, async () => ({
      policy: await db.$queryRaw`
        SELECT "branchId", "enabled", "version", "actorUserId"
        FROM pharmacy_rx_solo_shift_policy_changes
        ORDER BY "branchId", "version"`,
      signoffs: await db.pharmacyPharmacistReviewDecision.findMany({ orderBy: { id: 'asc' } }),
    }));
  const snapshot = async () => [await state(f.restrictedOwner), await state(f.other)];
  const before = await snapshot();
  try {
    await run();
  } finally {
    expect(await snapshot()).toEqual(before);
    expect(verifyOwnerExportPin).not.toHaveBeenCalled();
  }
}

async function response(action: Promise<unknown>) {
  try {
    return { kind: 'result' as const, value: await action };
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { kind: 'refusal' as const, code, message };
  }
}

function branchScopedProbe(db: ScopedDb, procedure: Procedure, assigned: string) {
  // Stop all business-record access that could exercise the suspected missing scope.
  // The router still runs its own auth and live owner/assignment lookups on PostgreSQL.
  const stop = () => {
    throw new Error('D25 scoped test boundary stopped a business-data call');
  };
  const probe = new Proxy(db, {
    get(target, key, receiver) {
      if (key === '$transaction') return (run: (inner: ScopedDb) => unknown) => run(probe);
      if (key === '$queryRawUnsafe' || key === '$executeRaw' || key === '$executeRawUnsafe')
        return stop;
      if (key === '$queryRaw') {
        return (query: { strings?: string[]; values?: unknown[] }) => {
          if (
            query.strings?.join('?').includes('pharmacy_rx_solo_shift_policy_changes') &&
            !(procedure === 'overview' && query.values?.includes(assigned))
          )
            stop();
          return target.$queryRaw(query as never);
        };
      }
      if (key === 'auditLog' || key === 'pharmacyPharmacistReviewDecision')
        return { findMany: stop };
      if (key === 'pharmacyBranch') {
        return {
          findFirst: stop,
          findMany: (args: { where?: { id?: string | { in?: string[] } } }) => {
            const id = args.where?.id;
            if (
              id !== assigned &&
              !(typeof id === 'object' && id.in?.length === 1 && id.in[0] === assigned)
            )
              stop();
            return target.pharmacyBranch.findMany(args);
          },
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return probe;
}

suite('D25 Rx solo shift caller under PostgreSQL runtime RLS', () => {
  beforeAll(async () => {
    const name = decodeURIComponent(new URL(databaseUrl!).pathname.slice(1));
    if (!/(?:^|[_-])(test|e2e|tmp|disposable)(?:[_-]|$)/i.test(name))
      throw new Error('TEST_DATABASE_URL must identify a disposable test database.');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    scoped = await import('@/lib/tenancy/scoped-db');
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb(async (tx) => {
      const [server] = await tx.$queryRaw<{ version: number }[]>`
        SELECT current_setting('server_version_num')::int AS version`;
      expect(Math.floor(server!.version / 10000)).toBe(16);
    });
    ({ seedDepartments } = await import('@/lib/test-support/departments'));
    ({ verifyOwnerExportPin } = await import('@/lib/pharmacy/owner-data-export-pin'));
    ({ writeRxSoloShiftPolicy } = await import('@/lib/pharmacy/rx-solo-shift-policy'));
    ({ selfSignRxReview } = await import('@/lib/pharmacy/rx-review-self-sign'));
    router = await makeRouter();
  });

  afterAll(async () => {
    await disconnect?.();
    vi.unstubAllEnvs();
  });

  it('has real history and a signed review visible to the assigned owner', () =>
    withFixture(async (db, f) => {
      await expect(
        call(db, f.restrictedOwner, (c) => c.history({ branchId: f.restricted }))
      ).resolves.toEqual([
        expect.objectContaining({ branchId: f.restricted, enabled: true, version: 1 }),
      ]);
      await expect(
        call(db, f.restrictedOwner, (c) => c.declaredSignOffs({ branchId: f.restricted }))
      ).resolves.toEqual([expect.objectContaining({ branchId: f.restricted, auditId: f.auditId })]);
    }));

  it.each(procedures)('%s does not disclose or change another business’s branch', (procedure) =>
    withFixture(async (db, f) =>
      unchanged(db, f, async () => {
        const otherCall = (branch: string) =>
          call(db, f.other, (c) => execute(c, procedure, branch));
        const actual = await response(otherCall(f.restricted));
        switch (procedure) {
          case 'overview':
            expect(actual).toMatchObject({
              kind: 'result',
              value: {
                canManage: true,
                branches: [expect.objectContaining({ branchId: f.foreign })],
              },
            });
            break;
          case 'setPolicy':
            expect(actual).toEqual({ kind: 'refusal', ...notFound });
            expect(await response(otherCall(f.missing))).toEqual(actual);
            break;
          default:
            expect(actual).toEqual({ kind: 'result', value: [] });
            expect(await response(otherCall(f.missing))).toEqual(actual);
        }
      })
    )
  );

  it.each(procedures)(
    '%s denies a branch-assigned ADMIN without the named live owner right',
    (procedure) =>
      withFixture(async (db, f) =>
        unchanged(db, f, async () => {
          const run = (branch: string) => call(db, f.noRight, (c) => execute(c, procedure, branch));
          if (procedure === 'overview') {
            await expect(run(f.restricted)).resolves.toEqual({
              canManage: false,
              branches: [],
              disclaimerVersion: RX_SOLO_SHIFT_DISCLAIMER.version,
            });
          } else {
            await expect(run(f.restricted)).rejects.toMatchObject(ownerOnly);
            await expect(run(f.missing)).rejects.toMatchObject(ownerOnly);
          }
        })
      )
  );

  // Defect: overview attempts branch-wide reads without enforcing the owner's assignment.
  it.fails('overview reads only assigned branches for a same-business owner', () =>
    withFixture(async (db, f) => {
      const requestDb = branchScopedProbe(db, 'overview', f.home);
      const actual = await response(call(db, f.owner, (c) => c.overview(), { requestDb }));
      expect(actual).toMatchObject({
        kind: 'result',
        value: { canManage: true, branches: [expect.objectContaining({ branchId: f.home })] },
      });
    })
  );

  // Defect: history reaches the policy reader before checking the owner's branch assignment.
  it.fails(
    'history refuses or returns nothing for an unassigned branch without revealing existence',
    () => branchRefusal('history')
  );

  // Defect: declaredSignOffs reaches the audit reader before checking the owner's branch assignment.
  it.fails(
    'declaredSignOffs refuses or returns nothing for an unassigned branch without revealing existence',
    () => branchRefusal('declaredSignOffs')
  );

  // Defect: setPolicy reaches the branch lookup without checking the owner's branch assignment.
  it.fails('setPolicy refuses an unassigned branch without revealing existence', () =>
    branchRefusal('setPolicy')
  );

  async function branchRefusal(procedure: Exclude<Procedure, 'overview'>) {
    await withFixture(async (db, f) =>
      unchanged(db, f, async () => {
        const requestDb = branchScopedProbe(db, procedure, f.home);
        const run = (branch: string) =>
          call(db, f.owner, (c) => execute(c, procedure, branch), { requestDb });
        const actual = await response(run(f.restricted));
        expect(await response(run(f.missing))).toEqual(actual);
        if (actual.kind === 'refusal') expect(['FORBIDDEN', 'NOT_FOUND']).toContain(actual.code);
        else {
          expect(procedure).not.toBe('setPolicy');
          expect(actual.value).toEqual([]);
        }
      })
    );
  }

  it('setPolicy refuses owner support sessions identically for present and absent branches', () =>
    withFixture(async (db, f) =>
      unchanged(db, f, async () => {
        const run = (branch: string) =>
          call(db, f.restrictedOwner, (c) => c.setPolicy(disable(branch)), { support: true });
        await expect(run(f.restricted)).rejects.toMatchObject(ownerOnly);
        await expect(run(f.missing)).rejects.toMatchObject(ownerOnly);
      })
    ));

  it('setPolicy appends exactly one version when the assigned owner retries identical input', () =>
    withFixture(async (db, f) => {
      const input = enable(f.home);
      await expect(call(db, f.owner, (c) => c.setPolicy(input))).resolves.toEqual({
        changed: true,
        enabled: true,
        version: 1,
      });
      await expect(call(db, f.owner, (c) => c.setPolicy(input))).resolves.toEqual({
        changed: false,
        enabled: true,
        version: 1,
      });
      const rows = await inTenant(
        db,
        f.owner,
        () => db.$queryRaw`
        SELECT "branchId", "enabled", "version", "actorUserId"
        FROM pharmacy_rx_solo_shift_policy_changes WHERE "branchId" = ${f.home}`
      );
      expect(rows).toEqual([
        { branchId: f.home, enabled: true, version: 1, actorUserId: f.owner.id },
      ]);
      expect(verifyOwnerExportPin).toHaveBeenCalledExactlyOnceWith({
        organizationId: f.owner.organizationId,
        userId: f.owner.id,
        pin,
        action: 'pharmacy.rxSoloShiftPolicy',
        reportSetupRequired: true,
      });
    }));
});
