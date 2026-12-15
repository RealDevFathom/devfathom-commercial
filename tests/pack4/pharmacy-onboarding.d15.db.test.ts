import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_MAY } from '../fixtures/support-session-mutation-policy';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';
import type { TRPCContext } from '@/server/trpc';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

// Keep tRPC, ABAC, RLS and domain audits real; omit request telemetry and host resolution.
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let onboarding: typeof import('@/server/routers/pharmacy-onboarding').pharmacyOnboardingRouter;
type Caller = ReturnType<typeof onboarding.createCaller>;
let makeCaller: (context: TRPCContext) => Caller;
let owner: pg.Client | undefined;
const prefix = `d15_${randomUUID().replaceAll('-', '')}`;
const tenant = `${prefix}_tenant`;
const other = `${prefix}_other`;
const assigned = `${prefix}_assigned`;
const unassigned = `${prefix}_unassigned`;
const otherBranch = `${prefix}_other_branch`;
const absent = `${prefix}_absent`;
const rule = 'pk_pb_provisional_v1';
const syntheticProvince = 'PK-PB';
const expiry = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
const actor = (org: string, role = 'ADMIN') => `${org}_${role}`;
const profile = (branchId: string) => ({
  branchId,
  effectiveFrom: '2040-01-01',
  provinceCode: syntheticProvince,
  premisesAddressLine: 'Synthetic D15 premises',
  premisesCity: 'Fixture City',
  premisesStorageDescription: 'Synthetic storage only',
  licenceCategory: 'D15',
  licenceNumber: `${prefix}_licence`,
  licenceValidFrom: '2040-01-01',
  licenceValidTo: '2041-01-01',
  licenceEvidenceFileRef: `/api/files/${prefix}_licence.pdf`,
  permittedSchedules: [],
  qualifiedPersonRegistration: `${prefix}_registration`,
  qualifiedPersonValidFrom: '2040-01-01',
  qualifiedPersonValidTo: '2041-01-01',
  qualifiedPersonCoverageRosterRef: `/api/files/${prefix}_roster.pdf`,
  fiscalStatus: 'UNCONFIRMED' as const,
  retentionPrescriptionYears: 5,
  retentionInvoiceYears: 6,
  retentionControlledRegisterYears: 10,
});
const answers = {
  chainOutlet: 'NO',
  airConditionedMallOrPlaza: 'NO',
  electricityBillRupees12Months: null,
  bulkImportWholesaleAndRetail: 'NO',
  bankCardPos: 'NO',
  otherNotifiedCategory: 'NO',
  annualTurnoverRupees: null,
} as const;
const gate = { gate: 'ORG_TYPE', evidenceRef: `${prefix}_attestation` } as const;
const coverage = (branchId: string) => ({ branchId, revision: 0, windows: [] });
const province = (branchId: string) => ({ branchId, provinceCode: 'PK-SD' });

const calls = {
  overview: (c) => c.overview(),
  recordGate: (c) => c.recordGate(gate),
  fbrTier1Status: (c) => c.fbrTier1Status(),
  licenceRenewals: (c) => c.licenceRenewals(),
  recordFbrTier1Check: (c) => c.recordFbrTier1Check(answers),
  regulatory: (c, branchId) => c.regulatory({ branchId }),
  pharmacistCoverage: (c, branchId) => c.pharmacistCoverage({ branchId }),
  savePharmacistCoverage: (c, branchId) => c.savePharmacistCoverage(coverage(branchId)),
  setBranchProvince: (c, branchId) => c.setBranchProvince(province(branchId)),
  saveRegulatoryProfile: (c, branchId) => c.saveRegulatoryProfile(profile(branchId)),
} satisfies Record<keyof Caller, (c: Caller, branchId: string) => Promise<unknown>>;

const mutations = [
  'recordGate',
  'recordFbrTier1Check',
  'savePharmacistCoverage',
  'setBranchProvince',
  'saveRegulatoryProfile',
] as const;

const refusal = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const branchRefusal = {
  code: 'FORBIDDEN',
  message: 'This branch is outside your access. Ask the pharmacy owner to assign you to it.',
};
const stopped = 'D15 fixture stopped before domain data access';
const rollback = new Error('Roll back successful synthetic writes');

function scoped(
  org: string,
  run: (c: Caller, db: ScopedDb) => Promise<void>,
  options: {
    role?: 'ADMIN' | 'EMPLOYEE';
    support?: boolean;
    stopBefore?: readonly (keyof ScopedDb)[];
    rollback?: boolean;
  } = {}
) {
  const role = options.role ?? 'ADMIN';
  const id = actor(org, role);
  return withTenantDb(
    org,
    async (db) => {
      const guarded = new Proxy(db, {
        get(target, key, receiver) {
          if (!options.stopBefore?.includes(key as keyof ScopedDb)) {
            return Reflect.get(target, key, receiver);
          }
          const refuse = async () => {
            throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: stopped });
          };
          return key === '$transaction' ? refuse : new Proxy({}, { get: () => refuse });
        },
      });
      const caller = makeCaller({
        db: guarded,
        session: {
          expires: '2099-01-01',
          user: {
            id,
            organizationId: org,
            organizationSlug: org,
            organizationStatus: 'ONBOARDING',
            name: 'Synthetic D15 actor',
            email: `${id.toLowerCase()}@example.test`,
            title: 'Fixture role',
            role,
            department: 'D15',
            status: 'ACTIVE',
            ...(options.support ? { isSupportSession: true } : {}),
          },
        },
        entitlements: {
          organizationId: org,
          enabledModules: ['pharmacy-core'],
          modules: [],
          limits: {},
          seatLimit: 10,
          activeSeats: 2,
        },
        organization: null,
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      });
      await run(caller, db);
      if (options.rollback) throw rollback;
    },
    { userId: id, skipDrain: true }
  ).catch((error: unknown) => {
    if (error !== rollback) throw error;
  });
}

async function restrictedRole(client: pg.Client) {
  const result = await client.query(`
    SELECT current_user AS role, current_database() AS db,
      current_setting('server_version_num')::int / 10000 AS major,
      EXISTS (
        SELECT FROM pg_roles r
        WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(r.oid, 'MEMBER')
      ) AS privileged
  `);
  expect([16, 17]).toContain(result.rows[0]?.major);
  expect(result.rows[0]).toMatchObject({ privileged: false });
  return result.rows[0] as { role: string; db: string };
}

async function state(db: ScopedDb, org: string) {
  const where = { organizationId: org };
  return {
    branches: await db.pharmacyBranch.findMany({ where, orderBy: { id: 'asc' } }),
    profiles: await db.branchRegulatoryProfile.findMany({ where, orderBy: { id: 'asc' } }),
    gates: await db.pharmacyOnboardingGateState.findMany({ where, orderBy: { id: 'asc' } }),
    events: await db.pharmacyOnboardingEvent.findMany({ where, orderBy: { id: 'asc' } }),
    onboarding: await db.pharmacyOnboardingState.findMany({ where, orderBy: { id: 'asc' } }),
    audits: await db.auditLog.findMany({ where, orderBy: { id: 'asc' } }),
    uploads: await db.uploadedFile.findMany({ where, orderBy: { name: 'asc' } }),
  };
}

describe.skipIf(!runtimeUrl)('D15 pharmacy onboarding tenant boundaries (PostgreSQL)', () => {
  beforeAll(async () => {
    if (!ownerUrl || ownerUrl === runtimeUrl)
      throw new Error('Set a distinct test owner database URL');
    for (const url of [runtimeUrl!, ownerUrl]) {
      assertDisposableRlsDatabase(url);
      expect(new URL(url).pathname).toMatch(/(?:^|[_/-])(test|disposable|e2e|tmp)(?:$|[_-])/i);
    }
    expect(new URL(ownerUrl).host).toBe(new URL(runtimeUrl!).host);
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const runtime = new pg.Client({ connectionString: runtimeUrl });
    await runtime.connect();
    try {
      const runtimeRole = await restrictedRole(runtime);
      const ownerRole = await restrictedRole(owner);
      expect(ownerRole.db).toBe(runtimeRole.db);
      expect(ownerRole.role).not.toBe(runtimeRole.role);
    } finally {
      await runtime.end();
    }
    ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    ({ pharmacyOnboardingRouter: onboarding } =
      await import('@/server/routers/pharmacy-onboarding'));
    const { router } = await import('@/server/trpc');
    const namespaced = router({ pharmacyOnboarding: onboarding });
    makeCaller = (context) => namespaced.createCaller(context).pharmacyOnboarding;

    await owner.query("SET app.is_platform_admin = 'true'");
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
          "deploymentMode", "createdAt", "updatedAt")
       SELECT x,x,x,x,'PHARMACY','ONBOARDING','SHARED',now(),now() FROM unnest($1::text[]) x`,
      [[tenant, other]]
    );
    for (const org of [tenant, other]) {
      await owner.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt")
         VALUES ($1,$2,'D15','Synthetic D15 department',now())`,
        [`${org}_dept`, org]
      );
      for (const role of ['ADMIN', 'EMPLOYEE']) {
        const id = actor(org, role);
        await owner.query(
          `INSERT INTO users (id,"organizationId",name,email,role,department,title,"updatedAt")
           VALUES ($1,$2,'Synthetic D15 actor',$3,$4,'D15','Fixture role',now())`,
          [id, org, `${id.toLowerCase()}@example.test`, role]
        );
      }
    }
    for (const [id, org] of [
      [assigned, tenant],
      [unassigned, tenant],
      [otherBranch, other],
    ]) {
      await owner.query(
        `INSERT INTO pharmacy_branches
           (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
         VALUES ($1,$2,$1,$1,'Synthetic D15 premises','Fixture City',$3,now())`,
        [id, org, syntheticProvince]
      );
    }
    for (const [org, branchId] of [
      [tenant, assigned],
      [other, otherBranch],
    ]) {
      await owner.query(
        `INSERT INTO pharmacy_branch_assignments
           (id,"organizationId","branchId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
        [`${branchId}_assignment`, org, branchId, actor(org)]
      );
    }
    await owner.query(
      `INSERT INTO pharmacy_branch_regulatory_profiles
         (id,"organizationId","branchId",version,"effectiveFrom","provinceCode",
          "jurisdictionRuleSetId",premises,"licenceCategory","licenceNumber","licenceValidFrom",
          "licenceValidTo","licenceEvidenceFileRef","permittedSchedules","qualifiedPersonRegistration",
          "qualifiedPersonValidFrom","qualifiedPersonValidTo","qualifiedPersonCoverageRosterRef",
          "fiscalStatus","retentionPolicy")
       VALUES ($1,$2,$3,1,'2024-01-01',$6,$4,'{}','D15',$1,'2024-01-01',$5,
               '/api/files/d15-seed.pdf',ARRAY[]::text[],$1,'2024-01-01',$5,
               '/api/files/d15-seed-roster.pdf','UNCONFIRMED','{}')`,
      [`${prefix}_renewal`, tenant, unassigned, rule, expiry, syntheticProvince]
    );
  }, 30_000);

  afterAll(async () => {
    if (!owner) return;
    try {
      await owner.query('BEGIN');
      await owner.query('DELETE FROM organizations WHERE id = ANY($1)', [[tenant, other]]);
      await owner.query(
        'DELETE FROM pharmacy_branch_regulatory_profiles WHERE "organizationId" = $1',
        [tenant]
      );
      await owner.query('DELETE FROM pharmacy_branches WHERE "organizationId" = ANY($1)', [
        [tenant, other],
      ]);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    } finally {
      await owner.end();
    }
  });

  it('covers the exact router surface and mutation set', () => {
    expect(Object.keys(onboarding._def.procedures).sort()).toEqual(Object.keys(calls).sort());
    expect(
      Object.entries(onboarding._def.procedures)
        .filter(([, procedure]) => procedure._def.type === 'mutation')
        .map(([name]) => name)
        .sort()
    ).toEqual([...mutations].sort());
  });
  for (const [name, call] of Object.entries(calls)) {
    it(`${name} refuses a signed-in actor without admin:access before distinguishing targets`, async () => {
      await scoped(
        tenant,
        async (c, db) => {
          const before = await state(db, tenant);
          for (const branch of [assigned, unassigned, otherBranch, absent]) {
            await expect(call(c, branch)).rejects.toMatchObject(refusal);
          }
          expect(await state(db, tenant)).toEqual(before);
        },
        { role: 'EMPLOYEE' }
      );
    });
  }

  const snapshot = (org: string) => withTenantDb(org, (db) => state(db, org), { skipDrain: true });

  for (const name of [
    'pharmacistCoverage',
    'savePharmacistCoverage',
    'setBranchProvince',
    'saveRegulatoryProfile',
  ] as const) {
    it(`${name} treats an existing foreign branch exactly like a missing branch`, async () => {
      const call = calls[name];
      const targetBefore = await snapshot(tenant);
      await scoped(other, async (c, db) => {
        const before = await state(db, other);
        for (const target of [assigned, absent]) {
          await expect(call(c, target)).rejects.toMatchObject(branchRefusal);
        }
        expect(await state(db, other)).toEqual(before);
      });
      expect(await snapshot(tenant)).toEqual(targetBefore);
    });
  }

  it('regulatory returns identical empty selections for foreign and missing branches', async () => {
    await scoped(other, async (c) => {
      const found = await c.regulatory({ branchId: unassigned });
      expect(found).toEqual(await c.regulatory({ branchId: absent }));
      expect(found.branches.map(({ id }) => id)).toEqual([otherBranch]);
      expect(found).toMatchObject({ selectedBranchId: null, versions: [] });
    });
  });

  it('licenceRenewals does not disclose another business’s expiring profile', async () => {
    await scoped(
      tenant,
      async (c, db) => {
        await db.pharmacyBranchAssignment.create({
          data: {
            organizationId: tenant,
            branchId: unassigned,
            userId: actor(tenant),
          },
        });
        expect(await c.licenceRenewals()).toEqual(
          expect.arrayContaining([expect.objectContaining({ reference: `${prefix}_renewal` })])
        );
      },
      { rollback: true }
    );
    await scoped(other, async (c) => expect(await c.licenceRenewals()).toEqual([]));
  });

  it('workspace-level writes are attributed only to the signed-in business', async () => {
    const targetBefore = await snapshot(tenant);
    await scoped(
      other,
      async (c, db) => {
        expect(await c.recordGate(gate)).toMatchObject({ organization: { displayName: other } });
        expect((await c.recordFbrTier1Check(answers)).latest?.answers).toEqual(answers);
        const result = await state(db, other);
        expect(result.events).toMatchObject([{ organizationId: other, actorId: actor(other) }]);
        expect(result.audits).toMatchObject([
          {
            organizationId: other,
            actorId: actor(other),
            targetId: other,
            action: 'pharmacy.fbrTier1Check',
          },
        ]);
      },
      { rollback: true }
    );
    expect(await snapshot(tenant)).toEqual(targetBefore);
  });

  const supportStops = {
    recordGate: ['$transaction'],
    recordFbrTier1Check: ['$transaction'],
    savePharmacistCoverage: ['pharmacyBranch'],
    setBranchProvince: ['pharmacyBranch'],
    saveRegulatoryProfile: ['pharmacyBranch'],
  } as const;
  for (const name of mutations) {
    it(`${name} keeps the acted-as member's permissions in support sessions`, async () => {
      expect(SUPPORT_MAY.pharmacyOnboarding?.split(' ')).toContain(name);
      await scoped(
        tenant,
        async (c) => {
          await expect(calls[name](c, assigned)).rejects.toMatchObject(refusal);
        },
        { role: 'EMPLOYEE', support: true, rollback: true }
      );
      await scoped(
        tenant,
        async (c, db) => {
          const before = await state(db, tenant);
          const outcome = await calls[name](c, assigned).catch((error: unknown) => error);
          expect(await state(db, tenant)).toEqual(before);
          expect(outcome).toMatchObject({
            code: 'INTERNAL_SERVER_ERROR',
            message: stopped,
          });
        },
        { support: true, stopBefore: supportStops[name], rollback: true }
      );
    });
  }

  for (const name of [
    'overview',
    'licenceRenewals',
    'regulatory',
    'pharmacistCoverage',
    'savePharmacistCoverage',
    'setBranchProvince',
  ] as const) {
    it(`${name} protects unassigned branch records for a branch-limited admin`, async () => {
      await scoped(
        tenant,
        async (c, db) => {
          const assignments = await db.pharmacyBranchAssignment.findMany({
            where: { userId: actor(tenant), active: true },
            select: { branchId: true },
          });
          expect(assignments).toEqual([{ branchId: assigned }]);
          const before = await state(db, tenant);
          if (name === 'overview') {
            // The readiness summary covers the whole tenant, without the profile or branch IDs.
            const summary = await c.overview();
            expect(summary.organization.displayName).toBe(tenant);
            expect(JSON.stringify(summary)).not.toContain(unassigned);
            expect(JSON.stringify(summary)).not.toContain(`${prefix}_renewal`);
          } else if (name === 'regulatory') {
            expect(await c.regulatory({ branchId: unassigned })).toMatchObject({
              branches: [{ id: assigned }],
              selectedBranchId: null,
              versions: [],
            });
          } else if (name === 'licenceRenewals') {
            expect(await c.licenceRenewals()).toEqual([]);
          } else {
            await expect(calls[name](c, unassigned)).rejects.toMatchObject(branchRefusal);
          }
          expect(await state(db, tenant)).toEqual(before);
        },
        { rollback: true }
      );
    });
  }

  describe('saveRegulatoryProfile branch privacy', () => {
    let hidden: { code: string; message: string };
    let missing: typeof hidden;
    beforeAll(async () => {
      await scoped(
        tenant,
        async (c, db) => {
          const before = await state(db, tenant);
          async function refusalFor(branchId: string) {
            try {
              await c.saveRegulatoryProfile(profile(branchId));
            } catch (error) {
              if (!(error instanceof TRPCError)) throw error;
              expect(error).toMatchObject(branchRefusal);
              return { code: error.code, message: error.message };
            }
            throw new Error('Expected an inaccessible branch to be refused');
          }
          hidden = await refusalFor(unassigned);
          missing = await refusalFor(absent);
          expect(await state(db, tenant)).toEqual(before);
        },
        { rollback: true }
      );
    });
    it('refuses an unassigned branch identically to a missing branch', () => {
      expect(hidden).toEqual(missing);
    });
  });

  it('savePharmacistCoverage applies a revision and domain audit once', async () => {
    await scoped(
      tenant,
      async (c, db) => {
        const input = coverage(assigned);
        expect(await c.savePharmacistCoverage(input)).toMatchObject({ revision: 1 });
        const first = await state(db, tenant);
        expect(first.branches.find(({ id }) => id === assigned)?.pharmacistCoverageRevision).toBe(
          1
        );
        expect(first.audits).toHaveLength(1);
        await expect(c.savePharmacistCoverage(input)).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await state(db, tenant)).toEqual(first);
      },
      { rollback: true }
    );
  });

  it('setBranchProvince applies the same change and domain audit once', async () => {
    await scoped(
      tenant,
      async (c, db) => {
        const input = province(assigned);
        expect(await c.setBranchProvince(input)).toMatchObject({ changed: true });
        const first = await state(db, tenant);
        expect(first.branches.find(({ id }) => id === assigned)?.provinceCode).toBe(
          input.provinceCode
        );
        expect(first.audits).toHaveLength(1);
        expect(await c.setBranchProvince(input)).toMatchObject({ changed: false });
        expect(await state(db, tenant)).toEqual(first);
      },
      { rollback: true }
    );
  });

  it('saveRegulatoryProfile appends one version and does not change upload claims on replay', async () => {
    await scoped(
      other,
      async (c, db) => {
        await db.uploadedFile.createMany({
          data: ['licence', 'roster'].map((label) => ({
            name: `${prefix}_${label}.pdf`,
            uploadedById: actor(other),
          })),
        });
        const input = profile(otherBranch);
        expect(await c.saveRegulatoryProfile(input)).toMatchObject({ version: 1 });
        const first = await state(db, other);
        expect(first.profiles.filter(({ branchId }) => branchId === otherBranch)).toHaveLength(1);
        expect(first.uploads.filter(({ ownerId }) => ownerId === otherBranch)).toHaveLength(2);
        await expect(c.saveRegulatoryProfile(input)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message:
            'A newer version must start after the version already on file. Choose a later date.',
        });
        expect(await state(db, other)).toEqual(first);
      },
      { rollback: true }
    );
  });

  for (const name of ['recordGate', 'recordFbrTier1Check'] as const) {
    describe(name, () => {
      let first: Awaited<ReturnType<typeof state>>;
      let replay: typeof first;
      beforeAll(async () => {
        const org = name === 'recordGate' ? other : tenant;
        await scoped(
          org,
          async (c, db) => {
            const requestId = randomUUID();
            const submit = (id: string) =>
              name === 'recordGate'
                ? c.recordGate({ ...gate, requestId: id })
                : c.recordFbrTier1Check({ ...answers, requestId: id });
            await submit(requestId);
            first = await state(db, org);
            expect(name === 'recordGate' ? first.events : first.audits).toHaveLength(1);
            await submit(requestId);
            replay = await state(db, org);
            const changed =
              name === 'recordGate'
                ? c.recordGate({ ...gate, note: 'Revised evidence', requestId })
                : c.recordFbrTier1Check({ ...answers, chainOutlet: 'YES', requestId });
            await expect(changed).rejects.toMatchObject({ code: 'CONFLICT' });
            expect(await state(db, org)).toEqual(first);
            await submit(randomUUID());
            const next = await state(db, org);
            expect(name === 'recordGate' ? next.events : next.audits).toHaveLength(2);
          },
          { rollback: true }
        );
      });
      it('changes the record and its history only once on replay', () => {
        expect(replay).toEqual(first);
      });
    });
  }
});
