// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, aroundEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { seedDepartments } from '@/lib/test-support/departments';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  SUPPORT_SESSION_CLINICAL_REFUSED_MESSAGE,
  SUPPORT_SESSION_REFUSED_MESSAGE,
} from '@/lib/tenancy/support-session-rule';
import type { TRPCContext } from '@/server/trpc';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

// Request audit normally writes in a separate transaction. The seeded actors never commit.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const key = randomUUID();
const home = `d6_home_${key}`;
const away = `d6_away_${key}`;
const local = { org: home, id: `local_${key}`, branch: `counter_${key}` };
const colleague = { org: home, id: `other_${key}`, branch: `other_counter_${key}` };
const cashier = { ...local, id: `cashier_${key}` };
const outsider = { org: away, id: `outsider_${key}`, branch: `away_counter_${key}` };
type Actor = typeof local;
type Target = {
  branchId: string;
  saleId: string;
  saleLineId: string;
  prescriptionLineId: string;
  reviewItemId: string;
  prescribedPresentationId: string;
  suppliedPresentationId: string;
};

let scoped: typeof import('@/lib/tenancy/scoped-db');
async function loadRouter() {
  const { router } = await import('@/server/trpc');
  const { pharmacyDispensingRouter } = await import('@/server/routers/pharmacy-dispensing');
  return router({ pharmacyDispensing: pharmacyDispensingRouter });
}
let root: Awaited<ReturnType<typeof loadRouter>>;
type Caller = ReturnType<typeof root.createCaller>['pharmacyDispensing'];
let db: ScopedDb;
let target: Target;
let taskId: string;
let unqueuedLineId: string;
let disconnect: () => Promise<void>;

async function asActor<T>(actor: Actor, action: () => Promise<T>) {
  await db.$queryRaw`SELECT set_config('app.current_organization_id', ${actor.org}, true),
    set_config('app.current_user_id', ${actor.id}, true), set_config('app.is_platform_admin', 'false', true)`;
  return action();
}

async function seedActors(org: string, actors: Actor[]) {
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      legalName: org,
      displayName: org,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  await scoped.withOrganizationDefaults(db, org, async () => {
    await seedDepartments(db, [org], ['LEADERSHIP']);
    for (const branch of new Set(actors.map((actor) => actor.branch))) {
      await db.pharmacyBranch.create({
        data: {
          id: branch,
          code: branch,
          name: branch,
          addressLine: 'Fixture',
          city: 'Fixture',
          provinceCode: 'PB',
        },
      });
    }
    for (const { id, branch } of actors) {
      const role = await db.organizationRole.create({
        data: {
          key: id,
          name: id,
          permissions: {
            create: [
              { capability: 'pharmacy:dispense', effect: id === cashier.id ? 'DENY' : 'ALLOW' },
            ],
          },
        },
      });
      await db.user.create({
        data: {
          id,
          name: id,
          email: `${id}@example.invalid`,
          department: 'LEADERSHIP',
          title: 'Fixture',
          role: 'EMPLOYEE',
          organizationRoleId: role.id,
        },
      });
      await db.pharmacyBranchAssignment.create({ data: { userId: id, branchId: branch } });
    }
  });
}

async function seedBill() {
  const branchId = local.branch;
  const med = await db.medicine.create({
    data: {
      productName: 'D6 synthetic',
      productFamily: 'PHARMACEUTICAL',
      rx: true,
      presentations: {
        create: [{ presentation: 'D6 original' }, { presentation: 'D6 substitute' }],
      },
    },
    include: { presentations: { orderBy: { presentation: 'asc' } } },
  });
  const [prescribed, supplied] = med.presentations;
  const pack = await db.packLevel.create({
    data: {
      presentationId: prescribed.id,
      versionGroupId: key,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 1,
      effectiveFrom: new Date('2026-01-01'),
    },
  });
  const patient = await db.pharmacyPatient.create({ data: { displayName: 'D6 patient' } });
  const prescriber = await db.pharmacyPrescriber.create({
    data: { name: 'D6 prescriber', registrationNumber: key },
  });
  const rx = await db.prescription.create({
    data: {
      patientId: patient.id,
      prescriberId: prescriber.id,
      sourceKind: 'PAPER_IMAGE',
      sourceFileRef: 'd6-paper',
      validFrom: new Date('2026-01-01'),
      validUntil: new Date('2027-01-01'),
      authorizedRepeats: 1,
      capturedByUserId: cashier.id,
      lines: {
        create: {
          lineNumber: 1,
          medicineId: med.id,
          presentationId: prescribed.id,
          authorizedCanonicalUnits: 2,
          directions: 'D6 fixture',
        },
      },
    },
    include: { lines: true },
  });
  const sale = await db.pharmacySale.create({ data: { branchId, createdByUserId: cashier.id } });
  const lineData = {
    branchId,
    saleId: sale.id,
    medicineId: med.id,
    presentationId: prescribed.id,
    packLevelId: pack.id,
    saleUnit: 'STRIP',
    quantity: 1,
    canonicalUnitsPerSaleUnit: 1,
    canonicalUnits: 1,
    unitPriceMinor: 10,
    grossMinor: 10,
    proRataCeilingMinor: 10,
    unitCostMinor: 5,
    idempotencyKey: key,
    prescriptionLineId: rx.lines[0].id,
    prescriptionPatientId: patient.id,
  } as const;
  const line = await db.pharmacySaleLine.create({ data: lineData });
  const unqueued = await db.pharmacySaleLine.create({
    data: { ...lineData, idempotencyKey: `second-${key}` },
  });
  unqueuedLineId = unqueued.id;
  const review = await db.pharmacyPharmacistReviewItem.create({
    data: {
      saleLineId: line.id,
      prescriptionLineId: rx.lines[0].id,
      requestedByUserId: cashier.id,
    },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { branchId, code: 'HOLD', name: 'D6 quarantine', kind: 'QUARANTINE' },
  });
  const returned = await db.pharmacySaleReturn.create({
    data: { branchId, originalSaleId: sale.id, actorId: cashier.id, reason: 'D6 return' },
  });
  const holding = await db.pharmacyUnidentifiedReturnHold.create({
    data: {
      branchId,
      returnId: returned.id,
      saleLineId: line.id,
      quarantineLocationId: location.id,
      canonicalUnits: 1,
      integrityDecision: 'D6 review',
      actorId: cashier.id,
    },
  });
  const task = await db.pharmacyReturnVerificationTask.create({
    data: { branchId, holdingId: holding.id, requestedByUserId: cashier.id },
  });
  taskId = task.id;
  return {
    branchId,
    saleId: sale.id,
    saleLineId: line.id,
    prescriptionLineId: rx.lines[0].id,
    reviewItemId: review.id,
    prescribedPresentationId: prescribed.id,
    suppliedPresentationId: supplied.id,
  };
}

const queries = {
  returnVerificationQueue: (api: Caller, t: Target) =>
    api.returnVerificationQueue({ branchId: t.branchId }),
  reviewQueue: (api: Caller) => api.reviewQueue(),
  substitutionWorkspace: (api: Caller) => api.substitutionWorkspace(),
  counterSignStatus: (api: Caller, t: Target) =>
    api.counterSignStatus({ branchId: t.branchId, saleId: t.saleId }),
};
const mutations = {
  enqueueReview: (api: Caller, t: Target) =>
    api.enqueueReview({ saleLineId: t.saleLineId, prescriptionLineId: t.prescriptionLineId }),
  decideReview: (api: Caller, t: Target) =>
    api.decideReview({ reviewItemId: t.reviewItemId, kind: 'VERIFY' }),
  selfSignReview: (api: Caller, t: Target) =>
    api.selfSignReview({ reviewItemId: t.reviewItemId, pin: '4726' }),
  recordSubstitution: (api: Caller, t: Target) =>
    api.recordSubstitution({
      evidenceReviewItemId: t.reviewItemId,
      saleId: t.saleId,
      acknowledged: true,
      saleLineId: t.saleLineId,
      prescriptionLineId: t.prescriptionLineId,
      prescribedPresentationId: t.prescribedPresentationId,
      suppliedPresentationId: t.suppliedPresentationId,
      equivalenceBasis: 'D6 equivalent',
      patientCommunication: 'D6 discussion',
      jurisdictionRuleRef: 'D6 rule',
    }),
};
const procedures = { ...queries, ...mutations } satisfies Record<keyof Caller, unknown>;
type Procedure = keyof typeof procedures;
type Mutation = keyof typeof mutations;
const writes = Object.keys(mutations) as Mutation[];
const missing: Target = {
  branchId: 'd6_missing_branch',
  saleId: 'd6_missing_sale',
  saleLineId: 'd6_missing_line',
  reviewItemId: 'd6_missing_review',
  prescriptionLineId: 'd6_missing_rx',
  prescribedPresentationId: 'd6_missing_presentation',
  suppliedPresentationId: 'd6_missing_substitute',
};

function call(
  actor: Actor,
  name: Procedure,
  t = target,
  options: { support?: boolean; models?: Record<string, unknown>; onDbAccess?: () => void } = {}
) {
  return asActor(actor, async () => {
    const models = options.models ?? {};
    const requestDb = new Proxy(db, {
      get: (tx, key) => {
        options.onDbAccess?.();
        return typeof key === 'string' && Object.hasOwn(models, key)
          ? models[key]
          : Reflect.get(tx, key);
      },
    });
    const support = options.support
      ? { supportSessionId: 'd6_session', platformUserId: 'd6_operator' }
      : null;
    const api = root.createCaller({
      db: requestDb,
      session: {
        expires: '2099-01-01',
        user: {
          id: actor.id,
          organizationId: actor.org,
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          department: 'LEADERSHIP',
          isSupportSession: !!support,
          ...support,
        },
      },
      organization: { id: actor.org, vertical: 'PHARMACY' },
      entitlements: {
        organizationId: actor.org,
        enabledModules: ['pharmacy-dispensing'],
        modules: [],
      },
      support,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    } as unknown as TRPCContext).pharmacyDispensing;
    return procedures[name](api, t);
  });
}

async function outcome(promise: Promise<unknown>) {
  try {
    return { value: await promise };
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

async function clinicalRows() {
  const rows = [];
  for (const actor of [local, outsider]) {
    rows.push(
      await asActor(actor, async () => ({
        reviews: await db.pharmacyPharmacistReviewItem.findMany({ orderBy: { id: 'asc' } }),
        decisions: await db.pharmacyPharmacistReviewDecision.findMany({ orderBy: { id: 'asc' } }),
        substitutions: await db.pharmacySubstitutionRecord.findMany({ orderBy: { id: 'asc' } }),
        tasks: await db.pharmacyReturnVerificationTask.findMany({ orderBy: { id: 'asc' } }),
      }))
    );
  }
  return rows;
}

// No call with a known policy gap may reach a physical write or approval-code verification.
const stopped = () => {
  throw new Error('D6 clinical boundary');
};
const stopAtLookup = {
  pharmacySaleLine: { findFirst: stopped },
  pharmacyPharmacistReviewItem: { findFirst: stopped, create: stopped },
};

describe.skipIf(!url)('D6 dispensing boundary', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    root = await loadRouter();
    const { db: client } = await import('@/lib/db');
    disconnect = () => client.$disconnect();
    const [roles] = await client.$queryRaw<
      {
        version: number;
        runtimeRestricted: boolean;
        ownerRestricted: boolean;
        distinctRoles: boolean;
      }[]
    >`
      SELECT current_setting('server_version_num')::int / 10000 AS version,
        NOT (r.rolsuper OR r.rolbypassrls) AS "runtimeRestricted",
        NOT (o.rolsuper OR o.rolbypassrls) AS "ownerRestricted",
        r.oid <> o.oid AS "distinctRoles"
      FROM pg_database d JOIN pg_roles o ON o.oid=d.datdba
      JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`;
    expect(roles).toEqual({
      version: 16,
      runtimeRestricted: true,
      ownerRestricted: true,
      distinctRoles: true,
    });
  });
  afterAll(async () => {
    await disconnect?.();
  });
  aroundEach(async (run) => {
    // Keep even append-only evidence isolated without deleting rows or changing RLS.
    const rollback = new Error('D6 fixture complete');
    try {
      await scoped.withPlatformDb(
        async (tx) => {
          db = tx;
          await seedActors(home, [local, colleague, cashier]);
          await seedActors(away, [outsider]);
          target = await asActor(local, seedBill);
          await run();
          throw rollback;
        },
        { timeout: 60_000 }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });

  it('includes the seeded task and review in all four authorized reads', async () => {
    await expect(call(local, 'returnVerificationQueue')).resolves.toMatchObject([{ id: taskId }]);
    await expect(call(local, 'reviewQueue')).resolves.toMatchObject({
      items: [{ id: target.reviewItemId }],
    });
    await expect(call(local, 'substitutionWorkspace')).resolves.toMatchObject({
      lines: [{ id: target.reviewItemId }],
    });
    await expect(call(local, 'counterSignStatus')).resolves.toMatchObject({
      lines: [{ reviewItemId: target.reviewItemId }],
    });
  });

  for (const who of [outsider, colleague]) {
    it(`hides return tasks and counter status for ${who === outsider ? 'another business' : 'an unassigned branch'}`, async () => {
      const before = await clinicalRows();
      const hidden = await outcome(call(who, 'returnVerificationQueue'));
      expect(hidden).toEqual({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
      expect(await outcome(call(who, 'returnVerificationQueue', missing))).toEqual(hidden);
      expect(await call(who, 'counterSignStatus')).toEqual({ lines: [], pin: null });
      expect(await call(who, 'counterSignStatus', missing)).toEqual({ lines: [], pin: null });
      expect(await clinicalRows()).toEqual(before);
    });
  }
  it('returns neither clinical list across businesses', async () => {
    const before = await clinicalRows();
    await expect(call(outsider, 'reviewQueue')).resolves.toMatchObject({
      currentUserId: outsider.id,
      items: [],
    });
    await expect(call(outsider, 'substitutionWorkspace')).resolves.toMatchObject({ lines: [] });
    expect(await clinicalRows()).toEqual(before);
  });

  // The cashier refusals for decideReview, selfSignReview and counterSignStatus already have DB cases.
  for (const name of [
    'returnVerificationQueue',
    'reviewQueue',
    'substitutionWorkspace',
    'enqueueReview',
    'recordSubstitution',
  ] as const) {
    it(`refuses ${name} without its dispensing or workspace right`, async () => {
      const before = await clinicalRows();
      await expect(call(cashier, name)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message:
          name === 'substitutionWorkspace'
            ? 'You do not have permission for this action.'
            : 'Selling a prescription-only or restricted medicine needs the pharmacist dispensing permission.',
      });
      expect(await clinicalRows()).toEqual(before);
    });
  }

  for (const name of ['decideReview', 'selfSignReview', 'recordSubstitution'] as const) {
    it(`gives the same ${name} refusal for foreign and absent records`, async () => {
      const before = await clinicalRows();
      const hidden = await outcome(call(outsider, name));
      expect(hidden.code).toBe(name === 'recordSubstitution' ? 'BAD_REQUEST' : 'NOT_FOUND');
      expect(await outcome(call(outsider, name, missing))).toEqual(hidden);
      expect(await clinicalRows()).toEqual(before);
    });
  }

  it('refuses a foreign sale line before enqueueReview attempts an insert', async () => {
    const before = await clinicalRows();
    const create = vi.fn(stopped);
    const models = { pharmacyPharmacistReviewItem: { create } };
    const hidden = await outcome(call(outsider, 'enqueueReview', target, { models }));
    const absent = await outcome(call(outsider, 'enqueueReview', missing, { models }));
    expect(await clinicalRows()).toEqual(before);
    expect(hidden).toEqual(absent);
    expect(hidden.code).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
    expect(create).not.toHaveBeenCalled();
  });

  // DEV-1071: a clinical decision is refused before the review is read, even for an assigned pharmacist.
  for (const name of ['decideReview', 'selfSignReview'] as const) {
    it(`refuses a support session before any ${name} lookup or write`, async () => {
      const before = await clinicalRows();
      const onDbAccess = vi.fn(stopped);
      for (const review of [target, missing]) {
        await expect(
          call(local, name, review, { support: true, onDbAccess })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: SUPPORT_SESSION_CLINICAL_REFUSED_MESSAGE,
        });
      }
      expect(onDbAccess).not.toHaveBeenCalled();
      expect(await clinicalRows()).toEqual(before);
    });
  }

  for (const name of ['enqueueReview', 'recordSubstitution'] as const) {
    it(`lets a support session reach ${name} and refuses only at the clinical lookup`, async () => {
      const before = await clinicalRows();
      const result = await outcome(
        call(local, name, missing, { support: true, models: stopAtLookup })
      );
      expect(await clinicalRows()).toEqual(before);
      expect(result).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: 'D6 clinical boundary' });
      expect(result.message).not.toBe(SUPPORT_SESSION_REFUSED_MESSAGE);
    });
  }

  for (const name of writes) {
    // The resolver distinguishes an unassigned line/review from an absent one.
    it.fails(`makes the ${name} branch refusal indistinguishable from absence`, async () => {
      // Only fixture projections stand in for the inaccessible clinical rows.
      const before = await clinicalRows();
      const absentModels = {
        pharmacyPharmacistReviewItem: {
          findFirst: () => null,
          // Both references are absent; model the scoped prescription FK without issuing an insert.
          create: () => {
            throw Object.assign(new Error('Missing related record'), {
              name: 'PrismaClientKnownRequestError',
              code: 'P2003',
            });
          },
        },
        pharmacySaleLine: { findFirst: () => null },
      };
      const branchModels = {
        pharmacySaleLine: {
          findFirst: () => ({
            branchId: local.branch,
            saleId: missing.saleId,
            prescriptionLineId: missing.prescriptionLineId,
          }),
        },
        pharmacyPharmacistReviewItem: {
          findFirst: () => ({ saleLineId: missing.saleLineId, requestedByUserId: colleague.id }),
          create: stopped,
        },
      };
      const absent = await outcome(call(colleague, name, missing, { models: absentModels }));
      const inaccessible = await outcome(call(colleague, name, missing, { models: branchModels }));
      expect(await clinicalRows()).toEqual(before);
      expect(inaccessible).toMatchObject({
        code: expect.stringMatching(/^(NOT_FOUND|BAD_REQUEST|FORBIDDEN)$/),
      });
      expect(inaccessible).toEqual(absent);
    });
  }

  for (const name of ['enqueueReview', 'recordSubstitution'] as const) {
    it(`persists one row when the same ${name} call is retried`, async () => {
      const t = name === 'enqueueReview' ? { ...target, saleLineId: unqueuedLineId } : target;
      const first = await call(local, name, t);
      // A unique-key refusal aborts its transaction; isolate the retry like a second request.
      await db.$executeRawUnsafe('SAVEPOINT d6_retry');
      let second;
      try {
        second = await call(local, name, t);
      } catch (error) {
        await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d6_retry');
        expect(error).toMatchObject({ code: 'CONFLICT' });
      }
      if (second) expect(second).toEqual(first);
      const rows = await asActor(local, async () =>
        name === 'enqueueReview'
          ? db.pharmacyPharmacistReviewItem.findMany({ where: { saleLineId: t.saleLineId } })
          : db.pharmacySubstitutionRecord.findMany({ where: { saleLineId: t.saleLineId } })
      );
      expect(rows).toEqual([first]);
    });
  }

  it('writes one decision across two identical decideReview calls', async () => {
    const first = await call(local, 'decideReview');
    const attempted = vi.fn(() => first);
    const retry = await outcome(
      call(local, 'decideReview', target, {
        models: {
          pharmacyPharmacistReviewDecision: {
            ...db.pharmacyPharmacistReviewDecision,
            create: attempted,
          },
        },
      })
    );
    if (retry.code) expect(retry.code).toBe('CONFLICT');
    const persisted = await asActor(local, () =>
      db.pharmacyPharmacistReviewDecision.findMany({ where: { reviewItemId: target.reviewItemId } })
    );
    expect(persisted).toEqual([first]);
    expect(persisted.length + attempted.mock.calls.length).toBe(1);
  });
});
