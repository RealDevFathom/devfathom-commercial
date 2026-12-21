// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { OwnerImportInput } from '@/lib/pharmacy/migration/owner-import-input';
import { seedDepartments } from '@/lib/test-support/departments';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { TRPCContext } from '@/server/trpc';

// Only the audit sink is stubbed. Permission lookups, branch admission, parsing,
// preview and posting use the real router and database.
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
const suite = runtimeUrl ? describe : describe.skip;

const id = (tag: string) => `d17_${tag}_${randomUUID().slice(0, 12)}`;
const org = id('local');
const otherOrg = id('outside');
const site = (tag: string) => ({ branchId: id(tag), stockLocationId: id('shelf') });
const home = site('home');
const unassigned = site('unassigned');
const outside = site('outside');
const missing = site('missing');
const packId = id('pack');

type Person = { id: string; organizationId: string; role: 'ADMIN' | 'EMPLOYEE' };
const owner: Person = { id: id('owner'), organizationId: org, role: 'ADMIN' };
const delegate: Person = { id: id('delegate'), organizationId: org, role: 'EMPLOYEE' };
const cashier: Person = { id: id('cashier'), organizationId: org, role: 'EMPLOYEE' };
const outsider: Person = { id: id('outsider'), organizationId: otherOrg, role: 'ADMIN' };

const headers = [
  'Source reference',
  'Pack barcode or pack ID',
  'Manufacturing batch',
  'Expiry',
  'Printed MRP per pack',
  'Cost per base unit',
  'Exported base units',
  'Physically counted base units',
];
const row = ['D17-01', packId, 'D17-LOT', '', '25.00', '1.25', '10', '10'];
const mapping = {
  sourceRef: 0,
  pack: 1,
  batch: 2,
  expiry: 3,
  mrp: 4,
  cost: 5,
  expected: 6,
  counted: 7,
};
const upload = {
  fileName: 'd17-opening.csv',
  content: Buffer.from(`${headers.join(',')}\n${row.join(',')}`).toString('base64'),
};
const inputFor = (place: typeof home): OwnerImportInput => ({ ...upload, ...place, mapping });

const denied = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const outsideScope = {
  code: 'FORBIDDEN',
  message: 'This branch is outside your access. Ask the pharmacy owner to assign you to it.',
};

type OwnerImportRouter =
  (typeof import('@/server/routers/pharmacy-owner-import'))['pharmacyOwnerImportRouter'];
type Api = ReturnType<OwnerImportRouter['createCaller']>;
let makeCaller: (ctx: TRPCContext) => Api;
let scoped: typeof import('@/lib/tenancy/scoped-db');
let disconnect: () => Promise<void>;

function context(tx: ScopedDb, person: Person, supportSession: boolean): TRPCContext {
  const support = supportSession
    ? {
        supportSessionId: id('support'),
        platformUserId: id('operator'),
        tenantUserId: person.id,
        tenantUserRole: person.role,
        organizationId: person.organizationId,
        expiresAt: new Date(Date.now() + 60_000),
        reason: 'Synthetic D17 support fixture',
      }
    : null;
  return {
    db: tx,
    entitlements: {
      organizationId: person.organizationId,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core', 'pharmacy-inventory'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    organization: { id: person.organizationId, vertical: 'PHARMACY', isDemo: false },
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        ...person,
        status: 'ACTIVE',
        ...(support && {
          isSupportSession: true,
          supportSessionId: support.supportSessionId,
          platformUserId: support.platformUserId,
        }),
      },
    },
    support,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
}

async function seedTenant(tx: ScopedDb, organizationId: string, sites: (typeof home)[]) {
  await seedDepartments(tx, [organizationId], ['LEADERSHIP']);
  for (const { branchId, stockLocationId } of sites) {
    await tx.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        code: branchId,
        name: branchId,
        addressLine: '1 Test Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await tx.pharmacyStockLocation.create({
      data: {
        id: stockLocationId,
        organizationId,
        branchId,
        code: 'D17',
        name: 'Shelf',
        kind: 'STORE',
      },
    });
  }
  for (const person of organizationId === org ? [owner, delegate, cashier] : [outsider]) {
    const role =
      person.role === 'EMPLOYEE'
        ? await tx.organizationRole.create({
            data: {
              organizationId,
              key: person.id,
              name: 'Synthetic role',
              permissions: {
                create: {
                  organizationId,
                  capability: person === delegate ? 'admin:access' : 'pharmacy:inventory',
                  effect: 'ALLOW',
                },
              },
            },
          })
        : undefined;
    await tx.user.create({
      data: {
        ...person,
        organizationRoleId: role?.id,
        name: 'Synthetic user',
        email: `${person.id}@example.test`,
        department: 'LEADERSHIP',
        title: 'Synthetic staff',
        // The owners are owners by the one owner rule: role ADMIN with all-capability access.
        ...(person.role === 'ADMIN' && {
          permissionOverrides: {
            create: { organizationId, capability: '*', effect: 'ALLOW', reason: 'Owner fixture' },
          },
        }),
      },
    });
    if (role) {
      await tx.pharmacyBranchAssignment.create({
        data: { organizationId, userId: person.id, branchId: home.branchId },
      });
    }
  }
  if (organizationId !== org) return;
  const presentationId = id('presentation');
  await tx.medicine.create({
    data: {
      organizationId,
      productName: 'Synthetic D17 tablet',
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      presentations: {
        create: { id: presentationId, organizationId, presentation: 'Tablet' },
      },
    },
  });
  await tx.packLevel.create({
    data: {
      id: packId,
      organizationId,
      presentationId,
      versionGroupId: id('pack-group'),
      version: 1,
      level: 'STRIP',
      unitsPerParent: 1,
      effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
    },
  });
}

async function importState(tx: ScopedDb, organizationId: string) {
  const where = { organizationId };
  const totals = await tx.pharmacyOpeningTotal.aggregate({
    where,
    _count: true,
    _sum: { totalUnits: true, totalValueMinor: true },
  });
  const balances = await tx.pharmacyStockBalance.aggregate({
    where,
    _count: true,
    _sum: { onHandUnits: true },
  });
  return {
    sources: await tx.pharmacyMigrationSource.count({ where }),
    sessions: await tx.pharmacyOpeningSession.count({ where }),
    lines: await tx.pharmacyOpeningStockLine.count({ where }),
    batches: await tx.pharmacyManufacturingBatch.count({ where }),
    lots: await tx.pharmacyInventoryLot.count({ where }),
    movements: await tx.pharmacyStockMovement.count({ where }),
    journals: await tx.financeJournalEntry.count({ where }),
    journalLines: await tx.financeJournalLine.count({ where }),
    totals,
    balances,
  };
}

// Append-only stock and journal entries cannot be deleted. Each case owns a rollback
// transaction. Each call gets fresh tRPC context and actor/tenant settings within it.
function fixture(run: (request: Request, state: State) => Promise<void>) {
  const rollback = new Error('Roll back D17 fixture');
  return scoped
    .withPlatformDb(async (tx) => {
      await tx.organization.createMany({
        data: [org, otherOrg].map((organizationId) => ({
          id: organizationId,
          slug: organizationId,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        })),
      });
      await tx.$executeRaw`SELECT set_config('app.is_platform_admin', 'false', true)`;
      await scoped.withOrganizationDefaults(tx, org, () => seedTenant(tx, org, [home, unassigned]));
      await scoped.withOrganizationDefaults(tx, otherOrg, () =>
        seedTenant(tx, otherOrg, [outside])
      );
      const asActor = <T>(person: Person, work: () => Promise<T>) =>
        scoped.withOrganizationDefaults(tx, person.organizationId, async () => {
          await tx.$executeRaw`SELECT set_config('app.current_user_id', ${person.id}, true)`;
          return work();
        });
      const request: Request = (person, call, supportSession = false) =>
        asActor(person, () => call(makeCaller(context(tx, person, supportSession))));
      const state: State = async () => [
        await asActor(owner, () => importState(tx, org)),
        await asActor(outsider, () => importState(tx, otherOrg)),
      ];
      await run(request, state);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
}

type Request = <T>(
  person: Person,
  call: (api: Api) => Promise<T>,
  supportSession?: boolean
) => Promise<T>;
type State = () => Promise<Awaited<ReturnType<typeof importState>>[]>;

function outcome(call: Promise<unknown>) {
  return call.then(
    () => ({ code: 'OK' }),
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
  );
}

const scopedCalls = {
  preview: (api: Api, place: typeof home) => api.preview(inputFor(place)),
  commit: (api: Api, place: typeof home) =>
    api.commit({ ...inputFor(place), previewHash: 'a'.repeat(64), confirmed: true }),
};
const permissionCalls = {
  options: (api: Api) => api.options(),
  upload: (api: Api) => api.upload(upload),
  preview: (api: Api) => scopedCalls.preview(api, home),
  commit: (api: Api) => scopedCalls.commit(api, home),
};

suite('D17 pharmacy owner import authorization and retry on PostgreSQL', () => {
  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(runtimeUrl!).hostname)) {
      throw new Error('D17 requires a disposable loopback PostgreSQL database.');
    }
    process.env.DATABASE_URL = runtimeUrl;
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    scoped = await import('@/lib/tenancy/scoped-db');
    const { router } = await import('@/server/trpc');
    const { pharmacyOwnerImportRouter } = await import('@/server/routers/pharmacy-owner-import');
    const root = router({ pharmacyOwnerImport: pharmacyOwnerImportRouter });
    makeCaller = (ctx) => root.createCaller(ctx).pharmacyOwnerImport;
    await scoped.withPlatformDb(async (tx) => {
      const [posture] = await tx.$queryRaw<
        {
          version: number;
          differentRoles: boolean;
          runtimeSuper: boolean;
          runtimeBypass: boolean;
          ownerSuper: boolean;
          ownerBypass: boolean;
          forced: boolean;
        }[]
      >`
        SELECT current_setting('server_version_num')::int AS version,
               runtime.oid <> owner.oid AS "differentRoles",
               runtime.rolsuper AS "runtimeSuper", runtime.rolbypassrls AS "runtimeBypass",
               owner.rolsuper AS "ownerSuper", owner.rolbypassrls AS "ownerBypass",
               tbl.relrowsecurity AND tbl.relforcerowsecurity AS forced
        FROM pg_class tbl
        JOIN pg_roles owner ON owner.oid = tbl.relowner
        JOIN pg_roles runtime ON runtime.rolname = current_user
        WHERE tbl.oid = 'pharmacy_opening_sessions'::regclass
      `;
      expect(posture).toMatchObject({
        differentRoles: true,
        runtimeSuper: false,
        runtimeBypass: false,
        ownerSuper: false,
        ownerBypass: false,
        forced: true,
      });
      expect(Math.floor(posture!.version / 10_000)).toBe(16);
    });
  }, 30_000);

  afterAll(async () => {
    await disconnect?.();
  });

  it('options lists only the signed-in outsider’s own branches and locations', () =>
    fixture(async (request, state) => {
      const before = await state();
      await expect(request(outsider, (api) => api.options())).resolves.toEqual({
        branches: [{ id: outside.branchId, name: outside.branchId }],
        locations: [{ id: outside.stockLocationId, branchId: outside.branchId, name: 'Shelf' }],
      });
      expect(await state()).toEqual(before);
    }));

  it('upload has no branch or tenant target and returns only caller-supplied bytes on retry', () =>
    fixture(async (request, state) => {
      const before = await state();
      const parsed = { headers, sample: [row], rowCount: 1, mapping };
      // The file contains an ID known in the other tenant. Upload does not resolve it.
      await expect(request(outsider, (api) => api.upload(upload))).resolves.toEqual(parsed);
      await expect(request(delegate, (api) => api.upload(upload))).resolves.toEqual(parsed);
      await expect(request(delegate, (api) => api.upload(upload))).resolves.toEqual(parsed);
      expect(await state()).toEqual(before);
    }));

  for (const [name, call] of Object.entries(scopedCalls)) {
    it(`${name} gives the same refusal for real foreign, real unassigned, and absent branches`, () =>
      fixture(async (request, state) => {
        const before = await state();
        const absent = await outcome(request<unknown>(delegate, (api) => call(api, missing)));
        expect(absent).toEqual(outsideScope);
        expect(await outcome(request<unknown>(delegate, (api) => call(api, unassigned)))).toEqual(
          absent
        );
        expect(await outcome(request<unknown>(outsider, (api) => call(api, home)))).toEqual(absent);
        expect(await outcome(request<unknown>(outsider, (api) => call(api, missing)))).toEqual(
          absent
        );
        expect(await state()).toEqual(before);
      }));
  }

  for (const [name, call] of Object.entries(permissionCalls)) {
    it(`${name} refuses an assigned user who lacks admin:access`, () =>
      fixture(async (request, state) => {
        const before = await state();
        await expect(request<unknown>(cashier, call)).rejects.toMatchObject(denied);
        expect(await state()).toEqual(before);
      }));
  }

  // An absent required input cannot reach a resolver; support is therefore stopped by input parsing alone.
  const supportRefusal = (name: 'upload' | 'preview' | 'commit') => () =>
    fixture(async (request, state) => {
      const before = await state();
      const result = await outcome(
        request<unknown>(owner, (api) => api[name](undefined as never), true)
      );
      expect(await state()).toEqual(before);
      expect(result).toEqual({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('expected object, received undefined'),
      });
      expect(result).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
    });

  // Intended: support may run upload, preview and commit (tests/fixtures/support-session-mutation-policy.ts:270).
  it('upload lets a support session reach input parsing', supportRefusal('upload'));
  it('preview lets a support session reach input parsing', supportRefusal('preview'));
  it('commit lets a support session reach input parsing', supportRefusal('commit'));

  it('preview returns the same dry run twice without ingesting rows or posting stock', () =>
    fixture(async (request, state) => {
      const before = await state();
      const first = await request(delegate, (api) => api.preview(inputFor(home)));
      expect(first).toMatchObject({ canCommit: true, totalUnits: 10, totalValueMinor: '1250' });
      await expect(request(delegate, (api) => api.preview(inputFor(home)))).resolves.toEqual(first);
      expect(await state()).toEqual(before);
    }));

  it('commit replays the same receipt without a second stock or valuation posting', () =>
    fixture(async (request, state) => {
      const before = await state();
      const input = inputFor(home);
      const preview = await request(owner, (api) => api.preview(input));
      expect(preview.canCommit).toBe(true);
      const confirmed = { ...input, previewHash: preview.previewHash, confirmed: true as const };
      const first = await request(owner, (api) => api.commit(confirmed));
      expect(first).toEqual({
        sessionId: preview.sessionId,
        sourceHash: preview.sourceHash,
        totalUnits: 10,
        totalValueMinor: '1250',
        replayed: false,
      });
      const posted = await state();
      expect(posted).toEqual([
        {
          sources: 1,
          sessions: 1,
          lines: 1,
          batches: 1,
          lots: 1,
          movements: 1,
          journals: 1,
          journalLines: 2,
          totals: { _count: 1, _sum: { totalUnits: 10, totalValueMinor: BigInt(1250) } },
          balances: { _count: 1, _sum: { onHandUnits: 10 } },
        },
        before[1],
      ]);
      await expect(request(owner, (api) => api.commit(confirmed))).resolves.toEqual({
        ...first,
        replayed: true,
      });
      expect(await state()).toEqual(posted);
    }));
});
