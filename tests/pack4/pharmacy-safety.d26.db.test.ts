// @vitest-environment node
import { randomInt, randomUUID } from 'node:crypto';
import { aroundAll, aroundEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';
import { withOrganizationDefaults, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacySafetyRouter } from '@/server/routers/pharmacy-safety';
import { router } from '@/server/trpc';

// Per-request telemetry normally uses an independent connection. Uncommitted
// actors live only in this suite's transaction. Retention history stays real.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));

const app = router({ pharmacySafety: pharmacySafetyRouter });
const home = 'd26_' + randomUUID().replaceAll('-', '');
const away = home + '_away';
const pin = String(randomInt(100000, 1000000));
const date = new Date('2030-01-01T00:00:00Z');
let db: ScopedDb;

const site = (org: string) => org + '_branch';
const entry = (org: string) => org + '_entry';
const sale = (org: string) => org + '_sale';
const incident = (org: string) => org + '_incident';
const witness = (org: string) => org + '_profile';
const hold = (recordId: string) => ({
  recordId,
  recordClass: 'FISCAL' as const,
  holdKey: 'D26-hold',
  kind: 'PLACED' as const,
  reason: 'Fixture review',
});
const retention = {
  recordClass: 'AUDIT' as const,
  retentionDays: 4000,
  effectiveFrom: date,
  reason: 'Fixture retention',
};
const correction = (org: string, branchId: string) => ({
  branchId,
  correctsEntryId: entry(org),
  correctionReason: 'Fixture correction',
  quantityCanonicalUnits: 10,
  staffProfileId: witness(org),
  pin,
});

function member(org: string, name: string) {
  const id = org + '_' + name;
  return {
    id,
    name,
    email: id + '@example.test',
    role: 'EMPLOYEE',
    status: 'ACTIVE',
    department: 'OPERATIONS',
    title: 'Fixture',
  } as const;
}

async function seed(org: string, credentialHash: string) {
  const branch = site(org);
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      displayName: org,
      legalName: org,
      vertical: 'PHARMACY',
      requireApprovalAuthenticator: false,
    },
  });
  await db.organizationDepartment.create({ data: { key: 'OPERATIONS', name: 'Operations' } });
  for (const id of [branch, branch + '_annex']) {
    await db.pharmacyBranch.create({
      data: {
        id,
        code: id,
        name: id,
        addressLine: 'Fixture road',
        city: 'Fixture city',
        provinceCode: 'PB',
      },
    });
  }
  for (const role of ['safety', 'denied', 'dispense', 'unassigned', 'elsewhere']) {
    const user = member(org, role);
    const userId = user.id;
    await db.user.create({ data: user });
    if (role !== 'denied')
      await db.userPermissionOverride.create({
        data: {
          userId,
          capability: role === 'dispense' ? 'pharmacy:dispense' : 'pharmacy:safety',
          effect: 'ALLOW',
          reason: 'Fixture grant',
        },
      });
    if (role !== 'unassigned')
      await db.pharmacyBranchAssignment.create({
        data: { branchId: role === 'elsewhere' ? branch + '_annex' : branch, userId },
      });
  }
  await db.restaurantStaffProfile.create({
    data: { id: witness(org), userId: org + '_dispense', displayName: org + ' witness' },
  });
  await db.restaurantOperatorCredential.create({
    data: { staffProfileId: witness(org), type: 'PIN', credentialHash },
  });
  await db.pharmacySale.create({
    data: { id: sale(org), branchId: branch, createdByUserId: org + '_safety' },
  });
  const med = await db.medicine.create({
    data: { productName: 'D26 fixture', productFamily: 'PHARMACEUTICAL', controlled: true },
  });
  const presentation = await db.presentation.create({
    data: { medicineId: med.id, presentation: 'Tablet' },
  });
  const pack = await db.packLevel.create({
    data: {
      presentationId: presentation.id,
      versionGroupId: org,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: date,
    },
  });
  const batch = await db.pharmacyManufacturingBatch.create({
    data: { medicineId: med.id, batchNumber: 'D26' },
  });
  const lot = await db.pharmacyInventoryLot.create({
    data: {
      branchId: branch,
      manufacturingBatchId: batch.id,
      packLevelId: pack.id,
      unitsPerPack: 10,
      supplierName: 'D26 supplier',
      supplierInvoiceRef: org,
      unitCostMinor: 100,
      printedMrpMinor: 200,
    },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { branchId: branch, name: 'Store', code: 'ST', kind: 'STORE' },
  });
  const movement = await db.pharmacyStockMovement.create({
    data: {
      branchId: branch,
      inventoryLotId: lot.id,
      stockLocationId: location.id,
      kind: 'RECEIPT',
      disposition: 'AVAILABLE',
      quantityUnits: 10,
      sealedPackDelta: 1,
      actorId: org + '_safety',
      idempotencyKey: org,
    },
  });
  await db.pharmacyControlledRegisterEntry.create({
    data: {
      id: entry(org),
      branchId: branch,
      serial: 1,
      entryKind: 'PURCHASE',
      inventoryLotId: lot.id,
      stockMovementId: movement.id,
      batchNumber: 'D26',
      medicineId: med.id,
      quantityCanonicalUnits: 10,
      runningBalance: 10,
      balanceDelta: 10,
      recordedByUserId: org + '_safety',
      witnessedByUserId: org + '_dispense',
      counterpartyName: 'D26 supplier',
    },
  });
  await db.pharmacyRegisterIncident.create({
    data: {
      id: incident(org),
      branchId: branch,
      registerEntryId: entry(org),
      expectedBalance: 10,
      actualBalance: 9,
    },
  });
}

function caller(org: string, role: string, scoped = db, support = false) {
  const userId = org + '_' + role;
  return app.createCaller(async () => {
    await db.$queryRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
    return {
      db: scoped,
      organization: null,
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
      entitlements: {
        organizationId: org,
        enabledModules: ['pharmacy-safety'],
        modules: [],
        limits: {},
        activeSeats: 5,
        seatLimit: 10,
      },
      session: {
        expires: '2099-01-01',
        user: {
          ...member(org, role),
          organizationId: org,
          organizationSlug: org,
          organizationStatus: 'ACTIVE',
          ...(support && {
            isSupportSession: true,
            supportSessionId: 'd26-session',
            platformUserId: 'd26-operator',
          }),
        },
      },
    };
  }).pharmacySafety;
}

type Caller = ReturnType<typeof caller>;
function requests(c: Caller, target = home) {
  const branchId = site(target);
  return {
    access: () => c.access(),
    branches: () => c.branches(),
    controlledPharmacists: () => c.controlledPharmacists(),
    controlledRegister: () => c.controlledRegister({ branchId }),
    createInspectionPack: () => c.createInspectionPack({ branchId, from: date, to: date }),
    legalHoldStatus: () => c.legalHoldStatus({ recordClass: 'FISCAL', recordId: sale(target) }),
    recordCorrection: () => c.recordCorrection(correction(target, branchId)),
    approveRegisterIncident: () =>
      c.approveRegisterIncident({ incidentId: incident(target), reason: 'Fixture review' }),
    installSopLibrary: () => c.installSopLibrary(),
    setRetentionClass: () => c.setRetentionClass(retention),
    recordLegalHold: () => c.recordLegalHold(hold(sale(target))),
  } satisfies Record<keyof Caller, () => Promise<unknown>>;
}
const mutations = [
  'recordCorrection',
  'approveRegisterIncident',
  'installSopLibrary',
  'setRetentionClass',
  'recordLegalHold',
] as const;
const restricted = [
  'branches',
  'controlledPharmacists',
  'controlledRegister',
  'createInspectionPack',
  'legalHoldStatus',
  ...mutations,
] as const;
const branchCalls = ['controlledRegister', 'createInspectionPack', 'recordCorrection'] as const;

// Capture only the public code and message. A failed DB statement aborts a
// transaction, so model one request's rollback before checking later requests.
async function outcome(run: () => Promise<unknown>) {
  await db.$executeRawUnsafe('SAVEPOINT d26_request');
  try {
    return { value: await run() };
  } catch (error) {
    await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d26_request');
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  } finally {
    await db.$executeRawUnsafe('RELEASE SAVEPOINT d26_request');
  }
}

const reachedTarget = { code: 'INTERNAL_SERVER_ERROR', message: 'D26 stopped data access' };

// Stop the specified data access at the repository boundary, including inside
// nested transactions. The real caller, tenant scope and ABAC still run.
function guard(delegate: keyof ScopedDb, method: string) {
  const stopped = vi.fn(() => {
    throw new Error('D26 stopped data access');
  });
  const guarded: ScopedDb = new Proxy(db, {
    get(target, key, receiver) {
      if (key === '$transaction')
        return (work: (tx: ScopedDb) => Promise<unknown>) => work(guarded);
      const value = Reflect.get(target, key, receiver);
      if (key !== delegate) return value;
      return new Proxy(value, {
        get(model, operation, modelReceiver) {
          return operation === method ? stopped : Reflect.get(model, operation, modelReceiver);
        },
      });
    },
  });
  return { guarded, stopped };
}

async function state() {
  return Promise.all([
    db.pharmacyControlledRegisterEntry.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyRegisterIncident.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyRegisterIncidentApproval.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyRetentionClass.findMany({ orderBy: { id: 'asc' } }),
    db.pharmacyLegalHoldEvent.findMany({ orderBy: { id: 'asc' } }),
    db.restaurantSopTemplate.findMany({ orderBy: { id: 'asc' } }),
    db.restaurantSopTemplateVersion.findMany({ orderBy: { id: 'asc' } }),
    db.restaurantSopTemplateStep.findMany({ orderBy: { id: 'asc' } }),
    db.restaurantOperatorCredential.findMany({ orderBy: { id: 'asc' } }),
    db.auditLog.findMany({ orderBy: { id: 'asc' } }),
  ]);
}
const protectedState = () => withOrganizationDefaults(db, home, state);

describe.skipIf(!process.env.TEST_DATABASE_URL)('D26 pharmacy safety', () => {
  aroundAll(async (run) => {
    const database = decodeURIComponent(new URL(process.env.TEST_DATABASE_URL!).pathname);
    if (!/(?:^|[_/-])(?:test|tmp|disposable|e2e)(?:[_-]|$)/i.test(database))
      throw new Error('Run D26 only against a disposable test database.');
    vi.stubEnv('DATABASE_URL', process.env.TEST_DATABASE_URL!);
    const rollback = new Error('Discard D26 fixtures');
    try {
      await withTenantDb(
        home,
        async (tx) => {
          db = tx;
          const [roles] = await tx.$queryRaw<{ version: number; safe: boolean }[]>`
          SELECT current_setting('server_version_num')::int / 10000 AS version,
                 (NOT r.rolsuper AND NOT r.rolbypassrls AND NOT o.rolsuper AND NOT o.rolbypassrls
                  AND r.oid <> o.oid AND NOT pg_has_role(r.oid, o.oid, 'MEMBER')
                  AND c.relrowsecurity AND c.relforcerowsecurity) AS safe
          FROM pg_class c JOIN pg_roles o ON o.oid=c.relowner
          JOIN pg_roles r ON r.rolname=current_user WHERE c.oid='pharmacy_controlled_register_entries'::regclass`;
          expect(roles).toEqual({ version: 16, safe: true });
          const hash = await hashOperatorCredential('PIN', pin);
          await seed(home, hash);
          await withOrganizationDefaults(db, away, () => seed(away, hash));
          await run();
          throw rollback;
        },
        { userId: home + '_safety', skipDrain: true, timeout: 120000 }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120000);
  aroundEach(async (run) => {
    await db.$executeRawUnsafe('SAVEPOINT d26_case');
    try {
      await run();
    } finally {
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d26_case');
      await db.$executeRawUnsafe('RELEASE SAVEPOINT d26_case');
    }
  });

  it('covers the mounted procedure inventory and all mutations', () => {
    const procedures = Object.entries(pharmacySafetyRouter._def.procedures);
    expect(procedures.map(([name]) => name).sort()).toEqual(['access', ...restricted].sort());
    expect(
      procedures
        .filter(([, p]) => p._def.type === 'mutation')
        .map(([name]) => name)
        .sort()
    ).toEqual([...mutations].sort());
  });

  it('access reports only the signed-in member’s own grant, including without an assignment', async () => {
    for (const org of [home, away])
      await withOrganizationDefaults(db, org, async () => {
        for (const role of ['safety', 'unassigned', 'denied']) {
          expect(await caller(org, role).access()).toEqual({ allowed: role !== 'denied' });
        }
      });
  });

  it.each(restricted)('%s refuses an assigned member without the named right', async (name) => {
    const before = await state();
    const calls = requests(caller(home, 'denied'));
    expect(await outcome(calls[name])).toEqual({
      code: 'FORBIDDEN',
      message:
        name === 'controlledPharmacists'
          ? 'FORBIDDEN'
          : 'You do not have permission for this action.',
    });
    expect(await state()).toEqual(before);
  });

  it('branches lists only active assignments in the signed-in business', async () => {
    for (const org of [home, away])
      await withOrganizationDefaults(db, org, async () => {
        expect(await caller(org, 'safety').branches()).toEqual([
          { id: site(org), name: site(org) },
        ]);
        expect(await caller(org, 'unassigned').branches()).toEqual([]);
        const annex = site(org) + '_annex';
        expect(await caller(org, 'elsewhere').branches()).toEqual([{ id: annex, name: annex }]);
      });
  });

  it('controlledPharmacists offers only this tenant’s qualified witness to a safety member', async () => {
    for (const org of [home, away])
      await withOrganizationDefaults(db, org, async () => {
        expect(await caller(org, 'safety').controlledPharmacists()).toEqual([
          { id: witness(org), name: org + ' witness' },
        ]);
        expect(await caller(org, 'dispense').controlledPharmacists()).toEqual([]);
      });
  });

  for (const name of branchCalls) {
    it.each(['foreign', 'unassigned'] as const)(
      name + ' gives the same refusal for %s and missing branches',
      async (scope) => {
        const before = await protectedState();
        const org = scope === 'foreign' ? away : home;
        await withOrganizationDefaults(db, org, async () => {
          const c = caller(org, scope === 'foreign' ? 'safety' : 'elsewhere');
          const result = await outcome(requests(c)[name]);
          expect(result).toEqual({
            code: 'FORBIDDEN',
            message: 'Branch is outside your pharmacy scope.',
          });
          expect(await outcome(requests(c, 'd26_missing')[name])).toEqual(result);
        });
        expect(await protectedState()).toEqual(before);
      }
    );
  }

  it('legalHoldStatus hides an active hold from another business', async () => {
    await caller(home, 'safety').recordLegalHold(hold(sale(home)));
    expect(await requests(caller(home, 'safety')).legalHoldStatus()).toEqual({
      held: true,
      holdKeys: ['D26-hold'],
    });
    const before = await protectedState();
    await withOrganizationDefaults(db, away, async () => {
      const c = caller(away, 'safety');
      expect(await requests(c).legalHoldStatus()).toEqual({ held: false, holdKeys: [] });
      expect(await requests(c, 'd26_missing').legalHoldStatus()).toEqual({
        held: false,
        holdKeys: [],
      });
    });
    expect(await protectedState()).toEqual(before);
  });

  it('approveRegisterIncident gives identical refusals for foreign and missing incidents', async () => {
    const before = await protectedState();
    await withOrganizationDefaults(db, away, async () => {
      const c = caller(away, 'safety');
      const result = await outcome(requests(c).approveRegisterIncident);
      expect(result.code).toMatch(/^(BAD_REQUEST|FORBIDDEN|NOT_FOUND)$/);
      expect(await outcome(requests(c, 'd26_missing').approveRegisterIncident)).toEqual(result);
    });
    expect(await protectedState()).toEqual(before);
  });

  it('installSopLibrary installs once in the calling business', async () => {
    const before = await protectedState();
    await withOrganizationDefaults(db, away, async () => {
      const c = caller(away, 'safety');
      const first = await c.installSopLibrary();
      expect(first.length).toBeGreaterThan(0);
      expect(first.every((pack) => pack.created)).toBe(true);
      expect(await db.restaurantSopTemplate.count()).toBe(first.length);
      const installed = await state();
      expect(await c.installSopLibrary()).toEqual(
        first.map((pack) => ({ ...pack, created: false }))
      );
      expect(await state()).toEqual(installed);
    });
    expect(await protectedState()).toEqual(before);
  });

  it('setRetentionClass writes the class and history only in the calling business', async () => {
    const before = await protectedState();
    await withOrganizationDefaults(db, away, async () => {
      const row = await caller(away, 'safety').setRetentionClass(retention);
      expect(row.organizationId).toBe(away);
      expect(await db.pharmacyRetentionClass.count()).toBe(1);
      expect(
        await db.auditLog.count({
          where: { targetId: row.id, action: 'pharmacy.retentionClass.history' },
        })
      ).toBe(1);
    });
    expect(await protectedState()).toEqual(before);
  });

  it('approveRegisterIncident changes the incident once on replay', async () => {
    const run = requests(caller(home, 'safety')).approveRegisterIncident;
    expect(await run()).toMatchObject({ organizationId: home, incidentId: incident(home) });
    expect(
      await db.pharmacyRegisterIncident.findUniqueOrThrow({ where: { id: incident(home) } })
    ).toMatchObject({ status: 'APPROVED' });
    const approved = await state();
    expect(await outcome(run)).toMatchObject({ code: 'CONFLICT' });
    expect(await db.pharmacyRegisterIncidentApproval.count()).toBe(1);
    expect(await state()).toEqual(approved);
  });

  it('recordCorrection appends exactly one witnessed row when the caller retries', async () => {
    const c = caller(home, 'safety');
    await requests(c).approveRegisterIncident();
    const run = requests(c).recordCorrection;
    expect(await run()).toMatchObject({ serial: 2, runningBalance: 10 });
    const corrected = await state();
    expect(await outcome(run)).toMatchObject({ code: 'CONFLICT' });
    expect(
      await db.pharmacyControlledRegisterEntry.count({ where: { correctsEntryId: entry(home) } })
    ).toBe(1);
    expect(await state()).toEqual(corrected);
  });

  // The mutation policy fixture lists these five as allowed in a support session, so the
  // router must not refuse support before it reaches the target.
  it.each(mutations)('%s lets a support session reach the target', async (name) => {
    const boundary = {
      recordCorrection: ['pharmacyBranchAssignment', 'findMany'],
      approveRegisterIncident: ['pharmacyRegisterIncident', 'findFirst'],
      installSopLibrary: ['restaurantSopTemplate', 'findFirst'],
      setRetentionClass: ['pharmacyRetentionClass', 'aggregate'],
      recordLegalHold: ['pharmacySale', 'findFirst'],
    } as const;
    const [model, method] = boundary[name];
    const { guarded, stopped } = guard(model, method);
    expect(await outcome(requests(caller(home, 'safety', guarded, true))[name])).toEqual(
      reachedTarget
    );
    expect(stopped).toHaveBeenCalled();
  });

  it.each(['approveRegisterIncident', 'recordLegalHold', 'legalHoldStatus'] as const)(
    '%s conceals unassigned records',
    async (name) => {
      const boundary = {
        approveRegisterIncident: ['pharmacyRegisterIncidentApproval', 'create'],
        recordLegalHold: ['pharmacyLegalHoldEvent', 'create'],
        legalHoldStatus: ['pharmacyLegalHoldEvent', 'findMany'],
      } as const;
      const [model, method] = boundary[name];
      const { guarded } = guard(model, method);
      const c = caller(home, 'elsewhere', guarded);
      const result = await outcome(requests(c)[name]);
      const missing = await outcome(requests(c, 'd26_missing')[name]);
      expect(result).toEqual(missing);
      const refusal = {
        approveRegisterIncident: { code: 'NOT_FOUND', message: 'No such register incident.' },
        recordLegalHold: {
          code: 'NOT_FOUND',
          message: 'No record of that class with this id exists in this workspace.',
        },
        legalHoldStatus: undefined,
      }[name];
      if (refusal) expect(result).toEqual(refusal);
      else expect(result).toEqual({ value: { held: false, holdKeys: [] } });
    }
  );

  // Witness enumeration reads the tenant directory without resolving the caller’s assigned branches.
  it.fails(
    'controlledPharmacists with no assignments refuses or returns an empty list',
    async () => {
      const { guarded } = guard('restaurantStaffProfile', 'findMany');
      const result = await outcome(() =>
        caller(home, 'unassigned', guarded).controlledPharmacists()
      );
      if ('value' in result) expect(result.value).toEqual([]);
      else expect(result.code).toBe('FORBIDDEN');
    }
  );

  // The gate catalogue documents SOP installation as whole-pharmacy and retention is
  // organisation-wide, so neither needs a branch assignment.
  it.each(['installSopLibrary', 'setRetentionClass'] as const)(
    '%s admits a member with no assignments',
    async (name) => {
      const { guarded, stopped } =
        name === 'installSopLibrary'
          ? guard('restaurantSopTemplate', 'findFirst')
          : guard('pharmacyRetentionClass', 'aggregate');
      expect(await outcome(requests(caller(home, 'unassigned', guarded))[name])).toEqual(
        reachedTarget
      );
      expect(stopped).toHaveBeenCalled();
    }
  );

  it('recordLegalHold changes data only once on retry', async () => {
    await requests(caller(home, 'safety')).recordLegalHold();
    const afterFirst = await state();
    const { guarded, stopped } = guard('pharmacyLegalHoldEvent', 'create');
    const repeat = await outcome(requests(caller(home, 'safety', guarded)).recordLegalHold);
    expect(stopped).not.toHaveBeenCalled();
    expect(await state()).toEqual(afterFirst);
    expect(repeat).toMatchObject({ value: { holdKey: 'D26-hold', kind: 'PLACED' } });
  });

  // setRetentionClass still inserts a fresh row for an identical successful request.
  it.fails('setRetentionClass changes data only once on retry', async () => {
    await requests(caller(home, 'safety')).setRetentionClass();
    const afterFirst = await state();
    const { guarded, stopped } = guard('pharmacyRetentionClass', 'create');
    const repeat = await outcome(requests(caller(home, 'safety', guarded)).setRetentionClass);
    expect(await state()).toEqual(afterFirst);
    expect(stopped).not.toHaveBeenCalled();
    if ('code' in repeat) expect(repeat.code).toBe('CONFLICT');
  });
});
